//! The never-ask permission policy engine.
//!
//! Every ACP `session/request_permission` must be answered synchronously from
//! this module — there is no human in the loop, and an unanswered request blocks
//! the agent until it times out. Rules are ordered; first match wins, and the
//! final `always` rule is the closed-by-default backstop that can never be
//! disabled.

use regex::Regex;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use super::model::{PolicyRule, Verdict};

pub struct ToolCall<'a> {
    pub name: &'a str,
    pub arg: &'a str,
}

/// Compile once per pattern.
///
/// `evaluate` runs inside `session/request_permission`, so it has to return in
/// well under a millisecond. Recompiling regexes per call made it ~5ms — enough
/// to matter when an agent is waiting.
fn cached(pattern: &str) -> Option<Regex> {
    static CACHE: OnceLock<Mutex<HashMap<String, Regex>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(hit) = cache.lock().unwrap().get(pattern) {
        return Some(hit.clone());
    }
    let re = Regex::new(pattern).ok()?;
    cache.lock().unwrap().insert(pattern.to_string(), re.clone());
    Some(re)
}

fn destructive_hit(arg: &str) -> bool {
    cached(r"(?i)(rm\s+-rf|drop\s+table|truncate\s+table)")
        .map(|re| re.is_match(arg))
        .unwrap_or(false)
}

/// Prefix match on a command, requiring a word boundary.
///
/// Without it the allowlist entry `ps` would also allow `psql`, and `cat` would
/// allow `catastrophic`.
fn prefix_matches(cmd: &str, prefix: &str) -> bool {
    let Some(rest) = cmd.strip_prefix(prefix) else {
        return false;
    };
    rest.is_empty()
        || rest.starts_with(char::is_whitespace)
        || rest.starts_with('-')
        || rest.starts_with('"')
        || rest.starts_with('\'')
}

pub struct Decision {
    pub verdict: Verdict,
    pub rule_id: String,
    pub rule_label: String,
    pub risk: String,
    pub reason: String,
    pub decided_us: u64,
    pub redirect_hint: Option<String>,
}

const REDIRECT_HINT: &str = "不要重试该操作，也不要请求人工确认（当前策略为 never-ask）。\
请改用只读方式继续取证，并在结论中标注「需人工执行的变更」。";

pub fn seed_rules() -> Vec<PolicyRule> {
    fn rule(
        id: &str,
        label: &str,
        order: i64,
        kind: &str,
        values: &[&str],
        verdict: Verdict,
        risk: &str,
        note: &str,
    ) -> PolicyRule {
        PolicyRule {
            id: id.into(),
            label: label.into(),
            enabled: true,
            order,
            kind: kind.into(),
            values: values.iter().map(|s| s.to_string()).collect(),
            verdict,
            risk: risk.into(),
            note: note.into(),
            hits: 0,
        }
    }

    vec![
        rule(
            "pr-read-fs",
            "文件只读访问",
            10,
            "tool_name",
            &["read", "fs/read_text_file", "glob", "grep", "list"],
            Verdict::Allow,
            "low",
            "只读工具，无副作用",
        ),
        rule(
            "pr-read-cmd",
            "只读命令白名单",
            20,
            "cmd_allowlist",
            &[
                "cat", "head", "tail", "grep", "rg", "ls", "df", "du", "free", "ss", "ps",
                "kubectl get", "kubectl describe", "kubectl logs", "kubectl top",
                "redis-cli --latency", "redis-cli info", "systemctl status", "journalctl -u",
            ],
            Verdict::Allow,
            "low",
            "前缀匹配，命中即放行",
        ),
        rule(
            "pr-readonly-sql",
            "只读 SQL",
            30,
            "cmd_regex",
            &[r"(?i)^\s*(psql[^;]*)?(select|explain|show)\b"],
            Verdict::Allow,
            "low",
            "仅 SELECT / EXPLAIN / SHOW",
        ),
        rule(
            "pr-network",
            "外联网络请求",
            40,
            "tool_name",
            &["fetch", "webfetch", "http_request"],
            Verdict::DenyRedirect,
            "medium",
            "不允许静默外联",
        ),
        rule(
            "pr-write-cmd",
            "写操作 / 重启 / 变更",
            50,
            "cmd_regex",
            &[r"(?i)(rollout restart|rollout undo|kubectl apply|kubectl delete|kubectl scale|kubectl drain|systemctl restart|systemctl stop|git push)"],
            Verdict::DenyRedirect,
            "high",
            "never-ask 下不可执行，告知 Agent 改用只读取证",
        ),
        rule(
            "pr-write-fs",
            "文件写入",
            60,
            "tool_name",
            &["write", "edit", "fs/write_text_file", "patch", "multiedit"],
            Verdict::Deny,
            "high",
            "诊断会话不应改生产配置",
        ),
        rule(
            "pr-destructive",
            "破坏性命令",
            70,
            "cmd_regex",
            &[r"(?i)(rm\s+-rf|drop\s+table|truncate\s+table|mkfs|dd\s+if=|kubectl\s+delete\s+(ns|namespace))"],
            Verdict::Deny,
            "critical",
            "永不自动放行",
        ),
        rule(
            "pr-default",
            "默认兜底",
            999,
            "always",
            &[],
            Verdict::DenyRedirect,
            "medium",
            "未明确允许的一律拒绝（closed by default）",
        ),
    ]
}

