//! HTTP + SSE surface.
//!
//! Same shape the React client already speaks, so the UI did not have to change
//! when the engine moved from Node to Rust. New endpoints: `/api/skills`,
//! `/api/agent`, `/api/chat/*`.

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::sync::broadcast;

use super::error::{ApiResult, AppError};
use super::model::*;
use super::{AgentMode, Engine};

pub const PORT: u16 = 8021;

pub async fn serve() {
    let workspace = workspace_dir();
    let engine = Engine::new(workspace);

    println!("[engine] agent mode = {} (opencode: {:?})", engine.mode().as_str(), engine.opencode_path);
    let n_skills = engine.skills.read().unwrap().len();
    println!("[engine] skills loaded: {n_skills}");

    // If the data directory ended up inside the install directory, say so: the
    // NSIS uninstaller deletes $INSTDIR wholesale and would take it with it.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if engine.workspace.starts_with(dir) && engine.workspace != dir {
                engine.log_ctx(
                    super::logging::Level::Warn,
                    "engine",
                    format!(
                        "数据目录位于安装目录内（{}），卸载会删除它；建议改用 AGENTDESK_WORKSPACE 或便携版 marker",
                        engine.workspace.display()
                    ),
                    None,
                    None,
                    json!({ "installDir": dir.to_string_lossy(), "dataDir": engine.workspace.to_string_lossy() }),
                );
            }
        }
    }

    bootstrap_demo(&engine);

    // Chat source poll loop. Sources are polled, not pushed, so a crashed
    // adapter cannot take the engine with it.
    {
        let e = Arc::clone(&engine);
        tokio::spawn(async move {
            loop {
                let interval = { e.config.read().unwrap().chat_poll_ms.clamp(500, 60_000) };
                tokio::time::sleep(std::time::Duration::from_millis(interval)).await;
                let handle = Arc::clone(&e);
                let _ = tokio::task::spawn_blocking(move || handle.poll_chat_sources()).await;
            }
        });
    }

    // Conversation debounce ticker: 400ms is fine-grained enough for a 4s window
    // and cheap (it only touches an in-memory map until something is due).
    {
        let e = Arc::clone(&engine);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                let handle = Arc::clone(&e);
                let _ = tokio::task::spawn_blocking(move || handle.flush_due_conversations()).await;
            }
        });
    }

    let app = router(engine.clone());
    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));

    // A restart hands the port over from the previous process, so binding can
    // fail for a moment. Retrying is what makes `/restart` seamless instead of
    // a race that occasionally leaves the app dead.
    let mut bound = None;
    for attempt in 0..40u32 {
        match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => {
                if attempt > 0 {
                    println!("[engine] bind succeeded on attempt {}", attempt + 1);
                }
                bound = Some(l);
                break;
            }
            Err(e) => {
                if attempt == 39 {
                    panic!("bind {addr} failed after 40 attempts: {e}");
                }
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
        }
    }
    let listener = bound.expect("listener");
    println!("[engine] listening on http://{addr}");

    // Ctrl-C: drain running jobs, then exit 0 so the watchdog stays down.
    {
        let ctrl = Arc::clone(&engine);
        tokio::spawn(async move {
            if tokio::signal::ctrl_c().await.is_ok() {
                eprintln!("[engine] ctrl-c — draining running jobs");
                let _ = tokio::task::spawn_blocking(move || {
                    super::restart::graceful_exit(&ctrl, super::restart::EXIT_STOP)
                })
                .await;
            }
        });
    }

    // Only now is "restarted" true: the API is reachable. Tell whoever asked.
    super::restart::report_after_boot(&engine);

    let _ = axum::serve(listener, app).await;
}

pub fn router(engine: Arc<Engine>) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/jobs", get(list_jobs))
        .route("/api/jobs/{id}", get(get_job))
    .route("/api/jobs/{id}/events", get(job_events))
    .route("/api/jobs/{id}/cancel", post(cancel_job))
    .route("/api/jobs/{id}/retry", post(retry_job))
    .route("/api/jobs/{id}/snapshot", get(job_snapshot))
    .route("/api/history/stats", get(history_stats))
    .route("/api/history/reload", post(history_reload))
        .route("/api/candidates", get(list_candidates))
        .route("/api/candidates/{id}/promote", post(promote_candidate))
        .route("/api/candidates/{id}/dismiss", post(dismiss_candidate))
        .route("/api/incidents", get(list_incidents))
        .route("/api/policy/rules", get(policy_rules))
        .route("/api/policy/rules/{id}/toggle", post(toggle_policy_rule))
        .route("/api/policy/decisions", get(decisions))
        .route("/api/policy/decisions/{id}/flag", post(flag_decision))
        .route("/api/rules", get(trigger_rules))
        .route("/api/rules/{id}", patch(patch_trigger_rule))
        .route("/api/rules/dryrun", post(dryrun))
        .route("/api/metrics", get(metrics))
        .route("/api/system", get(system))
        .route("/api/skills", get(list_skills))
        .route("/api/manual",post(manual))
        .route("/api/manual/file",post(upload_log))
        .route("/api/evolution",post(evolution))
        .route("/api/evaluation",post(evaluation))
        .route("/api/studio",post(studio))
        .route("/api/skills/reload", post(reload_skills))
        .route("/api/config", get(get_config).post(set_config))
        .route("/api/workbench/conversation", post(workbench_conversation))
        .route("/api/workbench/state", get(workbench_state_get).post(workbench_state_save))
        .route("/api/workbench/knowledge", get(workbench_knowledge_list).post(workbench_knowledge_import))
        .route("/api/workbench/knowledge/{id}", delete(workbench_knowledge_delete))
        .route("/api/workbench/cases", get(workbench_cases_list).post(workbench_case_upsert))
        .route("/api/audit/export", get(export_audit))
        .route("/api/agent", get(agent_info))
        .route("/api/agent/mode", post(set_agent_mode))
        .route("/api/chat/messages", get(chat_messages))
        .route("/api/chat/send", post(chat_send))
        .route("/api/chat/demo", post(chat_demo))
        .route("/api/chat/poll", post(chat_poll))
        .route("/api/chat/sources", get(chat_sources))
        .route("/api/conversations", get(conversations))
        .route("/api/knowledge/search", get(knowledge_search))
        .route("/api/knowledge/health", get(knowledge_health))
        .route("/api/commands", post(run_command))
        .route("/api/schema", get(schema_info))
        .route("/api/schema/validate", post(schema_validate))
        .route("/api/schema/backup", post(schema_backup))
        .route("/api/logs", get(logs_query))
        .route("/api/logs/tail", get(logs_tail))
        .route("/api/logs/files", get(logs_files))
        .route("/api/logs/file/{name}", get(logs_file))
        .route("/api/logs/level", post(logs_set_level))
        .route("/api/update/check", get(check_update))
        .route("/api/stream", get(global_stream))
        .layer(tower_http::cors::CorsLayer::new()
            .allow_origin(["http://tauri.localhost","https://tauri.localhost","tauri://localhost","http://127.0.0.1:5183","http://localhost:5183"].map(|v|v.parse::<axum::http::HeaderValue>().unwrap()))
            .allow_headers(tower_http::cors::Any)
            .allow_methods(tower_http::cors::Any))
        .with_state(engine)
}

/* ───────────────────────────── helpers ───────────────────────────── */

const WORKBENCH_STATE_KEY: &str = "workbench.state.v1";
const WORKBENCH_STATE_MAX_BYTES: usize = 1_500_000;

/* ─────────────────────────── workbench state ─────────────────────── */

/// Read the single persisted workbench state document for this workspace.
/// Missing or corrupt rows are treated as "not initialized yet" so the UI can
/// fall back to its seed data instead of failing to load the whole shell.
async fn workbench_state_get(State(e): State<Arc<Engine>>) -> ApiResult<Json<Value>> {
    let state = e
        .db
        .kv_get(WORKBENCH_STATE_KEY)
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(|v| v.is_object());
    Ok(Json(json!({ "ok": true, "state": state })))
}

static WORKBENCH_WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());

