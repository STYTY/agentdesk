//! Schema migration with backup, validation and rollback.
//!
//! Upgrading a tool that holds an operator's audit trail has one rule: never lose
//! data, and never leave the app in a half-migrated state.
//!
//! Flow:
//!
//! ```text
//! read version ─┬─ equal       → validate only
//!               ├─ older       → backup all db files → migrate in a tx →
//!               │                validate → ok? commit / fail? restore backup
//!               └─ newer       → refuse (a downgraded binary must not touch it)
//! ```
//!
//! The backup copies `-wal` and `-shm` too: with WAL enabled, a bare `.db` copy
//! silently loses whatever has not been checkpointed.

use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

/// Bump this and append a step in `steps()`. Never edit a shipped step.
pub const SCHEMA_VERSION: u32 = 3;

pub const BACKUP_DIR: &str = "backups";

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub from: u32,
    pub to: u32,
    pub applied: Vec<String>,
    pub backup: Option<String>,
    pub warnings: Vec<String>,
    pub errors: Vec<String>,
    pub restored: bool,
    pub at: i64,
}

#[derive(Default)]
pub struct Validation {
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
}

struct Step {
    to: u32,
    name: &'static str,
    apply: fn(&Connection) -> Result<(), String>,
}

fn steps() -> Vec<Step> {
    vec![
        Step {
            to: 2,
            name: "backfill job.kind / visibility / messageCount",
            apply: |conn| {
                // Rows written before these fields existed deserialize with empty
                // defaults. Fix them in place so the UI does not show blank badges.
                let mut stmt = conn
                    .prepare("SELECT id, data FROM jobs")
                    .map_err(|e| e.to_string())?;
                let rows: Vec<(String, String)> = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(|e| e.to_string())?
                    .filter_map(|r| r.ok())
                    .collect();
                drop(stmt);

                for (id, raw) in rows {
                    let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&raw) else {
                        continue;
                    };
                    let Some(obj) = v.as_object_mut() else { continue };
                    let mut changed = false;

                    let has_files = obj
                        .get("question")
                        .and_then(|q| q.as_str())
                        .map(|q| q.contains(".log"))
                        .unwrap_or(false);
                    if obj.get("kind").and_then(|k| k.as_str()).unwrap_or("").is_empty() {
                        obj.insert("kind".into(), serde_json::json!(if has_files { "log" } else { "log" }));
                        changed = true;
                    }
                    if obj
                        .get("visibility")
                        .and_then(|k| k.as_str())
                        .unwrap_or("")
                        .is_empty()
                    {
                        obj.insert("visibility".into(), serde_json::json!("channel"));
                        changed = true;
                    }
                    if obj
                        .get("messageCount")
                        .and_then(|k| k.as_u64())
                        .unwrap_or(0)
                        == 0
                    {
                        obj.insert("messageCount".into(), serde_json::json!(1));
                        changed = true;
                    }
                    if obj.get("citations").is_none() {
                        obj.insert("citations".into(), serde_json::json!([]));
                        changed = true;
                    }

                    if changed {
                        let _ = conn.execute(
                            "UPDATE jobs SET data=?1 WHERE id=?2",
                            rusqlite::params![v.to_string(), id],
                        );
                    }
                }

                // index that the job list leans on
                let _ = conn.execute(
                    "CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state)",
                    [],
                );
                Ok(())
            },
        },
        Step {
            to: 3,
            name: "system_events.data — store the structured log record",
            apply: |conn| {
                // Logs became structured (target / jobId / sessionId / fields).
                // The old table only had (at, level, msg); keep those columns for
                // readability and add the JSON payload alongside.
                let has_column: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM pragma_table_info('system_events') WHERE name='data'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                if has_column == 0 {
                    conn.execute("ALTER TABLE system_events ADD COLUMN data TEXT", [])
                        .map_err(|e| e.to_string())?;
                }
                let _ = conn.execute(
                    "CREATE INDEX IF NOT EXISTS system_events_at ON system_events(at DESC)",
                    [],
                );
                Ok(())
            },
        },
    ]
}

/* ─────────────────────────── version ─────────────────────────────── */

pub fn version_of(conn: &Connection) -> u32 {
    conn.query_row("SELECT v FROM kv WHERE k='schema.version'", [], |r| {
        r.get::<_, String>(0)
    })
    .ok()
    .and_then(|s| s.parse::<u32>().ok())
    .unwrap_or(1)
}

fn set_version(conn: &Connection, v: u32) {
    let _ = conn.execute(
        "INSERT OR REPLACE INTO kv (k, v) VALUES ('schema.version', ?1)",
        rusqlite::params![v.to_string()],
    );
}

/* ─────────────────────────── backup ──────────────────────────────── */

fn stamp() -> i64 {
    super::model::now_ms()
}

