//! 感知层：识别「这是什么日志」与「这些输入是不是同一件事」。
//!
//! 两个真实风险：
//! 1. **类型错** —— 把告警日志当故障日志分析，结论会停在现象层
//! 2. **关联错** —— 用户贴了另一个服务的日志，或把两件事的消息合并成了一个任务
//!
//! 这里只做**可解释的启发式判断**，并把结论写进快照。判断错了也能复盘——
//! 这比"静默地按错误前提分析"好得多。

use serde::{Deserialize, Serialize};

use super::conversation::Conversation;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LogKind {
    /// 告警：时间锚点
    Alert,
    /// 故障：栈/panic/退出码
    Fault,
    /// 操作：谁改了什么（最常被当成无关文件）
    Ops,
    /// 黑匣子：环形缓冲的最近状态
    Blackbox,
    /// debug：调用链与细节
    Debug,
    Filesystem,
    Runtime,
    Unknown,
}

impl LogKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Alert => "alert",
            Self::Fault => "fault",
            Self::Ops => "ops",
            Self::Blackbox => "blackbox",
            Self::Debug => "debug",
            Self::Filesystem=>"filesystem",
            Self::Runtime=>"runtime",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentFacts {
    pub name: String,
    pub kind: String,
    pub lines: usize,
    pub errors: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Perception {
    pub attachments: Vec<AttachmentFacts>,
    /// 问题关键词在日志中出现的比例（0~1）。0 表示可能贴错了日志。
    pub entity_overlap: f32,
    /// 内容高度重复的附件对数
    pub duplicate_pairs: usize,
    /// 合并消息的时间跨度（毫秒）
    pub span_ms: i64,
    /// 需要人注意的风险，空数组表示"看起来是一件事"
    pub risks: Vec<String>,
}

/// 按文件名 → 内容特征 → 兜底 debug 的顺序识别类型。
pub fn classify(name: &str, content: &str) -> LogKind {
    let lower_name = name.rsplit('/').next().unwrap_or(name).to_ascii_lowercase();
    if lower_name.starts_with("fs.")||lower_name.contains("filesystem"){return LogKind::Filesystem}
    if lower_name.contains("runtime"){return LogKind::Runtime}
    if lower_name.contains("alert") || lower_name.contains("alarm") {
        return LogKind::Alert;
    }
    if lower_name.contains("fault")
        || lower_name.contains("crash")
        || lower_name.contains("stderr")
        || lower_name.ends_with(".err")
    {
        return LogKind::Fault;
    }
    if lower_name.contains("audit") || lower_name.contains("ops") || lower_name.contains("change")
        || lower_name.contains("deploy")
    {
        return LogKind::Ops;
    }
    if lower_name.contains("blackbox") || lower_name.contains("ring") || lower_name.contains("snapshot") {
        return LogKind::Blackbox;
    }

    let head: String = content.chars().take(4096).collect::<String>().to_ascii_lowercase();
    if head.contains("panic") || head.contains("backtrace") || head.contains("segfault") {
        return LogKind::Fault;
    }
    if head.contains("\"alerts\"") || head.contains("\"annotations\"") || head.contains("\"labels\"") {
        return LogKind::Alert;
    }
    if head.contains("user=") || head.contains("actor=") || head.contains("action=") {
        return LogKind::Ops;
    }
    if lower_name.contains("debug") || head.contains("[debug]") || head.contains(" trace=") {
        return LogKind::Debug;
    }
    // JSON-lines 应用日志：{"level":"error","msg":...}。它没有空白分隔的级别词，
    // 不在这里拦下就会一路掉到 unknown，触发"无法识别类型"的假风险。
    if head.trim_start().starts_with('{')
        && (head.contains("\"level\"")
            || head.contains("\"severity\"")
            || head.contains("\"msg\""))
    {
        return LogKind::Debug;
    }
    // 兜底：带时间戳/级别词的就是普通应用日志。归到 Debug 而不是 Unknown——
    // 把一份正常的应用日志判成"无法识别"会产生假风险，削弱告警的可信度。
    let looks_like_log = ["error", "warn", "info", "debug"]
        .iter()
        .any(|lv| head.split_whitespace().any(|w| w.eq_ignore_ascii_case(lv)));
    let has_timestamp = head.contains("t0") || head.contains(":0") || head.contains('z')
        || head.chars().filter(|c| *c == '-').count() >= 4;
    if looks_like_log || has_timestamp {
        return LogKind::Debug;
    }
    LogKind::Unknown
}

fn tokens(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-' && c != '.')
        .filter(|t| t.chars().count() >= 2)
        .map(|t| t.to_ascii_lowercase())
        .filter(|t| !matches!(t.as_str(), "the" | "and" | "for" | "with" | "this" | "that"))
        .collect()
}

fn first_lines(content: &str, n: usize) -> String {
    content
        .lines()
        .filter(|l| !l.trim().is_empty())
        .take(n)
        .collect::<Vec<_>>()
        .join("\n")
        .to_ascii_lowercase()
}

/// 组装感知结果。`files` 是 `(附件名, 内容)`；`log_text` 是合并后的全文。
pub fn analyze(conv: &Conversation, files: &[(String, String)], log_text: &str) -> Perception {
    let mut out = Perception::default();

    for (name, content) in files {
        out.attachments.push(AttachmentFacts {
            name: name.clone(),
            kind: classify(name, content).as_str().to_string(),
            lines: content.lines().count(),
            errors: content
                .lines()
                .filter(|l| {
                    let l = l.to_ascii_lowercase();
                    l.contains("error") || l.contains("fatal") || l.contains("panic")
                })
                .count(),
        });
    }

    /* ① 问题关键词是否出现在日志里 —— 最直接的"贴错日志"信号 */
    let question = conv.text();
    let qt = tokens(&question);
    if !qt.is_empty() && !log_text.is_empty() {
        let lower = log_text.to_ascii_lowercase();
        let hit = qt.iter().filter(|t| lower.contains(t.as_str())).count();
        out.entity_overlap = hit as f32 / qt.len() as f32;
        if out.entity_overlap == 0.0 {
            out.risks.push(
                "问题里的关键词在日志中一次都没出现，可能贴错了日志或日志时间范围不对".into(),
            );
        }
    }

    /* ② 附件内容是否重复 */
    for i in 0..files.len() {
        for j in (i + 1)..files.len() {
            let a = first_lines(&files[i].1, 10);
            let b = first_lines(&files[j].1, 10);
            if !a.is_empty() && a == b {
                out.duplicate_pairs += 1;
                out.risks.push(format!(
                    "附件 {} 与 {} 内容高度重复，只需分析一份",
                    files[i].0, files[j].0
                ));
            }
        }
    }

    /* ③ 类型全部无法识别 */
    if !out.attachments.is_empty()
        && out.attachments.iter().all(|a| a.kind == "unknown")
    {
        out.risks.push(
            "无法识别任何附件的日志类型（操作/告警/故障/黑匣子/debug），结论可信度会下降".into(),
        );
    }

    /* ④ 合并的消息是否跨得太久 */
    if conv.messages.len() > 1 {
        let first = conv.messages.first().map(|m| m.at).unwrap_or(0);
        let last = conv.messages.last().map(|m| m.at).unwrap_or(0);
        out.span_ms = last - first;
        if out.span_ms > 10 * 60 * 1000 {
            out.risks.push(format!(
                "合并的 {} 条消息跨了 {} 分钟，可能不是同一件事，建议拆开诊断",
                conv.messages.len(),
                out.span_ms / 60_000
            ));
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_by_name_then_content() {
        assert_eq!(classify("alerts.json", "{}"), LogKind::Alert);
        assert_eq!(classify("crash.log", "x"), LogKind::Fault);
        assert_eq!(classify("audit.log", "x"), LogKind::Ops);
        assert_eq!(classify("blackbox.log", "x"), LogKind::Blackbox);
        // 文件名无信息时看内容
        assert_eq!(classify("a.log", "thread 'main' panicked"), LogKind::Fault);
        assert_eq!(classify("a.log", "user=alice action=deploy"), LogKind::Ops);
        assert_eq!(classify("a.log", "hello"), LogKind::Unknown);
    }

    #[test]
    fn flags_zero_entity_overlap_as_a_risk() {
        let files = vec![(
            "order-api.log".to_string(),
            "ERROR billing-service timeout".to_string(),
        )];
        let conv = Conversation {
            key: "k".into(),
            channel: "#ops".into(),
            author: Default::default(),
            messages: vec![],
            opened_at: 0,
            last_at: 0,
        };
        let p = analyze(&conv, &files, "ERROR billing-service timeout");
        // 空问题没有关键词 → 不应报"贴错日志"
        assert!(
            !p.risks.iter().any(|r| r.contains("一次都没出现")),
            "空问题不该报贴错日志: {:?}",
            p.risks
        );
        // 带级别词的普通应用日志应归为 debug，而不是"无法识别"
        assert_eq!(p.attachments[0].kind, "debug");
        assert!(!p.risks.iter().any(|r| r.contains("无法识别")));
    }

    #[test]
    fn truly_unrecognisable_content_is_flagged() {
        let files = vec![("mystery.dat".to_string(), "hello world".to_string())];
        let conv = Conversation {
            key: "k".into(),
            channel: "#ops".into(),
            author: Default::default(),
            messages: vec![],
            opened_at: 0,
            last_at: 0,
        };
        let p = analyze(&conv, &files, "x");
        assert_eq!(p.attachments[0].kind, "unknown");
        assert!(p.risks.iter().any(|r| r.contains("无法识别")));
    }

    #[test]
    fn json_lines_are_a_generic_application_log_not_unknown() {
        let kind = classify("app.jsonl", "{\"level\":\"error\",\"msg\":\"boom\"}\n");
        assert_eq!(kind, LogKind::Debug, "JSON-lines 应用日志不能被判成 unknown");
    }

    #[test]
    fn flags_mismatch_between_question_and_log() {
        let files = vec![("order-api.log".to_string(), "INFO all good\nINFO still good".to_string())];
        let mut conv = Conversation {
            key: "k".into(),
            channel: "#ops".into(),
            author: Default::default(),
            messages: vec![],
            opened_at: 0,
            last_at: 0,
        };
        conv.messages.push(crate::engine::model::ChatMessage {
            id: "m1".into(),
            channel: "#ops".into(),
            author: Default::default(),
            text: "order-db 连接池打满，billing 报错".into(),
            mentions: true,
            attachments: vec![],
            at: 0,
        });
        let p = analyze(&conv, &files, "INFO all good\nINFO still good");
        assert!(
            p.risks.iter().any(|r| r.contains("一次都没出现")),
            "问题词全不在日志里，必须告警: {:?}, overlap={}",
            p.risks,
            p.entity_overlap
        );
    }

    #[test]
    fn detects_duplicate_attachments() {
        let a = (1..=12).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let files = vec![("a.log".to_string(), a.clone()), ("b.log".to_string(), a)];
        let conv = Conversation {
            key: "k".into(),
            channel: "#ops".into(),
            author: Default::default(),
            messages: vec![],
            opened_at: 0,
            last_at: 0,
        };
        let p = analyze(&conv, &files, "x");
        assert_eq!(p.duplicate_pairs, 1);
        assert!(!p.risks.is_empty());
    }
}