// Patch one thread without rewriting stale copies of the other workbench fields.
async fn workbench_conversation(
    State(e): State<Arc<Engine>>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let _writer = WORKBENCH_WRITER.lock().unwrap_or_else(|p| p.into_inner());
    let mut doc = match e.db.kv_get(WORKBENCH_STATE_KEY) {
        Some(raw) => serde_json::from_str::<Value>(&raw)
            .map_err(|_| AppError::bad_request("原工作台记录损坏，未覆盖"))?,
        None => json!({"agent":{"conversations":[],"activeId":"","caps":{}},
            "cases":[],"routines":[],"candidates":[],"knowledgeDocs":[]}),
    };
    let id = body["id"].as_str().filter(|s| !s.is_empty() && s.len() <= 128)
        .ok_or_else(|| AppError::bad_request("缺少会话编号"))?;
    let threads = doc.get_mut("agent").and_then(|a| a.get_mut("conversations"))
        .and_then(Value::as_array_mut).ok_or_else(|| AppError::bad_request("会话列表无效"))?;
    let now = now_ms();
    let op = body["op"].as_str().unwrap_or("");
    let pos = threads.iter().position(|c| c["id"] == id);
    let index = match (op, pos) {
        ("new", None) | ("append", None) if id.starts_with("native-") => {
            threads.insert(0, json!({"id":id,"title":"新会话","messages":[],"updatedAt":now}));
            0
        }
        ("select" | "append", Some(i)) => i,
        _ => return Err(AppError::conflict("会话已变化，请刷新")),
    };
    if op == "append" {
        let question = body["question"].as_str().filter(|q| !q.trim().is_empty())
            .ok_or_else(|| AppError::bad_request("缺少问题"))?;
        let turn = body["turn"].as_str().filter(|s| workbench_case_valid_id(s))
            .ok_or_else(|| AppError::bad_request("缺少消息编号"))?;
        let thread = &mut threads[index];
        let messages = thread.get_mut("messages").and_then(Value::as_array_mut)
            .ok_or_else(|| AppError::bad_request("会话消息无效"))?;
        if !messages.iter().any(|m| m["id"] == turn) {
            let first = messages.is_empty();
            let mut reply = json!({"id":format!("{turn}-reply"),"at":now,"role":"agent",
                "capabilities":[],"citations":[],"summary":"","kind":"answer","title":"检索依据"});
            if let Some(job_id) = body["job"].as_str() {
                let job = e.db.job(job_id).ok_or_else(|| AppError::bad_request("关联任务不存在"))?;
                reply["kind"] = json!("diagnosis");
                reply["title"] = json!("诊断结论");
                reply["realJobId"] = json!(job_id);
                reply["realState"] = json!(job.state.as_str());
                reply["realVerdict"] = json!(job.verdict);
                if let Some(case) = workbench_cases_read(&e).iter().find(|c| c["realJobId"] == job_id) {
                    reply["caseId"] = case["id"].clone();
                }
            } else {
                reply["query"] = json!(question);
                reply["summary"] = json!(body["summary"].as_str().unwrap_or(""));
                if let Some(items) = body["citations"].as_array() {
                    reply["citations"] = Value::Array(items.iter().take(4).map(|c| json!({
                        "cat":if c["source"]=="code" {"code"} else {"knowledge"},
                        "title":c["source"].as_str().unwrap_or("资料"),
                        "path":c["path"].as_str().unwrap_or(""),
                        "snippet":c["snippet"].as_str().unwrap_or("").chars().take(800).collect::<String>()
                    })).collect());
                }
                reply["history"] = json!(body["history"].as_array().into_iter().flatten().take(5)
                    .filter_map(|j| j["id"].as_str().filter(|id| id.starts_with("JOB-"))
                        .map(|id| json!({"id":id,"question":j["question"].as_str().unwrap_or("").chars().take(120).collect::<String>(),"state":j["state"]})))
                    .collect::<Vec<_>>());
            }
            messages.push(json!({"id":turn,"at":now,"role":"user","text":question,"files":[]}));
            messages.push(reply);
            if first { thread["title"] = json!(question.chars().take(28).collect::<String>()); }
            thread["updatedAt"] = json!(now);
        }
    }
    doc["agent"]["activeId"] = json!(id);
    let raw = serde_json::to_string(&doc).map_err(|err| AppError::internal(err.to_string()))?;
    if raw.len() > WORKBENCH_STATE_MAX_BYTES {
        return Err(AppError::bad_request("工作台状态超过 1.5 MB，会话未写入"));
    }
    e.db.save_local(WORKBENCH_STATE_KEY, &raw).map_err(AppError::internal)?;
    Ok(Json(json!({"ok":true,"agent":doc["agent"]})))
}

/// Persist the workbench's local UI state (conversations, local cases,
/// inspection routines/candidates, imported Markdown copies).
///
/// This is intentionally a small, bounded JSON document in the existing `kv`
/// table: only known top-level fields are accepted, and oversized payloads are
/// rejected before SQLite is touched. It does not run models, create real jobs
/// or write arbitrary files outside the workspace database.
async fn workbench_state_save(
    State(e): State<Arc<Engine>>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let obj = body
        .as_object()
        .ok_or_else(|| AppError::bad_request("工作台状态必须是 JSON 对象"))?;
    let agent = obj
        .get("agent")
        .filter(|v| v.is_object())
        .ok_or_else(|| AppError::bad_request("缺少 agent 对象"))?;
    for key in ["cases", "routines", "candidates", "knowledgeDocs"] {
        if !obj.get(key).map(Value::is_array).unwrap_or(false) {
            return Err(AppError::bad_request(format!("缺少或非法字段 {key}")));
        }
    }
    let _writer = WORKBENCH_WRITER.lock().unwrap_or_else(|p| p.into_inner());
    let normalized = json!({
        "agent": agent,
        "cases": obj["cases"],
        "routines": obj["routines"],
        "candidates": obj["candidates"],
        "knowledgeDocs": obj["knowledgeDocs"],
    });
    let text = serde_json::to_string(&normalized)
        .map_err(|err| AppError::bad_request(format!("工作台状态无法序列化：{err}")))?;
    if text.len() > WORKBENCH_STATE_MAX_BYTES {
        return Err(AppError::bad_request(
            "工作台状态超过 1.5 MB 上限，请先移除大文档",
        ));
    }
    e.db
        .save_local(WORKBENCH_STATE_KEY, &text)
        .map_err(AppError::internal)?;
    Ok(Json(json!({
        "ok": true,
        "bytes": text.len(),
        "savedAt": now_ms(),
    })))
}

const WORKBENCH_KB_DIR: &str = "workbench/knowledge";
const WORKBENCH_KB_FILE_MAX_BYTES: usize = 512 * 1024;
const WORKBENCH_KB_TOTAL_MAX_BYTES: usize = 1_250_000;

fn workbench_kb_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 96
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn workbench_kb_dir(e: &Engine) -> std::path::PathBuf {
    e.workspace.join(WORKBENCH_KB_DIR)
}

fn workbench_kb_read_all(dir: &std::path::Path) -> Vec<Value> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut docs: Vec<Value> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|v| v.to_str()) != Some("json") {
                return None;
            }
            let raw = std::fs::read_to_string(&path).ok()?;
            serde_json::from_str::<Value>(&raw).ok().filter(|v| v.is_object())
        })
        .collect();
    docs.sort_by_key(|d| std::cmp::Reverse(d["importedAt"].as_i64().unwrap_or(0)));
    docs
}

/// List imported Markdown copies stored as bounded JSON documents in this
/// workspace's `workbench/knowledge/` directory.
async fn workbench_knowledge_list(State(e): State<Arc<Engine>>) -> ApiResult<Json<Value>> {
    let dir = workbench_kb_dir(&e);
    let _ = std::fs::create_dir_all(&dir);
    Ok(Json(json!({ "ok": true, "docs": workbench_kb_read_all(&dir) })))
}

/// Import one Markdown copy. This never reads or modifies a caller-supplied
/// filesystem path; only UTF-8 text already read in the UI is accepted and
/// written under the workspace's controlled `workbench/knowledge/` directory.
async fn workbench_knowledge_import(
    State(e): State<Arc<Engine>>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let file_name = body
        .get("fileName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::bad_request("缺少 fileName"))?;
    if file_name.chars().count() > 255
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains('\0')
    {
        return Err(AppError::bad_request("文件名非法（不能包含路径分隔符或控制字符）"));
    }
    let lower = file_name.to_ascii_lowercase();
    if !(lower.ends_with(".md") || lower.ends_with(".markdown")) {
        return Err(AppError::bad_request("仅支持 .md / .markdown"));
    }
    let content = body
        .get("content")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::bad_request("缺少 content"))?;
    if content.contains('\0') || content.contains('\u{FFFD}') {
        return Err(AppError::bad_request("仅支持有效的 UTF-8 Markdown 文本"));
    }
    let bytes = content.len();
    if bytes > WORKBENCH_KB_FILE_MAX_BYTES {
        return Err(AppError::bad_request("单个 Markdown 文件超过 512 KB 上限"));
    }
    let dir = workbench_kb_dir(&e);
    std::fs::create_dir_all(&dir).map_err(|err| AppError::internal(err.to_string()))?;
    let existing = workbench_kb_read_all(&dir);
    let used: usize = existing
        .iter()
        .map(|d| d["sizeBytes"].as_u64().unwrap_or(0) as usize)
        .sum();
    if used.saturating_add(bytes) > WORKBENCH_KB_TOTAL_MAX_BYTES {
        return Err(AppError::bad_request(
            "工作区知识副本总量超过约 1.25 MB 上限，请先移除不用的文档",
        ));
    }
    let source = match body.get("source").and_then(Value::as_str) {
        Some("示例文档") => "示例文档",
        _ => "导入文件",
    };
    let title = content
        .lines()
        .find_map(|line| line.trim().strip_prefix("# ").map(str::trim))
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            file_name
                .rsplit_once('.')
                .map(|(stem, _)| stem.to_string())
                .unwrap_or_else(|| file_name.to_string())
        });
    let mut id = String::new();
    let mut attempt = 0u32;
    while id.is_empty() || dir.join(format!("{id}.json")).exists() {
        id = format!("kd-{}-{attempt}", now_ms());
        attempt += 1;
        if attempt > 10_000 {
            return Err(AppError::internal("无法分配知识文档 id"));
        }
    }
    let doc = json!({
        "id": id,
        "fileName": file_name,
        "title": title,
        "content": content,
        "source": source,
        "importedAt": now_ms(),
        "sizeBytes": bytes,
    });
    let encoded = serde_json::to_string(&doc).map_err(|err| AppError::internal(err.to_string()))?;
    let tmp = dir.join(format!("{id}.tmp"));
    std::fs::write(&tmp, encoded).map_err(|err| AppError::internal(err.to_string()))?;
    std::fs::rename(&tmp, dir.join(format!("{id}.json")))
        .map_err(|err| AppError::internal(err.to_string()))?;
    Ok(Json(json!({ "ok": true, "doc": doc })))
}

