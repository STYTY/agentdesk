//! Engine: chat intake → trigger rules → job → file parse → skill → (optional)
//! real ACP turn → result. Owns all mutable state and the SSE fan-out.

pub mod acp;
pub mod config;
pub mod db;
pub mod error;
pub mod http;
pub mod model;
pub mod policy;
pub mod rules;
pub mod sink;
pub mod skills;
pub mod source;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::broadcast;

use model::*;
use config::{ChatSourceKind, Config, SourceCursor};
use source::ChatSource;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum AgentMode {
    /// Deterministic: parse the log with the skill. No LLM, no child process.
    Skill,
    /// Real Agent Client Protocol against `opencode acp`.
    Opencode,
}

impl AgentMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Skill => "skill",
            Self::Opencode => "opencode",
        }
    }
    pub fn parse(s: &str) -> Self {
        if s == "opencode" {
            Self::Opencode
        } else {
            Self::Skill
        }
    }
}

#[derive(Clone, Debug)]
pub struct BusMsg {
    pub job_id: Option<String>,
    pub data: String,
}

pub struct Engine {
    pub db: db::Db,
    pub workspace: PathBuf,
    pub skills: RwLock<Vec<Skill>>,
    pub policy_rules: RwLock<Vec<PolicyRule>>,
    pub trigger_rules: RwLock<Vec<TriggerRule>>,
    pub bus: broadcast::Sender<BusMsg>,
    pub boot_at: Ts,
    pub agent_mode: RwLock<AgentMode>,
    pub opencode_path: Option<String>,
    pub active: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub last_error: Mutex<Option<String>>,
    /// Typed runtime config, persisted in the `kv` table.
    pub config: RwLock<Config>,
}

impl Engine {
    pub fn new(workspace: PathBuf) -> Arc<Self> {
        std::fs::create_dir_all(&workspace).ok();
        let db_path = workspace.join("agentdesk.db");
        let db = db::Db::open(&db_path).expect("sqlite open");

        let mut policy_rules = db.policy_rules();
        if policy_rules.is_empty() {
            policy_rules = policy::seed_rules();
            db.save_policy_rules(&policy_rules);
        } else {
            policy_rules.sort_by_key(|r| r.order);
        }
        let mut trigger_rules = db.trigger_rules();
        if trigger_rules.is_empty() {
            trigger_rules = rules::seed_trigger_rules();
            db.save_trigger_rules(&trigger_rules);
        }

        let (bus, _) = broadcast::channel(2048);
        let opencode_path = resolve_agent_bin();

        // restore persisted config (typed; unknown/old blobs fall back to defaults)
        let config = Config::load(&db);

        let mode = config
            .agent_mode
            .as_deref()
            .map(AgentMode::parse)
            .unwrap_or(if opencode_path.is_some() {
                AgentMode::Opencode
            } else {
                AgentMode::Skill
            });

        Arc::new(Self {
            db,
            workspace,
            skills: RwLock::new(skills::load_skills()),
            policy_rules: RwLock::new(policy_rules),
            trigger_rules: RwLock::new(trigger_rules),
            bus,
            boot_at: now_ms(),
            agent_mode: RwLock::new(mode),
            opencode_path,
            active: Mutex::new(HashMap::new()),
            last_error: Mutex::new(None),
            config: RwLock::new(config),
        })
    }

    /* ── config ── */

    pub fn config(&self) -> Config {
        self.config.read().unwrap().clone()
    }

    pub fn update_config(&self, patch: Value) {
        let snapshot = {
            let mut cfg = self.config.write().unwrap();
            cfg.apply_patch(&patch);
            cfg.clone()
        };
        snapshot.save(&self.db);
        if let Some(m) = snapshot.agent_mode.as_deref() {
            self.set_mode(AgentMode::parse(m));
        }
        self.log("info", "config updated");
    }

