//! Structured, persisted logging.
//!
//! Three problems this solves:
//!
//! 1. **"日志在哪？"** — everything used to live only in one SQLite table, which
//!    is useless when the DB is what broke, or when the process died before a
//!    write landed. Now every record is appended to a JSONL file first.
//! 2. **"这条日志是哪个任务的？"** — records carry `jobId` / `sessionId` /
//!    `target`, so you can grep one incident end to end.
//! 3. **"日志把盘写满了"** — files rotate by size and old ones are dropped.
//!
//! Files live in `<workspace>/logs/` next to the attached logs:
//!
//! ```text
//! agentdesk.jsonl         current
//! agentdesk.1.jsonl       previous rotation
//! agentdesk.2.jsonl       older
//! ```
//!
//! JSONL because it is `grep`-able, `jq`-able, and append-only-safe: a crashed
//! write can only lose the tail line, never the file.

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/* ───────────────────────────── levels ────────────────────────────── */

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

impl Level {
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "debug" | "trace" => Self::Debug,
            "warn" | "warning" => Self::Warn,
            "error" | "fatal" => Self::Error,
            _ => Self::Info,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }

    fn to_u8(self) -> u8 {
        match self {
            Self::Debug => 0,
            Self::Info => 1,
            Self::Warn => 2,
            Self::Error => 3,
        }
    }

    fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Debug,
            2 => Self::Warn,
            3 => Self::Error,
            _ => Self::Info,
        }
    }
}

/* ───────────────────────────── record ────────────────────────────── */

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub at: i64,
    pub level: Level,
    /// subsystem: engine / http / acp / migrate / chat / policy
    pub target: String,
    pub msg: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// arbitrary structured detail (counts, paths, timings)
    #[serde(skip_serializing_if = "Value::is_null", default)]
    pub fields: Value,
}

/// Strip ANSI colour escapes. Agents write coloured terminals at us, and those
/// raw bytes make a log file unreadable and un-greppable.
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(&n) = chars.peek() {
                    chars.next();
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
                continue;
            }
            continue;
        }
        out.push(c);
    }
    out
}

impl Record {
    pub fn new(level: Level, target: &str, msg: impl Into<String>) -> Self {
        Self {
            at: super::model::now_ms(),
            level,
            target: target.to_string(),
            msg: msg.into(),
            job_id: None,
            session_id: None,
            fields: Value::Null,
        }
    }

    pub fn job(mut self, id: impl Into<String>) -> Self {
        self.job_id = Some(id.into());
        self
    }

    pub fn session(mut self, id: impl Into<String>) -> Self {
        self.session_id = Some(id.into());
        self
    }

    pub fn fields(mut self, v: Value) -> Self {
        self.fields = v;
        self
    }

    /// Mask credentials before they hit disk.
    ///
    /// Uses `redact_secrets`, not the full `redact`: filesystem paths are the
    /// single most useful thing in an ACP failure log, so they stay. Tokens and
    /// emails never belong in a log file.
    pub fn redacted(mut self) -> Self {
        let clean = strip_ansi(&self.msg);
        let (safe, _) = super::access::redact_secrets(&clean);
        self.msg = safe;
        self
    }
}

/* ───────────────────────────── logger ────────────────────────────── */

struct Sink {
    file: File,
    size: u64,
}

pub struct Logger {
    dir: PathBuf,
    level: AtomicU8,
    max_bytes: u64,
    keep: usize,
    sink: Mutex<Option<Sink>>,
}

const CURRENT: &str = "agentdesk.jsonl";

impl Logger {
    pub fn new(dir: PathBuf, level: Level, max_mb: u64, keep: usize) -> Arc<Self> {
        let _ = std::fs::create_dir_all(&dir);
        let logger = Arc::new(Self {
            dir,
            level: AtomicU8::new(level.to_u8()),
            max_bytes: max_mb.max(1) * 1024 * 1024,
            keep: keep.clamp(1, 50),
            sink: Mutex::new(None),
        });
        // open eagerly so the file exists from the first second
        let _ = logger.open();
        logger
    }

    pub fn level(&self) -> Level {
        Level::from_u8(self.level.load(Ordering::Relaxed))
    }