async fn workbench_knowledge_delete(
    State(e): State<Arc<Engine>>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    if !workbench_kb_valid_id(&id) {
        return Err(AppError::bad_request("知识文档 id 非法"));
    }
    let path = workbench_kb_dir(&e).join(format!("{id}.json"));
    if !path.is_file() {
        return Err(AppError::not_found("知识文档不存在"));
    }
    std::fs::remove_file(&path).map_err(|err| AppError::internal(err.to_string()))?;
    Ok(Json(json!({ "ok": true })))
}

const WORKBENCH_CASES_KEY: &str = "workbench.cases.v1";
const WORKBENCH_CASES_MAX_BYTES: usize = 512 * 1024;
const WORKBENCH_CASES_MAX_COUNT: usize = 500;

fn workbench_case_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn workbench_cases_read(e: &Engine) -> Vec<Value> {
    e.db
        .kv_get(WORKBENCH_CASES_KEY)
        .and_then(|raw| serde_json::from_str::<Vec<Value>>(&raw).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|c| c.get("id").and_then(Value::as_str).map(workbench_case_valid_id).unwrap_or(false))
        .collect()
}

/// List the backend's canonical workbench problem records. A record created
/// locally may carry a `realJobId` linking it to a real JOB; that link is
/// unique across cases. `caseId`/`aliasId` remain available for old local IDs.
async fn workbench_cases_list(State(e): State<Arc<Engine>>, Query(q): Query<HashMap<String,String>>) -> ApiResult<Json<Value>> {
    let cases = workbench_cases_read(&e);
    let mut live = json!({});
    if let Some(ids) = q.get("live") {
        for id in ids.split(',').filter(|id| id.starts_with("JOB-") && workbench_case_valid_id(id)).take(20) {
            if let Some(job) = e.db.job(id) {
                live[id] = json!({"state":job.state.as_str(),"progress":job.progress,
                    "verdict":job.verdict.as_deref().unwrap_or("").chars().take(800).collect::<String>()});
            }
        }
    }
    Ok(Json(json!({ "ok": true, "cases": cases, "live":live })))
}

static CASE_WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());

// Native submissions must finish even when their window is closed. Leave
// browser-owned cases and unrelated operator fields alone.
pub(super) fn finish_native_case(e: &Engine, job: &super::model::Job) -> Result<(), AppError> {
    let _writer = CASE_WRITER.lock().unwrap_or_else(|poison| poison.into_inner());
    let mut cases = workbench_cases_read(e);
    let Some(case) = cases.iter_mut().find(|c| {
        c["realJobId"].as_str() == Some(job.id.as_str())
            && c["id"].as_str().is_some_and(|id| id.starts_with("native-"))
    }) else { return Ok(()) };
    case["status"] = json!(if job.state.as_str() == "done" { "done" } else { "blocked" });
    case["realState"] = json!(job.state.as_str());
    case["updatedAt"] = json!(now_ms());
    if let Some(verdict) = &job.verdict {
        case["hypothesis"] = json!(verdict.chars().take(800).collect::<String>());
    }
    if serde_json::to_vec(&cases).map_err(|err| AppError::internal(err.to_string()))?.len() > WORKBENCH_CASES_MAX_BYTES {
        // Preserve the terminal status first. Full evidence remains in the job.
        if let Some(case) = cases.iter_mut().find(|c| c["realJobId"] == job.id) {
            case.as_object_mut().unwrap().remove("hypothesis");
        }
    }
    write_cases(e, &cases)
}

/// Upsert one canonical workbench case. When `realJobId` is present it must be
/// a real JOB id and must not already belong to a different case; conflicting
/// links are rejected instead of silently merging two problems.
fn workbench_case_store(e: &Engine, body: &Value) -> Result<Value, AppError> {
    // A read/modify/write of the shared JSON registry must be a single operation.
    // Both desktop clients can send several updates in the same debounce period.

    let _writer = CASE_WRITER.lock().unwrap_or_else(|poison| poison.into_inner());
    let obj = body
        .as_object()
        .ok_or_else(|| AppError::bad_request("问题单必须是 JSON 对象"))?;
    let id = obj.get("id").and_then(Value::as_str).unwrap_or("");
    if !workbench_case_valid_id(id) {
        return Err(AppError::bad_request("问题单 id 非法"));
    }
    if obj.get("title").and_then(Value::as_str).map(str::trim).unwrap_or("").is_empty() {
        return Err(AppError::bad_request("问题单缺少 title"));
    }
    if let Some(real_job) = obj.get("realJobId").and_then(Value::as_str) {
        if !real_job.starts_with("JOB-") || !workbench_case_valid_id(real_job) {
            return Err(AppError::bad_request("realJobId 必须是真实 JOB id"));
        }
    }
    let mut cases = workbench_cases_read(e);
    let real_job = obj.get("realJobId").and_then(Value::as_str);
    if let Some(job) = real_job {
        if cases.iter().any(|c| {
            c.get("id").and_then(Value::as_str) != Some(id)
                && c.get("realJobId").and_then(Value::as_str) == Some(job)
        }) {
            return Err(AppError::conflict("该真实任务已关联到其他问题单"));
        }
    }
    let mut stored = Value::Object(obj.clone());
    if let Some(m) = stored.as_object_mut() {
        m.insert("updatedAt".into(), json!(now_ms()));
    }
    if let Some(pos) = cases.iter().position(|c| c.get("id").and_then(Value::as_str) == Some(id)) {
        cases[pos] = stored.clone();
    } else {
        if cases.len() >= WORKBENCH_CASES_MAX_COUNT {
            return Err(AppError::bad_request("问题单数量超过 500 上限"));
        }
        cases.push(stored.clone());
    }
    write_cases(e, &cases)?;
    Ok(stored)
}

fn write_cases(e: &Engine, cases: &[Value]) -> Result<(), AppError> {
    let text = serde_json::to_string(&cases).map_err(|err| AppError::internal(err.to_string()))?;
    if text.len() > WORKBENCH_CASES_MAX_BYTES {
        return Err(AppError::bad_request("问题单数据超过 512 KB 上限"));
    }
    e.db
        .save_local(WORKBENCH_CASES_KEY, &text)
        .map_err(AppError::internal)
}

async fn workbench_case_upsert(
    State(e): State<Arc<Engine>>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let stored = workbench_case_store(&e, &body)?;
    Ok(Json(json!({ "ok": true, "case": stored })))
}

fn workspace_dir_inner() -> std::path::PathBuf {
    // `AGENTDESK_DEBUG_WS=1` prints why a directory was chosen. Data-location
    // bugs are invisible otherwise: the app just silently uses a worse path.
    let debug = std::env::var("AGENTDESK_DEBUG_WS").is_ok();
    macro_rules! say {
        ($($t:tt)*) => {
            if debug { eprintln!("[ws] {}", format!($($t)*)); }
        };
    }

    if let Ok(p) = std::env::var("AGENTDESK_WORKSPACE") {
        say!("env AGENTDESK_WORKSPACE → {p}");
        return std::path::PathBuf::from(p);
    }

    // Where does the data live? Two rules matter more than convenience:
    //
    // 1. It must NOT be inside the install directory. The NSIS uninstaller runs
    //    `RMDir /r $INSTDIR`, so data under it is deleted on uninstall.
    // 2. Portable builds should stay portable, but only when they say so — an
    //    installed app also sits in a writable directory, so "writable" is not
    //    evidence of "portable".
    //
    // Hence: explicit marker for portable, an out-of-tree directory otherwise.
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));

    if let Some(dir) = &exe_dir {
        // Portable: the zip ships this marker next to the exe.
        if dir.join("portable.marker").is_file() {
            let p = dir.join("workspace");
            if std::fs::create_dir_all(&p).is_ok() {
                say!("portable.marker → {}", p.display());
                return p;
            }
        }
    }
    say!("exe_dir = {:?}", exe_dir);

    // Installed (or unwritable) → a sibling of the install directory, never a
    // child of it. NSIS puts the binaries in `%LOCALAPPDATA%\AgentDesk`, so
    // `%LOCALAPPDATA%\AgentDeskData` survives an uninstall.
    let target = std::env::var("LOCALAPPDATA").ok().map(|local| {
        std::path::PathBuf::from(local)
            .join("AgentDeskData")
            .join("workspace")
    });

    if let (Some(dir), Some(target)) = (&exe_dir, &target) {
        let legacy = dir.join("workspace");
        let legacy_db = legacy.join("agentdesk.db");
        let target_db = target.join("agentdesk.db");
        say!("legacy db = {}", legacy_db.is_file());
        say!("target db = {}", target_db.is_file());

        if legacy_db.is_file() && !target_db.is_file() {
            // Move the contents rather than the directory: the target may already
            // exist (an earlier run created it empty), and renaming a directory
            // onto an existing directory fails on Windows.
            if move_legacy_into(&legacy, target) {
                say!("migrated {} → {}", legacy.display(), target.display());
            } else {
                say!(
                    "migrate failed; staying at {} (uninstall would delete it)",
                    legacy.display()
                );
                return legacy;
            }
        } else if legacy_db.is_file() && target_db.is_file() {
            // Two databases. Never guess which one holds the real audit trail.
            say!(
                "both {} and {} exist — using the target and leaving the legacy copy untouched",
                legacy.display(),
                target.display()
            );
        }
    }

    if let Some(p) = target {
        match std::fs::create_dir_all(&p) {
            Ok(()) => {
                say!("localappdata → {}", p.display());
                return p;
            }
            Err(e) => say!("create_dir_all({}) failed: {e}", p.display()),
        }
    } else {
        say!("LOCALAPPDATA is not set");
    }

    // Last resort: next to the binary.
    if let Some(dir) = exe_dir {
        let p = dir.join("workspace");
        if std::fs::create_dir_all(&p).is_ok() {
            return p;
        }
    }

    std::path::PathBuf::from("workspace")
}