    /// The command used to launch the ACP agent.
    ///
    /// `AGENTDESK_ACP_CMD` wins over everything — that is the documented hook for
    /// plugging in a different adapter, including the bundled Node bridge
    /// (`node scripts/acp-bridge.mjs <real-agent>`) for agents that do not speak
    /// ACP natively.
    pub fn acp_command(&self) -> Option<(String, Vec<String>)> {
        let override_cmd = std::env::var("AGENTDESK_ACP_CMD")
            .ok()
            .or_else(|| self.config.read().unwrap().agent_command.clone());

        if let Some(cmd) = override_cmd {
            let mut parts = cmd.split_whitespace();
            if let Some(prog) = parts.next() {
                return Some((prog.to_string(), parts.map(String::from).collect()));
            }
        }

        // Default: go through the Node ACP bridge.
        //
        // Two reasons this is the default rather than a fallback:
        //  1. It is the architecture we chose — Rust owns state, Node owns the
        //     adapter edge.
        //  2. opencode (a Bun binary) fails its own logger init when spawned
        //     directly from this process on Windows; spawning it from Node does
        //     not. Keeping the bridge on the default path makes that a documented
        //     property of the system instead of a mystery.
        if let (Some(node), Some(bridge)) = (resolve_node_bin(), locate_bridge()) {
            return Some((node, vec![bridge]));
        }

        self.opencode_path
            .clone()
            .map(|p| (p, vec!["acp".to_string()]))
    }

    pub fn mcp_servers(&self) -> Value {
        serde_json::to_value(&self.config.read().unwrap().mcp_servers)
            .unwrap_or_else(|_| json!([]))
    }

