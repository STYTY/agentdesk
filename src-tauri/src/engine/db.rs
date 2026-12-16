//! SQLite persistence.
//!
//! Rows are stored as JSON documents with a few indexed columns, not fully
//! normalised tables. The event stream is append-only and schema-loose, and the
//! dataset is small (thousands of rows), so this keeps the mapping layer thin
//! while still giving us real durability and cheap replays.

use std::path::Path;
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};

use super::model::{Job, PolicyDecision, PolicyRule, TriggerRule};

pub struct Db {
    conn: Mutex<Connection>,
    path: std::path::PathBuf,
    /// Result of the schema migration run at startup.
    report: Mutex<Option<super::migrate::Report>>,
}

fn str_err(e: rusqlite::Error) -> String {
    e.to_string()
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let mut conn = Connection::open(path).map_err(str_err)?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(str_err)?;
        conn.pragma_update(None, "synchronous", "NORMAL")
            .map_err(str_err)?;

        // Base tables must exist before the version lookup can read `kv`.
        Self::create_tables(&conn)?;

        // Then bring the data itself up to date (backup → migrate → validate).
        let report = super::migrate::run(&mut conn, path)?;

        Ok(Self {
            conn: Mutex::new(conn),
            path: path.to_path_buf(),
            report: Mutex::new(Some(report)),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn migration_report(&self) -> Option<super::migrate::Report> {
        self.report.lock().unwrap().clone()
    }

    pub fn schema_version(&self) -> u32 {
        let conn = self.conn.lock().unwrap();
        super::migrate::version_of(&conn)
    }

    pub fn validate(&self) -> super::migrate::Validation {
        let conn = self.conn.lock().unwrap();
        super::migrate::validate(&conn)
    }

    pub fn backups(&self) -> Vec<serde_json::Value> {
        super::migrate::backups(&self.path)
    }

    fn create_tables(conn: &Connection) -> Result<(), String> {
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS jobs (
                id          TEXT PRIMARY KEY,
                created_at  INTEGER NOT NULL,
                state       TEXT NOT NULL,
                data        TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS jobs_created ON jobs(created_at DESC);

            CREATE TABLE IF NOT EXISTS events (
                job_id      TEXT NOT NULL,
                seq         INTEGER NOT NULL,
                at          INTEGER NOT NULL,
                data        TEXT NOT NULL,
                PRIMARY KEY (job_id, seq)
            );

            CREATE TABLE IF NOT EXISTS decisions (
                id          TEXT PRIMARY KEY,
                job_id      TEXT NOT NULL,
                at          INTEGER NOT NULL,
                verdict     TEXT NOT NULL,
                data        TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS decisions_at ON decisions(at DESC);

            CREATE TABLE IF NOT EXISTS rules (
                kind        TEXT NOT NULL,
                id          TEXT NOT NULL,
                data        TEXT NOT NULL,
                PRIMARY KEY (kind, id)
            );

            CREATE TABLE IF NOT EXISTS chat_messages (
                id          TEXT PRIMARY KEY,
                at          INTEGER NOT NULL,
                data        TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS chat_at ON chat_messages(at DESC);

            CREATE TABLE IF NOT EXISTS system_events (
                at          INTEGER NOT NULL,
                level       TEXT NOT NULL,
                msg         TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS kv (
                k           TEXT PRIMARY KEY,
                v           TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS processed_keys (
                k           TEXT PRIMARY KEY,
                at          INTEGER NOT NULL
            );
            "#,
        )
        .map_err(str_err)?;
        Ok(())
    }

    /* ── jobs ── */

    pub fn upsert_job(&self, job: &Job) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let data = serde_json::to_string(job).map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO jobs (id, created_at, state, data) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET state=?3, data=?4",
            params![job.id, job.created_at, job.state.as_str(), data],
        )
        .map_err(str_err)?;
        Ok(())
    }

    pub fn job_page(
        &self,
        state: &str,
        query: &str,
        incident: &str,
        offset: i64,
        limit: i64,
    ) -> Result<serde_json::Value, String> {
        let conn = self.conn.lock().unwrap();
        let mut counts = std::collections::HashMap::new();
        let mut all = 0i64;
        let mut stmt = conn
            .prepare("SELECT state,count(*) FROM jobs GROUP BY state")
            .map_err(str_err)?;
        for row in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .map_err(str_err)?
        {
            let (key, n) = row.map_err(str_err)?;
            counts.insert(key, n);
            all += n;
        }
        counts.insert("all".into(), all);
        let filter=" WHERE (?1='' OR state=?1) AND (?2='' OR json_extract(data,'$.incidentId')=?2)
            AND (?3='' OR instr(lower(id || ' ' || coalesce(json_extract(data,'$.question'),'') || ' ' ||
            coalesce(json_extract(data,'$.channel'),'') || ' ' || coalesce(json_extract(data,'$.requester.name'),'') ||
            ' ' || coalesce(json_extract(data,'$.trigger.label'),'')),lower(?3))>0)";
        let total = if query.is_empty() && incident.is_empty() {
            *counts
                .get(if state.is_empty() { "all" } else { state })
                .unwrap_or(&0)
        } else {
            conn.query_row(
                &format!("SELECT count(*) FROM jobs{filter}"),
                params![state, incident, query],
                |r| r.get(0),
            )
            .map_err(str_err)?
        };
        let mut page=conn.prepare(&format!("SELECT json_remove(data,'$.report') FROM jobs{filter} ORDER BY created_at DESC,id DESC LIMIT ?4 OFFSET ?5")).map_err(str_err)?;
        let data = page
            .query_map(params![state, incident, query, limit, offset], |r| {
                r.get::<_, String>(0)
            })
            .map_err(str_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(str_err)?;
        drop(page);
        drop(stmt);
        drop(conn);
        let jobs = data
            .iter()
            .map(|s| serde_json::from_str::<serde_json::Value>(s))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(serde_json::json!({"jobs":jobs,"total":total,"counts":counts}))
    }

    pub fn summary_jobs(&self, since: i64, active: bool) -> Vec<Job> {
        let conn = self.conn.lock().unwrap();
        let sql = if active {
            "SELECT json_remove(data,'$.report') FROM jobs WHERE state IN ('running','queued') AND created_at>=?1"
        } else {
            "SELECT json_remove(data,'$.report') FROM jobs WHERE created_at>=?1"
        };
        let Ok(mut stmt) = conn.prepare(sql) else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([since], |r| r.get::<_, String>(0)) else {
            return Vec::new();
        };
        rows.flatten()
            .filter_map(|s| serde_json::from_str(&s).ok())
            .collect()
    }

    pub fn active_jobs(&self) -> Vec<Job> {
        let conn = self.conn.lock().unwrap();
        let Ok(mut stmt) = conn.prepare(
            "SELECT data FROM jobs WHERE state IN ('received','matched','running','queued')",
        ) else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) else {
            return Vec::new();
        };
        rows.flatten()
            .filter_map(|s| serde_json::from_str(&s).ok())
            .collect()
    }
    pub fn has_jobs(&self) -> bool {
        self.conn
            .lock()
            .unwrap()
            .query_row("SELECT EXISTS(SELECT 1 FROM jobs)", [], |r| r.get(0))
            .unwrap_or(false)
    }

    pub fn jobs(&self) -> Vec<Job> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare("SELECT data FROM jobs ORDER BY created_at DESC") {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).ok();
        let Some(rows) = rows else { return vec![] };
        rows.filter_map(|r| r.ok())
            .filter_map(|s| serde_json::from_str::<Job>(&s).ok())
            .collect()
    }

    pub fn job(&self, id: &str) -> Option<Job> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT data FROM jobs WHERE id=?1", params![id], |r| {
            r.get::<_, String>(0)
        })
        .optional()
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<Job>(&s).ok())
    }

    /* ── events ── */

    pub fn append_event(&self, job_id: &str, seq: i64, at: i64, body: &serde_json::Value) {
        let conn = self.conn.lock().unwrap();
        let data = body.to_string();
        let _ = conn.execute(
            "INSERT OR REPLACE INTO events (job_id, seq, at, data) VALUES (?1, ?2, ?3, ?4)",
            params![job_id, seq, at, data],
        );
    }

    pub fn events(&self, job_id: &str, from_seq: i64) -> Vec<serde_json::Value> {
        let conn = self.conn.lock().unwrap();
        let Ok(mut stmt) =
            conn.prepare("SELECT data FROM events WHERE job_id=?1 AND seq>?2 ORDER BY seq ASC")
        else {
            return vec![];
        };
        let Ok(rows) = stmt.query_map(params![job_id, from_seq], |r| r.get::<_, String>(0)) else {
            return vec![];
        };
        rows.filter_map(|r| r.ok())
            .filter_map(|s| serde_json::from_str(&s).ok())
            .collect()
    }

    pub fn next_seq(&self, job_id: &str) -> i64 {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM events WHERE job_id=?1",
            params![job_id],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
            + 1
    }

    pub fn clear_events(&self, job_id: &str) {
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute("DELETE FROM events WHERE job_id=?1", params![job_id]);
    }

    /* ── decisions ── */

    pub fn insert_decision(&self, d: &PolicyDecision) {
        let conn = self.conn.lock().unwrap();
        let data = serde_json::to_string(d).unwrap_or_default();
        let _ = conn.execute(
            "INSERT OR REPLACE INTO decisions (id, job_id, at, verdict, data) VALUES (?1,?2,?3,?4,?5)",
            params![d.id, d.job_id, d.at, d.verdict.as_str(), data],
        );
    }

    pub fn decisions(&self, limit: usize) -> Vec<PolicyDecision> {
        let conn = self.conn.lock().unwrap();
        let Ok(mut stmt) = conn.prepare("SELECT data FROM decisions ORDER BY at DESC LIMIT ?1")
        else {
            return vec![];
        };
        let Ok(rows) = stmt.query_map(params![limit as i64], |r| r.get::<_, String>(0)) else {
            return vec![];
        };
        rows.filter_map(|r| r.ok())
            .filter_map(|s| serde_json::from_str::<PolicyDecision>(&s).ok())
            .collect()
    }

    pub fn update_decision<F: FnOnce(&mut PolicyDecision)>(&self, id: &str, f: F) {
        let conn = self.conn.lock().unwrap();
        let existing: Option<String> = conn
            .query_row("SELECT data FROM decisions WHERE id=?1", params![id], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .ok()
            .flatten();
        if let Some(s) = existing {
            if let Ok(mut d) = serde_json::from_str::<PolicyDecision>(&s) {
                f(&mut d);
                let data = serde_json::to_string(&d).unwrap_or_default();
                let _ = conn.execute(
                    "UPDATE decisions SET data=?1 WHERE id=?2",
                    params![data, id],
                );
            }
        }
    }

    pub fn settle_decisions(&self, job_id: &str, outcome: &str) {
        let conn = self.conn.lock().unwrap();
        let Ok(mut stmt) = conn.prepare("SELECT id, data FROM decisions WHERE job_id=?1") else {
            return;
        };
        let rows: Vec<(String, String)> = stmt
            .query_map(params![job_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map(|it| it.filter_map(|r| r.ok()).collect())
            .unwrap_or_default();
        for (id, s) in rows {
            if let Ok(mut d) = serde_json::from_str::<PolicyDecision>(&s) {
                if d.outcome == "pending" && d.verdict != super::model::Verdict::Allow {
                    d.outcome = outcome.to_string();
                    let data = serde_json::to_string(&d).unwrap_or_default();
                    let _ = conn.execute(
                        "UPDATE decisions SET data=?1 WHERE id=?2",
                        params![data, id],
                    );
                }
            }
        }
    }

    /* ── rules ── */

    pub fn save_policy_rules(&self, rules: &[PolicyRule]) {
        let conn = self.conn.lock().unwrap();
        for r in rules {
            let data = serde_json::to_string(r).unwrap_or_default();
            let _ = conn.execute(
                "INSERT OR REPLACE INTO rules (kind, id, data) VALUES ('policy', ?1, ?2)",
                params![r.id, data],
            );
        }
    }

    pub fn policy_rules(&self) -> Vec<PolicyRule> {
        self.load_rules::<PolicyRule>("policy")
    }

    pub fn save_trigger_rules(&self, rules: &[TriggerRule]) {
        let conn = self.conn.lock().unwrap();
        for r in rules {
            let data = serde_json::to_string(r).unwrap_or_default();
            let _ = conn.execute(
                "INSERT OR REPLACE INTO rules (kind, id, data) VALUES ('trigger', ?1, ?2)",
                params![r.id, data],
            );
        }
    }

    pub fn trigger_rules(&self) -> Vec<TriggerRule> {
        self.load_rules::<TriggerRule>("trigger")
    }

    fn load_rules<T: serde::de::DeserializeOwned>(&self, kind: &str) -> Vec<T> {
        let conn = self.conn.lock().unwrap();
        let Ok(mut stmt) = conn.prepare("SELECT data FROM rules WHERE kind=?1") else {
            return vec![];
        };
        let Ok(rows) = stmt.query_map(params![kind], |r| r.get::<_, String>(0)) else {
            return vec![];
        };
        rows.filter_map(|r| r.ok())
            .filter_map(|s| serde_json::from_str::<T>(&s).ok())
            .collect()
    }

    /* ── chat ── */

    pub fn save_message(&self, msg: &super::model::ChatMessage) {
        let conn = self.conn.lock().unwrap();
        let data = serde_json::to_string(msg).unwrap_or_default();
        let _ = conn.execute(
            "INSERT OR REPLACE INTO chat_messages (id, at, data) VALUES (?1, ?2, ?3)",
            params![msg.id, msg.at, data],
        );
    }

    pub fn messages(&self, limit: usize) -> Vec<super::model::ChatMessage> {
        let conn = self.conn.lock().unwrap();
        let Ok(mut stmt) = conn.prepare("SELECT data FROM chat_messages ORDER BY at DESC LIMIT ?1")
        else {
            return vec![];
        };
        let Ok(rows) = stmt.query_map(params![limit as i64], |r| r.get::<_, String>(0)) else {
            return vec![];
        };
        rows.filter_map(|r| r.ok())
            .filter_map(|s| serde_json::from_str(&s).ok())
            .collect()
    }

    /* ── system log ── */

    pub fn log_system(&self, at: i64, level: &str, msg: &str) {
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute(
            "INSERT INTO system_events (at, level, msg) VALUES (?1, ?2, ?3)",
            params![at, level, msg],
        );
    }

    /// Persist a structured log record (target / jobId / sessionId / fields).
    pub fn log_record(&self, rec: &super::logging::Record) {
        let data = serde_json::to_string(rec).unwrap_or_default();
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute(
            "INSERT INTO system_events (at, level, msg, data) VALUES (?1, ?2, ?3, ?4)",
            params![rec.at, rec.level.as_str(), rec.msg, data],
        );

        // keep the table bounded; the full history lives in the JSONL files
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM system_events", [], |r| r.get(0))
            .unwrap_or(0);
        if count > 8000 {
            let _ = conn.execute(
                "DELETE FROM system_events WHERE rowid NOT IN (
                     SELECT rowid FROM system_events ORDER BY at DESC LIMIT 5000
                 )",
                [],
            );
        }
    }

    /// Structured log records, newest first, optionally filtered.
    pub fn system_events_where(
        &self,
        limit: usize,
        level: Option<&str>,
        q: Option<&str>,
    ) -> Vec<serde_json::Value> {
        let conn = self.conn.lock().unwrap();
        let Ok(mut stmt) = conn
            .prepare("SELECT at, level, msg, data FROM system_events ORDER BY at DESC LIMIT ?1")
        else {
            return vec![];
        };
        let Ok(rows) = stmt.query_map(params![(limit * 4) as i64], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        }) else {
            return vec![];
        };

        let want_level = level.map(|l| l.to_ascii_lowercase());
        let needle = q.map(|s| s.to_ascii_lowercase());

        let mut out: Vec<serde_json::Value> = Vec::new();
        for (at, level, msg, data) in rows.filter_map(|r| r.ok()) {
            if let Some(w) = &want_level {
                if &level.to_ascii_lowercase() != w {
                    continue;
                }
            }
            if let Some(n) = &needle {
                let hay =
                    format!("{msg} {}", data.clone().unwrap_or_default()).to_ascii_lowercase();
                if !hay.contains(n.as_str()) {
                    continue;
                }
            }
            let value = data
                .and_then(|d| serde_json::from_str::<serde_json::Value>(&d).ok())
                .unwrap_or_else(|| serde_json::json!({ "at": at, "level": level, "msg": msg }));
            out.push(value);
            if out.len() >= limit {
                break;
            }
        }
        out
    }

    pub fn system_events(&self, limit: usize) -> Vec<serde_json::Value> {
        self.system_events_where(limit, None, None)
    }

    /* ── kv ── */

    pub fn kv_get(&self, k: &str) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT v FROM kv WHERE k=?1", params![k], |r| {
            r.get::<_, String>(0)
        })
        .optional()
        .ok()
        .flatten()
    }

    /// Publish the reviewed candidate and its audit record as a single unit.
    pub(super) fn save_evolution(&self, values: &[(&str, String)]) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(str_err)?;
        for (k, v) in values {
            tx.execute("INSERT OR REPLACE INTO kv (k,v) VALUES (?1,?2)", params![k,v]).map_err(str_err)?;
        }
        tx.commit().map_err(str_err)
    }

    pub fn save_local(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO kv (k,v) VALUES (?1,?2)",
            params![key, value],
        )
        .map_err(str_err)?;
        Ok(())
    }

    pub fn kv_set(&self, k: &str, v: &str) {
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute(
            "INSERT OR REPLACE INTO kv (k, v) VALUES (?1, ?2)",
            params![k, v],
        );
    }

    /// Claim an idempotency key. Returns true only the first time.
    ///
    /// This is what makes "drop the same message file twice" harmless — the
    /// engine must never spend two agent turns on one chat message.
    pub fn claim_key(&self, key: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO processed_keys (k, at) VALUES (?1, ?2)",
            params![key, super::model::now_ms()],
        )
        .map(|n| n == 1)
        .unwrap_or(false)
    }

    pub fn processed_count(&self) -> u64 {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM processed_keys", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap_or(0) as u64
    }
}