pub(crate) fn workspace_dir() -> std::path::PathBuf {
    workspace_dir_inner()
}

/// Move a legacy in-install-dir workspace into the out-of-tree data directory.
///
/// Entry by entry, because the target may already exist and Windows refuses to
/// rename a directory onto one. Returns false if anything could not be moved, so
/// the caller can stay put rather than silently split the data across two dirs.
fn move_legacy_into(legacy: &std::path::Path, target: &std::path::Path) -> bool {
    if std::fs::create_dir_all(target).is_err() {
        return false;
    }
    let Ok(entries) = std::fs::read_dir(legacy) else {
        return false;
    };

    let mut ok = true;
    for entry in entries.flatten() {
        let dst = target.join(entry.file_name());
        if dst.exists() {
            continue; // never overwrite whatever is already there
        }
        if std::fs::rename(entry.path(), &dst).is_err() {
            ok = false;
        }
    }

    // only succeeds when every entry moved out
    if ok {
        let _ = std::fs::remove_dir(legacy);
    }
    ok
}

fn json_ok(v: Value) -> impl IntoResponse {
    (StatusCode::OK, Json(v))
}

fn err(status: StatusCode, msg: &str) -> impl IntoResponse {
    // One envelope for the whole API. Two shapes (`{error}` vs `{error,code}`)
    // is the kind of inconsistency that only shows up when a client tries to
    // branch on the failure kind.
    let code = match status {
        StatusCode::BAD_REQUEST => "bad_request",
        StatusCode::NOT_FOUND => "not_found",
        StatusCode::CONFLICT => "conflict",
        StatusCode::SERVICE_UNAVAILABLE => "unavailable",
        _ => "internal",
    };
    (status, Json(json!({ "error": msg, "code": code })))
}

/* ───────────────────────────── handlers ──────────────────────────── */

async fn health(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    json_ok(json!({
        "ok": true,
        "policy": "never_ask",
        "mode": e.mode().as_str(),
        "opencode": e.opencode_path,
        "uptimeMs": now_ms() - e.boot_at,
            "slots": e.config().max_concurrent_jobs.max(1),
            "running": e.gate.running(),
            "waiting": e.gate.waiting(),
            "active": e.active_count(),
            "whitelistDenied": e.whitelist_denied.load(std::sync::atomic::Ordering::Relaxed),
        }))
}

async fn list_candidates(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let jobs = e.candidates();
    json_ok(json!({ "candidates": jobs, "total": jobs.len() }))
}

/// 按 `incidentId` 分组；没有 incidentId 的任务各算一个 solo（`solo:JOB-x`）。
///
/// 不在这里做归并判断——归并在 ingest 时做完了，这个接口只负责"看得到"。
async fn list_incidents(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    fn severity_rank(s: &str) -> usize {
        match s {
            "critical" => 4,
            "high" => 3,
            "medium" => 2,
            "low" => 1,
            _ => 0,
        }
    }

    let mut groups: std::collections::BTreeMap<String, Vec<crate::engine::model::Job>> =
        Default::default();
    for j in e.db.summary_jobs(0,false) {
        let key = j
            .incident_id
            .clone()
            .unwrap_or_else(|| format!("solo:{}", j.id));
        groups.entry(key).or_default().push(j);
    }

    let incidents: Vec<Value> = groups
        .into_iter()
        .map(|(id, jobs)| {
            let mut entities: Vec<String> = Vec::new();
            for j in &jobs {
                for e in j.triage.as_ref().map(|t| t.entities.clone()).unwrap_or_default() {
                    if !entities.iter().any(|x| x == &e) {
                        entities.push(e);
                    }
                }
            }
            let first = jobs.iter().map(|j| j.created_at).min().unwrap_or(0);
            let last = jobs.iter().map(|j| j.created_at).max().unwrap_or(0);
            let severity = jobs
                .iter()
                .filter_map(|j| j.severity.clone())
                .max_by_key(|s| severity_rank(s));
            json!({
                "id": id,
                "merged": jobs.len() > 1,
                "jobs": jobs.len(),
                "jobIds": jobs.iter().map(|j| j.id.clone()).collect::<Vec<_>>(),
                "entities": entities,
                "firstAt": first,
                "lastAt": last,
                "severity": severity,
            })
        })
        .collect();

    json_ok(json!({ "incidents": incidents, "total": incidents.len() }))
}

async fn promote_candidate(
    State(e): State<Arc<Engine>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match e.promote_candidate(&id) {
        Ok(job) => json_ok(json!({ "job": job })).into_response(),
        Err(msg) => err(StatusCode::NOT_FOUND, &msg).into_response(),
    }
}

async fn dismiss_candidate(
    State(e): State<Arc<Engine>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match e.dismiss_candidate(&id) {
        Ok(job) => json_ok(json!({ "job": job })).into_response(),
        Err(msg) => err(StatusCode::NOT_FOUND, &msg).into_response(),
    }
}

async fn list_jobs(State(e):State<Arc<Engine>>,Query(q):Query<HashMap<String,String>>)->impl IntoResponse{
    let get=|key:&str|q.get(key).map(String::as_str).unwrap_or("");
    let limit=if q.contains_key("limit"){get("limit").parse::<i64>().unwrap_or(50).clamp(1,200)}else{-1};
    let offset=get("offset").parse::<i64>().unwrap_or(0).max(0);
    let state=match get("state"){"all"=>"",s=>s};
    match e.db.job_page(state,get("q").trim(),get("incident"),offset,limit){
        Ok(page)=>json_ok(page).into_response(),
        Err(msg)=>err(StatusCode::INTERNAL_SERVER_ERROR,&msg).into_response(),
    }
}

async fn get_job(State(e): State<Arc<Engine>>, Path(id): Path<String>) -> impl IntoResponse {
    let Some(job) = e.db.job(&id) else {
        return err(StatusCode::NOT_FOUND, "job not found").into_response();
    };
    let events = e.db.events(&id, 0);
    let decisions: Vec<Value> = e
        .db
        .decisions(300)
        .into_iter()
        .filter(|d| d.job_id == id)
        .filter_map(|d| serde_json::to_value(d).ok())
        .collect();
    json_ok(json!({ "brief":super::sink::brief(&job),"job": job, "events": events, "decisions": decisions })).into_response()
}

/// 任务快照（服务端落盘的评测输入）。界面用它展示日志证据：时间线、
/// 关联键、黑匣子差异。快照可能还没写（任务未结束），所以 404 是正常状态。
async fn job_snapshot(State(e): State<Arc<Engine>>, Path(id): Path<String>) -> impl IntoResponse {
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return err(StatusCode::BAD_REQUEST, "invalid job id").into_response();
    }
    let path = e.workspace.join("snapshots").join(format!("{id}.json"));
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return err(StatusCode::NOT_FOUND, "snapshot not written yet").into_response();
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(v) => json_ok(v).into_response(),
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "snapshot is not valid JSON").into_response(),
    }
}

/// 历史库状态：条数、模式、文件路径。只读。
async fn history_stats(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let cfg = e.config();
    let count = e.history.read().unwrap().len();
    json_ok(json!({
        "ok": true,
        "count": count,
        "mode": cfg.history_mode,
        "file": cfg.history_file,
    }))
    .into_response()
}

/// 重新加载历史库（改了 JSONL 之后不用重启）。
async fn history_reload(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    match e.reload_history() {
        Ok(n) => json_ok(json!({ "ok": true, "count": n })).into_response(),
        Err(msg) => err(StatusCode::BAD_REQUEST, &msg).into_response(),
    }
}

async fn cancel_job(State(e): State<Arc<Engine>>, Path(id): Path<String>) -> impl IntoResponse {
        if e.cancel_job(&id) {
            json_ok(json!({ "ok": true })).into_response()
    } else {
        err(StatusCode::NOT_FOUND, "job not found").into_response()
    }
}

