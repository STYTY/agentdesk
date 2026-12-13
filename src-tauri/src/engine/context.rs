//! 证据包（P1）。
//!
//! 之前 prompt 里只有「技能描述 + 日志前 40 行」——**前 40 行不一定是问题所在**，
//! 而我们已经算出来的技能命中、知识引用、错误行排序全都白扔了。
//!
//! 这里把它们组装成一份紧凑的证据包：
//!
//! ```text
//! 现象摘要 / 技能命中（含次数与严重度）/ 按异常度排序的关键日志行（带行号）
//! / 代码与文档引用 / 可用工具 / 约束
//! ```
//!
//! 三条设计原则：
//! 1. **排序而不是截断**：优先 ERROR/FATAL/堆栈 + 命中技能正则的行，并带 ±1 上下文
//! 2. **给行号**：结论必须能引用具体行，`L2.cite_rate` 才可能上去
//! 3. **约束写事实**：不承诺"写操作会被拦"（实测策略引擎可能根本没被询问）

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::model::{Citation, Finding, Skill};
use super::{knowledge, skills, Engine};

/// 送给模型的关键日志行上限
pub const MAX_LOG_LINES: usize = 20;
/// 知识引用上限
pub const MAX_CITATIONS: usize = 5;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    /// 原始文件中的行号（1 起）
    pub line: u32,
    pub text: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ContextPack {
    pub summary: String,
    pub question: String,
    pub findings: Vec<Finding>,
    pub log_lines: Vec<LogLine>,
    pub citations: Vec<Citation>,
    /// 日志总行数
    pub log_total: usize,
    /// 日志中的错误行数（用于提示"全貌"）
    pub log_errors: usize,
    /// 检索耗时（毫秒），进快照做 L2
    pub kb_ms: Option<i64>,
    /// 本次重新解析的文件数（0 = 索引命中）
    pub kb_rebuilt: Option<usize>,
    pub tools: Vec<String>,
    /// 多日志流水线视图（开关关闭或没有附件时为 None）
    pub logpack: Option<super::logpack::LogPack>,
    /// 证据覆盖率：可用证据里有多少真的进了 prompt
    pub evidence: Evidence,
    /// 本次检索到的历史案例（弱监督参考）
    #[serde(default)]
    pub history: Vec<super::history::ScoredCase>,
    /// 技能路由结果（chosen / candidates / ambiguous）
    #[serde(default)]
    pub skill_routing: Option<serde_json::Value>,
}

/// 「该进的证据是不是都进了」的量化口径。
///
/// 分母 = 附件数 + （日志里有错误行 ? 1 : 0）
/// 分子 = 被识别/进入 prompt 的附件数 + （选中了错误行 ? 1 : 0）
///
/// 之所以不按"入选行数 / 全文行数"算：选 15 行是**故意的**（排序后只给关键行），
/// 那样算出来的"覆盖率"永远很低，没有指导意义。这里关心的是漏没漏。
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub attachments: usize,
    pub attachments_in_prompt: usize,
    pub errors_in_log: usize,
    pub error_line_selected: bool,
    pub coverage: f32,
}

impl Default for Evidence {
    fn default() -> Self {
        Self {
            attachments: 0,
            attachments_in_prompt: 0,
            errors_in_log: 0,
            error_line_selected: false,
            coverage: 1.0,
        }
    }
}

fn is_error(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    ["error", "fatal", "panic", "exception", "traceback", "timeout", "refused"]
        .iter()
        .any(|k| lower.contains(k))
}

fn is_warn(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("warn")
}

