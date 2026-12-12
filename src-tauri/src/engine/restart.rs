//! Self-restart with a receipt.
//!
//! Restarting from inside the process is only half the problem: something has to
//! start it again, and the person who asked must be told it worked. Three pieces:
//!
//! ```text
//!  /restart (admin)
//!      │
//!      ├─ write workspace/restart.json   ← survives the process
//!      ├─ reply "正在重启…"              ← delivered before exit
//!      └─ exit(EXIT_RESTART)
//!                 │
//!          --watchdog parent sees 42
//!                 │ waits for the port to free
//!                 └─ spawns a new child
//!                          │
//!                   new process boots
//!                          ├─ reads restart.json
//!                          ├─ replies "重启成功 · 耗时 Xs"
//!                          └─ deletes the marker
//! ```
//!
//! Why a marker file instead of passing state: the restart crosses a process
//! boundary that may include a crash. A file is the only thing that reliably
//! survives it.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::model::{now_ms, Requester, Ts};
use super::Engine;

/// Exit code the watchdog treats as "restart me" (not a crash).
pub const EXIT_RESTART: i32 = 42;
/// Exit code that means "stay down" — the watchdog stops instead of respawning.
pub const EXIT_STOP: i32 = 0;
/// Env var the watchdog sets on its child.
pub const SUPERVISED_ENV: &str = "AGENTDESK_SUPERVISED";
/// How long to let running jobs finish before forcing the exit (default; the
/// operator can raise or lower it with `config.shutdownDrainMs`).
pub const DRAIN_MS: u64 = 15_000;

fn drain_budget(engine: &Engine) -> u64 {
    engine.config().shutdown_drain_ms.min(300_000)
}