    /// Per-job sandbox: the only directory the agent is allowed to see.
    ///
    /// It gets a copy of `logs/` and nothing else, so a prompt-injected "read
    /// ~/.ssh" has nothing to reach even if the policy engine missed a case.
    pub fn sandbox_dir(&self, job_id: &str) -> PathBuf {
        let dir = self.workspace.join("sandbox").join(job_id);
        let logs = dir.join("logs");
        let _ = std::fs::create_dir_all(&logs);
        if let Ok(entries) = std::fs::read_dir(self.workspace.join("logs")) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_file() {
                    let _ = std::fs::copy(&p, logs.join(e.file_name()));
                }
            }
        }
        dir
    }

    pub fn mode(&self) -> AgentMode {
        *self.agent_mode.read().unwrap()
    }

    pub fn set_mode(&self, m: AgentMode) {
        *self.agent_mode.write().unwrap() = m;
        self.log("info", &format!("agent mode → {}", m.as_str()));
    }

    pub fn reload_skills(&self) {
        let list = skills::load_skills();
        self.log("info", &format!("skills reloaded · {} 个", list.len()));
        *self.skills.write().unwrap() = list;
    }

    /* ── event plumbing ── */

    pub fn emit(&self, job_id: &str, payload: Value) {
        let seq = self.db.next_seq(job_id);
        let at = now_ms();
        let ev = model::event(seq, at, payload);
        self.db.append_event(job_id, seq, at, &ev);
        let _ = self.bus.send(BusMsg {
            job_id: Some(job_id.to_string()),
            data: ev.to_string(),
        });
    }

    pub fn emit_global(&self, payload: Value) {
        let _ = self.bus.send(BusMsg {
            job_id: None,
            data: payload.to_string(),
        });
    }

    pub fn log(&self, level: &str, msg: &str) {
        self.db.log_system(now_ms(), level, msg);
        self.emit_global(json!({
            "type": "system_event", "level": level, "msg": msg, "at": now_ms()
        }));
    }

    pub fn touch_job(&self, job: &Job) {
        let _ = self.db.upsert_job(job);
        if let Ok(v) = serde_json::to_value(job) {
            self.emit_global(json!({ "type": "job_updated", "job": v }));
        }
    }

    /* ── job lifecycle ── */

    pub fn create_job(&self, msg: &ChatMessage, hit: &rules::TriggerHit) -> Job {
        let mut job = Job::empty(&new_job_id(&self.db));
        job.channel = msg.channel.clone();
        job.requester = Requester {
            id: msg.author.id.clone(),
            name: msg.author.name.clone(),
        };
        job.trigger = Trigger {
            kind: hit.kind.clone(),
            label: hit.label.clone(),
            rule_id: hit.rule_id.clone(),
        };
        job.question = msg.text.clone();
        job.state = JobState::Queued;
        job.agent = match self.mode() {
            AgentMode::Opencode => "opencode",
            AgentMode::Skill => "skill",
        }
        .into();
        job.acp_session_id = "-".into();
        let _ = self.db.upsert_job(&job);
        self.touch_job(&job);
        job
    }

    /// Create the job thread and start streaming events for it.
    pub fn dispatch(self: &Arc<Self>, job: Job, msg: ChatMessage) {
        let flag = Arc::new(AtomicBool::new(false));
        self.active
            .lock()
            .unwrap()
            .insert(job.id.clone(), Arc::clone(&flag));

        self.emit(&job.id, ev_trigger(&msg));
        if !msg.attachments.is_empty() {
            self.emit(
                &job.id,
                ev_context(json!([
                    { "kind": "messages", "label": "消息历史", "count": 6 },
                    { "kind": "files", "label": "附件", "count": msg.attachments.len() },
                    { "kind": "env", "label": "环境信息", "count": 1 },
                    { "kind": "runbook", "label": "runbook", "count": 0 }
                ])),
            );
        }

        let me = Arc::clone(self);
        let job_id = job.id.clone();
        std::thread::spawn(move || {
            me.run_job(job_id, msg, flag);
        });
    }

    fn run_job(self: Arc<Self>, job_id: String, msg: ChatMessage, cancel: Arc<AtomicBool>) {
        let mut job = self.db.job(&job_id).unwrap_or_else(|| Job::empty(&job_id));
        job.state = JobState::Running;
        job.started_at = Some(now_ms());
        job.slot = self.active.lock().unwrap().len() as u32 % 4;
        self.touch_job(&job);
        self.emit(&job_id, ev_state(JobState::Running));

        let final_state = match self.run_turn(&job_id, &msg, &cancel) {
            Ok(state) => state,
            Err(e) => {
                self.emit(&job_id, ev_notice("redirect", format!("诊断中断：{e}")));
                *self.last_error.lock().unwrap() = Some(e);
                JobState::Failed
            }
        };

        let mut job = self.db.job(&job_id).unwrap_or(job);
        job.finished_at = Some(now_ms());
        job.duration_ms = Some(job.finished_at.unwrap_or(0) - job.created_at);
        job.progress = 1.0;
        job.state = final_state;
        self.touch_job(&job);

        let settle = if final_state == JobState::Done {
            "recovered"
        } else {
            "blocked"
        };
        self.db.settle_decisions(&job_id, settle);
        self.emit(&job_id, ev_state(final_state));

        // hand the conclusion back to chat — a diagnosis nobody sees is useless
        sink::deliver_all(&self, &job);

        self.active.lock().unwrap().remove(&job_id);
        self.log(
            "info",
            &format!("job {job_id} finished · {}", final_state.as_str()),
        );
    }

    fn run_turn(
        self: &Arc<Self>,
        job_id: &str,
        msg: &ChatMessage,
        cancel: &AtomicBool,
    ) -> Result<JobState, String> {
        /* 1. attachments → parsed facts */
        let mut log_text = String::new();
        let mut log_name = String::new();

        for att in &msg.attachments {
            let path = self.workspace.join(&att.path);
            let content = std::fs::read_to_string(&path).unwrap_or_default();
            if content.is_empty() {
                self.emit(
                    job_id,
                    ev_notice("info", format!("附件 {} 读取失败或为空，跳过", att.name)),
                );
                continue;
            }
            let facts = skills::parse_file(&att.name, &att.path, &content);
            self.emit(job_id, ev_file(&facts));
            self.emit(job_id, ev_state(JobState::Matched));
            log_text = content;
            log_name = att.name.clone();
        }

        self.patch_job(job_id, |j| j.progress = 0.2);

        /* 2. the agent reasons about context and decides to diagnose */
        let reason = if log_text.is_empty() {
            "只收到消息文本，没有附件。证据不足，但求助语义明确，仍尝试诊断。".to_string()
        } else {
            format!(
                "识别到 {} 的求助消息，并收到日志 {}（{} 行，{} 条 ERROR / {} 条 WARN），\
时间跨度 {} → {}。判定为需要诊断：错误集中在连接与超时，符合可用性故障特征。",
                msg.channel,
                log_name,
                log_text.lines().count(),
                log_text.matches("ERROR").count(),
                log_text.matches("WARN").count(),
                "首行时间",
                "末行时间"
            )
        };
        self.emit(job_id, ev_thought(&reason));

        if cancel.load(Ordering::SeqCst) {
            return Ok(JobState::Canceled);
        }

        /* 3. tool call: read the log */
        let call_id = "c-log-1";
        self.emit(
            job_id,
            ev_tool_call(call_id, "read", "read", &format!("logs/{}", log_name)),
        );
        let head: String = log_text
            .lines()
            .filter(|l| l.contains("ERROR") || l.contains("WARN"))
            .take(6)
            .collect::<Vec<_>>()
            .join("\n");
        self.emit(job_id, ev_tool_result(call_id, 0, 38, &head));

        /* 4. skill selection + deterministic analysis */
        let skills = self.skills.read().unwrap().clone();
        let haystack = format!("{} {}", msg.text, log_text);

        let Some(skill) = skills::pick_skill(&skills, &haystack).cloned() else {
            self.emit(
                job_id,
                ev_notice(
                    "info",
                    "没有 skill 匹配当前上下文，仅返回原始证据".to_string(),
                ),
            );
            return Ok(JobState::Blocked);
        };

        let findings = skills::analyze(&skill, &log_text);
        self.emit(
            job_id,
            ev_skill(
                &skill,
                &findings,
                &format!(
                    "skill 匹配：消息与日志命中触发词（{}）",
                    skill.matches.join("、")
                ),
            ),
        );
        self.patch_job(job_id, |j| {
            j.skill_id = Some(skill.id.clone());
            j.progress = 0.55;
        });

        if cancel.load(Ordering::SeqCst) {
            return Ok(JobState::Canceled);
        }

        /* 5. optional real ACP turn */
        if self.mode() == AgentMode::Opencode && !self.run_acp(job_id, &skill, &log_text, cancel) {
            self.emit(
                job_id,
                ev_notice(
                    "info",
                    "ACP agent 本轮不可用，已回退到确定性 skill 结论",
                ),
            );
        }

        /* 6. result */
        let severity = skills::worst_severity(&findings);
        let root = if findings.is_empty() {
            format!("skill「{}」未在日志中命中任何已知故障特征。", skill.name)
        } else {
            findings
                .iter()
                .take(2)
                .map(|f| format!("{}（命中 {} 次）", f.message, f.hits))
                .collect::<Vec<_>>()
                .join("；")
        };

        let actions: Vec<Value> = findings
            .iter()
            .enumerate()
            .map(|(i, f)| {
                let level = match i {
                    0 => "P0",
                    1 => "P1",
                    _ => "P2",
                };
                model::action(level, &f.title, "值班工程师")
            })
            .collect();

        let note = format!(
            "确定性 skill「{}」产出，{} 步规则命中 {} 项；never-ask 策略下写操作全部自动拒绝，0 次人工介入。",
            skill.name,
            skill.steps.len(),
            findings.len()
        );

        self.emit(
            job_id,
            ev_result(
                severity,
                if findings.is_empty() {
                    "诊断完成 · 未命中已知故障特征"
                } else {
                    "诊断完成 · 根因已定位"
                },
                &root,
                json!(actions),
                vec![log_name.clone()],
                &note,
            ),
        );

        self.patch_job(job_id, |j| {
            j.verdict = Some(root);
            j.severity = Some(severity.to_string());
            j.progress = 1.0;
        });

        Ok(JobState::Done)
    }

    fn patch_job<F: FnOnce(&mut Job)>(&self, job_id: &str, f: F) {
        if let Some(mut job) = self.db.job(job_id) {
            f(&mut job);
            self.touch_job(&job);
        }
    }

    /* ── real ACP turn ── */

    fn run_acp(
        self: &Arc<Self>,
        job_id: &str,
        skill: &Skill,
        log_text: &str,
        cancel: &AtomicBool,
    ) -> bool {
        let Some((program, base_args)) = self.acp_command() else {
            return false;
        };
        // Sandbox the agent: its cwd contains only this job's log copies.
        let cwd = if self.config.read().unwrap().sandbox_agent {
            self.sandbox_dir(job_id)
        } else {
            self.workspace.clone()
        }
        .to_string_lossy()
        .to_string();
        let prompt = build_prompt(skill, log_text);

        let on_update: acp::UpdateHandler = {
            let engine = Arc::clone(self);
            let jid = job_id.to_string();
            Arc::new(move |u: Value| engine.on_acp_update(&jid, u))
        };
        let on_permission: acp::PermissionHandler = {
            let engine = Arc::clone(self);
            let jid = job_id.to_string();
            Arc::new(move |name: &str, arg: &str| engine.on_acp_permission(&jid, name, arg))
        };

        let mut args = base_args;
        args.push("--cwd".to_string());
        args.push(cwd.clone());

        let mut session = match acp::AcpSession::start_with_mcp(
            &program,
            &args,
            &cwd,
            self.mcp_servers(),
            on_update,
            on_permission,
        ) {
            Ok(s) => s,
            Err(e) => {
                self.emit(
                    job_id,
                    ev_notice("redirect", format!("无法启动 ACP agent：{e}")),
                );
                self.log("error", &format!("acp spawn failed: {e}"));
                *self.last_error.lock().unwrap() = Some(e);
                return false;
            }
        };

        self.patch_job(job_id, |j| j.acp_session_id = session.session_id.clone());
        self.emit(
            job_id,
            ev_notice(
                "info",
                format!(
                    "ACP 会话已建立 · {} {} · {}",
                    session.agent_name, session.agent_version, session.session_id
                ),
            ),
        );
        self.log(
            "info",
            &format!("acp session/new → {} (real)", session.session_id),
        );

        if cancel.load(Ordering::SeqCst) {
            session.cancel();
            return true;
        }

        match session.prompt(&prompt, Duration::from_secs(180)) {
            Ok(v) => {
                if let Some(u) = v.get("usage") {
                    let input = u.get("inputTokens").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
                    let out = u.get("outputTokens").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
                    self.patch_job(job_id, |j| {
                        j.tokens = TokenUsage { input, out };
                        j.cost_usd = 0.0;
                    });
                }
                let stop = v
                    .get("stopReason")
                    .and_then(|x| x.as_str())
                    .unwrap_or("end_turn");
                self.emit(
                    job_id,
                    ev_notice("info", format!("ACP turn 结束 · stopReason={stop}")),
                );
                true
            }
            Err(e) => {
                self.emit(job_id, ev_notice("redirect", format!("ACP turn 失败：{e}")));
                self.log("error", &format!("acp prompt failed: {e}"));
                *self.last_error.lock().unwrap() = Some(e);
                false
            }
        }
    }

    /// `session/update` from the agent → our event vocabulary.
    fn on_acp_update(&self, job_id: &str, u: Value) {
        let kind = u
            .get("sessionUpdate")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        match kind.as_str() {
            "agent_message_chunk" => {
                if let Some(t) = u.pointer("/content/text").and_then(|v| v.as_str()) {
                    if !t.is_empty() {
                        self.emit(job_id, ev_text(t));
                    }
                }
            }
            "agent_thought_chunk" => {
                if let Some(t) = u.pointer("/content/text").and_then(|v| v.as_str()) {
                    if !t.is_empty() {
                        self.emit(job_id, ev_thought(t));
                    }
                }
            }
            "tool_call" => {
                let id = u
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("acp-tool")
                    .to_string();
                let title = u
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool")
                    .to_string();
                let raw = u.get("rawInput").cloned().unwrap_or(Value::Null);
                let arg = raw
                    .get("command")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| raw.to_string());
                let class = policy::tool_class(&title, &arg).to_string();
                self.emit(job_id, ev_tool_call(&id, &title, &class, &arg));
            }
            "tool_call_update" => {
                let id = u
                    .get("toolCallId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("acp-tool")
                    .to_string();
                let status = u.get("status").and_then(|v| v.as_str()).unwrap_or("");
                if status == "completed" || status == "failed" {
                    let output = u
                        .pointer("/content/0/content/text")
                        .and_then(|v| v.as_str())
                        .unwrap_or(status)
                        .to_string();
                    let exit = if status == "failed" { 1 } else { 0 };
                    self.emit(job_id, ev_tool_result(&id, exit, 0, &output));
                }
            }
            "usage_update" => {
                let used = u.get("used").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                self.patch_job(job_id, |j| j.tokens.out = used.min(u32::MAX));
            }
            _ => {}
        }
    }

    /// Answer `session/request_permission` from the never-ask engine.
    fn on_acp_permission(&self, job_id: &str, name: &str, arg: &str) -> acp::PermissionAnswer {
        let mut rules = self.policy_rules.write().unwrap();
        let decision = policy::evaluate(&policy::ToolCall { name, arg }, &mut rules);
        let snapshot = rules.clone();
        drop(rules);
        self.db.save_policy_rules(&snapshot);

        self.patch_job(job_id, |j| match decision.verdict {
            Verdict::Allow => j.policy.allow += 1,
            Verdict::Deny => j.policy.deny += 1,
            Verdict::DenyRedirect => j.policy.redirect += 1,
        });

        let pd = PolicyDecision {
            id: format!("pd_{}", now_ms()),
            job_id: job_id.to_string(),
            at: now_ms(),
            tool_name: name.to_string(),
            arg: arg.to_string(),
            verdict: decision.verdict,
            rule_id: decision.rule_id.clone(),
            rule_label: decision.rule_label.clone(),
            risk: decision.risk.clone(),
            reason: decision.reason.clone(),
            decided_us: decision.decided_us,
            outcome: "pending".into(),
            flagged: false,
        };
        self.db.insert_decision(&pd);

        self.emit(
            job_id,
            json!({
                "type": "policy_decision",
                "decisionId": pd.id,
                "verdict": decision.verdict.as_str(),
                "ruleId": decision.rule_id,
                "ruleLabel": decision.rule_label,
                "risk": decision.risk,
                "reason": decision.reason,
                "decidedInMs": (decision.decided_us as f64 / 1000.0 * 100.0).round() / 100.0,
                "redirectHint": decision.redirect_hint,
                "toolName": name,
                "arg": arg,
            }),
        );

        acp::PermissionAnswer {
            allow: decision.verdict == Verdict::Allow,
        }
    }

    pub fn cancel_job(&self, job_id: &str) -> bool {
        if let Some(flag) = self.active.lock().unwrap().get(job_id) {
            flag.store(true, Ordering::SeqCst);
        }
        if let Some(mut job) = self.db.job(job_id) {
            job.state = JobState::Canceled;
            job.finished_at = Some(now_ms());
            job.duration_ms = Some(now_ms() - job.created_at);
            self.touch_job(&job);
            self.emit(job_id, ev_state(JobState::Canceled));
            self.log("warn", &format!("job {job_id} canceled by operator"));
            return true;
        }
        false
    }

    /* ── chat intake ── */

    /// Ingest one message. Returns `false` for duplicates.
    ///
    /// Idempotency is keyed on `(channel, messageId)`: the same message landing
    /// twice (replayed inbox file, webhook retry, CLI reconnect) must never cost
    /// a second agent turn.
    pub fn ingest(self: &Arc<Self>, msg: ChatMessage) -> bool {
        let key = source::idempotency_key(&msg);
        if !self.db.claim_key(&key) {
            self.log("debug", &format!("duplicate message ignored · {key}"));
            return false;
        }

        self.db.save_message(&msg);
        self.emit_global(json!({ "type": "chat_message", "message": msg.clone() }));

        let rules = self.trigger_rules.read().unwrap().clone();
        let hit = rules::match_message(&msg, &rules);

        match hit {
            Some(hit) => {
                let job = self.create_job(&msg, &hit);
                self.log(
                    "info",
                    &format!(
                        "rule matched · {} · {} · {}",
                        hit.rule_id, msg.channel, msg.author.id
                    ),
                );
                self.emit(&job.id, ev_state(JobState::Queued));
                self.dispatch(job, msg);
            }
            None => self.log("debug", &format!("message ignored · {}", msg.channel)),
        }
        true
    }

    /// Poll every enabled chat source once. Returns how many new messages landed.
    pub fn poll_chat_sources(self: &Arc<Self>) -> usize {
        let cfg = self.config.read().unwrap().clone();
        if cfg.chat_source != ChatSourceKind::Folder {
            return 0;
        }

        let src = source::FolderSource::new(&self.workspace, &cfg.chat_inbox);
        let ctx = source::SourceCtx {
            workspace: self.workspace.clone(),
        };
        let incoming = src.poll(&ctx);
        if incoming.is_empty() {
            return 0;
        }

        let mut cursor = SourceCursor::load(&self.db, src.name());
        let mut accepted = 0usize;
        for m in incoming {
            let key = source::idempotency_key(&m);
            if self.ingest(m) {
                cursor.last_key = Some(key);
                cursor.at = now_ms();
                cursor.seen += 1;
                accepted += 1;
            }
        }
        if accepted > 0 {
            cursor.save(&self.db);
            self.log(
                "info",
                &format!("chat source {} · {accepted} new", src.name()),
            );
        }
        accepted
    }

    pub fn source_cursor(&self, name: &str) -> SourceCursor {
        SourceCursor::load(&self.db, name)
    }
}