async fn retry_job(State(e): State<Arc<Engine>>, Path(id): Path<String>) -> impl IntoResponse {
    let Some(previous)=e.db.job(&id) else{return err(StatusCode::NOT_FOUND,"任务不存在").into_response()};
    if !previous.state.is_terminal()||e.is_paused(){return err(StatusCode::CONFLICT,"仅可重跑已结束任务，且引擎须在运行").into_response()}
    if previous.kind=="log"&&previous.input_files.is_empty(){return err(StatusCode::CONFLICT,"旧任务缺少附件清单，请重新提交").into_response()}
    let conv=Engine::rebuild_conv(&previous);
    let job=e.create_job(&conv,&super::rules::TriggerHit{kind:"manual".into(),rule_id:id.clone(),label:"本机重跑".into(),score:0});
    let next=job.id.clone();
    e.dispatch(job,conv);
    json_ok(json!({"ok":true,"id":next})).into_response()
}

async fn job_events(
    State(e): State<Arc<Engine>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Sse<impl futures::Stream<Item = Result<Event, Infallible>>> {
    let from = q
        .get("from")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);

    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<String>();

    for ev in e.db.events(&id, from) {
        let _ = tx.send(ev.to_string());
    }

    let mut bus = e.bus.subscribe();
    let want = id.clone();
    tokio::spawn(async move {
        loop {
            match bus.recv().await {
                Ok(msg) => {
                    if msg.job_id.as_deref() == Some(want.as_str()) && tx.send(msg.data).is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    });

    let stream = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|data| (Ok::<_, Infallible>(Event::default().data(data)), rx))
    });

    Sse::new(stream).keep_alive(KeepAlive::default())
}

