//! Operator commands.
//!
//! The bot answers `/commands` sent to it in chat, so you can check on it from
//! the same place you talk to it — no dashboard tab required. Replies go back to
//! the sender privately and never create a diagnosis job.

use std::sync::Arc;

use super::model::{now_ms, ChatMessage, JobState};
use super::Engine;

pub struct Command {
    pub name: String,
    pub args: Vec<String>,
}

/// Drop a leading `@mention`, so both `/status` and `@AgentDesk /status` work.
fn strip_mention(text: &str) -> &str {
    let t = text.trim();
    if let Some(rest) = t.strip_prefix('@') {
        match rest.find(char::is_whitespace) {
            Some(i) => rest[i..].trim_start(),
            None => "",
        }
    } else {
        t
    }
}

pub fn parse(prefix: &str, text: &str) -> Option<Command> {
    let trimmed = text.trim();
    let had_mention = trimmed.starts_with('@');
    let body = strip_mention(trimmed);

    // `/status` always works; `@AgentDesk status` works too, because people type
    // it that way. Plain chatter still must not be mistaken for a command, so an
    // unprefixed form is only accepted if it names a real command.
    let rest = match body.strip_prefix(prefix) {
        Some(r) => r,
        None if had_mention => body,
        None => return None,
    };

    let mut it = rest.split_whitespace();
    let name = it.next()?.to_ascii_lowercase();
    if !names().contains(&name.as_str()) {
        return None;
    }
    Some(Command {
        name,
        args: it.map(|s| s.to_string()).collect(),
    })
}

pub fn names() -> Vec<&'static str> {
    vec![
        "help",
        "detail",
        "status",
        "jobs",
        "blocked",
        "policy",
        "skills",
        "conversations",
        "pause",
        "resume",
        "flush",
        "restart",
        "shutdown",
    ]
}

fn fmt_age(ms: i64) -> String {
    let s = (ms / 1000).max(0);
    if s < 60 {
        format!("{s}s")
    } else if s < 3600 {
        format!("{}m{}s", s / 60, s % 60)
    } else {
        format!("{}h{}m", s / 3600, (s % 3600) / 60)
    }
}

