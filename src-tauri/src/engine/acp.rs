//! ACP client — real Agent Client Protocol over stdio.
//!
//! Validated against `opencode acp` (v1.19.4). Protocol shape observed live:
//!
//! ```text
//! → initialize {protocolVersion, clientCapabilities, clientInfo}
//! ← result {protocolVersion, agentCapabilities, authMethods, agentInfo}
//! → session/new {cwd, mcpServers}
//! ← result {sessionId, configOptions[]}
//! → session/prompt {sessionId, prompt:[{type:"text", text}]}
//! ← notification session/update {sessionId, update:{sessionUpdate, ...}}
//! ← request      session/request_permission {toolCall, options[]}   (we must answer)
//! ← result {stopReason, usage}
//! ```
//!
//! Design notes:
//! * One agent process per job. ACP sessions are serial within a process, so
//!   concurrency comes from the process pool, not from multiplexing.
//! * `request_permission` is answered from a callback that runs our never-ask
//!   policy engine. It MUST answer synchronously — an unanswered request blocks
//!   the agent until it gives up.
//! * The reader runs on its own thread and is the only writer of `pending`.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

pub struct PermissionAnswer {
    pub allow: bool,
}

pub type UpdateHandler = Arc<dyn Fn(Value) + Send + Sync>;
pub type PermissionHandler = Arc<dyn Fn(&str, &str) -> PermissionAnswer + Send + Sync>;
/// Receives every line the agent writes to stderr.
pub type StderrHandler = Arc<dyn Fn(&str) + Send + Sync>;

pub struct AcpSession {
    child: Mutex<Child>,
    stdin: Arc<Mutex<std::process::ChildStdin>>,
    pending: Arc<Mutex<HashMap<i64, Sender<Value>>>>,
    next_id: AtomicI64,
    pub session_id: String,
    pub agent_name: String,
    pub agent_version: String,
}