/// Copy the database and its WAL sidecars into a timestamped directory.
pub fn backup(db_path: &Path, from: u32) -> Result<PathBuf, String> {
    let dir = db_path
        .parent()
        .unwrap_or(Path::new("."))
        .join(BACKUP_DIR)
        .join(format!("v{from}-{}", stamp()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let mut copied = 0;
    for suffix in ["", "-wal", "-shm"] {
        let src = PathBuf::from(format!("{}{suffix}", db_path.display()));
        if src.is_file() {
            let name = src
                .file_name()
                .map(|s| s.to_owned())
                .unwrap_or_else(|| "agentdesk.db".into());
            std::fs::copy(&src, dir.join(name)).map_err(|e| e.to_string())?;
            copied += 1;
        }
    }
    if copied == 0 {
        return Err("no database file to back up".into());
    }
    Ok(dir)
}

/// Restore a specific backup by directory name (`--rollback-to`).
pub fn restore_named(db_path: &Path, name: &str) -> Result<PathBuf, String> {
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err("备份名不能包含路径分隔符".into());
    }
    let dir = db_path
        .parent()
        .unwrap_or(Path::new("."))
        .join(BACKUP_DIR)
        .join(name);
    if !dir.is_dir() {
        let available: Vec<String> = backups(db_path)
            .iter()
            .filter_map(|b| b["name"].as_str().map(String::from))
            .collect();
        return Err(format!(
            "没有名为 {name} 的备份。现有：{}",
            if available.is_empty() {
                "(无)".to_string()
            } else {
                available.join(", ")
            }
        ));
    }
    restore(&dir, db_path)?;
    Ok(dir)
}

/// Which migration steps would run, without touching the database.
pub fn pending(db_path: &Path) -> Result<Vec<String>, String> {
    if !db_path.is_file() {
        return Ok(vec![format!(
            "全新数据库：直接建到 v{SCHEMA_VERSION}"
        )]);
    }
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    let from = version_of(&conn);
    if from > SCHEMA_VERSION {
        return Err(format!(
            "数据库版本 {from} 高于程序支持的 {SCHEMA_VERSION}（降级安装）"
        ));
    }
    Ok(steps()
        .iter()
        .filter(|s| s.to > from)
        .map(|s| format!("v{} · {}", s.to, s.name))
        .collect())
}

/// Restore the newest backup over the live database (also removes stale WAL).
pub fn restore_latest(db_path: &Path) -> Result<PathBuf, String> {
    let dir = newest_backup(db_path).ok_or("no backups found")?;
    restore(&dir, db_path)?;
    Ok(dir)
}

fn restore(from: &Path, db_path: &Path) -> Result<(), String> {
    // The backup keeps the original file names, which are not guaranteed to be
    // `agentdesk.db` (tests and portable copies use other names). Locate the
    // single `.db` payload instead of assuming.
    let entries = std::fs::read_dir(from).map_err(|e| format!("backup unreadable: {e}"))?;
    let mut payload: Option<PathBuf> = None;
    let mut sidecars: Vec<(String, PathBuf)> = Vec::new();

    for e in entries.flatten() {
        let p = e.path();
        if !p.is_file() {
            continue;
        }
        let name = p
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.ends_with("-wal") || name.ends_with("-shm") {
            sidecars.push((name, p));
        } else if p.extension().and_then(|s| s.to_str()) == Some("db") {
            payload = Some(p);
        }
    }

    let src_db = payload.ok_or_else(|| format!("backup has no .db payload: {}", from.display()))?;

    for suffix in ["-wal", "-shm"] {
        let stale = PathBuf::from(format!("{}{suffix}", db_path.display()));
        if stale.is_file() {
            let _ = std::fs::remove_file(stale);
        }
    }

    std::fs::copy(&src_db, db_path).map_err(|e| e.to_string())?;

    for suffix in ["-wal", "-shm"] {
        let dst = PathBuf::from(format!("{}{suffix}", db_path.display()));
        if let Some((_, src)) = sidecars.iter().find(|(n, _)| n.ends_with(suffix)) {
            std::fs::copy(src, dst).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn backups(db_path: &Path) -> Vec<serde_json::Value> {
    let dir = db_path
        .parent()
        .unwrap_or(Path::new("."))
        .join(BACKUP_DIR);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return vec![];
    };
    let mut out: Vec<serde_json::Value> = entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let size = std::fs::read_dir(e.path())
                .map(|it| {
                    it.flatten()
                        .filter_map(|f| f.metadata().ok())
                        .map(|m| m.len())
                        .sum::<u64>()
                })
                .unwrap_or(0);
            serde_json::json!({
                "name": name,
                "path": e.path().to_string_lossy(),
                "bytes": size,
            })
        })
        .collect();
    out.sort_by(|a, b| {
        b["name"]
            .as_str()
            .unwrap_or("")
            .cmp(a["name"].as_str().unwrap_or(""))
    });
    out
}

fn newest_backup(db_path: &Path) -> Option<PathBuf> {
    let list = backups(db_path);
    list.first()
        .and_then(|v| v["path"].as_str())
        .map(PathBuf::from)
}

/* ─────────────────────────── validate ────────────────────────────── */

/// Check that what is on disk is loadable by the current binary.
///
/// Parse failures are errors (they would surface as missing rows in the UI);
/// everything else is a warning so a cosmetic problem never triggers a rollback.
pub fn validate(conn: &Connection) -> Validation {
    let mut v = Validation::default();

    for (table, label) in [("jobs", "任务"), ("rules", "规则"), ("decisions", "裁决")] {
        let mut stmt = match conn.prepare(&format!("SELECT data FROM {table}")) {
            Ok(s) => s,
            Err(e) => {
                v.errors.push(format!("{table} 不可读: {e}"));
                continue;
            }
        };
        let rows = stmt.query_map([], |r| r.get::<_, String>(0));
        let Ok(rows) = rows else {
            v.errors.push(format!("{label} 表查询失败"));
            continue;
        };
        let mut bad = 0;
        let mut total = 0;
        for raw in rows.filter_map(|r| r.ok()) {
            total += 1;
            if serde_json::from_str::<serde_json::Value>(&raw).is_err() {
                bad += 1;
            }
        }
        if bad > 0 {
            v.errors
                .push(format!("{label}: {bad}/{total} 条记录 JSON 损坏"));
        }
    }

    let events_bad: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM events WHERE json_valid(data)=0",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if events_bad > 0 {
        v.errors.push(format!("事件流: {events_bad} 条 JSON 损坏"));
    }

    let has_default: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM rules WHERE kind='policy' AND id='pr-default'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if has_default == 0 {
        v.warnings.push("策略缺少 pr-default 兜底规则（never-ask 下会阻塞 agent）".into());
    }

    let cfg_ok = conn
        .query_row("SELECT v FROM kv WHERE k='config'", [], |r| {
            r.get::<_, String>(0)
        })
        .ok()
        .map(|s| serde_json::from_str::<serde_json::Value>(&s).is_ok())
        .unwrap_or(true);
    if !cfg_ok {
        v.warnings
            .push("kv.config 不是合法 JSON，将回退到默认配置".into());
    }

    v
}