/// Execute a command. `None` means "not a command I know" (caller falls through).
pub fn execute(engine: &Arc<Engine>, msg: &ChatMessage, cmd: &Command) -> Option<String> {
    let cfg = engine.config();
    if cmd.name == "detail" {
        return Some("详情仅限已授权的内部私信入口。".into());
    }
    let jobs = engine.db.summary_jobs(0, false);

    let reply = match cmd.name.as_str() {
        "help" => format!(
            "可用命令（前缀 `{}`）：\n\
             /detail 任务号    仅限授权内部私信入口\n\
             /status          引擎与队列概况\n\
             /jobs [n]        最近 n 个任务\n\
             /blocked         被策略拦截、需要人工的任务\n\
             /policy [n]      最近 n 条策略裁决\n\
             /skills          已装载的诊断 skill\n\
             /conversations   正在聚合的对话\n\
             /pause /resume   暂停或恢复自动触发\n\
             /flush           立刻结算所有对话\n\
             /help            本帮助",
            cfg.command_prefix
        ),

        "status" => {
            let running = jobs.iter().filter(|j| j.state == JobState::Running).count();
            let queued = jobs.iter().filter(|j| j.state == JobState::Queued).count();
            let blocked = jobs.iter().filter(|j| j.state == JobState::Blocked).count();
            let decisions = engine.db.decisions(1000);
            let slow = decisions.iter().map(|d| d.decided_us).max().unwrap_or(0);

            // Take every lock exactly once, into locals. Two `lock()` calls inside
            // one `format!` deadlock: the first guard lives to the end of the
            // statement, which is after the second lock attempt.
            let skills = engine.skills.read().unwrap().len();
            let (rules_on, rules_total) = {
                let r = engine.policy_rules.read().unwrap();
                (r.iter().filter(|x| x.enabled).count(), r.len())
            };
            let (conv_open, conv_pending) = {
                let b = engine.conversations.lock().unwrap();
                (b.open_count(), b.pending_messages())
            };

            format!(
                "**AgentDesk** · {} \n\
                 运行 {} · 排队 {} · 待人工 {} · 累计任务 {}\n\
                 Agent 后端 {} · skill {} 个 · 策略规则 {}/{}\n\
                 对话聚合 {} 个（{} 条待处理）· 去抖 {}ms\n\
                 累计裁决 {} 条 · 最慢 {:.2}ms · 人工介入 0\n\
                 已运行 {}",
                if cfg.paused {
                    "⏸ 已暂停"
                } else {
                    "▶ 运行中"
                },
                running,
                queued,
                blocked,
                jobs.len(),
                engine.mode().as_str(),
                skills,
                rules_on,
                rules_total,
                conv_open,
                conv_pending,
                cfg.debounce_ms,
                decisions.len(),
                slow as f64 / 1000.0,
                fmt_age(now_ms() - engine.boot_at),
            )
        }

        "jobs" => {
            let n = cmd
                .args
                .first()
                .and_then(|a| a.parse::<usize>().ok())
                .unwrap_or(5)
                .clamp(1, 20);
            if jobs.is_empty() {
                "还没有任何任务。".to_string()
            } else {
                let mut out = format!("最近 {n} 个任务：\n");
                for j in jobs.iter().take(n) {
                    out.push_str(&format!(
                        "`{}` {} · {} · {} · {}\n",
                        j.id,
                        j.state.as_str(),
                        j.channel,
                        j.skill_id.clone().unwrap_or_else(|| "-".into()),
                        super::sink::brief(j)
                    ));
                }
                out
            }
        }

        "blocked" => {
            let blocked: Vec<_> = jobs
                .iter()
                .filter(|j| j.state == JobState::Blocked)
                .collect();
            if blocked.is_empty() {
                "没有被策略拦截的任务。".to_string()
            } else {
                let mut out = format!("{} 个任务需要人工接手：\n", blocked.len());
                for j in blocked.iter().take(10) {
                    out.push_str(&format!(
                        "`{}` {} · {}\n",
                        j.id,
                        j.channel,
                        super::sink::brief(j)
                    ));
                }
                out
            }
        }

        "policy" => {
            let n = cmd
                .args
                .first()
                .and_then(|a| a.parse::<usize>().ok())
                .unwrap_or(5)
                .clamp(1, 20);
            let ds = engine.db.decisions(n);
            if ds.is_empty() {
                "还没有任何策略裁决。".to_string()
            } else {
                let mut out = format!("最近 {} 条裁决：\n", ds.len());
                for d in &ds {
                    out.push_str(&format!(
                        "`{}` {} · {}\n",
                        d.verdict.as_str(),
                        d.rule_label,
                        d.arg.chars().take(48).collect::<String>()
                    ));
                }
                out
            }
        }

        "skills" => {
            let skills = engine.skills.read().unwrap().clone();
            if skills.is_empty() {
                "没有装载任何 skill。".to_string()
            } else {
                let mut out = format!("{} 个诊断 skill：\n", skills.len());
                for s in &skills {
                    out.push_str(&format!(
                        "`{}` {} · {} 步规则 · 触发词 {}\n",
                        s.id,
                        s.name,
                        s.steps.len(),
                        s.matches
                            .iter()
                            .take(4)
                            .cloned()
                            .collect::<Vec<_>>()
                            .join("/")
                    ));
                }
                out
            }
        }

        "conversations" => {
            let snap = engine.conversations.lock().unwrap().snapshot(now_ms());
            if snap.is_empty() {
                "当前没有正在聚合的对话。".to_string()
            } else {
                let mut out = format!("{} 个对话正在聚合：\n", snap.len());
                for (key, count, idle) in snap {
                    out.push_str(&format!("`{key}` {count} 条 · 已静默 {}\n", fmt_age(idle)));
                }
                out
            }
        }

        "pause" => {
            engine.set_paused(true);
            "已暂停自动触发。已开始的诊断继续执行，新消息只记录不建任务。".to_string()
        }
        "resume" => {
            engine.set_paused(false);
            "已恢复自动触发。".to_string()
        }
        "flush" => {
            let n = engine.flush_conversations();
            format!("已结算 {n} 个对话。")
        }

        _ => return None,
    };

    // replies are private by construction
    let _ = msg;
    Some(reply)
}
