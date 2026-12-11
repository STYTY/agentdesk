//! Result write-back.
//!
//! A diagnosis that only lives in a local table is a toy: the person who asked
//! in chat never sees the answer. `ChatSink` is the mirror of `ChatSource` —
//! implement it once per transport and register it in `active_sinks`.

use std::path::PathBuf;
use std::process::Command;

use serde_json::json;

use super::model::{now_ms, Job, JobState, Requester};
use super::Engine;

pub struct Delivery {
    pub job_id: String,
    pub channel: String,
    pub requester: String,
    pub state: String,
    pub severity: String,
    pub verdict: String,
    /// channel | private | restricted
    pub visibility: String,
    /// Chat-ready text, already containing the @mention.
    pub text: String,
}

pub trait ChatSink: Send + Sync {
    fn name(&self) -> &'static str;
    fn deliver(&self, d: &Delivery) -> Result<(), String>;
}

/* ─────────────────────────── outbox sink ─────────────────────────── */

pub struct OutboxSink {
    pub dir: PathBuf,
}

impl ChatSink for OutboxSink {
    fn name(&self) -> &'static str {
        "outbox"
    }

    fn deliver(&self, d: &Delivery) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let payload = json!({
            "jobId": d.job_id,
            "channel": d.channel,
            "requester": d.requester,
            "state": d.state,
            "severity": d.severity,
            "verdict": d.verdict,
            "visibility": d.visibility,
            "text": d.text,
            "at": super::model::now_ms(),
        });
        let path = self.dir.join(format!("{}.json", d.job_id));
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&payload).unwrap_or_default(),
        )
        .map_err(|e| e.to_string())
    }
}

/* ────────────────────────── webhook sink ─────────────────────────── */

/// POSTs the delivery as JSON.
///
/// Uses `curl` rather than an HTTP crate: adding TLS support to the engine would
/// pull in a large dependency tree for one fire-and-forget call, and curl ships
/// with Windows 10+. If curl is missing the delivery is logged and skipped.
pub struct WebhookSink {
    pub url: String,
}

impl ChatSink for WebhookSink {
    fn name(&self) -> &'static str {
        "webhook"
    }

    fn deliver(&self, d: &Delivery) -> Result<(), String> {
        let body = json!({
            "text": d.text,
            "jobId": d.job_id,
            "channel": d.channel,
            "severity": d.severity,
            "state": d.state,
        })
        .to_string();

        let child = Command::new("curl")
            .args([
                "-sS",
                "-m",
                "10",
                "-X",
                "POST",
                "-H",
                "Content-Type: application/json",
                "-d",
                &body,
                &self.url,
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();

        match child {
            Ok(_) => Ok(()),
            Err(e) => Err(format!("curl unavailable: {e}")),
        }
    }
}

/* ─────────────────────────── orchestration ───────────────────────── */

fn compose(job: &Job) -> String {
    let mention = format!("@{}", job.requester.name);
    match job.state {
        JobState::Blocked => format!(
            "{mention} 这个问题我无法自动完成：{}（{}）。结论已存，需要人工接手。",
            job.verdict.clone().unwrap_or_else(|| "只读路径已用尽".into()),
            job.id
        ),
        JobState::Failed => format!(
            "{mention} 诊断失败（{}），已记录，可重跑。",
            job.id
        ),
        JobState::Canceled => format!("{mention} 诊断已取消（{}）。", job.id),
        _ => format!(
            "{mention} 诊断完成（{}）· {}｜根因：{}",
            job.id,
            job.severity.clone().unwrap_or_else(|| "unknown".into()),
            job.verdict.clone().unwrap_or_else(|| "见面板".into())
        ),
    }
}

/// Deliver a command reply. Replies are always private to the sender — they are
/// operator output, not channel content.
pub fn deliver_reply(engine: &Engine, channel: &str, requester: &Requester, text: &str) {
    let cfg = engine.config.read().unwrap().clone();
    let dir = engine.workspace.join(&cfg.chat_outbox);
    let _ = std::fs::create_dir_all(&dir);

    let payload = json!({
        "kind": "command_reply",
        "channel": channel,
        "requester": requester.name,
        "visibility": "private",
        "text": text,
        "at": now_ms(),
    });
    let path = dir.join(format!("reply-{}.json", now_ms()));
    if let Err(e) = std::fs::write(&path, serde_json::to_string_pretty(&payload).unwrap_or_default())
    {
        engine.log("warn", &format!("command reply write failed: {e}"));
    }

    if let Some(url) = cfg.webhook_url {
        let d = Delivery {
            job_id: "command".into(),
            channel: channel.to_string(),
            requester: requester.name.clone(),
            state: "reply".into(),
            severity: String::new(),
            verdict: text.to_string(),
            visibility: "private".into(),
            text: text.to_string(),
        };
        let _ = WebhookSink { url }.deliver(&d);
    }
}

/// Deliver a finished job to every configured sink.
pub fn deliver_all(engine: &Engine, job: &Job) {
    if job.state.is_active() {
        return; // not a terminal state
    }

    let cfg = engine.config.read().unwrap().clone();

    // redact first, then decorate with the visibility caveat
    let (body, was_redacted) = super::access::maybe_redact(&cfg, &compose(job));
    let body = format!("{}{}", body, super::access::visibility_note(&job.visibility));

    let delivery = Delivery {
        job_id: job.id.clone(),
        channel: job.channel.clone(),
        requester: job.requester.name.clone(),
        state: job.state.as_str().to_string(),
        severity: job.severity.clone().unwrap_or_default(),
        verdict: job.verdict.clone().unwrap_or_default(),
        visibility: job.visibility.clone(),
        text: body,
    };

    if was_redacted {
        engine.log(
            "warn",
            &format!("write-back for {} was redacted before delivery", job.id),
        );
    }

    let outbox = OutboxSink {
        dir: engine.workspace.join(&cfg.chat_outbox),
    };
    match outbox.deliver(&delivery) {
        Ok(()) => engine.log(
            "info",
            &format!("write-back → outbox {}", delivery.job_id),
        ),
        Err(e) => engine.log("warn", &format!("outbox delivery failed: {e}")),
    }

    if let Some(url) = cfg.webhook_url {
        let sink = WebhookSink { url };
        match sink.deliver(&delivery) {
            Ok(()) => engine.log("info", &format!("write-back → webhook {}", delivery.job_id)),
            Err(e) => engine.log("warn", &format!("webhook delivery failed: {e}")),
        }
    }
}