/// 按异常度给日志行排序，返回带原始行号的子集。
///
/// 打分：ERROR/致命类 5 分，命中技能正则 4 分，与问题词重叠 2 分，WARN 1 分。
/// 选中行会带上 ±1 行上下文（单独的堆栈行没有意义）。
pub fn rank_lines(
    skill: &Skill,
    log: &str,
    question: &str,
    k: usize,
    kinds: &[String],
) -> Vec<LogLine> {
    let all: Vec<&str> = log.lines().collect();
    if all.is_empty() || k == 0 {
        return vec![];
    }

    let patterns: Vec<Regex> = skill
        .steps
        .iter()
        .filter_map(|s| Regex::new(&s.pattern).ok())
        .collect();

    let terms: Vec<String> = question
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|t| t.chars().count() >= 2)
        .map(|t| t.to_ascii_lowercase())
        .collect();

    let mut scored: Vec<(usize, u32)> = all
        .iter()
        .enumerate()
        .map(|(i, raw)| {
            let mut score = 0;
            if is_error(raw) {
                score += 5;
            }
            if patterns.iter().any(|p| p.is_match(raw)) {
                score += 4;
            }
            let lower = raw.to_ascii_lowercase();
            if terms.iter().any(|t| lower.contains(t)) {
                score += 2;
            }
            if is_warn(raw) {
                score += 1;
            }
            // 类型加权：告警/崩溃/变更比普通 debug 行更值得进 prompt
            score += match kinds.get(i).map(String::as_str) {
                Some("alert") => 6,
                Some("fault") => 5,
                Some("ops") => 4,
                Some("blackbox") => 2,
                _ => 0,
            };
            (i, score)
        })
        .collect();

    let mut picked: std::collections::BTreeSet<usize> = std::collections::BTreeSet::new();
    scored.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    for (idx, score) in scored.iter() {
        if *score == 0 || picked.len() >= k {
            break;
        }
        picked.insert(*idx);
    }

    if picked.is_empty() {
        // 整段日志没有明显异常：退回前 k 行，保证模型至少看到开头
        return all
            .iter()
            .take(k)
            .enumerate()
            .map(|(i, t)| LogLine {
                line: i as u32 + 1,
                text: (*t).to_string(),
            })
            .collect();
    }

    // ±1 行上下文，避免只给一行孤立的堆栈
    let mut with_ctx: std::collections::BTreeSet<usize> = std::collections::BTreeSet::new();
    for idx in picked.iter() {
        for d in [idx.saturating_sub(1), *idx, idx + 1] {
            if d < all.len() {
                with_ctx.insert(d);
            }
        }
    }

    let cap = k * 2;
    with_ctx
        .iter()
        .take(cap)
        .map(|i| LogLine {
            line: *i as u32 + 1,
            text: all[*i].to_string(),
        })
        .collect()
}

/// 组装证据包。知识检索失败不影响主流程（引用为空即可）。
pub fn build(
    engine: &Engine,
    skill: &Skill,
    question: &str,
    log: &str,
    files: &[(String, String)],
) -> ContextPack {
    let findings = skills::analyze(skill, log);

    // 检索词 = 问题 + 技能名（技能名通常就是故障域，如"连接池耗尽"）
    let query = if question.trim().is_empty() {
        format!("{} {}", skill.name, skill.description)
    } else {
        format!("{} {}", question, skill.name)
    };
    let (citations, kb_stats) = if engine.config().kb_index {
        knowledge::search_with_stats(engine, &query, MAX_CITATIONS)
    } else {
        let s = super::model::now_ms();
        let c = knowledge::search(engine, &query, MAX_CITATIONS);
        (
            c,
            knowledge::KbStats {
                ms: super::model::now_ms() - s,
                files: 0,
                rebuilt: 0,
            },
        )
    };
    let kb_ms = kb_stats.ms;

    let log_total = log.lines().count();
    let log_errors = log.lines().filter(|l| is_error(l)).count();
    // 每一行属于哪种日志类型（用于选行加权）；按文件顺序展开，必要时对齐到拼接后的行数
    let mut kinds: Vec<String> = Vec::new();
    for (name, content) in files {
        let k = super::logpack::kind_of(super::logpack::detect(name, content)).to_string();
        for _ in content.lines() {
            kinds.push(k.clone());
        }
    }
    let total = log.lines().count();
    while kinds.len() < total {
        let last = kinds.last().cloned().unwrap_or_default();
        kinds.push(last);
    }
    kinds.truncate(total);

    let log_lines = rank_lines(skill, log, question, MAX_LOG_LINES, &kinds);
    let logpack = if engine.config().logpack_enabled && !files.is_empty() {
        Some(super::logpack::build(files, 30))
    } else {
        None
    };
    let evidence = evidence_of(files.len(), &logpack, log_errors, &log_lines);

    ContextPack {
        summary: if question.trim().is_empty() {
            format!("{}（无用户描述，仅提供日志）", skill.name)
        } else {
            question.chars().take(500).collect()
        },
        question: question.to_string(),
        findings,
        log_lines,
        citations,
        log_total,
        log_errors,
        kb_ms: Some(kb_ms),
        kb_rebuilt: Some(kb_stats.rebuilt),
        logpack,
        evidence,
        history: Vec::new(),
        skill_routing: None,
        // 只列只读工具：写操作是否被拦取决于 agent，不在这里承诺
        tools: vec![
            "read：读取文件".into(),
            "grep：按正则检索".into(),
            "glob：列出文件".into(),
            "bash：只读命令（ls/df/ps/journalctl 等）".into(),
        ],
    }
}