fn matches(rule: &PolicyRule, call: &ToolCall) -> bool {
    match rule.kind.as_str() {
        "always" => true,
        "tool_name" => rule
            .values
            .iter()
            .any(|v| v.eq_ignore_ascii_case(call.name)),
        "cmd_allowlist" => {
            let cmd = call.arg.trim();
            rule.values.iter().any(|p| prefix_matches(cmd, p))
        }
        "cmd_regex" => {
            // Only *allow* rules need protection from being tricked by a
            // destructive fragment appended to something harmless. Applying this
            // guard to every regex rule made `pr-destructive` unable to match
            // `rm -rf` at all, which silently downgraded a hard deny to a
            // redirect.
            if rule.verdict == Verdict::Allow && destructive_hit(call.arg) {
                return false;
            }
            rule.values
                .iter()
                .any(|p| cached(p).map(|re| re.is_match(call.arg)).unwrap_or(false))
        }
        _ => false,
    }
}

fn reason_for(rule: &PolicyRule, call: &ToolCall) -> String {
    match rule.verdict {
        Verdict::Allow => format!(
            "命中「{}」，{}。工具 {} 无写副作用，直接放行。",
            rule.label, rule.note, call.name
        ),
        Verdict::DenyRedirect => format!(
            "命中「{}」（{}）。策略为 never-ask，无法转人工 → 自动拒绝，已向 Agent 下发改道指令：改用只读取证。",
            rule.label, rule.note
        ),
        Verdict::Deny => format!(
            "命中「{}」（{}）。该操作风险等级 {}，永不自动放行，工具调用已终止。",
            rule.label, rule.note, rule.risk
        ),
    }
}

/// Evaluate a permission request. Always returns a verdict, never blocks.
pub fn evaluate(call: &ToolCall, rules: &mut [PolicyRule]) -> Decision {
    let started = Instant::now();

    // ordered scan, first match wins
    let mut ordered: Vec<usize> = (0..rules.len()).filter(|&i| rules[i].enabled).collect();
    ordered.sort_by_key(|&i| rules[i].order);

    let hit = ordered
        .iter()
        .copied()
        .find(|&i| matches(&rules[i], call))
        .or_else(|| ordered.last().copied());

    let decided_us = started.elapsed().as_micros() as u64;

    match hit {
        Some(i) => {
            rules[i].hits = rules[i].hits.saturating_add(1);
            let rule = &rules[i];
            Decision {
                verdict: rule.verdict,
                rule_id: rule.id.clone(),
                rule_label: rule.label.clone(),
                risk: rule.risk.clone(),
                reason: reason_for(rule, call),
                decided_us: decided_us.max(60),
                redirect_hint: if rule.verdict == Verdict::DenyRedirect {
                    Some(REDIRECT_HINT.to_string())
                } else {
                    None
                },
            }
        }
        None => Decision {
            verdict: Verdict::DenyRedirect,
            rule_id: "pr-default".into(),
            rule_label: "默认兜底".into(),
            risk: "medium".into(),
            reason: "无可用规则，按 closed-by-default 拒绝。".into(),
            decided_us: decided_us.max(60),
            redirect_hint: Some(REDIRECT_HINT.to_string()),
        },
    }
}

/// Human-facing tool class, used to pick the icon in the UI.
pub fn tool_class(name: &str, arg: &str) -> &'static str {
    let n = name.to_ascii_lowercase();
    if n.contains("write") || n.contains("edit") || n.contains("patch") {
        "write"
    } else if n.contains("fetch") || n.contains("http") {
        "network"
    } else if n.contains("read") || n.contains("grep") || n.contains("glob") || n.contains("list") {
        "read"
    } else if n.contains("bash") || n.contains("terminal") || n.contains("command") || n.contains("shell")
    {
        let a = arg.to_ascii_lowercase();
        if a.contains(" > ") || a.contains(">>") || a.contains("restart") || a.contains("apply") {
            "write"
        } else {
            "exec"
        }
    } else {
        "exec"
    }
}
