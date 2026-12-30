//! Engine: chat intake → trigger rules → job → file parse → skill → (optional)
//! real ACP turn → result. Owns all mutable state and the SSE fan-out.

pub mod access;
pub mod acp;
pub mod acp_probe;
pub mod attachment;
mod bundle;
mod evaluation;
mod evolution;
mod private_reply;
pub mod commands;
pub mod config;
pub mod context;
pub mod gate;
pub mod entity;
pub mod incident;
pub mod logpack;
pub mod triage;
pub mod conversation;
pub mod db;
pub mod error;
pub mod history;
pub mod http;
pub mod knowledge;
pub mod logging;
pub mod migrate;
pub mod model;
pub mod perception;
pub mod policy;
pub mod restart;
pub mod rules;
pub mod sink;
pub mod skills;
pub mod site;
pub mod snapshot;
pub mod source;
pub mod trigger;
pub mod update;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::broadcast;

use model::*;
use config::{ChatSourceKind, Config, SourceCursor};
use conversation::{Conversation, ConversationBook};
use source::ChatSource;
use std::sync::atomic::AtomicBool as AtomicFlag;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum AgentMode {
    /// Deterministic: parse the log with the skill. No LLM, no child process.
    Skill,
    /// Real Agent Client Protocol against `opencode acp`.
    Opencode,
    Gateway,
}