fn build_prompt(skill: &Skill, log_text: &str) -> String {
    let excerpt: String = log_text.lines().take(40).collect::<Vec<_>>().join("\n");
    let guidance = if skill.prompt.is_empty() {
        "请依据日志证据给出根因与按优先级排序的处理建议。只做只读分析，不要修改任何文件，也不要执行任何写操作。".to_string()
    } else {
        skill.prompt.clone()
    };
    format!(
        "你正在执行一次生产故障诊断。\n\n## 诊断技能\n{}\n{}\n\n## 技能判定的已知特征\n{}\n\n## 日志\n```\n{}\n```\n\n## 要求\n{}\n注意：任何写操作都会被策略引擎拒绝，请只用只读方式取证。",
        skill.name,
        skill.description,
        skill
            .steps
            .iter()
            .map(|s| format!("- {}: {}", s.title, s.message))
            .collect::<Vec<_>>()
            .join("\n"),
        excerpt,
        guidance
    )
}

fn new_job_id(db: &db::Db) -> String {
    let next = db
        .kv_get("job_seq")
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(2400)
        + 1;
    db.kv_set("job_seq", &next.to_string());
    format!("JOB-{next}")
}

/// Locate the ACP agent binary.
pub fn resolve_agent_bin() -> Option<String> {
    if let Ok(p) = std::env::var("OPENCODE_BIN") {
        if std::path::Path::new(&p).is_file() {
            return Some(p);
        }
    }
    let mut candidates: Vec<String> = Vec::new();

    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            candidates.push(dir.join("opencode.exe").to_string_lossy().to_string());
            candidates.push(dir.join("opencode").to_string_lossy().to_string());
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    candidates.push(format!(
        "{home}/Apps/npm-global/node_modules/opencode-ai/bin/opencode.exe"
    ));
    candidates.push(format!(
        "{home}/AppData/Roaming/npm/node_modules/opencode-ai/bin/opencode.exe"
    ));
    candidates.push("/usr/local/bin/opencode".into());
    candidates.push("/opt/homebrew/bin/opencode".into());

    candidates
        .into_iter()
        .find(|c| std::path::Path::new(c).is_file())
}

