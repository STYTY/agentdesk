//! Domain types shared by the engine and the HTTP layer.
//!
//! Wire format is camelCase JSON to match the React client exactly. Job events
//! are stored as raw `serde_json::Value` objects rather than an enum: the event
//! stream is append-only and schema-loose by nature (new event kinds must not
//! require a migration), and it lets us persist and replay them verbatim.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub type Ts = i64; // unix millis

/* ───────────────────────────── job state ───────────────────────────── */

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum JobState {
    Received,
    Matched,
    Queued,
    /// 候选：triage 判为"可能是问题"，等人工确认后再开工
    Candidate,
    Running,
    Done,
    Failed,
    Blocked,
    Canceled,
}

impl JobState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Received => "received",
            Self::Matched => "matched",
            Self::Queued => "queued",
            Self::Candidate => "candidate",
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Blocked => "blocked",
            Self::Canceled => "canceled",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "received" => Self::Received,
            "matched" => Self::Matched,
            "queued" => Self::Queued,
            "candidate" => Self::Candidate,
            "running" => Self::Running,
            "done" => Self::Done,
            "failed" => Self::Failed,
            "blocked" => Self::Blocked,
            "canceled" => Self::Canceled,
            other => {
                let _ = other;
                Self::Queued
            }
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Done | Self::Failed | Self::Blocked | Self::Canceled)
    }

    pub fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Queued)
    }
}

/* ─────────────────────────────── job ───────────────────────────────── */

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Requester {
    pub id: String,
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Trigger {
    pub kind: String,
    pub label: String,
    pub rule_id: String,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default)]
pub struct PolicyCounts {
    pub allow: u32,
    pub deny: u32,
    pub redirect: u32,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default)]
pub struct TokenUsage {
    #[serde(rename = "in")]
    pub input: u32,
    pub out: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub channel: String,
    pub requester: Requester,
    pub trigger: Trigger,
    pub question: String,
    pub state: JobState,
    pub created_at: Ts,
    pub started_at: Option<Ts>,
    pub finished_at: Option<Ts>,
    pub duration_ms: Option<i64>,
    pub agent: String,
    pub acp_session_id: String,
    pub slot: u32,
    pub tokens: TokenUsage,
    pub cost_usd: f64,
    pub policy: PolicyCounts,
    pub verdict: Option<String>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub report:Option<Value>,
    #[serde(default,skip_serializing_if="Vec::is_empty")]
    pub input_files:Vec<Attachment>,
    pub severity: Option<String>,
    /// 0..1 progress of the turn, so the list can show a live bar.
    pub progress: f64,
    /// Which skill produced the verdict, if any.
    pub skill_id: Option<String>,
    /// "log" = parsed an attachment; "knowledge" = answered from code/docs.
    #[serde(default)]
    pub kind: String,
    /// channel | private | restricted — who may see the answer.
    #[serde(default = "default_visibility")]
    pub visibility: String,
    /// How many inbound messages were merged into this job.
    #[serde(default)]
    pub message_count: u32,
    /// Whether the stored verdict had sensitive fragments masked.
    #[serde(default)]
    pub redacted: bool,
    /// 归并到哪次 incident（`incidentMerge=on` 时才有值）
    #[serde(default)]
    pub incident_id: Option<String>,
    /// triage 结论：分数/档位/理由/实体（进快照、界面、阈值调参）
    #[serde(default)]
    pub triage: Option<super::triage::Triage>,
    /// 首个结论的时间（开工 → 初步结论），毫秒；`L2.ttfi` 的来源
    #[serde(default)]
    pub ttfi_ms: Option<u64>,
    /// 结论是否还只是初步（快路径先给了一份，agent 还在跑）
    #[serde(default)]
    pub provisional: bool,
    /// 从第一条消息到开工的等待（毫秒）：验证自适应去抖是否真的生效
    #[serde(default)]
    pub debounce_ms: Option<u64>,
    /// 人工标注：true_positive / false_positive（候选 promote/dismiss 时写入）
    #[serde(default)]
    pub feedback: Option<String>,
    /// 感知层结论：日志类型与关联风险（前端「输入关联」用）
    #[serde(default)]
    pub perception: Option<super::perception::Perception>,
    /// Sources the answer was derived from (knowledge path).
    #[serde(default)]
    pub citations: Vec<Citation>,
}