pub fn marker_path(workspace: &std::path::Path) -> PathBuf {
    workspace.join("restart.json")
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Intent {
    pub restart_id: String,
    pub channel: String,
    pub requester: Requester,
    pub reason: String,
    pub requested_at: Ts,
    /// Set by the new process once it has reported success, so a crash loop
    /// cannot keep re-announcing the same restart.
    #[serde(default)]
    pub reported: bool,
}

impl Intent {
    pub fn new(channel: &str, requester: &Requester, reason: &str) -> Self {
        Self {
            restart_id: format!("rst_{}", now_ms()),
            channel: channel.to_string(),
            requester: requester.clone(),
            reason: reason.to_string(),
            requested_at: now_ms(),
            reported: false,
        }
    }
}

pub fn is_supervised() -> bool {
    std::env::var(SUPERVISED_ENV)
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

pub fn write_intent(workspace: &std::path::Path, intent: &Intent) -> Result<(), String> {
    let path = marker_path(workspace);
    let body = serde_json::to_string_pretty(intent).map_err(|e| e.to_string())?;
    std::fs::write(&path, body).map_err(|e| format!("write {}: {e}", path.display()))
}

pub fn read_intent(workspace: &std::path::Path) -> Option<Intent> {
    let path = marker_path(workspace);
    let raw = std::fs::read_to_string(&path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn clear_intent(workspace: &std::path::Path) {
    let _ = std::fs::remove_file(marker_path(workspace));
}

/// Ask for a restart.
///
/// Returns `(reply, will_exit)`. The caller delivers the reply first, then exits
/// with `EXIT_RESTART` so the watchdog brings up a new process.
///
/// When the process is not supervised there is nothing to bring it back, so the
/// request is refused instead of turning into an outage.
pub fn request(
    engine: &Engine,
    channel: &str,
    requester: &Requester,
    reason: &str,
) -> (String, bool) {
    if !is_supervised() {
        return (
            format!(
                "无法重启：当前进程不是由守护模式启动的。\n\
                 请用 `AgentDesk.exe --watchdog` 启动，或手动重启。\n\
                 （原因：{reason}）"
            ),
            false,
        );
    }

    let intent = Intent::new(channel, requester, reason);
    match write_intent(&engine.workspace, &intent) {
        Ok(()) => {
            engine.log_ctx(
                super::logging::Level::Warn,
                "restart",
                "restart requested — exiting with code 42",
                None,
                None,
                serde_json::json!({
                    "restartId": intent.restart_id,
                    "channel": channel,
                    "requester": requester.id,
                    "reason": reason,
                }),
            );
            (
                format!(
                    "@{} 正在重启…（{}）\n守护进程会拉起新实例，完成后我会在这里回一条。",
                    requester.name, intent.restart_id
                ),
                true,
            )
        }
        Err(e) => {
            engine.log("error", &format!("restart intent write failed: {e}"));
            (format!("重启失败：无法写入重启标记（{e}）。"), false)
        }
    }
}

/// Stop cleanly: let running jobs finish, then exit.
///
/// Without this, `/restart` during a diagnosis throws away work that already
/// cost an agent turn. Jobs that do not finish inside the budget are asked to
/// cancel, and whatever is still running after a short grace period is dropped —
/// a restart that never completes is worse than one that loses a job.
pub fn graceful_exit(engine: &Engine, code: i32) {
    let budget = drain_budget(engine);
    if engine.active_count() > 0 {
        engine.log_ctx(
            super::logging::Level::Warn,
            "shutdown",
            format!(
                "waiting up to {}s for {} running job(s)",
                budget / 1000,
                engine.active_count()
            ),
            None,
            None,
            serde_json::json!({ "jobs": engine.active_ids(), "budgetMs": budget }),
        );

        let left = engine.drain(budget);
        if left > 0 {
            let ids = engine.active_ids();
            let n = engine.cancel_all();
            engine.log_ctx(
                super::logging::Level::Warn,
                "shutdown",
                format!("{n} job(s) did not finish in time — cancellation requested"),
                None,
                None,
                serde_json::json!({ "jobs": ids }),
            );
            std::thread::sleep(std::time::Duration::from_millis(1500));
        }
    }

    engine.log_ctx(
        super::logging::Level::Info,
        "shutdown",
        format!("exiting with code {code}"),
        None,
        None,
        serde_json::json!({ "code": code }),
    );
    std::process::exit(code);
}

/// `/shutdown` — stop for good. The watchdog sees exit 0 and stays down.
pub fn request_stop(engine: &Engine, requester: &Requester) -> (String, bool) {
    if !is_supervised() {
        return (
            format!(
                "@{} 无法停机：当前不是守护模式。直接关掉窗口/进程即可。",
                requester.name
            ),
            false,
        );
    }

    engine.log_ctx(
        super::logging::Level::Warn,
        "shutdown",
        "stop requested by operator",
        None,
        None,
        serde_json::json!({ "requester": requester.id, "channel": requester.name }),
    );

    (
        format!(
            "@{} 正在停机…\n会先等运行中的任务结束（最多 {}s）。守护进程不会再拉起。",
            requester.name,
            drain_budget(engine) / 1000
        ),
        true,
    )
}

/// After boot: if a restart was requested, tell the requester it worked.
///
/// Called from `http::serve` once the engine is up, so the message goes out as
/// soon as the new process can serve — which is exactly what "restarted" means
/// to the person waiting.
pub fn report_after_boot(engine: &Engine) {
    let Some(intent) = read_intent(&engine.workspace) else {
        return;
    };

    if intent.reported {
        // the previous restart already announced itself; do not repeat
        clear_intent(&engine.workspace);
        return;
    }

    let downtime = now_ms() - intent.requested_at;
    let version = env!("CARGO_PKG_VERSION");
    let text = format!(
        "@{} 重启完成 · {:.1}s · v{} · 原因：{}\n引擎已就绪，任务与日志已恢复。",
        intent.requester.name,
        downtime as f64 / 1000.0,
        version,
        intent.reason
    );

    super::sink::deliver_reply(engine, &intent.channel, &intent.requester, &text);

    engine.log_ctx(
        super::logging::Level::Info,
        "restart",
        "restart completed",
        None,
        None,
        serde_json::json!({
            "restartId": intent.restart_id,
            "downtimeMs": downtime,
            "channel": intent.channel,
            "version": version,
        }),
    );

    // mark as reported first; a crash right after this must not re-announce
    let mut done = intent.clone();
    done.reported = true;
    if write_intent(&engine.workspace, &done).is_ok() {
        clear_intent(&engine.workspace);
    }
}