    pub fn set_level(&self, level: Level) {
        self.level.store(level.to_u8(), Ordering::Relaxed);
    }

    pub fn enabled(&self, level: Level) -> bool {
        level.to_u8() >= self.level.load(Ordering::Relaxed)
    }

    fn path(&self) -> PathBuf {
        self.dir.join(CURRENT)
    }

    fn open(&self) -> std::io::Result<()> {
        let path = self.path();
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let size = file.metadata()?.len();
        *self.sink.lock().unwrap() = Some(Sink { file, size });
        Ok(())
    }

    fn rotate_locked(&self) -> std::io::Result<()> {
        // agentdesk.jsonl → agentdesk.1.jsonl → agentdesk.2.jsonl …
        for i in (1..self.keep).rev() {
            let from = self.dir.join(format!("agentdesk.{i}.jsonl"));
            let to = self.dir.join(format!("agentdesk.{}.jsonl", i + 1));
            if from.is_file() {
                let _ = std::fs::rename(&from, &to);
            }
        }
        let current = self.path();
        if current.is_file() {
            let _ = std::fs::rename(&current, self.dir.join("agentdesk.1.jsonl"));
        }
        // drop anything past the retention window
        let mut idx = self.keep + 1;
        loop {
            let stale = self.dir.join(format!("agentdesk.{idx}.jsonl"));
            if stale.is_file() {
                let _ = std::fs::remove_file(&stale);
                idx += 1;
            } else {
                break;
            }
        }
        Ok(())
    }

    /// Append one record. Never panics, never propagates an IO error: a logging
    /// failure must not take down the thing it is supposed to describe.
    pub fn write(&self, rec: &Record) {
        if !self.enabled(rec.level) {
            return;
        }
        let Ok(line) = serde_json::to_string(rec) else {
            return;
        };

        let mut guard = self.sink.lock().unwrap();
        if guard.is_none() {
            drop(guard);
            if self.open().is_err() {
                return;
            }
            guard = self.sink.lock().unwrap();
        }

        let Some(sink) = guard.as_mut() else {
            return;
        };

        if sink.size >= self.max_bytes {
            drop(guard);
            if self.rotate_locked().is_ok() && self.open().is_ok() {
                let mut g = self.sink.lock().unwrap();
                if let Some(s) = g.as_mut() {
                    let _ = writeln!(s.file, "{line}");
                    s.size += line.len() as u64 + 1;
                }
            }
            return;
        }

        if writeln!(sink.file, "{line}").is_ok() {
            sink.size += line.len() as u64 + 1;
        }
    }

    pub fn dir(&self) -> &std::path::Path {
        &self.dir
    }

    pub fn current_path(&self) -> PathBuf {
        self.path()
    }

    /// Last `n` lines of the current file, oldest first.
    pub fn tail(&self, n: usize) -> Vec<String> {
        let Ok(file) = File::open(self.path()) else {
            return vec![];
        };
        let reader = BufReader::new(file);
        let mut ring: std::collections::VecDeque<String> = std::collections::VecDeque::new();
        for line in reader.lines().map_while(Result::ok) {
            if line.trim().is_empty() {
                continue;
            }
            if ring.len() == n {
                ring.pop_front();
            }
            ring.push_back(line);
        }
        ring.into_iter().collect()
    }

    /// Rotation files, newest first.
    pub fn files(&self) -> Vec<Value> {
        let mut out = Vec::new();
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return out;
        };
        for e in entries.flatten() {
            let p = e.path();
            let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if !name.starts_with("agentdesk") || !name.ends_with(".jsonl") {
                continue;
            }
            let meta = e.metadata().ok();
            out.push(json!({
                "name": name,
                "bytes": meta.as_ref().map(|m| m.len()).unwrap_or(0),
                "modifiedAt": meta
                    .as_ref()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0),
                "current": name == CURRENT,
            }));
        }
        // current first, then by descending index
        out.sort_by(|a, b| {
            b["current"]
                .as_bool()
                .unwrap_or(false)
                .cmp(&a["current"].as_bool().unwrap_or(false))
                .then_with(|| {
                    b["name"]
                        .as_str()
                        .unwrap_or("")
                        .cmp(a["name"].as_str().unwrap_or(""))
                })
        });
        out
    }

    /// Read one rotation file by name, guarding against path traversal.
    pub fn read_file(&self, name: &str) -> Option<String> {
        if !name.starts_with("agentdesk") || !name.ends_with(".jsonl") {
            return None;
        }
        if name.contains('/') || name.contains('\\') || name.contains("..") {
            return None;
        }
        std::fs::read_to_string(self.dir.join(name)).ok()
    }
}

