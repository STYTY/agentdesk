//! Watchdog: keeps one child alive and restarts it on request.
//!
//! `AgentDesk.exe --watchdog` runs this loop; the child is the same binary
//! without the flag. One binary, no extra artifact to ship.
//!
//! ```text
//! watchdog ──spawn──▶ child (engine, or engine + window)
//!    ▲                    │
//!    └──── exit code 42 ───┤ restart requested  → restart immediately
//!    └──── other exit ─────┘ crash             → restart with backoff
//! ```
//!
//! Backoff is per-window: a process that crashes 5 times in a row gets slower
//! restarts, and after `MAX_FAST_RESTARTS` the watchdog stops trying so it does
//! not spin at 100% CPU while something is permanently broken.

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const MAX_FAST_RESTARTS: u32 = 5;
const RESTART_GRACE_MS: u64 = 900;
const STABLE_AFTER: Duration = Duration::from_secs(30);

/// Write a line to `<workspace>/logs/watchdog.log`. The watchdog cannot use the
/// engine logger: it exists precisely when the engine does not.
fn log(dir: &std::path::Path, msg: &str) {
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join("watchdog.log");
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        use std::io::Write;
        let _ = writeln!(f, "{at} {msg}");
    }
    eprintln!("[watchdog] {msg}");
}

fn workspace() -> PathBuf {
    crate::engine::http::workspace_dir()
}

/// Run the supervisor loop. Never returns unless told to stop.
pub fn run() {
    let ws = workspace();
    let logs = ws.join("logs");
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("agentdesk"));

    // forward everything except our own flag
    let args: Vec<String> = std::env::args()
        .skip(1)
        .filter(|a| a != "--watchdog")
        .collect();

    log(
        &logs,
        &format!(
            "watchdog start · child={} args={:?}",
            exe.display(),
            args
        ),
    );

    let mut fast_restarts = 0u32;
    let mut last_start = Instant::now();

    loop {
        let started = Instant::now();
        let spawn = Command::new(&exe)
            .args(&args)
            .env(crate::engine::restart::SUPERVISED_ENV, "1")
            .stdin(Stdio::null())
            .spawn();

        let mut child = match spawn {
            Ok(c) => c,
            Err(e) => {
                log(&logs, &format!("spawn failed: {e} — giving up"));
                std::process::exit(1);
            }
        };
        log(&logs, &format!("child pid={}", child.id()));

        let code = match child.wait() {
            Ok(status) => status.code(),
            Err(e) => {
                log(&logs, &format!("wait failed: {e}"));
                None
            }
        };

        let ran_for = started.elapsed();
        let is_restart = code == Some(crate::engine::restart::EXIT_RESTART);

        // a child that stayed up long enough to be "healthy" resets the counter
        if ran_for >= STABLE_AFTER {
            fast_restarts = 0;
        }

        match code {
            // clean stop: /shutdown or ctrl-c. Stay down.
            Some(0) => {
                log(&logs, "child exited cleanly (stop requested) — watchdog exiting");
                return;
            }
            Some(c) if is_restart => {
                fast_restarts = 0;
                log(
                    &logs,
                    &format!("restart requested (exit {c}) after {:.1}s", ran_for.as_secs_f64()),
                );
                // give the OS a moment to release the listening port and the
                // SQLite WAL handles before the new child binds them
                std::thread::sleep(Duration::from_millis(RESTART_GRACE_MS));
            }
            Some(c) => {
                fast_restarts += 1;
                log(
                    &logs,
                    &format!(
                        "child exited code {c} after {:.1}s (fast restart #{fast_restarts})",
                        ran_for.as_secs_f64()
                    ),
                );
                if fast_restarts > MAX_FAST_RESTARTS {
                    log(
                        &logs,
                        &format!(
                            "crash loop: {fast_restarts} restarts within {:.0}s — stopping",
                            last_start.elapsed().as_secs_f64()
                        ),
                    );
                    std::process::exit(1);
                }
                let backoff = Duration::from_millis(500 * 2u64.pow(fast_restarts.min(4)));
                std::thread::sleep(backoff);
            }
            None => {
                // killed by a signal / no exit code
                fast_restarts += 1;
                log(&logs, "child terminated without exit code");
                std::thread::sleep(Duration::from_millis(500));
            }
        }

        last_start = Instant::now();
    }
}