fn default_visibility() -> String {
    "channel".into()
}

/// A pointer into the configured knowledge base.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Citation {
    /// repo / docs name
    pub source: String,
    pub path: String,
    pub line: u32,
    pub snippet: String,
    pub score: u32,
}

impl Job {
    pub fn empty(id: &str) -> Self {
        Self {
            id: id.to_string(),
            channel: String::new(),
            requester: Requester::default(),
            trigger: Trigger::default(),
            question: String::new(),
            state: JobState::Queued,
            created_at: now_ms(),
            started_at: None,
            finished_at: None,
            duration_ms: None,
            agent: String::new(),
            acp_session_id: String::new(),
            slot: 0,
            tokens: TokenUsage::default(),
            cost_usd: 0.0,
            policy: PolicyCounts::default(),
            verdict: None,
            report:None,
            input_files:vec![],
            severity: None,
            progress: 0.0,
            skill_id: None,
            kind: "log".into(),
            visibility: "channel".into(),
            message_count: 1,
            redacted: false,
            citations: vec![],
            triage: None,
            incident_id: None,
            debounce_ms: None,
            ttfi_ms: None,
            provisional: false,
            feedback: None,
            perception: None,
        }
    }
}

/* ──────────────────────────── chat message ─────────────────────────── */

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatAuthor {
    pub id: String,
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub mime: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub channel: String,
    pub author: ChatAuthor,
    pub text: String,
    /// Derived from the text. Defaulted so an external chat tool can post a
    /// message without having to know about this field.
    #[serde(default)]
    pub mentions: bool,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    pub at: Ts,
}

/* ───────────────────────────── policy ──────────────────────────────── */

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Allow,
    Deny,
    DenyRedirect,
}