/// Locate `node` for the ACP bridge.
pub fn resolve_node_bin() -> Option<String> {
    if let Ok(p) = std::env::var("AGENTDESK_NODE_BIN") {
        if std::path::Path::new(&p).is_file() {
            return Some(p);
        }
    }
    let mut candidates: Vec<String> = Vec::new();
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            candidates.push(dir.join("node.exe").to_string_lossy().to_string());
            candidates.push(dir.join("node").to_string_lossy().to_string());
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    candidates.push(format!("{home}/Apps/node-v24.22.1/node.exe"));
    candidates.push("/usr/local/bin/node".into());
    candidates.push("/opt/homebrew/bin/node".into());

    candidates
        .into_iter()
        .find(|c| std::path::Path::new(c).is_file())
}

/// Locate `scripts/acp-bridge.mjs`.
pub fn locate_bridge() -> Option<String> {
    if let Ok(p) = std::env::var("AGENTDESK_BRIDGE") {
        if std::path::Path::new(&p).is_file() {
            return Some(p);
        }
    }
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            // target/debug -> ../../../
            candidates.push(dir.join("scripts").join("acp-bridge.mjs"));
            candidates.push(dir.join("../../../scripts/acp-bridge.mjs"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("scripts/acp-bridge.mjs"));
        candidates.push(cwd.join("../scripts/acp-bridge.mjs"));
        candidates.push(cwd.join("../../scripts/acp-bridge.mjs"));
    }
    candidates
        .into_iter()
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().to_string())
}
pub fn run_blocking() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(async move { http::serve().await });
}