/* ─────────────────────── process-wide handle ─────────────────────── */

static GLOBAL: OnceLock<Arc<Logger>> = OnceLock::new();

/// Install the process logger. Called once from `Engine::new`.
pub fn install(logger: Arc<Logger>) -> Arc<Logger> {
    let _ = GLOBAL.set(logger.clone());
    logger
}

/// For modules that have no `&Engine` (ACP reader thread, migrations).
pub fn global() -> Option<Arc<Logger>> {
    GLOBAL.get().cloned()
}

/// Convenience: write a record only if a logger is installed.
pub fn emit(rec: Record) {
    if let Some(l) = global() {
        l.write(&rec.redacted());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_logger(tag: &str) -> Arc<Logger> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);

        // counter + timestamp: parallel tests must never share a directory, or
        // one test's rotation deletes another's file
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("agentdesk-log-{tag}-{nanos}-{n}"));
        Logger::new(dir, Level::Debug, 1, 3)
    }

    #[test]
    fn writes_jsonl_and_can_tail_it() {
        let l = temp_logger("basic");
        l.write(&Record::new(Level::Info, "engine", "hello"));
        l.write(&Record::new(Level::Warn, "engine", "careful"));
        let tail = l.tail(10);
        assert_eq!(tail.len(), 2);
        let first: Value = serde_json::from_str(&tail[0]).unwrap();
        assert_eq!(first["level"], "info");
        assert_eq!(first["msg"], "hello");
    }

    #[test]
    fn level_filter_suppresses_below_threshold() {
        let l = temp_logger("level");
        l.set_level(Level::Warn);
        l.write(&Record::new(Level::Debug, "engine", "nope"));
        l.write(&Record::new(Level::Info, "engine", "nope"));
        l.write(&Record::new(Level::Error, "engine", "yes"));
        assert_eq!(l.tail(10).len(), 1);
    }

    #[test]
    fn structured_fields_survive_the_round_trip() {
        let l = temp_logger("fields");
        l.write(
            &Record::new(Level::Info, "acp", "permission")
                .job("JOB-1")
                .session("ses_x")
                .fields(json!({ "verdict": "deny_redirect" })),
        );
        let v: Value = serde_json::from_str(&l.tail(1)[0]).unwrap();
        assert_eq!(v["jobId"], "JOB-1");
        assert_eq!(v["sessionId"], "ses_x");
        assert_eq!(v["fields"]["verdict"], "deny_redirect");
    }

    #[test]
    fn redaction_masks_secrets_in_messages() {
        let l = temp_logger("redact");
        l.write(&Record::new(Level::Info, "engine", "token=ghp_abcdefghijklmnop").redacted());
        let v: Value = serde_json::from_str(&l.tail(1)[0]).unwrap();
        assert!(!v["msg"].as_str().unwrap().contains("ghp_"));
    }

    #[test]
    fn rotation_keeps_the_retention_window() {
        // max_bytes would be 1MB; force rotation by writing a small file each time
        let l = temp_logger("rotate");
        let big = "x".repeat(2000);
        for i in 0..600 {
            l.write(&Record::new(Level::Info, "engine", format!("{i}-{big}")));
        }
        let files = l.files();
        assert!(files.len() <= 4, "最多保留 keep+1 个文件，实际 {}", files.len());
        assert!(files.iter().any(|f| f["current"] == true));
    }

    #[test]
    fn read_file_rejects_traversal() {
        let l = temp_logger("traversal");
        assert!(l.read_file("../secret.jsonl").is_none());
        assert!(l.read_file("..\\secret.jsonl").is_none());
        assert!(l.read_file("not-a-log.txt").is_none());
    }
}
