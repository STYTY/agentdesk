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

/* ───────────────────── CLI command sink ─────────────────────────── */

/// Posts into the chat tool by running a user-configured CLI.
///
/// The engine has no built-in knowledge of any particular chat CLI, so this is a
/// template:
///
/// ```text
/// mcli send --to {channel} --text "{text}"
/// ```
///
/// It is split into argv **without a shell**, so message text can never be
/// interpreted as another command — an injection here would let a chat message
/// run arbitrary programs.
pub struct CommandSink {
    argv: Vec<String>,
}

impl CommandSink {
    pub fn from_template(template: &str) -> Option<Self> {
        let argv = split_argv(template);
        if argv.is_empty() || argv[0].trim().is_empty() {
            return None;
        }
        Some(Self { argv })
    }

    /// Parsed argv before substitution — useful for diagnostics and tests.
    pub fn argv(&self) -> &[String] {
        &self.argv
    }

    /// What would actually be executed for this delivery.
    pub fn render(&self, d: &Delivery) -> Vec<String> {
        self.argv.iter().map(|a| fill(a, d)).collect()
    }
}

/// Quote-aware split: `a "b c" 'd'` → ["a", "b c", "d"].
fn split_argv(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;

    for c in s.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => quote = Some(c),
            None if c.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn fill(token: &str, d: &Delivery) -> String {
    token
        .replace("{channel}", &d.channel)
        .replace("{text}", &d.text)
        .replace("{requester}", &d.requester)
        .replace("{jobId}", &d.job_id)
        .replace("{state}", &d.state)
        .replace("{severity}", &d.severity)
        .replace("{visibility}", &d.visibility)
}

impl ChatSink for CommandSink {
    fn name(&self) -> &'static str {
        "command"
    }

    fn deliver(&self, d: &Delivery) -> Result<(), String> {
        use std::process::Stdio;

        let mut cmd = Command::new(&self.argv[0]);
        for arg in &self.argv[1..] {
            cmd.arg(fill(arg, d));
        }
        let status = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("spawn {}: {e}", self.argv[0]))?
            .wait()
            .map_err(|e| e.to_string())?;

        if status.success() {
            Ok(())
        } else {
            Err(format!("{} exited with {status}", self.argv[0]))
        }
    }
}

/// Try the configured CLI sink. Returns None when unconfigured.
fn cli_sink(cfg: &super::config::Config) -> Option<CommandSink> {
    cfg.reply_command
        .as_deref()
        .filter(|t| !t.trim().is_empty())
        .and_then(CommandSink::from_template)
}

/* ─────────────────────────── orchestration ───────────────────────── */

/// Only fixed, reviewed wording crosses the chat boundary. Never interpolate source text.
pub fn brief(job: &Job) -> String {
    let report = job.report.as_ref();
    let abnormal: Vec<_> = report
        .and_then(|r| r["evidence"].as_array())
        .into_iter()
        .flatten()
        .filter(|e| e["abnormal"] == true)
        .collect();
    let contains = |code: &str| {
        abnormal
            .iter()
            .any(|e| e["text"].as_str().is_some_and(|s| s.contains(code)))
    };
    let matched = report
        .and_then(|r| r["findings"].as_array())
        .is_some_and(|v| !v.is_empty());
    let partial = report
        .and_then(|r| r["unreadable"].as_array())
        .is_some_and(|v| !v.is_empty());
    let message = match job.state {
        JobState::Failed => "诊断未完成，请检查附件后重试。",
        JobState::Blocked => "自动诊断受限，需要人工核查。",
        JobState::Canceled => "诊断已取消。",
        JobState::Done if contains("ENOSPC") => "初步发现存储空间不足，请核对可用容量。",
        JobState::Done if contains("EACCES") => "初步发现文件访问受限，请核对访问权限。",
        JobState::Done if matched && job.skill_id.as_deref() == Some("db-connection-pool") => {
            "疑似数据库连接池资源紧张，请核查连接占用情况。"
        }
        JobState::Done if matched && job.skill_id.as_deref() == Some("gateway-5xx") => {
            "疑似网关或上游服务异常，请核查服务可用性。"
        }
        JobState::Done if !abnormal.is_empty() || matched => "已发现异常线索，具体原因待人工核实。",
        JobState::Done => "暂未确认原因，请补充故障时间和复现步骤。",
        _ => "诊断处理中。",
    };
    format!(
        "{} · {}{}",
        job.id,
        message,
        if partial {
            " 部分资料缺失，结论待复核。"
        } else {
            ""
        }
    )
}

/// Deliver a command reply. Replies are always private to the sender — they are
/// operator output, not channel content.
pub fn deliver_reply(engine: &Engine, channel: &str, requester: &Requester, text: &str) {
    let cfg = engine.config.read().unwrap().clone();
    let dir = engine.workspace.join(&cfg.chat_outbox);
    let _ = std::fs::create_dir_all(&dir);

    let payload = json!({
        "kind": "command_reply",
        "recipientId":requester.id,
        "channel": channel,
        "requester": requester.name,
        "visibility": "private",
        "text": text,
        "at": now_ms(),
    });
    let path = dir.join(format!("reply-{}.json", now_ms()));
    if let Err(e) = std::fs::write(
        &path,
        serde_json::to_string_pretty(&payload).unwrap_or_default(),
    ) {
        engine.log("warn", &format!("command reply write failed: {e}"));
    }

    // A generic webhook or CLI cannot guarantee direct-message routing.
    // The site adapter must deliver operator replies privately from the outbox.
}

/// Deliver a finished job to every configured sink.
pub fn deliver_all(engine: &Engine, job: &Job) {
    if job.state.is_active() {
        return; // not a terminal state
    }

    let cfg = engine.config.read().unwrap().clone();

    // redact first, then decorate with the visibility caveat
    let (body, was_redacted) = super::access::maybe_redact(&cfg, &brief(job));
    let body = format!(
        "{}{}",
        body,
        super::access::visibility_note(&job.visibility)
    );

    let delivery = Delivery {
        job_id: job.id.clone(),
        channel: job.channel.clone(),
        requester: job.requester.name.clone(),
        state: job.state.as_str().to_string(),
        severity: job.severity.clone().unwrap_or_default(),
        verdict: brief(job),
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
        Ok(()) => engine.log("info", &format!("write-back → outbox {}", delivery.job_id)),
        Err(e) => engine.log("warn", &format!("outbox delivery failed: {e}")),
    }

    if super::access::is_private(&job.visibility) {
        return;
    }
    if let Some(url) = cfg.webhook_url.clone() {
        let sink = WebhookSink { url };
        match sink.deliver(&delivery) {
            Ok(()) => engine.log("info", &format!("write-back → webhook {}", delivery.job_id)),
            Err(e) => engine.log("warn", &format!("webhook delivery failed: {e}")),
        }
    }

    if let Some(sink) = cli_sink(&cfg) {
        match sink.deliver(&delivery) {
            Ok(()) => engine.log("info", &format!("write-back → cli {}", delivery.job_id)),
            Err(e) => engine.log("warn", &format!("cli delivery failed: {e}")),
        }
    }
}