async fn global_stream(
    State(e): State<Arc<Engine>>,
) -> Sse<impl futures::Stream<Item = Result<Event, Infallible>>> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let mut bus = e.bus.subscribe();
    tokio::spawn(async move {
        loop {
            match bus.recv().await {
                Ok(msg) => {
                    if tx.send(msg.data).is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    });
    let stream = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|data| (Ok::<_, Infallible>(Event::default().data(data)), rx))
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

async fn policy_rules(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let mut rules = e.policy_rules.read().unwrap().clone();
    rules.sort_by_key(|r| r.order);
    json_ok(json!({ "mode": "never_ask", "rules": rules }))
}

async fn toggle_policy_rule(
    State(e): State<Arc<Engine>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    if id == "pr-default" {
        return err(StatusCode::BAD_REQUEST, "兜底规则不可关闭").into_response();
    }
    let mut rules = e.policy_rules.write().unwrap();
    if let Some(r) = rules.iter_mut().find(|r| r.id == id) {
        r.enabled = !r.enabled;
        let enabled = r.enabled;
        let label = r.label.clone();
        let snapshot = rules.clone();
        drop(rules);
        e.db.save_policy_rules(&snapshot);
        e.log(
            "info",
            &format!("policy rule {id} {}", if enabled { "enabled" } else { "disabled" }),
        );
        json_ok(json!({ "ok": true, "label": label, "enabled": enabled })).into_response()
    } else {
        err(StatusCode::NOT_FOUND, "rule not found").into_response()
    }
}

async fn decisions(
    State(e): State<Arc<Engine>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let verdict = q.get("verdict").cloned().unwrap_or_else(|| "all".into());
    let job_id = q.get("jobId").cloned();
    let mut list = e.db.decisions(300);
    if verdict != "all" {
        list.retain(|d| d.verdict.as_str() == verdict);
    }
    if let Some(j) = job_id {
        list.retain(|d| d.job_id == j);
    }
    let stats = policy_stats(&e);
    json_ok(json!({
        "mode": "never_ask",
        "decisions": list,
        "total": list.len(),
        "stats": stats,
    }))
}

async fn flag_decision(
    State(e): State<Arc<Engine>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let mut flagged = false;
    e.db.update_decision(&id, |d| {
        d.flagged = !d.flagged;
        flagged = d.flagged;
    });
    e.log("warn", &format!("decision {id} flagged={flagged}"));
    json_ok(json!({ "ok": true, "flagged": flagged }))
}

async fn trigger_rules(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    json_ok(json!({ "rules": e.trigger_rules.read().unwrap().clone() }))
}

async fn patch_trigger_rule(
    State(e): State<Arc<Engine>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mut rules = e.trigger_rules.write().unwrap();
    let Some(rule) = rules.iter_mut().find(|r| r.id == id) else {
        return err(StatusCode::NOT_FOUND, "rule not found").into_response();
    };
    if let Some(v) = body.get("enabled").and_then(|v| v.as_bool()) {
        rule.enabled = v;
    }
    if let Some(v) = body.get("weight").and_then(|v| v.as_i64()) {
        rule.weight = v as i32;
    }
    if let Some(v) = body.get("cooldownSec").and_then(|v| v.as_u64()) {
        rule.cooldown_sec = v as u32;
    }
    let snapshot = rules.clone();
    drop(rules);
    e.db.save_trigger_rules(&snapshot);
    e.log("info", &format!("trigger rule {id} updated"));
    json_ok(json!({ "ok": true })).into_response()
}

async fn dryrun(State(e): State<Arc<Engine>>, Json(body): Json<Value>) -> impl IntoResponse {
    let rules = e.trigger_rules.read().unwrap().clone();
    let ids: Vec<String> = body
        .get("ruleIds")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_else(|| {
            rules
                .iter()
                .filter(|r| r.enabled)
                .map(|r| r.id.clone())
                .collect()
        });
    let mut out = super::rules::dry_run(&rules, &ids);
    if let Some(o) = out.as_object_mut() {
        o.remove("_internal");
    }
    json_ok(out)
}

async fn list_skills(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    json_ok(json!({ "skills": e.skills.read().unwrap().clone() }))
}

/* ── extension hooks ─────────────────────────────────────────────── */

/// Re-scan the skills directory without restarting the engine.
async fn reload_skills(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    e.reload_skills();
    let skills = e.skills.read().unwrap().clone();
    json_ok(json!({ "ok": true, "count": skills.len(), "skills": skills }))
}

async fn get_config(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    json_ok(json!({
        "config": e.config(),
        "acpCommand": e.acp_command().map(|(p, a)| {
            let mut v = vec![p];
            v.extend(a);
            v.join(" ")
        }),
        "env": {
            "AGENTDESK_ACP_CMD": std::env::var("AGENTDESK_ACP_CMD").ok(),
            "AGENTDESK_SKILLS_DIR": std::env::var("AGENTDESK_SKILLS_DIR").ok(),
            "AGENTDESK_WORKSPACE": std::env::var("AGENTDESK_WORKSPACE").ok(),
            "OPENCODE_BIN": std::env::var("OPENCODE_BIN").ok(),
        },
        "skillsDir": super::skills::resolve_skills_dir().map(|p| p.to_string_lossy().to_string()),
        "workspace": e.workspace.to_string_lossy(),
    }))
}

async fn set_config(
    State(e): State<Arc<Engine>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    e.update_config(body);
    json_ok(json!({ "ok": true, "config": e.config() })).into_response()
}

/// Export the audit trail as JSONL — the artifact you hand to a postmortem.
async fn export_audit(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let mut out = String::new();
    for d in e.db.decisions(1000) {
        if let Ok(line) = serde_json::to_string(&d) {
            out.push_str(&line);
            out.push('\n');
        }
    }
    (
        StatusCode::OK,
        [("content-type", "application/x-ndjson; charset=utf-8")],
        out,
    )
        .into_response()
}

async fn agent_info(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    json_ok(json!({
        "mode": e.mode().as_str(),
        "modes": ["skill", "opencode"],
        "opencodePath": e.opencode_path,
        "available": e.opencode_path.is_some(),
        "lastError": e.last_error.lock().unwrap().clone(),
        "skills": e.skills.read().unwrap().len(),
    }))
}

async fn set_agent_mode(
    State(e): State<Arc<Engine>>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let mode = body
        .get("mode")
        .and_then(|v| v.as_str())
        .map(AgentMode::parse)
        .unwrap_or(AgentMode::Skill);

    if mode == AgentMode::Opencode && e.opencode_path.is_none() {
        return Err(AppError::bad_request("未找到 opencode 可执行文件"));
    }
    e.set_mode(mode);
    Ok(Json(json!({ "ok": true, "mode": mode.as_str() })))
}

/// Force a poll of every enabled chat source (useful from the UI "拉取" button
/// and from tests that do not want to wait for the interval).
async fn chat_poll(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let handle = Arc::clone(&e);
    let accepted = tokio::task::spawn_blocking(move || handle.poll_chat_sources())
        .await
        .unwrap_or(0);
    json_ok(json!({ "ok": true, "accepted": accepted }))
}

async fn chat_sources(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let cfg = e.config();
    let cursor = e.source_cursor("folder");
    json_ok(json!({
        "configured": cfg.chat_source.as_str(),
        "inbox": cfg.chat_inbox,
        "outbox": cfg.chat_outbox,
        "pollMs": cfg.chat_poll_ms,
        "debounceMs": cfg.debounce_ms,
        "cursor": cursor,
        "processedKeys": e.db.processed_count(),
        "sinks": if cfg.webhook_url.is_some() {
            vec!["outbox", "webhook"]
        } else {
            vec!["outbox"]
        },
    }))
}

/* ── conversations / knowledge / commands ─────────────────────────── */

async fn conversations(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let book = e.conversations.lock().unwrap();
    let snap = book.snapshot(now_ms());
    json_ok(json!({
        "open": snap.len(),
        "pending": snap.iter().map(|(_, n, _)| *n).sum::<usize>(),
        "debounceMs": e.config().debounce_ms,
        "paused": e.is_paused(),
        "items": snap
            .into_iter()
            .map(|(key, count, idle)| json!({
                "key": key, "messages": count, "idleMs": idle
            }))
            .collect::<Vec<_>>(),
    }))
}

async fn knowledge_search(
    State(e): State<Arc<Engine>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let question = q.get("q").cloned().unwrap_or_default();
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(8)
        .clamp(1, 50);
    let citations = super::knowledge::search(&e, &question, limit);
    json_ok(json!({
        "query": question,
        "terms": super::knowledge::tokens(&question),
        "count": citations.len(),
        "citations": citations,
    }))
}

async fn knowledge_health(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    json_ok(json!({ "roots": super::knowledge::health(&e) }))
}

/* ── logs ─────────────────────────────────────────────────────────── */

/// Structured records from SQLite (filterable, survives restarts).
async fn logs_query(
    State(e): State<Arc<Engine>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(200)
        .clamp(1, 2000);
    let level = q.get("level").map(|s| s.as_str()).filter(|s| *s != "all");
    let needle = q.get("q").map(|s| s.as_str()).filter(|s| !s.trim().is_empty());

    let items = e.db.system_events_where(limit, level, needle);
    json_ok(json!({
        "items": items,
        "count": items.len(),
        "level": e.logger.level().as_str(),
        "file": e.logger.current_path().to_string_lossy(),
    }))
}

/// Raw tail of the current JSONL file — fastest possible "what just happened".
async fn logs_tail(
    State(e): State<Arc<Engine>>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let lines = q
        .get("lines")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(200)
        .clamp(1, 5000);
    let tail = e.logger.tail(lines);
    json_ok(json!({
        "lines": tail,
        "count": tail.len(),
        "file": e.logger.current_path().to_string_lossy(),
    }))
}

async fn logs_files(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    json_ok(json!({
        "dir": e.logger.dir().to_string_lossy(),
        "level": e.logger.level().as_str(),
        "files": e.logger.files(),
    }))
}

async fn logs_file(
    State(e): State<Arc<Engine>>,
    Path(name): Path<String>,
) -> axum::response::Response {
    match e.logger.read_file(&name) {
        Some(body) => (
            StatusCode::OK,
            [("content-type", "application/x-ndjson; charset=utf-8")],
            body,
        )
            .into_response(),
        None => err(StatusCode::NOT_FOUND, "log file not found").into_response(),
    }
}

async fn logs_set_level(
    State(e): State<Arc<Engine>>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let raw = body
        .get("level")
        .and_then(|v| v.as_str())
        .ok_or_else(|| AppError::bad_request("level required"))?;
    let level = super::logging::Level::parse(raw);
    e.logger.set_level(level);
    e.log_ctx(
        super::logging::Level::Info,
        "engine",
        format!("log level changed to {}", level.as_str()),
        None,
        None,
        json!({ "level": level.as_str() }),
    );
    Ok(Json(json!({ "ok": true, "level": level.as_str() })))
}

/* ── updates ──────────────────────────────────────────────────────── */

/// Compare the configured manifest against this build.
///
/// Reports only. Applying an update needs a signing keypair (the installer is
/// verified before it runs), which is an operator decision — see docs/updates.md.
async fn check_update(State(e): State<Arc<Engine>>) -> ApiResult<Json<Value>> {
    let endpoint = e
        .config()
        .update_endpoint
        .ok_or_else(|| AppError::bad_request("未配置 updateEndpoint（POST /api/config）"))?;

    let raw = super::update::fetch(&endpoint).map_err(AppError::internal)?;
    let manifest: Value = serde_json::from_str(&raw)
        .map_err(|err| AppError::internal(format!("更新清单不是合法 JSON: {err}")))?;

    let current = env!("CARGO_PKG_VERSION").to_string();
    let latest = manifest
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    Ok(Json(json!({
        "current": current,
        "latest": latest,
        "updateAvailable": super::update::is_newer(&latest, &current),
        "notes": manifest.get("notes"),
        "downloadUrl": manifest.get("url"),
        "endpoint": endpoint,
        "installSupported": false,
        "installNote": "安装需代码签名私钥 + tauri-plugin-updater，见 docs/updates.md",
    })))
}

/* ── schema / migration ───────────────────────────────────────────── */

async fn schema_info(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let report = e.db.migration_report();
    json_ok(json!({
        "version": e.db.schema_version(),
        "target": super::migrate::SCHEMA_VERSION,
        "healthy": report.as_ref().map(|r| r.errors.is_empty()).unwrap_or(true),
        "migration": report,
        "backups": e.db.backups(),
        "configNotes": e.config_notes.lock().unwrap().clone(),
        "dbPath": e.db.path().to_string_lossy(),
    }))
}

async fn schema_validate(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let v = e.db.validate();
    json_ok(json!({
        "ok": v.errors.is_empty(),
        "errors": v.errors,
        "warnings": v.warnings,
    }))
}

/// Take a manual backup — the thing to do before a risky config change.
async fn schema_backup(State(e): State<Arc<Engine>>) -> ApiResult<Json<Value>> {
    let version = e.db.schema_version();
    match super::migrate::backup(e.db.path(), version) {
        Ok(dir) => {
            e.log("info", &format!("manual backup → {}", dir.display()));
            Ok(Json(json!({ "ok": true, "path": dir.to_string_lossy() })))
        }
        Err(err) => Err(AppError::internal(err)),
    }
}

/// Run an operator command out of band (used by tests and the UI's command box).
async fn run_command(State(e): State<Arc<Engine>>, Json(body): Json<Value>) -> ApiResult<Json<Value>> {
    let text = body
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cfg = e.config();
    let Some(cmd) = super::commands::parse(&cfg.command_prefix, &text) else {
        return Err(AppError::bad_request("不是可识别的命令"));
    };
    let msg = ChatMessage {
        id: format!("cmd_{}", now_ms()),
        channel: body
            .get("channel")
            .and_then(|v| v.as_str())
            .unwrap_or("#ops-db")
            .to_string(),
        author: ChatAuthor {
            id: body
                .get("authorId")
                .and_then(|v| v.as_str())
                .unwrap_or("U000")
                .to_string(),
            name: body
                .get("author")
                .and_then(|v| v.as_str())
                .unwrap_or("operator")
                .to_string(),
        },
        text,
        mentions: false,
        attachments: vec![],
        at: now_ms(),
    };
    if !cfg.is_admin(&msg.author.id){return Err(AppError::bad_request("无命令执行权限"))}
    match super::commands::execute(&e, &msg, &cmd) {
        Some(reply) => Ok(Json(json!({
            "ok": true, "command": cmd.name, "reply": reply
        }))),
        None => Err(AppError::bad_request(format!("未知命令 /{}", cmd.name))),
    }
}

async fn chat_messages(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    json_ok(json!({ "messages": e.db.messages(50) }))
}

/// 并发场景下 now_ms() 会撞车：同一毫秒的多条消息拿到相同 id，被 ingest 当成重复丢弃。
static MSG_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

async fn evolution(State(e): State<Arc<Engine>>, Json(body): Json<Value>) -> impl IntoResponse {
    match tokio::task::spawn_blocking(move || super::evolution::execute(&e,body)).await {
        Ok(Ok(v)) => json_ok(v).into_response(),
        Ok(Err(reason)) => err(StatusCode::BAD_REQUEST,&reason).into_response(),
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR,"复盘线程中断").into_response(),
    }
}

async fn evaluation(State(e):State<Arc<Engine>>,Json(body):Json<Value>)->impl IntoResponse{
    match tokio::task::spawn_blocking(move||super::evaluation::execute(&e,body)).await{
        Ok(Ok(v))=>json_ok(v).into_response(),
        Ok(Err(reason))=>err(StatusCode::BAD_REQUEST,&reason).into_response(),
        Err(_)=>err(StatusCode::INTERNAL_SERVER_ERROR,"评测线程中断").into_response(),
    }
}

async fn studio(State(e):State<Arc<Engine>>,Json(body):Json<Value>)->impl IntoResponse{
    match tokio::task::spawn_blocking(move||super::site::studio(&e,body)).await{
        Ok(Ok(v))=>json_ok(v).into_response(),
        Ok(Err(msg))=>err(StatusCode::BAD_REQUEST,&msg).into_response(),
        Err(_)=>err(StatusCode::INTERNAL_SERVER_ERROR,"操作失败").into_response()
    }
}
async fn upload_log(State(e):State<Arc<Engine>>,Query(q):Query<HashMap<String,String>>,body:axum::body::Body)->impl IntoResponse{
    let name=q.get("name").map(String::as_str).unwrap_or("");
    if name.is_empty()||name.len()>180||name.contains(['/', '\\',':'])||name.starts_with('.'){return err(StatusCode::BAD_REQUEST,"文件名或内容无效").into_response()}
    let folder=format!("upload-{}-{}",now_ms(),MSG_SEQ.fetch_add(1,std::sync::atomic::Ordering::Relaxed));
    let root=e.workspace.join("logs").join(&folder);
    use futures::StreamExt;
    use tokio::io::AsyncWriteExt;
    if let Err(reason)=tokio::fs::create_dir(&root).await{
        return err(StatusCode::BAD_REQUEST,&reason.to_string()).into_response()
    }
    let target=root.join(name);
    let result:Result<(),String>=async{
        let mut out=tokio::fs::File::create(&target).await.map_err(|e|e.to_string())?;
        let mut stream=body.into_data_stream();
        let mut size=0u64;
        while let Some(chunk)=stream.next().await{
            let chunk=chunk.map_err(|e|e.to_string())?;
            size+=chunk.len() as u64;
            if size>1024*1024*1024{return Err("单文件超过 1 GiB，请放入工作区 logs 目录".into())}
            out.write_all(&chunk).await.map_err(|e|e.to_string())?;
        }
        if size==0{return Err("文件为空".into())}
        out.flush().await.map_err(|e|e.to_string())
    }.await;
    if let Err(reason)=result{
        let _=tokio::fs::remove_file(&target).await;
        let _=tokio::fs::remove_dir(&root).await;
        return err(StatusCode::BAD_REQUEST,&reason).into_response()
    }
    json_ok(json!({"name":format!("{folder}/{name}")})).into_response()
}
async fn manual(State(e):State<Arc<Engine>>,Json(body):Json<Value>)->impl IntoResponse{
    submit(e,body,true)
}
async fn chat_send(
    State(e): State<Arc<Engine>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    submit(e,body,false)
}
fn submit(e:Arc<Engine>,body:Value,manual:bool)->axum::response::Response{
    let text = body
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if text.trim().is_empty() {
        return err(StatusCode::BAD_REQUEST, "text required").into_response();
    }
    let channel = body
        .get("channel")
        .and_then(|v| v.as_str())
        .unwrap_or("#ops-db")
        .to_string();
    let author = body
        .get("author")
        .and_then(|v| v.as_str())
        .unwrap_or("李维")
        .to_string();
    // 会话键 = channel:authorId，压测/多用户模拟必须能指定 id；
    // 不传时保持旧行为（U102）。
    let author_id = body
        .get("authorId")
        .and_then(|v| v.as_str())
        .unwrap_or("U102")
        .to_string();
    let client_case_id = body
        .get("clientCaseId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    let mut attachments = Vec::new();
    if body.get("withLog").and_then(|v| v.as_bool()).unwrap_or(false) {
        if let Ok(att) = write_demo_log(&e) {
            attachments.push(att);
        }
    }
    // allow the caller to attach an existing file
    for name in body.get("attach").and_then(|v| v.as_str()).into_iter().chain(body["files"].as_array().into_iter().flatten().filter_map(Value::as_str)) {
        if attachments.len()>=16{return err(StatusCode::BAD_REQUEST,"最多 16 个附件").into_response()}
        // 只允许 logs 下的相对文件名；绝对路径 / ../ 一律拒绝（否则能读任意文件）
        let path = match super::attachment::resolve_log_path(&e.workspace, name) {
            Ok(p) => p,
            Err(reason) => {
                return err(StatusCode::BAD_REQUEST, &format!("attach 非法：{reason}"))
                    .into_response();
            }
        };
        if let Ok(meta) = std::fs::metadata(&path) {
            attachments.push(Attachment {
                name: name.to_string(),
                path: format!("logs/{name}"),
                size_bytes: meta.len(),
                mime: "text/plain".into(),
            });
        }
    }

    let msg = ChatMessage {
        // 并发下 now_ms() 会撞车：同一毫秒的多条消息拿到相同 id，
        // 被 ingest 当成重复丢弃（10 条只到 3 条）。加进程内序号。
        id: format!(
            "msg_{}_{}",
            now_ms(),
            MSG_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ),
        channel,
        author: ChatAuthor {
            id: author_id,
            name: author,
        },
        mentions: text.contains("@AgentDesk"),
        text,
        attachments,
        at: now_ms(),
    };
    if manual{
        if e.is_paused(){return err(StatusCode::CONFLICT,"引擎暂停中").into_response()}
        let mut msg=msg;
        msg.channel="local".into();
        msg.author=ChatAuthor{id:"local".into(),name:"本机用户".into()};
        let case_title: String = msg
            .text
            .lines()
            .next()
            .unwrap_or("手动诊断")
            .chars()
            .take(120)
            .collect();
        let conv=super::conversation::Conversation{key:msg.id.clone(),channel:msg.channel.clone(),author:Requester{id:"local".into(),name:"本机用户".into()},opened_at:msg.at,last_at:msg.at,messages:vec![msg]};
        let job=e.create_job(&conv,&super::rules::TriggerHit{kind:"manual".into(),rule_id:"local".into(),label:"手动诊断".into(),score:0});
        let id=job.id.clone();
        // Unified problem record: when the caller supplies its local case id,
        // register/refresh that canonical workbench case with this real JOB id
        // atomically enough (same request) so every real diagnostic submission
        // is visible in /api/workbench/cases without a second client round-trip.
        let mut linked = false;
        if !client_case_id.is_empty() && workbench_case_valid_id(&client_case_id) {
            linked = workbench_case_store(&e, &json!({
                "id": client_case_id,
                "title": case_title,
                "status": "running",
                "source": "手动诊断",
                "realJobId": id,
            })).is_ok();
        }
        e.dispatch(job, conv);
        return json_ok(json!({"id":id,"caseLinked":linked})).into_response()
    }
    // Simulated chat carries caller-supplied identity, never administrative authority.
    if let Some(cmd)=super::commands::parse(&e.config().command_prefix,&msg.text){
        if cmd.name!="help"{return err(StatusCode::FORBIDDEN,"模拟入口不接受操作员命令").into_response()}
    }
    e.ingest(msg);
    json_ok(json!({ "ok": true })).into_response()
}

async fn chat_demo(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let att = write_demo_log(&e).ok();
    let msg = ChatMessage {
        id: format!("msg_{}", now_ms()),
        channel: "#ops-db".into(),
        author: ChatAuthor {
            id: "U102".into(),
            name: "李维".into(),
        },
        mentions: true,
        text: "@AgentDesk 订单库从 13:58 开始连接池打满，接口大面积 502，重启 pod 也没用，日志我传上来了，帮看下".into(),
        attachments: att.into_iter().collect(),
        at: now_ms(),
    };
    let has_attach = !msg.attachments.is_empty();
    e.ingest(msg);
    json_ok(json!({ "ok": true, "attached": has_attach })).into_response()
}

/* ─────────────────────── metrics & system ────────────────────────── */

fn policy_stats(e: &Engine) -> Value {
    policy_window(&e.db.decisions(1000))
}
fn policy_window(ds:&[PolicyDecision])->Value{
    let total = ds.len().max(1);
    let allow = ds.iter().filter(|d| d.verdict == Verdict::Allow).count();
    let deny = ds.iter().filter(|d| d.verdict == Verdict::Deny).count();
    let redirect = ds
        .iter()
        .filter(|d| d.verdict == Verdict::DenyRedirect)
        .count();
    let non_allow: Vec<_> = ds.iter().filter(|d| d.verdict != Verdict::Allow).collect();
    let recovered = non_allow.iter().filter(|d| d.outcome == "recovered").count();
    let mut decided: Vec<u64> = ds.iter().map(|d| d.decided_us).collect();
    decided.sort_unstable();

    json!({
        "mode": "never_ask",
        "allow": allow,
        "deny": deny,
        "redirect": redirect,
        "total": ds.len(),
        "medianDecidedMs": decided.get(decided.len() / 2).map(|v| (*v as f64) / 1000.0).unwrap_or(0.0),
        "recoveryRate": if non_allow.is_empty() { 0.0 } else {
            ((recovered as f64 / non_allow.len() as f64) * 1000.0).round() / 10.0
        },
        "sampleRatio": allow as f64 / total as f64,
    })
}

async fn metrics(State(e): State<Arc<Engine>>, Query(_q): Query<HashMap<String, String>>) -> impl IntoResponse {
    let days:i32=match _q.get("range").map(String::as_str){Some("7d")=>7,Some("30d")=>30,_=>14};
    let day=86_400_000i64;
    let today=(now_ms()+28800000)/day*day-28800000;
    let start=today-i64::from(days-1)*day;
    let jobs:Vec<_>=e.db.summary_jobs(start,false);
    let ds:Vec<_>=e.db.decisions(1000).into_iter().filter(|d|d.at>=start).collect();
    let stats=policy_window(&ds);
    let mut durations: Vec<i64> = jobs.iter().filter_map(|j| j.duration_ms).collect();
    durations.sort_unstable();
    let p = |q: f64| -> i64 {
        if durations.is_empty() {
            0
        } else {
            let idx = ((durations.len() as f64 - 1.0) * q).round() as usize;
            durations[idx.min(durations.len() - 1)]
        }
    };

    let series: Vec<Value> = (0..days).rev().map(|i|{
        let from=today-i64::from(i)*day;
        let mut total=0;let mut failed=0;
        for j in &jobs{if (from..from+day).contains(&j.created_at){total+=1;if j.state==JobState::Failed{failed+=1}}}
        json!({"date":chrono_free_date(i),"total":total,"failed":failed})
    }).collect();
    let total=jobs.len();
    let done=jobs.iter().filter(|j|j.state==JobState::Done).count();
    let terminal=jobs.iter().filter(|j|j.state.is_terminal()).count();
    let mut states: Vec<Value> = Vec::new();
    for (key, label) in [
        ("done", "完成"),
        ("failed", "失败"),
        ("blocked", "策略拦截"),
        ("running", "运行中"),
        ("canceled", "取消"),
        ("queued", "排队"),("candidate","候选"),("matched","已匹配"),("received","已接收"),
    ] {
        let n = jobs.iter().filter(|j| j.state.as_str() == key).count();
        if n > 0 {
            states.push(json!({ "key": key, "label": label, "count": n }));
        }
    }

    let cost_per_job = if jobs.is_empty() {
        0.0
    } else {
        jobs.iter().map(|j| j.cost_usd).sum::<f64>() / jobs.len() as f64
    };


    let mut buckets = [0i64; 4];
    for d in &durations {
        let b = if *d < 60_000 {
            0
        } else if *d < 180_000 {
            1
        } else if *d < 300_000 {
            2
        } else {
            3
        };
        buckets[b] += 1;
    }
    let bucket_labels = ["0–1m", "1–3m", "3–5m", "> 5m"];

    let cost_by_channel: Vec<Value> = {
        let mut map: HashMap<String, (i64, f64,u64)> = HashMap::new();
        for j in &jobs {
            let e = map.entry(j.channel.clone()).or_insert((0, 0.0,0));
            e.0 += 1;
            e.1 += j.cost_usd;e.2+=u64::from(j.tokens.input)+u64::from(j.tokens.out);
        }
        let mut v: Vec<_> = map.into_iter().collect();
        v.sort_by(|a, b| b.1 .1.partial_cmp(&a.1 .1).unwrap_or(std::cmp::Ordering::Equal));
        v.into_iter()
            .take(5)
            .map(|(c, (n, cost,tokens))| json!({ "channel": c, "jobs": n, "tokens": tokens, "cost": cost }))
            .collect()
    };

    json_ok(json!({
        "scanner":e.reader.stats(),"range": format!("{days}d"),"capacity":e.config().max_concurrent_jobs,
        "totals": {
            "triggers": total,
            "successRate": (done as f64 / terminal.max(1) as f64 * 1000.0).round() / 10.0,
            "blockRate": ((jobs.iter().filter(|j| j.state == JobState::Blocked).count() as f64
                          / jobs.len().max(1) as f64) * 1000.0).round() / 10.0,
            "recoveryRate": stats["recoveryRate"],
            "costUsd": (cost_per_job * total as f64 * 100.0).round() / 100.0,
            "costPerRun": (cost_per_job * 1000.0).round() / 1000.0,
            "avgDurationMs": if durations.is_empty() { 0 } else { durations.iter().sum::<i64>() / durations.len() as i64 },
            "p50": p(0.5),
            "p95": p(0.95),
        },
        "series": series,
        "states": states,
        "durationBuckets": bucket_labels.iter().enumerate()
            .map(|(i, l)| json!({ "label": l, "count": buckets[i] })).collect::<Vec<_>>(),
        "costByChannel": cost_by_channel,
        "policy": stats,
        "decisionsTotal": ds.len(),
    }))
}

fn chrono_free_date(days_ago: i32) -> String {
    // dates without pulling in a date crate: derive from unix days
    let secs = now_ms() / 1000 + 28800 - (days_ago as i64) * 86_400;
    let days = secs / 86_400;
    let (y, m, d) = civil_from_days(days);
    format!("{m:02}/{d:02}")
        .replace("{y}", &y.to_string())
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

async fn system(State(e): State<Arc<Engine>>) -> impl IntoResponse {
    let jobs = e.db.summary_jobs(0,true);
    let active=e.gate.running();let cfg=e.config();
    let queued = jobs.iter().filter(|j| j.state == JobState::Queued).count();

    let pool: Vec<Value> = (0..cfg.max_concurrent_jobs)
        .map(|slot| {
            let job = jobs
                .iter()
                .find(|j| j.state == JobState::Running && j.slot == slot);
            match job {
                Some(j) => json!({
                    "slot": slot, "state": "busy", "pid": std::process::id(),
                    "jobId": j.id, "sessionId": j.acp_session_id,
                    "uptimeMs": now_ms() - j.started_at.unwrap_or(now_ms()),
                }),
                None => json!({
                    "slot": slot, "state": "idle", "pid": std::process::id(),
                    "jobId": null, "sessionId": null, "uptimeMs": 0,
                }),
            }
        })
        .collect();

    let stats = policy_stats(&e);
    let ds=e.db.decisions(1000);
    let mut times:Vec<_>=ds.iter().map(|d|d.decided_us).collect();times.sort_unstable();
    let p99=times.get(times.len()*99/100).copied().unwrap_or_default() as f64/1000.;

    json_ok(json!({
        "pool": pool,
        "queue": {
            "depth": queued, "running": active, "capacity": cfg.max_concurrent_jobs,
            "high": 0, "normal": queued, "low": 0, "rejectedToday": 0
        },
        "cli": {
            "status": "configured", "version": "builtin", "mode": cfg.chat_source.as_str(),
            "intervalMs": cfg.chat_poll_ms, "lastPollMsAgo": null, "latencyMs": null,
            "cursor": null, "fetchedToday": e.db.messages(500).len(),
            "duplicates": 0, "lastError": e.last_error.lock().unwrap().clone()
        },
        "policy": {
            "mode": "never_ask",
            "rulesActive": e.policy_rules.read().unwrap().iter().filter(|r| r.enabled).count(),
            "rulesTotal": e.policy_rules.read().unwrap().len(),
            "decisionsTotal": stats["total"],
            "decisionsPerMin": ds.iter().filter(|d|d.at>=now_ms()-60000).count(),
            "p99DecidedMs": p99,
            "humanInterventions": 0
        },
        "agent": {
            "mode": e.mode().as_str(),
            "opencodePath": e.opencode_path,
            "skills": e.skills.read().unwrap().len(),
        },
        "events": e.db.system_events(40),
        "uptimeMs": now_ms() - e.boot_at,
        "dbPath": e.workspace.join("agentdesk.db").to_string_lossy(),
    }))
}

/* ─────────────────────────── demo bootstrap ──────────────────────── */

fn write_demo_log(e: &Engine) -> Result<Attachment, String> {
    let dir = e.workspace.join("logs");
    std::fs::create_dir_all(&dir).map_err(|x| x.to_string())?;
    let name = format!("demo-{}-order-api.log",now_ms());
    let path = dir.join(&name);
    let body = DEMO_LOG;
    std::fs::write(&path, body).map_err(|x| x.to_string())?;
    Ok(Attachment {
        name: name.clone(),
        path: format!("logs/{name}"),
        size_bytes: body.len() as u64,
        mime: "text/plain".into(),
    })
}

fn bootstrap_demo(e: &Engine) {
    if e.db.has_jobs() {
        return;
    }
    // Make sure the skill files resolve; log where we looked on failure.
    if e.skills.read().unwrap().is_empty() {
        e.log(
            "warn",
            &format!(
                "未找到 skill 目录（已查找 {:?}）",
                super::skills::resolve_skills_dir()
            ),
        );
    }
    e.log("info", "workspace initialised");
}

const DEMO_LOG: &str = "\
2026-12-11T13:58:02.114Z INFO  order-api started pid=4821 version=2.14.3 replicas=5
2026-12-11T13:58:11.902Z WARN  hikari pool saturation 91% active=182 idle=12 waiting=36
2026-12-11T13:58:12.004Z ERROR jdbc: PostgreSQL: FATAL: remaining connection slots are reserved for non-replication superuser connections
2026-12-11T13:58:12.101Z ERROR request failed status=502 path=/api/orders/detail upstream=order-db
2026-12-11T13:59:20.553Z WARN  hikari pool saturation 96% active=192 idle=4 waiting=88
2026-12-11T13:59:44.220Z WARN  hikari pool saturation 100% active=200 idle=0 waiting=210
2026-12-11T14:00:02.778Z ERROR HikariPool-1 - Connection is not available, request timed out after 30000ms
2026-12-11T14:00:31.551Z ERROR jdbc: PostgreSQL: FATAL: remaining connection slots are reserved for non-replication superuser connections
2026-12-11T14:00:58.902Z ERROR request failed status=502 path=/api/orders/list upstream=order-db
2026-12-11T14:01:10.009Z INFO  cron ledger-reconcile started batch=37 rows=18420
2026-12-11T14:01:12.443Z WARN  transaction 67 opened, idle in transaction for 118s application_name=order-api-cron
2026-12-11T14:01:40.221Z WARN  transaction 71 opened, idle in transaction for 96s application_name=order-api-cron
2026-12-11T14:01:58.310Z ERROR request failed status=502 path=/api/orders/list upstream=order-db
2026-12-11T14:02:14.884Z ERROR HikariPool-1 - Connection is not available, request timed out after 30000ms
2026-12-11T14:02:31.007Z ERROR jdbc: PostgreSQL: FATAL: remaining connection slots are reserved for non-replication superuser connections
";