impl AgentMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Skill => "skill",
            Self::Opencode => "opencode",
            Self::Gateway => "gateway",
        }
    }
    pub fn parse(s: &str) -> Self {
        if s == "gateway" {
            Self::Gateway
        } else if s == "opencode" {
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
    /// Messages buffered per `(channel, author)` until the conversation goes quiet.
    pub conversations: Mutex<ConversationBook>,
    /// `/pause` switch — when set, messages are recorded but no job is created.
    pub paused: AtomicFlag,
    /// Config values auto-corrected at startup (surfaced by `/api/schema`).
    pub config_notes: Mutex<Vec<String>>,
    /// Appends every record to `workspace/logs/agentdesk.jsonl` with rotation.
    pub logger: Arc<logging::Logger>,
    /// 真并发闸门：超出 maxConcurrentJobs 的任务在这里排队，而不是并发起会话。
    /// 候选任务对应的原始对话：promote 时用它重放，避免只剩一句问题。
    pub candidate_convs: Mutex<HashMap<String, Conversation>>,
    /// 打开中的 incident（内存态；启动时从最近任务重建）
    pub incidents: Mutex<Vec<incident::OpenIncident>>,
    /// 任务 id 序列（原子；并发 ingest 时不能靠 kv 的读-改-写）
    job_seq: std::sync::atomic::AtomicU32,
    /// 检索索引缓存：只重新解析 mtime/size 变了的文件。
    pub kb_index: Mutex<knowledge::KbIndex>,
    pub gate: gate::Gate,
    /// Prompt/证据的暂存区，任务终态时取出写进快照。
    /// 放内存而不是 Job 里，避免 Job 列表接口带上整段 prompt。
    pub captures: Mutex<HashMap<String, snapshot::Capture>>,
    /// 历史诊断库（弱监督先验）：只读检索，不产出结论
    pub history: RwLock<history::History>,
    batch_gate:gate::Gate,
    reader:bundle::Reader,
    pub studio_lock:Mutex<()>,
    /// 被聊天白名单拦下的消息数（健康检查里可见）
    pub whitelist_denied: std::sync::atomic::AtomicU64,
}

impl Engine {
    pub fn new(workspace: PathBuf) -> Arc<Self> {
        std::fs::create_dir_all(&workspace).ok();
        // agent 的数据目录放在 workspace 下：家目录对该子进程不可写会让 ACP 握手失败
        crate::engine::acp::set_agent_home(workspace.join(".opencode"));
        let db_path = workspace.join("agentdesk.db");
        let db = db::Db::open(&db_path).expect("sqlite open");
        // 任务序列的初值从库里读一次；之后靠内存原子量递增。
        // 读-改-写两步在并发 ingest 下会撞车（10 条消息只生成 7 个任务）。
        let seed_job_seq = db
            .kv_get("job_seq")
            .and_then(|v| v.parse::<u32>().ok())
            .unwrap_or(2400);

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
        let mut config = Config::load(&db);
        let config_notes = config.validate_and_repair();
        if !config_notes.is_empty() {
            config.save(&db);
            for n in &config_notes {
                db.log_system(now_ms(), "warn", &format!("config repaired: {n}"));
            }
        }

        let mode = config
            .agent_mode
            .as_deref()
            .map(AgentMode::parse)
            .unwrap_or(if opencode_path.is_some() {
                AgentMode::Opencode
            } else {
                AgentMode::Skill
            });

        // Logging comes up before anything else so failures during boot are
        // recorded too.
        let logger = logging::install(logging::Logger::new(
            workspace.join("logs"),
            logging::Level::parse(&config.log_level),
            config.log_max_mb,
            config.log_keep,
        ));
        logger.write(
            &logging::Record::new(
                logging::Level::Info,
                "engine",
                format!(
                    "engine boot · mode={} skills={} configNotes={} db={}",
                    mode.as_str(),
                    0,
                    config_notes.len(),
                    db.schema_version()
                ),
            )
            .fields(serde_json::json!({
                "workspace": workspace.to_string_lossy(),
                "opencode": opencode_path,
                "schemaVersion": db.schema_version(),
            })),
        );

        let engine = Arc::new(Self {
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
            conversations: Mutex::new(ConversationBook::default()),
            paused: AtomicFlag::new(false),
            config_notes: Mutex::new(config_notes),
            logger,
            captures: Mutex::new(HashMap::new()),
            candidate_convs: Mutex::new(HashMap::new()),
            incidents: Mutex::new(Vec::new()),
            job_seq: std::sync::atomic::AtomicU32::new(seed_job_seq),
            kb_index: Mutex::new(knowledge::KbIndex::default()),
            history: RwLock::new(history::History::empty()),
            batch_gate:gate::Gate::new(),
            reader:bundle::Reader::new(),
            studio_lock:Mutex::new(()),
            whitelist_denied: std::sync::atomic::AtomicU64::new(0),
            gate: gate::Gate::new(),
        });

        // Anything that was running when the previous process died will never
        // finish by itself. Fix the ledger before anything reads it.
        engine.reconcile_orphans();
        engine.reload_skills();
        let _ = engine.reload_history();

        engine
    }

    /// 重新加载历史库（启动时、以及 POST /api/history/reload 后）。
    pub fn reload_history(&self) -> Result<usize, String> {
        let cfg = self.config();
        if cfg.history_mode == "off" {
            *self.history.write().unwrap() = history::History::empty();
            return Ok(0);
        }
        let path = if std::path::Path::new(&cfg.history_file).is_absolute() {
            std::path::PathBuf::from(&cfg.history_file)
        } else {
            self.workspace.join(&cfg.history_file)
        };
        let approved=site::approved(self);
        let loaded=if !path.exists()&&!approved.is_empty(){Ok((history::History::empty(),0))}else{history::History::load(&path)};
        match loaded {
            Ok((h, skipped)) => {
                let mut h=if approved.is_empty(){h}else{let mut cases=h.records().to_vec();cases.extend(approved);history::History::index(cases)};
                h.attach_vectors(&self.workspace.join("vectors.json"))?;
                let n = h.len();
                *self.history.write().unwrap() = h;
                if skipped > 0 {
                    self.config_notes
                        .lock()
                        .unwrap()
                        .push(format!("历史库加载：{n} 条，跳过 {skipped} 行坏数据"));
                }
                Ok(n)
            }
            Err(e) => {
                Err(e)
            }
        }
    }

    /* ── management switches ── */

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }

    pub fn set_paused(&self, v: bool) {
        self.paused.store(v, Ordering::SeqCst);
        self.log(
            "warn",
            if v { "engine paused (auto-trigger off)" } else { "engine resumed" },
        );
    }

    /// Flush every buffered conversation right now, as if its debounce expired.
    pub fn flush_conversations(self: &Arc<Self>) -> usize {
        let due = self.conversations.lock().unwrap().drain_all();
        let n = due.len();
        for conv in due {
            self.materialize(conv);
        }
        n
    }

    /// Drain conversations whose debounce window has elapsed.
    pub fn flush_due_conversations(self: &Arc<Self>) -> usize {
        let cfg = self.config();
        let policy = conversation::DebouncePolicy {
            base_ms: cfg.debounce_ms,
            attachment_ms: cfg.debounce_attachment_ms,
            max_wait_ms: cfg.debounce_max_wait_ms,
            adaptive: cfg.debounce_adaptive,
        };
        let due = self.conversations.lock().unwrap().due(now_ms(), &policy);
        let n = due.len();
        for conv in due {
            self.materialize(conv);
        }
        n
    }

    /// Turn a settled conversation into a job if a trigger source fires.
    fn materialize(self: &Arc<Self>, conv: Conversation) {
        if self.is_paused() {
            self.log(
                "debug",
                &format!("paused · conversation {} dropped ({} msgs)", conv.key, conv.len()),
            );
            return;
        }

        let rules = self.trigger_rules.read().unwrap().clone();
        let Some(hit) = trigger::evaluate(&conv, &rules) else {
            self.emit_global(json!({
                "type": "conversation_dropped",
                "key": conv.key,
                "messages": conv.len(),
            }));
            return;
        };

        let cfg = self.config();
        let triage = triage::evaluate(
            &triage::Signals {
                text: &conv.text(),
                messages: conv.len(),
                attachments: conv.attachments().len(),
                mentions: conv.mentions(),
                channel: &conv.channel,
            },
            &cfg,
        );

        // incident 归并：triage 抽不到实体时用同一套抽取器再试一次
        let ents = if triage.entities.is_empty() {
            entity::extract(&conv.text(), &cfg.entity_aliases)
        } else {
            triage.entities.clone()
        };
        let incident_id = self.attach_incident(&ents, &cfg);

        // triage_mode=on 时三档生效；shadow 照常开工但把分数记下来供调阈值
        if cfg.triage_mode == "on" {
            match triage.band {
                triage::Band::Ignore => {
                    self.log_ctx(
                        logging::Level::Debug,
                        "triage",
                        "conversation ignored by triage",
                        None,
                        None,
                        json!({ "score": triage.score, "reasons": triage.reasons, "channel": conv.channel }),
                    );
                    self.emit_global(json!({
                        "type": "conversation_dropped",
                        "key": conv.key,
                        "reason": "triage_ignore",
                    }));
                    return;
                }
                triage::Band::Candidate => {
                    let mut candidate = self.create_job(&conv, &hit);
                    candidate.state = JobState::Candidate;
                    candidate.triage = Some(triage.clone());
                    candidate.incident_id = incident_id.clone();
                    candidate.debounce_ms =
                        Some((now_ms() - conv.opened_at).max(0) as u64);
                    self.touch_job(&candidate);
                    self.candidate_convs
                        .lock()
                        .unwrap()
                        .insert(candidate.id.clone(), conv);
                    self.emit(&candidate.id, ev_state(JobState::Candidate));
                    self.log_ctx(
                        logging::Level::Info,
                        "triage",
                        "conversation parked as candidate",
                        Some(&candidate.id),
                        None,
                        json!({ "score": triage.score, "reasons": triage.reasons, "entities": triage.entities }),
                    );
                    return;
                }
                triage::Band::Fire => {}
            }
        }

        let job = self.create_job(&conv, &hit);
        let waited = (now_ms() - conv.opened_at).max(0) as u64;
        self.patch_job(&job.id, |j| {
            j.triage = Some(triage.clone());
            j.debounce_ms = Some(waited);
            j.incident_id = incident_id.clone();
        });
        if cfg.triage_mode == "shadow" {
            self.log_ctx(
                logging::Level::Debug,
                "triage",
                "shadow triage result",
                Some(&job.id),
                None,
                json!({ "score": triage.score, "band": triage.band.as_str(), "reasons": triage.reasons }),
            );
        }
        self.dispatch(job, conv);
    }

    /* ── candidates (triage) ── */

    /// 把任务挂到 incident 上（或新开一个）。
    ///
    /// - `off`：直接返回 None
    /// - `shadow`：照常记录/推进 incident 状态，但**不**给任务赋值——先看误合并率
    /// - `on`：返回 incidentId，由调用方写进任务
    pub fn attach_incident(&self, entities: &[String], cfg: &Config) -> Option<String> {
        if cfg.incident_merge == "off" || entities.is_empty() {
            return None;
        }
        let now = now_ms();
        let mut open = self.incidents.lock().unwrap();

        // 进程重启后内存是空的：从时间窗内的任务重建，保证还能续上
        if open.is_empty() {
            for j in self.db.jobs() {
                let Some(id) = j.incident_id.clone() else {
                    continue;
                };
                if now - j.created_at > cfg.incident_window_ms as i64 {
                    continue;
                }
                let ents = j
                    .triage
                    .as_ref()
                    .map(|t| t.entities.clone())
                    .unwrap_or_default();
                merge_entities(&mut open, &id, &ents, j.created_at);
            }
        }

        match incident::match_incident(entities, now, cfg.incident_window_ms, &open) {
            Some(id) => {
                if cfg.incident_merge == "shadow" {
                    self.log_ctx(
                        logging::Level::Debug,
                        "incident",
                        "would merge into existing incident",
                        None,
                        None,
                        json!({ "incidentId": id, "entities": entities }),
                    );
                    merge_entities(&mut open, &id, entities, now);
                    return None;
                }
                merge_entities(&mut open, &id, entities, now);
                Some(id)
            }
            None => {
                let id = format!("INC-{now}");
                open.push(incident::OpenIncident {
                    id: id.clone(),
                    entities: entities.to_vec(),
                    last_at: now,
                });
                if cfg.incident_merge == "shadow" {
                    self.log_ctx(
                        logging::Level::Debug,
                        "incident",
                        "would open a new incident",
                        None,
                        None,
                        json!({ "incidentId": id, "entities": entities }),
                    );
                    return None;
                }
                Some(id)
            }
        }
    }

    /// 候选任务：triage 判为「可能是问题」，等人确认后再烧一次 agent。
    pub fn candidates(&self) -> Vec<Job> {
        self.db
            .jobs()
            .into_iter()
            .filter(|j| j.state == JobState::Candidate)
            .collect()
    }

    /// 确认候选 → 正式开工，并记下 true_positive 标注。
    pub fn promote_candidate(self: &Arc<Self>, id: &str) -> Result<Job, String> {
        let Some(mut job) = self.db.job(id) else {
            return Err("candidate not found".into());
        };
        if job.state != JobState::Candidate {
            return Err(format!("job {} 不是候选态（当前 {}）", id, job.state.as_str()));
        }
        job.state = JobState::Queued;
        job.feedback = Some("true_positive".into());
        self.touch_job(&job);
        self.emit(&job.id, ev_state(JobState::Queued));
        let conv = self
            .candidate_convs
            .lock()
            .unwrap()
            .remove(id)
            .unwrap_or_else(|| Self::rebuild_conv(&job));
        self.dispatch(job.clone(), conv);
        Ok(job)
    }

    /// 否掉候选：明确记为误报，供调阈值。
    pub fn dismiss_candidate(&self, id: &str) -> Result<Job, String> {
        let Some(mut job) = self.db.job(id) else {
            return Err("candidate not found".into());
        };
        if job.state != JobState::Candidate {
            return Err(format!("job {} 不是候选态（当前 {}）", id, job.state.as_str()));
        }
        job.state = JobState::Canceled;
        job.feedback = Some("false_positive".into());
        job.verdict = Some("人工判定为误报（未开工）".into());
        job.finished_at = Some(now_ms());
        self.touch_job(&job);
        self.candidate_convs.lock().unwrap().remove(id);
        self.emit(&job.id, ev_state(JobState::Canceled));
        Ok(job)
    }

    /// 进程重启后候选对话已丢：用问题重放一条消息，保证 promote 仍能跑。
    pub(super) fn rebuild_conv(job: &Job) -> Conversation {
        let now = now_ms();
        Conversation {
            key: format!("{}:{}", job.channel, job.requester.id),
            channel: job.channel.clone(),
            author: job.requester.clone(),
            messages: vec![ChatMessage {
                id: format!("replay-{}", job.id),
                channel: job.channel.clone(),
                author: ChatAuthor {
                    id: job.requester.id.clone(),
                    name: job.requester.name.clone(),
                },
                text: job.question.clone(),
                mentions: true,
                attachments: job.input_files.clone(),
                at: now,
            }],
            opened_at: now,
            last_at: now,
        }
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
        self.command_for(self.mode())
    }

    pub fn gateway_command() -> Option<(String, Vec<String>)> {
        let exe = std::env::var("AGENTDESK_GATEWAY_EXE").ok()?;
        let path = std::path::Path::new(&exe);
        if !path.is_absolute() || !path.is_file() || std::env::var("GATEWAY_CLIENT_TOKEN").ok()?.len() < 16 {
            return None;
        }
        Some((exe, vec!["acp".into()]))
    }

    fn command_for(&self, mode: AgentMode) -> Option<(String, Vec<String>)> {
        if mode == AgentMode::Gateway {
            return Self::gateway_command();
        }
        let override_cmd = std::env::var("AGENTDESK_ACP_CMD")
            .ok()
            .or_else(|| self.config.read().unwrap().agent_command.clone());

        if let Some(cmd) = override_cmd {
            if cmd.trim_start().starts_with('['){
                let parts=serde_json::from_str::<Vec<String>>(&cmd).ok()?;
                return parts.split_first().map(|(p,args)|(p.clone(),args.to_vec()));
            }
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

    /// The agent receives the filtered inputs of this job only. A cwd is not an OS sandbox.
    fn sandbox_dir(&self, job_id:&str, files:&[(String,String)])->Result<PathBuf,String>{
        let dir=self.workspace.join("sandbox").join(job_id);
        let logs=dir.join("logs");
        std::fs::create_dir_all(&logs).map_err(|e|e.to_string())?;
        for (name,content) in files{
            let rel=std::path::Path::new(name);
            if rel.components().any(|c|!matches!(c,std::path::Component::Normal(_))){return Err("附件名称非法".into())}
            let dest=logs.join(rel);
            if let Some(parent)=dest.parent(){std::fs::create_dir_all(parent).map_err(|e|e.to_string())?}
            std::fs::write(dest,content).map_err(|e|e.to_string())?;
        }
        Ok(dir)
    }

    pub fn mode(&self) -> AgentMode {
        *self.agent_mode.read().unwrap()
    }

    pub fn set_mode(&self, m: AgentMode) {
        *self.agent_mode.write().unwrap() = m;
        self.log("info", &format!("agent mode → {}", m.as_str()));
    }

    pub fn reload_skills(&self) {
        let list = site::catalog(self).into_iter().filter(|v|v.enabled).map(|v|v.skill).collect::<Vec<_>>();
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
        self.log_ctx(
            logging::Level::parse(level),
            "engine",
            msg,
            None,
            None,
            serde_json::Value::Null,
        );
    }

    /// 记录本次任务的 prompt 与选中的日志行，供快照使用。
    pub fn remember_capture(&self, job_id: &str, cap: snapshot::Capture) {
        self.captures
            .lock()
            .unwrap()
            .insert(job_id.to_string(), cap);
    }

    pub fn take_capture(&self, job_id: &str) -> Option<snapshot::Capture> {
        self.captures.lock().unwrap().remove(job_id)
    }

    /// Structured log: file + SQLite + live SSE, in that order.
    pub fn log_ctx(
        &self,
        level: logging::Level,
        target: &str,
        msg: impl Into<String>,
        job_id: Option<&str>,
        session_id: Option<&str>,
        fields: Value,
    ) {
        let mut rec = logging::Record::new(level, target, msg.into());
        rec.job_id = job_id.map(String::from);
        rec.session_id = session_id.map(String::from);
        rec.fields = fields;
        let rec = rec.redacted();

        self.logger.write(&rec);
        self.db.log_record(&rec);

        self.emit_global(json!({
            "type": "system_event",
            "at": rec.at,
            "level": rec.level.as_str(),
            "target": rec.target,
            "msg": rec.msg,
            "jobId": rec.job_id,
            "sessionId": rec.session_id,
            "fields": rec.fields,
        }));
    }

    pub fn touch_job(&self, job: &Job) {
        let _ = self.db.upsert_job(job);
        if let Ok(v) = serde_json::to_value(job) {
            self.emit_global(json!({ "type": "job_updated", "job": v }));
        }
    }

    /* ── job lifecycle ── */

    pub fn create_job(&self, conv: &Conversation, hit: &rules::TriggerHit) -> Job {
        let cfg = self.config.read().unwrap().clone();
        let is_admin = cfg.is_admin(&conv.author.id);

        let mut job = Job::empty(&next_job_id(self));
        job.channel = conv.channel.clone();
        job.requester = Requester {
            id: conv.author.id.clone(),
            name: conv.author.name.clone(),
        };
        job.trigger = Trigger {
            kind: hit.kind.clone(),
            label: hit.label.clone(),
            rule_id: hit.rule_id.clone(),
        };
        job.question = conv.text();
        job.state = JobState::Queued;
        job.agent = match self.mode() {
            AgentMode::Opencode => "opencode",
            AgentMode::Gateway => "gateway",
            AgentMode::Skill => "skill",
        }
        .into();
        job.acp_session_id = "-".into();
        job.message_count = conv.len() as u32;
        job.input_files=conv.attachments();
        job.kind = if conv.attachments().is_empty() {
            "knowledge".into()
        } else {
            "log".into()
        };
        job.visibility = access::resolve_visibility(&cfg, &conv.channel, is_admin);

        let _ = self.db.upsert_job(&job);
        self.touch_job(&job);
        job
    }

    /// Create the job thread and start streaming events for it.
    pub fn dispatch(self: &Arc<Self>, job: Job, conv: Conversation) {
        let flag = Arc::new(AtomicBool::new(false));
        self.active
            .lock()
            .unwrap()
            .insert(job.id.clone(), Arc::clone(&flag));

        self.emit(&job.id, ev_trigger(&conv.messages[0]));
        if conv.len() > 1 {
            self.emit(
                &job.id,
                ev_conversation(
                    &conv.texts(),
                    self.config.read().unwrap().debounce_ms,
                ),
            );
        }
        self.emit(
            &job.id,
            ev_context(json!([
                { "kind": "messages", "label": "对话消息", "count": conv.len() },
                { "kind": "files", "label": "附件", "count": conv.attachments().len() },
                { "kind": "env", "label": "环境信息", "count": 1 },
                { "kind": "runbook", "label": "知识库", "count": 1 }
            ])),
        );

        let me = Arc::clone(self);
        let job_id = job.id.clone();
        std::thread::spawn(move || {
            me.run_job(job_id, conv, flag);
        });
    }

    fn run_job(self: Arc<Self>, job_id: String, conv: Conversation, cancel: Arc<AtomicBool>) {
        // 真限流：拿不到槽位就在这里排队（dispatch 已把任务记进 active，
        // 所以排队期间 /api/jobs/{id}/cancel 仍然有效）。
        let max = self.config().max_concurrent_jobs.max(1) as usize;
        let slot = match self.gate.acquire(max, std::time::Duration::from_secs(600)) {
            Some(s) => s,
            None => {
                self.emit(&job_id, ev_notice("warn", "排队超过 10 分钟，任务放弃"));
                let mut job = self.db.job(&job_id).unwrap_or_else(|| Job::empty(&job_id));
                job.state = JobState::Failed;
                job.verdict = Some("并发队列等待超时，任务未执行".into());
                job.finished_at = Some(now_ms());
                self.touch_job(&job);
                self.active.lock().unwrap().remove(&job_id);
                return;
            }
        };
        let slot_index = slot.index as u32;

        // 排队期间可能已被取消：先确认再置 Running，避免把取消覆盖掉。
        let mut job = self.db.job(&job_id).unwrap_or_else(|| Job::empty(&job_id));
        if job.state == JobState::Canceled || cancel.load(std::sync::atomic::Ordering::SeqCst) {
            self.active.lock().unwrap().remove(&job_id);
            return;
        }

        job.state = JobState::Running;
        job.started_at = Some(now_ms());
        job.slot = slot_index;
        self.touch_job(&job);
        self.emit(&job_id, ev_state(JobState::Running));

        let final_state = match self.run_turn(&job_id, &conv, &cancel) {
            Ok(state) => state,
            Err(e) => {
                self.patch_job(&job_id, |job| job.verdict=Some(format!("诊断中断：{e}")));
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

        // 快照必须在「终态对外可见」之前写好：外部（eval / UI / 轮询脚本）
        // 看到 done 就应当能读到快照，否则是竞态。
        snapshot::write(&self, &job, &conv);

        let settle = if final_state == JobState::Done {
            "recovered"
        } else {
            "blocked"
        };
        self.db.settle_decisions(&job_id, settle);
        self.emit(&job_id, ev_state(final_state));

        self.log_ctx(
            if final_state == JobState::Done {
                logging::Level::Info
            } else {
                logging::Level::Warn
            },
            "job",
            format!("job finished · {}", final_state.as_str()),
            Some(&job_id),
            Some(&job.acp_session_id),
            json!({
                "state": final_state.as_str(),
                "severity": job.severity,
                "durationMs": job.duration_ms,
                "kind": job.kind,
                "visibility": job.visibility,
                "skill": job.skill_id,
                "policy": { "allow": job.policy.allow, "deny": job.policy.deny, "redirect": job.policy.redirect },
            }),
        );

        // hand the conclusion back to chat — a diagnosis nobody sees is useless
        if job.trigger.kind!="manual"{sink::deliver_all(&self, &job);}

        drop(slot); // Readers observing a terminal job must also observe a released slot.
        // 终态最后才对外可见：DB 里出现 done 时，快照与回写都已经完成。
        // 之前顺序反了，导致「看到 done 立刻读 outbox/快照」会偶发读不到。
        self.touch_job(&job);

        self.active.lock().unwrap().remove(&job_id);
        self.log(
            "info",
            &format!("job {job_id} finished · {}", final_state.as_str()),
        );
    }

    fn run_turn(
        self: &Arc<Self>,
        job_id: &str,
        conv: &Conversation,
        cancel: &AtomicBool,
    ) -> Result<JobState, String> {
        /* 1. attachments → parsed facts */
        let mut log_name = String::new();
        let mut files: Vec<(String, String)> = Vec::new();

        let profile=site::Profile::load(&self.workspace)?;
        let question_text=conv.text();
        let mut maps=std::collections::HashMap::<String,Vec<usize>>::new();
        let mut large_logs=Vec::new();
        // Keep concurrent multi-file sample sets bounded, independent of the agent slot count.
        let batch_slot=if conv.attachments().iter().any(|a|a.name.ends_with(".agentdesk.json")) {
            loop{
                if cancel.load(Ordering::Relaxed){return Ok(JobState::Canceled)}
                if let Some(slot)=self.batch_gate.acquire(2,Duration::from_millis(150)){break Some(slot)}
            }
        }else{None};
        let scan_start=std::time::Instant::now();
        let plan=bundle::expand(&self.workspace,conv.attachments(),&profile)?;
        let config_key=serde_json::to_string(&(&profile,&plan.packages)).map_err(|e|e.to_string())?;
        let mut unreadable=plan.errors;
        let mut cache_hits=0;
        let mut input_bytes=0u64;
        let cap=attachment::MAX_BYTES.min(16*1024*1024/plan.files.len().max(1) as u64);
        let read=|att:&Attachment| self.reader.read(&self.workspace,att,cap,&profile,&question_text,cancel,&config_key);
        if !plan.files.is_empty(){
            self.emit(job_id,ev_notice("info",format!("扫描 {} 个文件，并行上限 {}",plan.files.len(),profile.workers.min(4))));
        }
        for chunk in plan.files.chunks(profile.workers.min(4)){
            if cancel.load(Ordering::Relaxed){return Ok(JobState::Canceled)}
            let results=std::thread::scope(|scope|{
                let handles:Vec<_>=chunk.iter().map(|att|scope.spawn(||read(att))).collect();
                handles.into_iter().map(|h|h.join().unwrap_or_else(|_|Err("扫描线程异常".into()))).collect::<Vec<_>>()
            });
            for (att,result) in chunk.iter().zip(results){
            let (loaded,cached,size)=match result{
                Ok(result)=>result,
                Err(_) if cancel.load(Ordering::Relaxed)=>return Ok(JobState::Canceled),
                Err(reason)=>{
                    self.emit(job_id,ev_notice("warn",format!("附件 {} 无法读取：{}",att.name,reason)));
                    unreadable.push(format!("{}（{}）",att.name,reason));
                    continue
                }
            };
            input_bytes+=size;
            cache_hits+=usize::from(cached);
            if !loaded.original.is_empty(){
                large_logs.push(json!({"file":att.name,"lines":loaded.lines,"selected":loaded.original.len(),"clipped":loaded.clipped}));
                maps.insert(att.name.clone(),loaded.original);
            }
            for note in &loaded.notes {
                self.emit(job_id, ev_notice("warn", note.clone()));
            }
            let content = loaded.text;
            let facts = skills::parse_file(&att.name, &att.path, &content);
            self.emit(job_id, ev_file(&facts));
            self.emit(job_id, ev_state(JobState::Matched));
            files.push((att.name.clone(),content));
            log_name = att.name.clone();
            }
        }

        // 有附件但一个都读不出来：这是失败，不是"没有日志"。
        if files.is_empty() && !unreadable.is_empty() {
            let reason = format!("附件无法读取：{}", unreadable.join("；"));
            self.patch_job(job_id, |j| {
                j.state = JobState::Failed;
                j.verdict = Some(reason.clone());
                j.finished_at = Some(now_ms());
            });
            self.emit(
                job_id,
                ev_result(
                    "critical",
                    "诊断失败 · 附件无法读取",
                    &reason,
                    json!([]),
                    vec![],
                    &reason,
                ),
            );
            return Ok(JobState::Failed);
        }

        self.patch_job(job_id, |j| j.progress = 0.2);

        // No attachment → a consultation, not an incident. Answer from the
        // configured code repos and docs rather than failing to find a log.
        if files.is_empty() {
            return self.run_knowledge(job_id, conv, cancel);
        }


        let original=|name:&str,line:usize|maps.get(name).and_then(|m|m.get(line.saturating_sub(1))).copied().unwrap_or(line);
        let scan_ms=scan_start.elapsed().as_millis();
        let parse_start=std::time::Instant::now();
        let mut rows=site::scan_sources(&profile,&mut files,&conv.text(),cancel,&plan.sources);
        if cancel.load(Ordering::SeqCst){return Ok(JobState::Canceled)}
        for e in &mut rows{e.line=original(&e.file,e.line)}
        let log_text=files.iter().map(|(_,c)|c.as_str()).collect::<String>();
        let links=rows.iter().enumerate().map(|(i,a)|rows.iter().enumerate().filter(|(j,b)|i!=*j&&site::linked(a,b,profile.window_ms)).map(|(j,_)|j+1).collect::<Vec<_>>()).collect::<Vec<_>>();
        let mut report=json!({"packages":plan.packages,"performance":{"files":files.len(),"cacheHits":cache_hits,"bytes":input_bytes,"scanMs":scan_ms,"parseMs":parse_start.elapsed().as_millis()},"links":links,"version":1,"profile":profile.name,"evidence":rows,"truncated":[],"largeLogs":large_logs,"unreadable":unreadable,"status":"preliminary"});
        self.patch_job(job_id,|j|j.report=Some(report.clone()));
        let reason = format!(
            "识别到 {} 的求助消息，并收到日志 {}（{} 行，{} 条 ERROR / {} 条 WARN）。正在核对跨文件证据。",
            conv.channel,
            log_name,
            log_text.lines().count(),
            log_text.matches("ERROR").count(),
            log_text.matches("WARN").count(),
        );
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
        let haystack = format!("{} {}", conv.text(), log_text);

        // 历史库：只做"候选与先验"，不产出结论
        let cfg_route = self.config();
        let hist_cases = if cfg_route.history_mode == "off" {
            Vec::new()
        } else {
            let query=profile.expand(&format!("{} {}",conv.text(),rows.iter().filter(|e|e.abnormal).take(3).map(|e|e.text.as_str()).collect::<Vec<_>>().join(" ")));
            let ents = entity::extract(&query, &cfg_route.entity_aliases);
            let k = cfg_route.history_top_k as usize;
            let mut cases = self.history.read().unwrap().query(&query, &ents, k);
            cases.retain(|c| c.score >= cfg_route.history_min_score as f64);
            cases
        };
        if cfg_route.history_mode=="shadow" {self.log_ctx(logging::Level::Info,"history","shadow hits",Some(job_id),None,json!({"ids":hist_cases.iter().map(|h|&h.id).collect::<Vec<_>>()}));}
        let prior = skills::history_prior(&skills, &hist_cases, &cfg_route.history_mode);
        let routing = skills::rank_skills(
            &skills,
            &haystack,
            &prior,
            cfg_route.skill_margin,
            1.0,
        );
        let skill=routing.chosen.map(|i|skills[i].clone()).unwrap_or_else(||{
        self.emit(job_id,ev_notice("info","未命中专业技能，继续通用取证"));
        Skill{id:"generic".into(),name:"通用异常分析".into(),description:String::new(),matches:vec![],steps:vec![],prompt:"核对首个异常和跨来源反证".into()}
        });
        if routing.ambiguous {
            self.emit(
                job_id,
                ev_notice(
                    "warn",
                    format!(
                        "技能路由存在歧义：{}（分差 {:.2}），已把候选写进 prompt",
                        routing
                            .candidates
                            .iter()
                            .take(2)
                            .map(|c| format!("{}（{:.1}）", c.skill_id, c.score))
                            .collect::<Vec<_>>()
                            .join(" / "),
                        routing.margin
                    ),
                ),
            );
        }

        let mut findings = skills::analyze(&skill, &log_text);
        findings.sort_by_key(|f|match f.severity.as_str(){"critical"=>0,"high"=>1,"medium"=>2,_=>3});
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

        /* 4.5 感知：日志类型 + 关联风险 */
        let perception = perception::analyze(conv, &files, &log_text);
        for risk in &perception.risks {
            self.emit(job_id, ev_notice("warn", risk.clone()));
        }
        if !perception.risks.is_empty() {
            self.log_ctx(
                logging::Level::Warn,
                "perception",
                "input association risks detected",
                Some(job_id),
                None,
                json!({ "risks": perception.risks, "attachments": perception.attachments }),
            );
        }

        /* 4.6 证据包：排序后的日志行 + 技能命中 + 知识引用 + 只读工具 */
        let question = conv.text();
        let mut pack = context::build(self, &skill, &question, &log_text, &files);
        if !maps.is_empty(){
            if let Some(lp)=&mut pack.logpack{
                for l in lp.timeline.iter_mut().chain(lp.by_kind.values_mut().flatten()){
                    l.line=original(&l.src,l.line as usize) as u32;
                }
            }
            for l in &mut pack.log_lines{
                let mut offset=0;
                for (name,body) in &files{
                let len=body.lines().count();
                    let line=l.line as usize;
                    if line>offset && line<=offset+len{
                        l.line=original(name,line-offset) as u32;
                        l.text=format!("[{}] {}",name,l.text);
                        break;
                    }
                    offset+=len;
                }
            }
        }
        // shadow：记录但不注入；on：注入 prompt 与路由先验（先验已在上面用过）
        if cfg_route.history_mode == "on" && !hist_cases.is_empty() {
            pack.history = hist_cases.clone();
        }
        pack.skill_routing = Some(routing.to_json());
        let mode = self.mode();
        let is_acp = mode != AgentMode::Skill;
        let version = if self.config().prompt_version == "v2" && !pack.history.is_empty() {
            "v3".to_string()
        } else {
            self.config().prompt_version.clone()
        };
        let prompt=if is_acp {site::prompt(context::render(&pack,&skill,&version),&rows,profile.window_ms)}else{String::new()};
        self.remember_capture(
            job_id,
            snapshot::Capture {
                version: if is_acp { version.clone() } else { "skill".into() },
                text:prompt.clone(),
                log_lines: context::log_lines_json(&pack),
                kb_ms: pack.kb_ms,
                kb_rebuilt: pack.kb_rebuilt,
                perception: Some(perception.clone()),
                citations: pack.citations.clone(),
                logpack: pack.logpack.clone(),
                evidence: Some(pack.evidence.clone()),
                history: pack.history.clone(),
                skill_routing: pack.skill_routing.clone(),
            },
        );

        if cancel.load(Ordering::SeqCst) {
            return Ok(JobState::Canceled);
        }
        let severity = skills::worst_severity(&findings);
        let mut facts=Vec::new();
        for f in findings.iter().take(3){
            if let Some((name,line))=files.iter().find_map(|(n,t)|t.lines().position(|l|f.samples.iter().any(|x|!x.is_empty()&&l.trim().starts_with(x))).map(|i|(n,i+1))){
                facts.push(format!("{}（命中 {} 次，{}:{}）",f.message,f.hits,name,original(name,line)));
            }
        }
        if facts.is_empty(){for e in rows.iter().filter(|e|e.abnormal).take(2){facts.push(format!("{}:{} {}",e.file,e.line,e.text))}}
        if facts.is_empty(){facts.push("未定位，需补充故障时间与相关日志".to_string())}
        let mut root=format!("待核实 · {}",facts.join("；"));
        if let Some(case)=pack.history.first(){root.push_str(&format!("\n相似案例 {}（仅供比较）{}",case.id,case.conclusion))}
        report["findings"]=json!(findings);
        report["history"]=json!(pack.history);
        report["skill"]=json!(skill.id);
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

        report["actions"]=json!(actions);
        let note = format!(
            "确定性 skill「{}」产出，{} 步规则命中 {} 项；规则命中仅为线索，需复核因果。",
            skill.name,
            skill.steps.len(),
            findings.len()
        );

        let (mut root, mut was_redacted) = access::maybe_redact(&self.config(), &root);

        /* 5.5 快路径：确定性证据已经够了，先给一个初步结论（TTFI） */
        let first_at = now_ms();
        let cfg_fast = self.config();
        self.patch_job(job_id, |j| {
            j.ttfi_ms = Some((first_at - j.started_at.unwrap_or(first_at)).max(0) as u64);
            if is_acp && cfg_fast.fast_path {
                j.verdict = Some(format!("【初步】{root}"));
                j.severity = Some(severity.to_string());
                j.provisional = true;
            }
        });
        if is_acp && cfg_fast.fast_path {
            self.emit(
                job_id,
                model::ev_result_provisional(severity, &root, &actions),
            );
        }

        /* 5. optional real ACP turn */
        drop(batch_slot);
        let agent_start=std::time::Instant::now();
        let acp_ok=is_acp && self.run_acp(mode,job_id,&prompt,&files,profile.timeout_seconds,cancel);
        if cancel.load(Ordering::SeqCst){return Ok(JobState::Canceled)}
        if acp_ok{
            let text:String=self.db.events(job_id,0).iter().filter(|e|e["type"]=="assistant_text").filter_map(|e|e["text"].as_str()).collect();
            if let Some(suggestion)=site::suggestion(&text,&rows){
                let (safe,redacted)=access::maybe_redact(&cfg_route,&suggestion);
                was_redacted|=redacted;
                root.push_str(&format!("\n{}",safe));
                report["agent"]=json!(safe);
            }
        }
        report["performance"]["agentMs"]=json!(agent_start.elapsed().as_millis());
        report["summary"]=json!(root);
        report["status"]=json!("needs_review");
        if is_acp && !acp_ok {
            self.emit(
                job_id,
                ev_notice(
                    "info",
                    "ACP agent 本轮不可用，已回退到确定性 skill 结论",
                ),
            );
        }



        self.emit(
            job_id,
            ev_result(
                severity,
                if findings.is_empty() {
                    "诊断完成 · 未命中已知故障特征"
                } else {
                    "诊断完成 · 规则线索待复核"
                },
                &root,
                json!(actions),
                files.iter().map(|(n,_)|n.clone()).collect(),
                &note,
            ),
        );

        self.patch_job(job_id, |j| {
            j.report=Some(report);
            j.verdict = Some(root);
            j.severity = Some(severity.to_string());
            j.progress = 1.0;
            j.redacted = was_redacted;
            j.kind = "log".into();
            j.provisional = false;
            j.perception = Some(perception);
            j.citations = pack.citations.clone();
        });

        Ok(JobState::Done)
    }

    /// Consultation path: no log, answer from code / docs.
    fn run_knowledge(
        self: &Arc<Self>,
        job_id: &str,
        conv: &Conversation,
        cancel: &AtomicBool,
    ) -> Result<JobState, String> {
        let question = conv.text();
    // 咨询路径没有 prompt 组装，但快照仍要记录"问题是什么"，便于评测检索质量
    self.remember_capture(
        job_id,
        snapshot::Capture {
            version: "knowledge".into(),
            text: question.clone(),
            log_lines: Vec::new(),
            kb_ms: None,
            kb_rebuilt: None,
            perception: None,
            citations: Vec::new(),
            logpack: None,
            evidence: None,
            history: Vec::new(),
            skill_routing: None,
        },
    );

        self.emit(
            job_id,
            ev_thought(format!(
                "消息里没有日志附件，按咨询类处理：在配置的代码仓与文档中检索依据，而不是硬找故障特征。问题是「{}」",
                question.chars().take(60).collect::<String>()
            )),
        );

        if cancel.load(Ordering::SeqCst) {
            return Ok(JobState::Canceled);
        }

        self.patch_job(job_id, |j| {
            j.kind = "knowledge".into();
            j.progress = 0.5;
        });

        let mut citations = knowledge::search(self, &question, 8);
        let cfg=self.config();
        if cfg.history_mode=="on"{
            let query=site::Profile::load(&self.workspace)?.expand(&question);
            let ents=entity::extract(&query,&cfg.entity_aliases);
            let mut cases:Vec<_>=self.history.read().unwrap().query(&query,&ents,cfg.history_top_k as usize).into_iter().filter(|h|h.score>=cfg.history_min_score as f64).map(|h|Citation{source:"history".into(),path:h.id,line:0,snippet:format!("相似现象 {}，历史原因（待核实）{}",h.symptom,h.conclusion),score:h.score as u32}).collect();
            cases.append(&mut citations);citations=cases;
        }
        self.emit(
            job_id,
            ev_knowledge(
                &citations,
                if citations.is_empty() {
                    "知识库里没有匹配内容（检查 docsDir / repos 配置）".to_string()
                } else {
                    format!("检索到 {} 处相关依据", citations.len())
                },
            ),
        );

        if citations.is_empty() {
            self.emit(
                job_id,
                ev_result(
                    "low",
                    "未能回答 · 知识库无匹配",
                    "配置的代码仓与文档中都没有找到与问题相关的片段。",
                    json!([
                        model::action("P0", "确认 docsDir 与 repos 配置指向了正确的目录", "值班工程师"),
                        model::action("P1", "补充该问题的 runbook，或用 @提及 + 附件重新提问", "值班工程师"),
                    ]),
                    vec![],
                    "本次没有调用 agent：证据不足时给出明确失败，比编一个答案更有用。",
                ),
            );
            self.patch_job(job_id, |j| {
                j.verdict = Some("知识库无匹配内容".into());
                j.severity = Some("low".into());
                j.progress = 1.0;
            });
            return Ok(JobState::Done);
        }

        let mut root = String::from("依据检索到的资料与案例：");
        for c in citations.iter().take(3) {
            root.push_str(&format!("\n· {}:{} — {}", c.path, c.line, c.snippet));
        }
        let (root, was_redacted) = access::maybe_redact(&self.config(), &root);

        let attachments: Vec<String> = citations
            .iter()
            .take(5)
            .map(|c| format!("{}:{}", c.path, c.line))
            .collect();

        self.emit(
            job_id,
            ev_result(
                "low",
                "回答完成 · 基于代码/文档",
                &root,
                json!([
                    model::action("P0", "按引用位置核对是否与当前版本一致", "提问者"),
                    model::action("P1", "若答案不完整，补充日志或指向具体模块后重问", "提问者"),
                ]),
                attachments,
                "咨询类问题由知识检索直接回答；never-ask 策略下未执行任何工具调用，0 次人工介入。",
            ),
        );

        self.patch_job(job_id, |j| {
            j.verdict = Some(root);
            j.severity = Some("low".into());
            j.progress = 1.0;
            j.citations = citations;
            j.redacted = was_redacted;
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
        mode: AgentMode,
        job_id: &str,
        prompt: &str,
        files:&[(String,String)],
        timeout:u64,
        cancel: &AtomicBool,
    ) -> bool {
        let Some((program, base_args)) = self.command_for(mode) else {
            self.emit(job_id, ev_notice("warn", "未配置当前模式的 ACP 连接，保留本地结果"));
            return false;
        };
        // 把真正用的命令记下来：ACP "initialize timed out" 时，
        // 第一步就该知道走的是 bridge 还是直接 spawn opencode。
        self.log_ctx(
            logging::Level::Info,
            "acp",
            format!("spawn {} {}", program, base_args.join(" ")),
            Some(job_id),
            None,
            json!({ "program": program, "args": base_args }),
        );
        // Sandbox the agent: its cwd contains only this job's log copies.
        let cwd = if self.config.read().unwrap().sandbox_agent {
            match self.sandbox_dir(job_id,files){Ok(p)=>p,Err(msg)=>{self.emit(job_id,ev_notice("warn",msg));return false}}
        } else {
            self.workspace.clone()
        }
        .to_string_lossy()
        .to_string();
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

        let args = base_args;
        let mut args = args;
        args.push("--cwd".to_string());
        args.push(cwd.clone());

        let on_stderr: acp::StderrHandler = {
            let engine = Arc::clone(self);
            let jid = job_id.to_string();
            Arc::new(move |line: &str| {
                engine.log_ctx(
                    logging::Level::Warn,
                    "acp.stderr",
                    line,
                    Some(&jid),
                    None,
                    serde_json::Value::Null,
                );
            })
        };

        let mut session = match acp::AcpSession::start_full(
            &program,
            &args,
            &cwd,
            if mode == AgentMode::Gateway { json!([]) } else { self.mcp_servers() },
            on_update,
            on_permission,
            Some(on_stderr),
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
        self.log_ctx(
            logging::Level::Info,
            "acp",
            format!("session/new · {} {}", session.agent_name, session.agent_version),
            Some(job_id),
            Some(&session.session_id),
            json!({ "program": program, "args": args, "cwd": cwd }),
        );

        if cancel.load(Ordering::SeqCst) {
            session.cancel();
            return true;
        }

        match session.prompt_cancelable(prompt, Duration::from_secs(timeout),cancel) {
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
                self.emit(job_id, ev_tool_call_src(&id, &title, &class, &arg, "agent"));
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

        self.log_ctx(
            logging::Level::Info,
            "policy",
            format!("decision · {}", decision.verdict.as_str()),
            Some(job_id),
            None,
            json!({
                "verdict": decision.verdict.as_str(),
                "rule": decision.rule_id,
                "risk": decision.risk,
                "tool": name,
                "arg": arg,
                "decidedUs": decision.decided_us,
            }),
        );

        acp::PermissionAnswer {
            allow: decision.verdict == Verdict::Allow,
        }
    }

    /// A job left in an active state by a crash or restart will never finish on
    /// its own: the worker thread that owned it is gone. Reconcile them at boot,
    /// or the queue, the slot count and the success rate all lie forever.
    pub fn reconcile_orphans(&self) -> usize {
        let mut fixed = 0;
        for mut job in self.db.active_jobs() {
            if !job.state.is_active() {
                continue;
            }
            let previous = job.state;
            job.state = JobState::Failed;
            job.verdict = Some(format!(
                "进程重启导致中断（中断前状态 {}），可重跑",
                previous.as_str()
            ));
            job.finished_at = Some(now_ms());
            job.duration_ms = Some(now_ms() - job.created_at);
            self.touch_job(&job);
            self.db.settle_decisions(&job.id, "interrupted");
            self.emit(&job.id, ev_state(job.state));
            fixed += 1;
        }

        if fixed > 0 {
            self.log_ctx(
                logging::Level::Warn,
                "engine",
                format!("reconciled {fixed} orphaned job(s) left running by a restart"),
                None,
                None,
                json!({ "count": fixed }),
            );
        }
        fixed
    }

    /// How many jobs are running right now.
    pub fn active_count(&self) -> usize {
        self.active.lock().unwrap().len()
    }

    /// Ids of running jobs, for shutdown reporting.
    pub fn active_ids(&self) -> Vec<String> {
        self.active.lock().unwrap().keys().cloned().collect()
    }

    /// Wait for in-flight jobs to finish, up to `timeout_ms`.
    ///
    /// Returns how many were still running when the budget ran out. Called before
    /// a restart so a diagnosis that is 80% done is not thrown away — that work
    /// costs an agent turn and real money.
    pub fn drain(&self, timeout_ms: u64) -> usize {
        let deadline = now_ms() + timeout_ms as i64;
        loop {
            let n = self.active_count();
            if n == 0 || now_ms() >= deadline {
                return n;
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
    }

    /// Ask every running job to stop at its next checkpoint.
    pub fn cancel_all(&self) -> usize {
        let map = self.active.lock().unwrap();
        for flag in map.values() {
            flag.store(true, Ordering::SeqCst);
        }
        map.len()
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

        let cfg = self.config.read().unwrap().clone();

        /* 1. operator command? handled immediately, never becomes a job */
        if let Some(cmd) = commands::parse(&cfg.command_prefix, &msg.text) {
            if cmd.name=="detail"{self.log("warn","详情命令只接受专用私信入口");return true}
            if cmd.name!="help" && (cfg.admin_users.is_empty() || !cfg.is_admin(&msg.author.id)) {
                self.log(
                    "warn",
                    &format!("command /{} denied for {}", cmd.name, msg.author.id),
                );
                return true;
            }
            let requester = Requester {
                id: msg.author.id.clone(),
                name: msg.author.name.clone(),
            };

            // `/restart` needs the process itself, not just a reply string.
            if cmd.name == "restart" {
                let reason = cmd
                    .args
                    .first()
                    .cloned()
                    .unwrap_or_else(|| "manual".into());
                let (reply, will_exit) = restart::request(self, &msg.channel, &requester, &reason);
                sink::deliver_reply(self, &msg.channel, &requester, &reply);
                self.emit_global(json!({
                    "type": "command_reply",
                    "channel": msg.channel,
                    "text": reply,
                }));

                if will_exit {
                    // flush the reply, then stop gracefully: running jobs get a
                    // chance to finish instead of being cut off
                    let engine = Arc::clone(self);
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(500));
                        restart::graceful_exit(&engine, restart::EXIT_RESTART);
                    });
                }
                return true;
            }

            // `/shutdown` stops for good (watchdog exits on code 0)
            if cmd.name == "shutdown" {
                let (reply, will_exit) = restart::request_stop(self, &requester);
                sink::deliver_reply(self, &msg.channel, &requester, &reply);
                self.emit_global(json!({
                    "type": "command_reply",
                    "channel": msg.channel,
                    "text": reply,
                }));

                if will_exit {
                    let engine = Arc::clone(self);
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(500));
                        restart::graceful_exit(&engine, restart::EXIT_STOP);
                    });
                }
                return true;
            }

            if let Some(reply) = commands::execute(self, &msg, &cmd) {
                sink::deliver_reply(self, &msg.channel, &requester, &reply);
                self.emit_global(json!({
                    "type": "command_reply",
                    "channel": msg.channel,
                    "text": reply,
                }));
                self.log("debug", &format!("command /{} handled", cmd.name));
            }
            return true;
        }

        /* 1.5 聊天白名单：只允许名单内的用户/频道触发诊断（空=不限制） */
        // 注意：admin_users 为空时 is_admin() 会放行所有人（单操作员模式），
        // 所以白名单豁免必须用"显式列出的管理员"，不能用 is_admin()。
        let is_listed_admin = !cfg.admin_users.is_empty()
            && cfg.admin_users.iter().any(|u| u == &msg.author.id);
        if !is_listed_admin
            && !cfg
                .chat_whitelist
                .allows(&msg.author.id, &msg.author.name, &msg.channel)
        {
            self.whitelist_denied
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.log(
                "warn",
                &format!(
                    "chat whitelist denied {} ({}) in {}",
                    msg.author.id, msg.author.name, msg.channel
                ),
            );
            self.emit_global(json!({
                "type": "whitelist_denied",
                "channel": msg.channel,
                "author": msg.author.id,
                "name": msg.author.name,
            }));
            return true;
        }

        /* 2. otherwise buffer it into the conversation and let the debounce settle it */
        let pending = self.conversations.lock().unwrap().push(msg);
        let open = self.conversations.lock().unwrap().open_count();
        self.emit_global(json!({
            "type": "conversation_open",
            "open": open,
            "pending": pending,
        }));
        true
    }

    /// Poll every enabled chat source once. Returns how many new messages landed.
    pub fn poll_chat_sources(self: &Arc<Self>) -> usize {
        private_reply::poll(self);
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

/// 把实体并进 opens 里对应 incident（按归一化去重），并推进 last_at。
fn merge_entities(
    opens: &mut Vec<incident::OpenIncident>,
    id: &str,
    entities: &[String],
    at: i64,
) {
    if let Some(i) = opens.iter_mut().find(|i| i.id == id) {
        i.last_at = i.last_at.max(at);
        for e in entities {
            if !i
                .entities
                .iter()
                .any(|x| entity::normalize(x) == entity::normalize(e))
            {
                i.entities.push(e.clone());
            }
        }
    } else {
        opens.push(incident::OpenIncident {
            id: id.to_string(),
            entities: entities.to_vec(),
            last_at: at,
        });
    }
}

/// 任务 id：必须是原子的。
///
/// 旧实现是 read-kv → +1 → write-kv 两步；并发 ingest 时两个线程会读到同一个
/// `job_seq`，生成同一个 `JOB-xxxx`，后写入的覆盖前一个。
/// 表现是"发了 10 条只有 7 个任务"，顺序发送永远复现不了。
fn next_job_id(engine: &Engine) -> String {
    let next = engine
        .job_seq
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        + 1;
    engine.db.kv_set("job_seq", &next.to_string());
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

/// `--rollback-to <name>`: restore a specific backup directory.
pub fn run_rollback_to(name: &str) {
    let ws = http::workspace_dir();
    let db = ws.join("agentdesk.db");
    println!("[agentdesk] workspace: {}", ws.display());
    match migrate::restore_named(&db, name) {
        Ok(dir) => println!("[agentdesk] 已从 {} 恢复", dir.display()),
        Err(e) => {
            eprintln!("[agentdesk] 回滚失败: {e}");
            std::process::exit(1);
        }
    }
}

/// `--migrate-dry-run`: print what an upgrade would do, change nothing.
pub fn run_migrate_dry_run() {
    let ws = http::workspace_dir();
    let db = ws.join("agentdesk.db");
    println!("[agentdesk] workspace : {}", ws.display());
    println!("[agentdesk] 目标版本  : v{}", migrate::SCHEMA_VERSION);
    match migrate::pending(&db) {
        Ok(steps) if steps.is_empty() => println!("[agentdesk] 已是最新，无需迁移"),
        Ok(steps) => {
            println!("[agentdesk] 将执行 {} 个步骤：", steps.len());
            for s in steps {
                println!("  {s}");
            }
            println!("[agentdesk] 未改动任何数据（dry-run）");
        }
        Err(e) => {
            eprintln!("[agentdesk] {e}");
            std::process::exit(1);
        }
    }
}

/// `--rollback`: restore the newest database backup and exit.
pub fn run_rollback() {
    let ws = http::workspace_dir();
    let db = ws.join("agentdesk.db");
    println!("[agentdesk] workspace: {}", ws.display());
    match migrate::restore_latest(&db) {
        Ok(dir) => {
            println!("[agentdesk] 已从备份恢复: {}", dir.display());
            println!("[agentdesk] 现有备份:");
            for b in migrate::backups(&db) {
                println!(
                    "  {} · {} KB",
                    b["name"].as_str().unwrap_or("-"),
                    b["bytes"].as_u64().unwrap_or(0) / 1024
                );
            }
        }
        Err(e) => {
            eprintln!("[agentdesk] 回滚失败: {e}");
            std::process::exit(1);
        }
    }
}