impl Drop for AcpSession {
    fn drop(&mut self) {
        if let Ok(mut c) = self.child.lock() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl AcpSession {
    /// Spawn the agent and run the ACP handshake.
    pub fn start(
        program: &str,
        args: &[String],
        cwd: &str,
        on_update: UpdateHandler,
        on_permission: PermissionHandler,
    ) -> Result<Self, String> {
        Self::start_with_mcp(program, args, cwd, serde_json::json!([]), on_update, on_permission)
    }

    /// Same, but advertising client-provided MCP servers at `session/new`.
    ///
    /// This is the extension seam for giving the agent extra tools without
    /// touching the client: the engine passes whatever is configured in
    /// `config.mcpServers` straight through to the protocol.
    pub fn start_with_mcp(
        program: &str,
        args: &[String],
        cwd: &str,
        mcp_servers: Value,
        on_update: UpdateHandler,
        on_permission: PermissionHandler,
    ) -> Result<Self, String> {
        Self::start_full(program, args, cwd, mcp_servers, on_update, on_permission, None)
    }

    /// Full control, including where agent stderr goes.
    ///
    /// The engine passes a handler so those lines land in the same structured log
    /// as everything else; without it they would only reach a console that a
    /// packaged app does not have.
    pub fn start_full(
        program: &str,
        args: &[String],
        cwd: &str,
        mcp_servers: Value,
        on_update: UpdateHandler,
        on_permission: PermissionHandler,
        on_stderr: Option<StderrHandler>,
    ) -> Result<Self, String> {
        let mut cmd = Command::new(program);
        let is_gateway = std::env::var("AGENTDESK_GATEWAY_EXE").as_deref() == Ok(program)
            && args.first().map(String::as_str) == Some("acp");
        if !is_gateway {
            cmd.env_remove("GATEWAY_CLIENT_TOKEN");
        } else {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
        }
        cmd.args(args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        // NOTE: no CREATE_NO_WINDOW / DETACHED_PROCESS here. opencode is a
        // Bun-compiled binary and fails its own logger init
        // ("FileSystem.open ... opencode.log") when spawned without an inherited
        // console. A brief console flash on spawn is the lesser evil.
        //
        // agent 的数据目录隔离：默认 ~/.local/share/opencode 在本机不可写，
        // Bun 的 logger 初始化失败 → 一行输出都没有就 EOF。
        // 用 AGENTDESK_ACP_HOME 或 set_agent_home() 指到可写目录（通常是 workspace 下）。
        let home = AGENT_HOME
            .get()
            .cloned()
            .or_else(|| std::env::var("AGENTDESK_ACP_HOME").ok().map(std::path::PathBuf::from));
        if let Some(home) = home {
            for (k, v) in agent_env(&home) {
                if std::fs::create_dir_all(&v).is_ok() {
                    cmd.env(k, v);
                }
            }
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("spawn {program} failed: {e}"))?;

        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;

        let stdin = Arc::new(Mutex::new(stdin));
        let pending: Arc<Mutex<HashMap<i64, Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        // stderr → the engine log. Agent diagnostics are the first thing you
        // want when a session fails, and they used to go to a console nobody
        // looks at in a packaged app.
        if let Some(err) = child.stderr.take() {
            std::thread::spawn(move || {
                let reader = BufReader::new(err);
                for line in reader.lines().map_while(Result::ok) {
                    let line = line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    eprintln!("[acp] {line}");
                    match &on_stderr {
                        Some(handler) => handler(line),
                        None => super::logging::emit(
                            super::logging::Record::new(
                                super::logging::Level::Warn,
                                "acp.stderr",
                                line,
                            )
                            .redacted(),
                        ),
                    }
                }
            });
        }

        let session = Self {
            child: Mutex::new(child),
            stdin: stdin.clone(),
            pending: pending.clone(),
            next_id: AtomicI64::new(1),
            session_id: String::new(),
            agent_name: "agent".into(),
            agent_version: String::new(),
        };

        // reader thread
        let pending_r = pending.clone();
        std::thread::spawn(move || {
            // 观测点 1：reader 是否真的起来了
            super::logging::emit(
                super::logging::Record::new(
                    super::logging::Level::Info,
                    "acp.raw",
                    "reader thread started",
                )
                .redacted(),
            );
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            let mut seen: usize = 0;
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                // 观测点 2：原始 stdout 前 20 行（"一行都没有"和"有行但解析失败"要能区分）
                seen += 1;
                if seen <= 20 {
                    super::logging::emit(
                        super::logging::Record::new(
                            super::logging::Level::Debug,
                            "acp.raw",
                            format!("#{seen} {}", trimmed.chars().take(200).collect::<String>()),
                        )
                        .redacted(),
                    );
                }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };

                let has_id = msg.get("id").is_some();
                let method = msg.get("method").and_then(|m| m.as_str()).map(String::from);

                // response to one of our requests
                if has_id && method.is_none() {
                    let id = msg.get("id").and_then(|v| v.as_i64()).unwrap_or(-1);
                    // never hold the lock across the send
                    let tx = pending_r.lock().ok().and_then(|mut m| m.remove(&id));
                    if let Some(tx) = tx {
                        let payload = msg.get("result").cloned().unwrap_or_else(|| {
                            json!({ "error": msg.get("error").cloned().unwrap_or(Value::Null) })
                        });
                        let _ = tx.send(payload);
                    }
                    continue;
                }

                match method.as_deref() {
                    Some("session/update") => {
                        if let Some(u) = msg.pointer("/params/update").cloned() {
                            on_update(u);
                        }
                    }
                    Some("session/request_permission") => {
                        let tool_call = msg.pointer("/params/toolCall").cloned().unwrap_or(Value::Null);
                        let title = tool_call
                            .get("title")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let raw = tool_call.get("rawInput").cloned().unwrap_or(Value::Null);
                        let arg = raw
                            .get("command")
                            .and_then(|v| v.as_str())
                            .or_else(|| raw.get("path").and_then(|v| v.as_str()))
                            .map(String::from)
                            .unwrap_or_else(|| raw.to_string());
                        let name = if title.is_empty() {
                            tool_call
                                .get("kind")
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool")
                                .to_string()
                        } else {
                            title
                        };

                        let answer = on_permission(&name, &arg);

                        // pick an option matching the verdict; agents vary here,
                        // so fall back to the first option of the right family.
                        let options = msg
                            .pointer("/params/options")
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default();
                        let want = if answer.allow { "allow" } else { "reject" };
                        let chosen = options
                            .iter()
                            .find(|o| {
                                let k = o
                                    .get("kind")
                                    .or_else(|| o.get("optionId"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                k.to_ascii_lowercase().contains(want)
                            })
                            .or_else(|| options.first());

                        let reply = match chosen.and_then(|o| o.get("optionId").cloned()) {
                            Some(opt) if answer.allow => {
                                json!({ "outcome": "selected", "optionId": opt })
                            }
                            _ => json!({ "outcome": "cancelled" }),
                        };
                        if let (Some(id), Ok(mut w)) = (msg.get("id"), stdin.lock()) {
                            let _ = w.write_all(
                                format!(
                                    "{}\n",
                                    json!({ "jsonrpc": "2.0", "id": id, "result": reply })
                                )
                                .as_bytes(),
                            );
                            let _ = w.flush();
                        }
                    }
                    Some(_) => {
                        // Unknown client method (fs/*, terminal/*). We declared no
                        // support for these, so answer with a JSON-RPC error rather
                        // than leaving the agent waiting.
                        if let (Some(id), Ok(mut w)) = (msg.get("id"), stdin.lock()) {
                            let _ = w.write_all(
                                format!(
                                    "{}\n",
                                    json!({
                                        "jsonrpc": "2.0", "id": id,
                                        "error": { "code": -32601, "message": "method not supported by client" }
                                    })
                                )
                                .as_bytes(),
                            );
                            let _ = w.flush();
                        }
                    }
                    None => {}
                }
            }
            // 观测点 3：reader 退出时收到了多少行
            super::logging::emit(
                super::logging::Record::new(
                    super::logging::Level::Warn,
                    "acp.raw",
                    format!("reader EOF after {seen} lines"),
                )
                .redacted(),
            );
        });

        let mut session = session;
        let init = session.request(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false
                },
                "clientInfo": { "name": "agentdesk", "version": "0.2.0" }
            }),
            Duration::from_secs(20),
        )?;

        session.agent_name = init
            .pointer("/agentInfo/name")
            .and_then(|v| v.as_str())
            .unwrap_or("agent")
            .to_string();
        session.agent_version = init
            .pointer("/agentInfo/version")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let s = session.request(
            "session/new",
            json!({ "cwd": cwd, "mcpServers": mcp_servers }),
            Duration::from_secs(25),
        )?;
        session.session_id = s
            .get("sessionId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        Ok(session)
    }

    fn request(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        self.request_cancelable(method,params,timeout,None)
    }
    fn request_cancelable(&mut self,method:&str,params:Value,timeout:Duration,cancel:Option<&std::sync::atomic::AtomicBool>)->Result<Value,String>{
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx): (Sender<Value>, Receiver<Value>) = channel();
        self.pending.lock().unwrap().insert(id, tx);

        let frame = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        {
            let mut w = self.stdin.lock().unwrap();
            w.write_all(format!("{frame}\n").as_bytes())
                .map_err(|e| format!("write {method}: {e}"))?;
            w.flush().map_err(|e| e.to_string())?;
        }

        let deadline=std::time::Instant::now()+timeout;
        loop{
        if cancel.is_some_and(|flag|flag.load(Ordering::Relaxed)){
            self.pending.lock().unwrap().remove(&id);
            return Err("诊断已取消".into())
        }
        let left=deadline.saturating_duration_since(std::time::Instant::now());
        match rx.recv_timeout(left.min(Duration::from_millis(150))) {
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) if std::time::Instant::now()<deadline=>continue,
            Ok(v) => {
                if let Some(err) = v.get("error") {
                    return Err(format!("{method} failed: {err}"));
                }
                return Ok(v)
            }
            Err(e) => {
                self.pending.lock().unwrap().remove(&id);
                return Err(format!("{method} timed out: {e}"))
            }
            }
        }
    }

    pub fn prompt_cancelable(&mut self,text:&str,timeout:Duration,cancel:&std::sync::atomic::AtomicBool)->Result<Value,String>{
        self.request_cancelable("session/prompt",json!({"sessionId":self.session_id,"prompt":[{"type":"text","text":text}]}),timeout,Some(cancel))
    }
    pub fn prompt(&mut self, text: &str, timeout: Duration) -> Result<Value, String> {
        let session_id = self.session_id.clone();
        self.request(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": text }]
            }),
            timeout,
        )
    }

    pub fn cancel(&mut self) {
        let sid = self.session_id.clone();
        let _ = self.request(
            "session/cancel",
            json!({ "sessionId": sid }),
            Duration::from_secs(5),
        );
    }
}

