//! 诊断快照。
//!
//! 每次任务进入终态，把「输入 + 推导 + prompt + 计时 + 结果」写成一份 JSON。
//! 这份文件是评测、离线重放、人工标注三件事的**唯一共同输入**——没有它，
//! 任何"这次改动有没有变好"的判断都只能靠感觉。
//!
//! 契约见 `docs/archive/optimization.md` §4.5。改动字段要同步改 `eval/run.mjs`。
//!
//! 落盘位置：`<workspace>/snapshots/<jobId>.json`
//! （workspace 是运行时数据目录，不进仓库）

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::conversation::Conversation;
use super::logging;
use super::model::*;
use super::Engine;

pub const SCHEMA_VERSION: u32 = 1;

/// 任务进行中暂存的 prompt 信息，终态时取出写进快照。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capture {
    /// v1（当前）/ v2（证据包）/ knowledge（咨询路径）
    pub version: String,
    pub text: String,
    /// 实际送进 prompt 的日志行（带序号），用于判断"选行对不对"
    pub log_lines: Vec<Value>,
    /// 知识检索耗时（毫秒）
    #[serde(default)]
    pub kb_ms: Option<i64>,
    /// 感知层结论：日志类型与关联风险
    #[serde(default)]
    pub perception: Option<super::perception::Perception>,
    /// 证据覆盖率（附件/错误行是否都进了 prompt）
    #[serde(default)]
    pub evidence: Option<super::context::Evidence>,
    /// 本次检索重新解析的文件数（0 = 命中索引）
    #[serde(default)]
    pub kb_rebuilt: Option<usize>,
    /// 多日志流水线视图（格式/时间线/关联键/黑匣子 diff）
    #[serde(default)]
    pub logpack: Option<super::logpack::LogPack>,
  /// 本次证据包里检索到的知识引用（ACP 路径不会写进 job.citations）
  #[serde(default)]
  pub citations: Vec<Citation>,
  /// 本次检索到的历史案例（弱监督参考，可能为空）
  #[serde(default)]
  pub history: Vec<super::history::ScoredCase>,
  /// 技能路由结果：候选、分数、歧义标记
  #[serde(default)]
  pub skill_routing: Option<Value>,
  }

pub fn dir(engine: &Engine) -> std::path::PathBuf {
    engine.workspace.join("snapshots")
}

pub fn path_for(engine: &Engine, job_id: &str) -> std::path::PathBuf {
    dir(engine).join(format!("{job_id}.json"))
}

/// 写快照。任何失败都只记日志，不影响任务结果——评测辅助不能拖垮主流程。
pub fn write(engine: &Engine, job: &Job, conv: &Conversation) -> Option<std::path::PathBuf> {
    if !engine.config().snapshot_enabled {
        return None;
    }

    let capture = engine.take_capture(&job.id).unwrap_or_default();
    let events = engine.db.events(&job.id, 0);

    let type_of = |e: &Value| e.get("type").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let is_agent_tool = |e: &Value| type_of(e) == "tool_call" && e["source"] == "agent";
    let tool_calls = events.iter().filter(|e| is_agent_tool(e)).count();
    let first_tool = events.iter().position(|e| is_agent_tool(e));
    let first_result = events.iter().position(|e| type_of(e) == "result");
    // 有结论却没调用过工具 = 先验足够；先调工具后给结论 = 在试探
    let ttfc = match (first_tool, first_result) {
        (None, Some(_)) => true,
        (Some(_), Some(r)) => r < first_tool.unwrap(),
        (None, None) => false,
        (Some(_), None) => false,
    };

    let messages: Vec<Value> = conv
        .texts()
        .iter()
        .enumerate()
        .map(|(i, t)| json!({ "index": i, "text": t }))
        .collect();

    let attachments: Vec<Value> = conv
        .attachments()
        .iter()
        .map(|a| json!({ "name": a.name, "path": a.path, "bytes": a.size_bytes }))
        .collect();

    let cite_source: Vec<Citation> = if capture.citations.is_empty() {
        job.citations.clone()
    } else {
        capture.citations.clone()
    };
    let citations: Vec<Value> = cite_source
        .iter()
        .map(|c| json!({ "source": c.source, "path": c.path, "line": c.line, "score": c.score }))
        .collect();

    let snapshot = json!({
        "schemaVersion": SCHEMA_VERSION,
        "jobId": job.id,
        "report":job.report,
        "at": model_now(),
        "input": {
            "channel": job.channel,
            "question": job.question,
            "messageCount": conv.len(),
            "messages": messages,
            "attachments": attachments,
            "trigger": { "kind": job.trigger.kind, "ruleId": job.trigger.rule_id },
            "requester": { "id": job.requester.id, "name": job.requester.name },
        },
        "derived": {
            "skillId": job.skill_id,
            "kind": job.kind,
            "logLines": capture.log_lines,
            "citations": citations,
            "entities": Vec::<String>::new(),
            "policy": {
                "allow": job.policy.allow,
                "deny": job.policy.deny,
                "redirect": job.policy.redirect,
            },
            "toolCalls": tool_calls,
            "triage": job.triage,
            "incidentId": job.incident_id,
            "logpack": capture.logpack,
            "evidence": capture.evidence,
            "slot": job.slot,
            "maxConcurrentJobs": engine.config().max_concurrent_jobs,
            "debounceMaxWaitMs": engine.config().debounce_max_wait_ms,
            "perception": capture.perception,
            "history": capture.history,
            "skillRouting": capture.skill_routing,
        },
        "prompt": {
            "version": if capture.version.is_empty() { "none".to_string() } else { capture.version },
            "chars": capture.text.chars().count(),
            "text": capture.text,
        },
        "timing": {
            "ttfi": job.ttfi_ms,
            "ttd": job.duration_ms,
            "debounceMs": job.debounce_ms,
            "kbMs": capture.kb_ms,
            "kbRebuiltFiles": capture.kb_rebuilt,
            "toolCalls": tool_calls,
            "ttfc": ttfc,
        },
        "result": {
            "state": job.state.as_str(),
            "severity": job.severity,
            "verdict": job.verdict,
            "redacted": job.redacted,
            "visibility": job.visibility,
        },
        "feedback": Value::Null,
    });

    let dir = dir(engine);
    if std::fs::create_dir_all(&dir).is_err() {
        return None;
    }
    let path = path_for(engine, &job.id);
    let body = serde_json::to_string_pretty(&snapshot).ok()?;
    match std::fs::write(&path, body) {
        Ok(()) => {
            engine.log_ctx(
                logging::Level::Debug,
                "snapshot",
                "snapshot written",
                Some(&job.id),
                None,
                json!({ "path": path.to_string_lossy() }),
            );
            Some(path)
        }
        Err(e) => {
            engine.log("warn", &format!("snapshot write failed: {e}"));
            None
        }
    }
}

fn model_now() -> i64 {
    super::model::now_ms()
}
