/* ─────────────────────────── migrate ─────────────────────────────── */

/// Bring the database to `SCHEMA_VERSION`, backing up first when a change is
/// needed. Returns a report even on success so the UI can show what happened.
pub fn run(conn: &mut Connection, db_path: &Path) -> Result<Report, String> {
    let from = version_of(conn);
    let mut report = Report {
        from,
        to: from,
        at: stamp(),
        ..Default::default()
    };

    if from > SCHEMA_VERSION {
        return Err(format!(
            "数据库版本 {from} 高于当前程序支持的 {SCHEMA_VERSION}。\
             这是降级安装，已停止以免损坏数据；请升级程序或从 backups/ 恢复。"
        ));
    }

    let pending: Vec<&Step> = Vec::new();
    let _ = pending;
    let all = steps();
    let todo: Vec<&Step> = all.iter().filter(|s| s.to > from).collect();

    if todo.is_empty() {
        // already current: still validate, but never roll back for a warning
        let v = validate(conn);
        report.warnings = v.warnings;
        report.errors = v.errors;
        return Ok(report);
    }

    // A brand-new database has nothing to lose, so skip the backup. The steps
    // still have to run: skipping them would leave fresh installs with a
    // different schema than migrated ones (this bit me with the v3 column).
    let is_fresh = conn
        .query_row("SELECT COUNT(*) FROM jobs", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
        == 0
        && conn
            .query_row("SELECT COUNT(*) FROM events", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0)
            == 0;

    let backup_dir = if is_fresh {
        None
    } else {
        Some(backup(db_path, from)?)
    };
    report.backup = backup_dir.as_ref().map(|d| d.to_string_lossy().to_string());

    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for step in &todo {
        match (step.apply)(&tx) {
            Ok(()) => {
                set_version(&tx, step.to);
                report.applied.push(format!("v{} · {}", step.to, step.name));
            }
            Err(e) => {
                drop(tx);
                // restore before returning: a half-migrated db is worse than an old one
                if let Some(dir) = &backup_dir {
                    let _ = restore(dir, db_path);
                }
                return Err(format!("迁移失败并已回滚：v{} {e}", step.to));
            }
        }
    }

    let v = validate(&tx);
    if !v.errors.is_empty() {
        drop(tx);
        if let Some(dir) = &backup_dir {
            let _ = restore(dir, db_path);
        }
        report.restored = backup_dir.is_some();
        return Err(format!(
            "迁移后校验失败，已回滚：{}",
            v.errors.join("; ")
        ));
    }

    tx.commit().map_err(|e| e.to_string())?;
    report.to = SCHEMA_VERSION;
    report.warnings = v.warnings;
    Ok(report)
}