impl Verdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::Deny => "deny",
            Self::DenyRedirect => "deny_redirect",
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRule {
    pub id: String,
    pub label: String,
    pub enabled: bool,
    pub order: i64,
    /// tool_name | cmd_allowlist | cmd_regex | always
    pub kind: String,
    pub values: Vec<String>,
    pub verdict: Verdict,
    pub risk: String,
    pub note: String,
    pub hits: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PolicyDecision {
    pub id: String,
    pub job_id: String,
    pub at: Ts,
    pub tool_name: String,
    pub arg: String,
    pub verdict: Verdict,
    pub rule_id: String,
    pub rule_label: String,
    pub risk: String,
    pub reason: String,
    pub decided_us: u64,
    /// recovered | blocked | pending
    pub outcome: String,
    pub flagged: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TriggerRule {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub enabled: bool,
    pub hits7d: u32,
    pub detail: String,
    pub keywords: Vec<String>,
    pub negative: Vec<String>,
    pub channels: Vec<String>,
    pub weight: i32,
    pub cooldown_sec: u32,
}

/* ────────────────────────────── skills ─────────────────────────────── */

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SkillStep {
    pub id: String,
    pub title: String,
    /// Regex applied line-by-line to the source file.
    pub pattern: String,
    pub severity: String,
    pub message: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub matches: Vec<String>,
    pub steps: Vec<SkillStep>,
    /// Guidance handed to a real ACP agent when one is driving the turn.
    pub prompt: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub step_id: String,
    pub title: String,
    pub severity: String,
    pub message: String,
    pub hits: u32,
    pub samples: Vec<String>,
}

/* ───────────────────────── parsed file descriptor ──────────────────── */

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct FileFacts {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub lines: u32,
    pub error_lines: u32,
    pub warn_lines: u32,
    pub first_ts: Option<String>,
    pub last_ts: Option<String>,
    pub top_signatures: Vec<(String, u32)>,
}

/* ────────────────────────── event construction ─────────────────────── */

pub fn now_ms() -> Ts {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Stamp a payload with `seq` + `at`. The payload must be a JSON object.
pub fn event(seq: i64, at: Ts, mut payload: Value) -> Value {
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("seq".into(), json!(seq));
        obj.insert("at".into(), json!(at));
    }
    payload
}

pub fn ev_state(state: JobState) -> Value {
    json!({ "type": "state", "state": state })
}

pub fn ev_trigger(msg: &ChatMessage) -> Value {
    json!({ "type": "trigger", "message": msg })
}

pub fn ev_context(items: Value) -> Value {
    json!({ "type": "context", "items": items })
}

pub fn ev_text(text: impl Into<String>) -> Value {
    json!({ "type": "assistant_text", "text": text.into() })
}

pub fn ev_thought(text: impl Into<String>) -> Value {
    json!({ "type": "agent_thought", "text": text.into() })
}

pub fn ev_file(facts: &FileFacts) -> Value {
    json!({
        "type": "file",
        "file": facts,
    })
}

pub fn ev_tool_call(call_id: &str, name: &str, class: &str, arg: &str) -> Value {
    ev_tool_call_src(call_id, name, class, arg, "engine")
}

/// `source` 区分「agent 通过 ACP 调用的工具」与「引擎自己的处理步骤」。
/// 评测里 `L2.tool_calls` 只统计前者——后者恒为 1（读日志），会把指标带偏。
pub fn ev_tool_call_src(call_id: &str, name: &str, class: &str, arg: &str, source: &str) -> Value {
    json!({
        "type": "tool_call", "callId": call_id, "name": name,
        "toolClass": class, "arg": arg, "source": source
    })
}

pub fn ev_tool_result(call_id: &str, exit: i32, duration_ms: u64, output: &str) -> Value {
    json!({
        "type": "tool_result", "callId": call_id, "exitCode": exit,
        "durationMs": duration_ms, "output": output
    })
}

pub fn ev_skill(skill: &Skill, findings: &[Finding], reason: &str) -> Value {
    json!({
        "type": "skill",
        "skillId": skill.id,
        "name": skill.name,
        "description": skill.description,
        "reason": reason,
        "findings": findings,
        "steps": skill.steps.len(),
    })
}

/// Knowledge path: the answer came from code/docs rather than a log.
pub fn ev_knowledge(citations: &[Citation], reason: impl Into<String>) -> Value {
    json!({
        "type": "knowledge",
        "reason": reason.into(),
        "count": citations.len(),
        "citations": citations,
    })
}

/// Which inbound messages were merged into this job.
pub fn ev_conversation(texts: &[String], window_ms: u64) -> Value {
    json!({
        "type": "conversation",
        "count": texts.len(),
        "windowMs": window_ms,
        "messages": texts,
    })
}

pub fn ev_notice(level: &str, text: impl Into<String>) -> Value {
    json!({ "type": "notice", "level": level, "text": text.into() })
}

pub fn ev_result(
    severity: &str,
    title: &str,
    root_cause: &str,
    actions: Value,
    attachments: Vec<String>,
    policy_note: &str,
) -> Value {
    json!({
        "type": "result",
        "severity": severity,
        "title": title,
        "rootCause": root_cause,
        "actions": actions,
        "attachments": attachments,
        "policyNote": policy_note,
    })
}

/// 快路径的初步结论：agent 还在跑，先把确定性规则的结论给出来。
pub fn ev_result_provisional(severity: &str, root_cause: &str, actions: &[Value]) -> Value {
    json!({
        "type": "result",
        "provisional": true,
        "severity": severity,
        "title": "初步结论（确定性规则；agent 仍在分析）",
        "rootCause": root_cause,
        "actions": actions,
        "attachments": Vec::<String>::new(),
        "policyNote": "快路径：确定性证据已足够，先给结论；最终结论可能补充",
    })
}

pub fn action(level: &str, text: &str, owner: &str) -> Value {
    json!({ "level": level, "text": text, "owner": owner })
}