/* ── agent 数据目录隔离 ─────────────────────────────────────────── */

/// agent 的数据/配置/缓存目录。
///
/// 默认放在 workspace 下：`~/.local/share/opencode` 在本机对引擎的子进程不可写，
/// Bun 的 logger 初始化会失败，表现为 **ACP 一行输出都没有、~380ms EOF**，
/// 然后 initialize 超时。把 XDG_* 指到 workspace 内即可正常握手（已实测）。
static AGENT_HOME: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

pub fn set_agent_home(dir: std::path::PathBuf) {
    let _ = AGENT_HOME.set(dir);
}

/// 传给 agent 子进程的隔离环境变量。
pub fn agent_env(home: &std::path::Path) -> Vec<(String, String)> {
    vec![
        (
            "XDG_DATA_HOME".to_string(),
            home.join("data").to_string_lossy().to_string(),
        ),
        (
            "XDG_CONFIG_HOME".to_string(),
            home.join("config").to_string_lossy().to_string(),
        ),
        (
            "XDG_CACHE_HOME".to_string(),
            home.join("cache").to_string_lossy().to_string(),
        ),
    ]
}

#[cfg(test)]
mod agent_home_tests {
    use super::*;

    #[test]
    fn agent_env_isolates_data_config_cache() {
        let home = std::path::Path::new("W:/ws/.opencode");
        let env = agent_env(home);
        assert_eq!(env.len(), 3);
        assert!(env
            .iter()
            .any(|(k, v)| k == "XDG_DATA_HOME" && v.ends_with("data")));
        assert!(env
            .iter()
            .any(|(k, v)| k == "XDG_CONFIG_HOME" && v.ends_with("config")));
        assert!(env
            .iter()
            .any(|(k, v)| k == "XDG_CACHE_HOME" && v.ends_with("cache")));
    }
}