/// 计算证据覆盖率。`logpack` 关掉时所有附件被合并进同一段文本，视为全部进入。
pub fn evidence_of(
    attachments: usize,
    logpack: &Option<super::logpack::LogPack>,
    errors_in_log: usize,
    log_lines: &[LogLine],
) -> Evidence {
    let attachments_in_prompt = logpack
        .as_ref()
        .map(|lp| lp.formats.len())
        .unwrap_or(attachments)
        .min(attachments);
    let error_line_selected = log_lines.iter().any(|l| is_error(&l.text));
    let denominator = attachments + usize::from(errors_in_log > 0);
    let numerator = attachments_in_prompt + usize::from(error_line_selected);
    let coverage = if denominator == 0 {
        1.0
    } else {
        (numerator.min(denominator) as f32) / (denominator as f32)
    };
    Evidence {
        attachments,
        attachments_in_prompt,
        errors_in_log,
        error_line_selected,
        coverage,
    }
}

/// 渲染成 prompt。`version` 决定用 v2（证据包）还是 v1（旧格式）。
pub fn render(pack: &ContextPack, skill: &Skill, version: &str) -> String {
    if version != "v2" && version != "v3" {
        return render_v1(pack, skill);
    }

    let hits = if pack.findings.is_empty() {
        "- （无规则命中，日志里可能没有本技能已知的特征）".to_string()
    } else {
        pack.findings
            .iter()
            .map(|f| format!("- {} · 命中 {} 次 · 严重度 {}", f.title, f.hits, f.severity))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let logs = if pack.log_lines.is_empty() {
        "（没有可用的日志行）".to_string()
    } else {
        pack.log_lines
            .iter()
            .map(|l| format!("{}: {}", l.line, l.text))
            .collect::<Vec<_>>()
            .join("\n")
    };

    let cites = if pack.citations.is_empty() {
        "- （未检索到相关文档或代码）".to_string()
    } else {
        pack.citations
            .iter()
            .map(|c| {
                format!(
                    "- {}:{} — {}",
                    c.path,
                    c.line,
                    c.snippet.chars().take(160).collect::<String>()
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    let guidance = if skill.prompt.is_empty() {
        "请依据日志证据给出根因与按优先级排序的处理建议。".to_string()
    } else {
        skill.prompt.clone()
    };
    let pack_sections = render_logpack(pack);

    // 历史案例只作参考：必须由本次日志验证，不能照抄结论
    let hist = if pack.history.is_empty() {
        String::new()
    } else {
        let body = pack
            .history
            .iter()
            .map(|c| {
                format!(
                    "- [{}] {} → {}",
                    c.category.as_deref().unwrap_or("未分类"),
                    c.symptom,
                    c.conclusion
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!(
            "\n## 历史相似案例（仅供参考，可能过时或错误，必须用本次日志验证，禁止直接照抄结论）\n{body}\n"
        )
    };

    format!(
        "你正在执行一次生产故障诊断。\n\
         \n## 现象\n{summary}\n\
         \n## 已知特征（确定性分析结果，可信）\n{hits}\n\
         \n## 关键日志（按异常度排序，已选中 {shown} 行；全文 {total} 行，其中错误行 {errors} 行；行首数字为原始行号）\n```\n{logs}\n```\n\
         \n## 参考资料（在代码/文档中检索到）\n{cites}\n\
         {pack_sections}\
         {hist}\
         \n## 可用工具\n{tools}\n\
         \n## 约束\n\
         - 当前工作目录是临时沙箱，只包含本次诊断的日志副本。\n\
         - 请只用只读方式分析；确需写操作时先说明理由并停止，等待人工确认。\n\
         - 工具调用不保证被拦截，请自行遵守只读约束。\n\
         \n## 要求\n{guidance}\n\
         - 结论必须引用具体日志行号（如「第 12 行」），或参考资料里的 `path:line`。\n",
        summary = pack.summary,
        hits = hits,
        shown = pack.log_lines.len(),
        total = pack.log_total,
        errors = pack.log_errors,
        logs = logs,
        cites = cites,
        tools = pack
            .tools
            .iter()
            .map(|t| format!("- {t}"))
            .collect::<Vec<_>>()
            .join("\n"),
        guidance = guidance,
        pack_sections = pack_sections,
        hist = hist,
    )
}

/// 多日志流水线的可读摘要：来源格式 / 合并时间线 / 关联键 / 黑匣子变化。
fn render_logpack(pack: &ContextPack) -> String {
    let Some(lp) = &pack.logpack else {
        return String::new();
    };
    if lp.formats.is_empty() {
        return String::new();
    }
    let mut out = String::from("\n## 日志来源（按类型解析）\n");
    for (name, format) in &lp.formats {
        out.push_str(&format!("- {} · {}\n", name, format.as_str()));
    }
    if lp.unstructured > 0 {
        out.push_str(&format!("- 另有 {} 行无法结构化，已保留原文\n", lp.unstructured));
    }

    if lp.timeline.len() > 1 && lp.formats.len() > 1 {
        out.push_str("\n## 合并时间线（多源按时间排序，最多 30 条）\n");
        for l in lp.timeline.iter().take(30) {
            let ts = l
                .ts
                .map(|t| {
                    let secs = t / 1000;
                    let h = (secs / 3600) % 24;
                    let m = (secs / 60) % 60;
                    let s = secs % 60;
                    format!("{h:02}:{m:02}:{s:02} ")
                })
                .unwrap_or_default();
            let lv = l.level.as_deref().unwrap_or("-");
            out.push_str(&format!(
                "- {ts}[{lv}] {} ({}:{})\n",
                l.text.chars().take(180).collect::<String>(),
                l.src,
                l.line
            ));
        }
    }

    if !lp.correlation.is_empty() {
        out.push_str("\n## 关联键（重复出现，可能是同一次请求/连接）\n");
        for (k, n) in lp.correlation.iter().take(8) {
            out.push_str(&format!("- {} ×{}\n", k, n));
        }
    }

    // 类型配额：保证每类关键证据都有位置，而不是被高分类型挤掉
    let kind = |k: &str| -> &[super::logpack::Line] {
        lp.by_kind.get(k).map(|v| v.as_slice()).unwrap_or(&[])
    };
    let fmt_line = |l: &super::logpack::Line| {
        format!(
            "- [{}] {} ({}:{})\n",
            l.level.as_deref().unwrap_or("-"),
            l.text.chars().take(180).collect::<String>(),
            l.src,
            l.line
        )
    };

    let alerts = kind("alert");
    if !alerts.is_empty() {
        out.push_str("\n## 告警（全量，作为时间锚点）\n");
        for l in alerts.iter().take(10) {
            out.push_str(&fmt_line(l));
        }
    }

    let faults = kind("fault");
    if !faults.is_empty() {
        out.push_str("\n## 崩溃 / 堆栈（首尾各若干行）\n");
        let take = faults.len().min(8);
        let mut idx: Vec<usize> = (0..take / 2).collect();
        idx.extend((faults.len().saturating_sub(take - take / 2))..faults.len());
        idx.sort_unstable();
        idx.dedup();
        for i in idx {
            if let Some(l) = faults.get(i) {
                out.push_str(&fmt_line(l));
            }
        }
    }

    const OPS_WORDS: &[&str] = &["发布", "变更", "重启", "deploy", "restart", "rollback", "reload", "config"];
    let ops = kind("ops");
    let ops_hits: Vec<&super::logpack::Line> = ops
        .iter()
        .filter(|l| {
            let low = l.text.to_ascii_lowercase();
            OPS_WORDS.iter().any(|w| low.contains(w))
        })
        .take(10)
        .collect();
    if !ops_hits.is_empty() {
        out.push_str("\n## 变更 / 运维（疑似触发因素）\n");
        for l in ops_hits {
            out.push_str(&fmt_line(l));
        }
    }

    let mut keyed: Vec<&super::logpack::Line> = kind("json")
        .iter()
        .chain(kind("debug").iter())
        .filter(|l| !l.keys.is_empty())
        .take(8)
        .collect();
    keyed.sort_by_key(|l| (l.ts.unwrap_or(0), l.line));
    if !keyed.is_empty() {
        out.push_str("\n## 结构化字段行（含关联键）\n");
        for l in keyed {
            out.push_str(&fmt_line(l));
        }
    }

    if !lp.blackbox_diff.is_empty() {
        out.push_str("\n## 黑匣子变化（两份快照的差异）\n");
        for (k, before, after) in lp.blackbox_diff.iter().take(20) {
            out.push_str(&format!("- {}: {} → {}\n", k, before, after));
        }
    }
    out
}

/// v1：保留旧格式，用于 A/B 对比与回退。
fn render_v1(pack: &ContextPack, skill: &Skill) -> String {
    let excerpt = pack
        .log_lines
        .iter()
        .map(|l| l.text.clone())
        .collect::<Vec<_>>()
        .join("\n");
    let guidance = if skill.prompt.is_empty() {
        "请依据日志证据给出根因与按优先级排序的处理建议。只做只读分析，不要修改任何文件，也不要执行任何写操作。".to_string()
    } else {
        skill.prompt.clone()
    };
    format!(
        "你正在执行一次生产故障诊断。\n\n## 诊断技能\n{}\n{}\n\n## 技能判定的已知特征\n{}\n\n## 日志\n```\n{}\n```\n\n## 要求\n{}\n注意：工具调用不保证被拦截，请自行遵守只读约束。",
        skill.name,
        skill.description,
        skill
            .steps
            .iter()
            .map(|s| format!("- {}: {}", s.title, s.message))
            .collect::<Vec<_>>()
            .join("\n"),
        excerpt,
        guidance
    )
}

/// 供快照使用：把选中的日志行转成 JSON
pub fn log_lines_json(pack: &ContextPack) -> Vec<Value> {
    pack.log_lines
        .iter()
        .map(|l| json!({ "line": l.line, "text": l.text }))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::model::SkillStep;

    fn skill() -> Skill {
        Skill {
            id: "t".into(),
            name: "连接池".into(),
            description: "d".into(),
            matches: vec!["连接池".into()],
            steps: vec![SkillStep {
                id: "s1".into(),
                title: "槽位耗尽".into(),
                pattern: r"remaining connection slots".into(),
                severity: "critical".into(),
                message: "m".into(),
            }],
            prompt: String::new(),
        }
    }

    #[test]
    fn ranking_prefers_error_lines_and_keeps_line_numbers() {
        let log = "INFO boot\nINFO ping\nERROR remaining connection slots are reserved\nINFO tick\n";
        let picked = rank_lines(&skill(), log, "连接池", 5, &[]);
        assert!(
            picked.iter().any(|l| l.line == 3 && l.text.contains("remaining")),
            "必须选中错误行且带原始行号: {picked:?}"
        );
        assert!(picked.iter().all(|l| l.line >= 1 && l.line <= 4));
    }

    #[test]
    fn ranking_falls_back_to_head_when_no_signal() {
        let log = "INFO a\nINFO b\nINFO c\n";
        let picked = rank_lines(&skill(), log, "无关问题", 2, &[]);
        assert_eq!(picked.len(), 2);
        assert_eq!(picked[0].line, 1);
    }

    #[test]
    fn alert_lines_outrank_plain_debug_lines() {
        let log = "2026-12-11T13:00:00Z INFO just noise\n2026-12-11T13:58:02Z WARN pool saturation 94%\n";
        let kinds = vec!["debug".to_string(), "alert".to_string()];
        let picked = rank_lines(&skill(), log, "x", 1, &kinds);
        assert!(
            picked.iter().any(|l| l.text.contains("saturation")),
            "告警行必须优先于普通行: {picked:?}"
        );
    }

    #[test]
    fn render_includes_typed_sections() {
        let alert = r#"{"labels":{"alertname":"ConnPoolDown","severity":"critical"},"annotations":{"summary":"pool exhausted"},"startsAt":"2026-12-11T13:58:02Z"}"#;
        let fault = "2026-12-11T13:58:03Z ERROR remaining connection slots\n";
        let ops = "2026-12-11T13:57:00Z deploy order-api v2 rolled out\n";
        let lp = super::super::logpack::build(
            &[
                ("alerts.json".to_string(), alert.to_string()),
                ("fault.log".to_string(), fault.to_string()),
                ("audit.log".to_string(), ops.to_string()),
            ],
            30,
        );
        let pack = ContextPack {
            summary: "502".into(),
            question: "502".into(),
            findings: vec![],
            log_lines: vec![],
            citations: vec![],
            log_total: 3,
            log_errors: 1,
            kb_ms: Some(0),
            kb_rebuilt: Some(0),
            logpack: Some(lp),
            evidence: Evidence::default(),
            history: Vec::new(),
            skill_routing: None,
            tools: vec!["read".into()],
        };
        let p = render(&pack, &skill(), "v2");
        assert!(p.contains("## 告警（全量，作为时间锚点）"), "缺告警段");
        assert!(p.contains("## 崩溃 / 堆栈"), "缺崩溃段");
        assert!(p.contains("## 变更 / 运维"), "缺变更段");
    }

    #[test]
    fn ranking_respects_the_cap() {
        let mut log = String::new();
        for i in 0..200 {
            log.push_str(&format!("ERROR line {i}\n"));
        }
        let picked = rank_lines(&skill(), &log, "x", 20, &[]);
        assert!(picked.len() <= 40, "上下文扩展后不得超过 2k: {}", picked.len());
    }

    #[test]
    fn v2_prompt_contains_every_required_section() {
        let pack = ContextPack {
            summary: "接口 502".into(),
            question: "接口 502".into(),
            findings: vec![],
            log_lines: vec![LogLine { line: 12, text: "ERROR boom".into() }],
            citations: vec![],
            log_total: 100,
            log_errors: 3,
            kb_ms: Some(5),
            kb_rebuilt: Some(0),
            logpack: None,
            evidence: Evidence::default(),
            history: Vec::new(),
            skill_routing: None,
            tools: vec!["read".into()],
        };
        let p = render(&pack, &skill(), "v2");
        for marker in ["## 现象", "## 已知特征", "## 关键日志", "## 参考资料", "## 可用工具", "## 约束", "## 要求"] {
            assert!(p.contains(marker), "prompt 缺 {marker}");
        }
        assert!(p.contains("12: ERROR boom"), "必须带行号");
        assert!(
            p.contains("工具调用不保证被拦截"),
            "约束必须是事实，不能承诺拦截"
        );
    }

    #[test]
    fn v1_still_renders_for_rollback() {
        let pack = ContextPack::default();
        let p = render(&pack, &skill(), "v1");
        assert!(p.contains("## 诊断技能"));
        assert!(!p.contains("## 可用工具"));
    }
}

#[cfg(test)]
mod evidence_tests {
    use super::*;
    use crate::engine::logpack::{Format, LogPack};

    fn lp(formats: usize) -> Option<LogPack> {
        Some(LogPack {
            formats: (0..formats)
                .map(|i| (format!("f{i}.log"), Format::Debug))
                .collect(),
            ..Default::default()
        })
    }

    fn line(text: &str) -> LogLine {
        LogLine {
            line: 1,
            text: text.into(),
        }
    }

    #[test]
    fn all_sources_recognised_and_error_selected_is_full_coverage() {
        let e = evidence_of(2, &lp(2), 3, &[line("ERROR boom")]);
        assert_eq!(e.coverage, 1.0);
        assert_eq!(e.attachments_in_prompt, 2);
        assert!(e.error_line_selected);
    }

    #[test]
    fn a_dropped_attachment_lowers_coverage() {
        let e = evidence_of(2, &lp(1), 3, &[line("ERROR boom")]);
        assert!((e.coverage - 2.0 / 3.0).abs() < 1e-6, "coverage={}", e.coverage);
    }

    #[test]
    fn missing_error_line_lowers_coverage() {
        let e = evidence_of(1, &lp(1), 3, &[line("INFO all good")]);
        assert!((e.coverage - 0.5).abs() < 1e-6, "coverage={}", e.coverage);
    }

    #[test]
    fn no_evidence_at_all_is_not_a_failure() {
        let e = evidence_of(0, &None, 0, &[]);
        assert_eq!(e.coverage, 1.0, "没有证据时不该判为漏证据");
    }

    #[test]
    fn logpack_off_treats_all_attachments_as_used() {
        let e = evidence_of(3, &None, 0, &[line("INFO x")]);
        assert_eq!(e.attachments_in_prompt, 3);
        assert_eq!(e.coverage, 1.0);
    }
}
