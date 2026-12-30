//! Typed runtime configuration.
//!
//! Previously this was a free-form `serde_json::Value`, which meant every reader
//! poked at it with `.get("...")` and silently tolerated typos. A typed struct
//! with `#[serde(default)]` keeps old rows loadable, makes new keys discoverable,
//! and gives one place to document what the engine can be told to do.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::db::Db;
use super::model::Ts;

/// A code or docs location the knowledge path can search.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RepoSpec {
    pub name: String,
    /// Local path. If absent and `url` is set, the engine clones into
    /// `workspace/repos/<name>`.
    pub path: Option<String>,
    pub url: Option<String>,
    pub branch: Option<String>,
    /// "code" | "docs"
    pub kind: String,
}

/// 聊天白名单：为空表示不限制；非空时逐项过滤，用户与频道之间是 AND。
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChatWhitelist {
    #[serde(default)]
    pub users: Vec<String>,
    #[serde(default)]
    pub channels: Vec<String>,
}

impl ChatWhitelist {
    pub fn is_empty(&self) -> bool {
        self.users.is_empty() && self.channels.is_empty()
    }

    /// 去空白、去重；频道统一补 `#` 前缀。
    pub fn sanitize(&mut self) {
        fn clean(list: &mut Vec<String>, prefix: bool) {
            let mut out: Vec<String> = Vec::new();
            for raw in list.drain(..) {
                let mut s = raw.trim().to_string();
                if s.is_empty() {
                    continue;
                }
                if prefix && !s.starts_with('#') {
                    s = format!("#{s}");
                }
                if !out.contains(&s) {
                    out.push(s);
                }
            }
            *list = out;
        }
        clean(&mut self.users, false);
        clean(&mut self.channels, true);
    }

    /// 用户支持 id 精确匹配，也兼容显示名（仅当显示名在名单里时）。
    pub fn allows(&self, user_id: &str, user_name: &str, channel: &str) -> bool {
        if self.is_empty() {
            return true;
        }
        let user_ok = self.users.is_empty()
            || self
                .users
                .iter()
                .any(|u| u == user_id || (!user_name.is_empty() && u == user_name));
        let channel_ok = self.channels.is_empty() || self.channels.iter().any(|c| c == channel);
        user_ok && channel_ok
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChatSourceKind {
    /// Messages only arrive through the HTTP API (the built-in simulator).
    Simulated,
    /// Also poll `chat.inbox` for dropped JSON files — the seam a real CLI or
    /// webhook adapter plugs into.
    Folder,
}

impl ChatSourceKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Simulated => "simulated",
            Self::Folder => "folder",
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    /// "skill" | "opencode" | "gateway"; `None` = auto-detect from what is installed.
    pub agent_mode: Option<String>,
    /// Overrides the ACP launch command, e.g. `node scripts/acp-bridge.mjs --agent ...`.
    pub agent_command: Option<String>,
    /// Passed verbatim to ACP `session/new`.
    pub mcp_servers: Vec<Value>,

    pub chat_source: ChatSourceKind,
    /// Inbox directory, relative to the workspace.
    pub chat_inbox: String,
    /// Outbox directory for result write-back, relative to the workspace.
    pub chat_outbox: String,
    pub chat_poll_ms: u64,

    /// POST every delivered result here (Slack/Feishu/自建均可).
    pub webhook_url: Option<String>,

    /// Run the agent with cwd = a per-job sandbox containing only that job's
    /// attachments. Anything else is a violation of the isolation assumption.
    pub sandbox_agent: bool,

    pub notify_on_blocked: bool,

    /* ── conversation aggregation ── */
    /// How long to keep collecting messages before turning them into one job.
    /// A question plus a log line plus a follow-up must land as ONE diagnosis.
    pub debounce_ms: u64,

    /* ── knowledge path (no attachment) ── */
    pub docs_dir: Option<String>,
    pub repos: Vec<RepoSpec>,
    /// 聊天白名单（诊断触发）：空白名单 = 不限制；管理员始终放行
    pub chat_whitelist: ChatWhitelist,
    /// Max files scanned per knowledge search.
    pub knowledge_max_files: usize,

    /* ── management ── */
    /// Users allowed to run slash commands.
    pub admin_users: Vec<String>,
    pub command_prefix: String,
    /// Engine pause switch, toggled by `/pause` and `/resume`.
    pub paused: bool,

    /* ── answer visibility ── */
    /// channel | private | restricted
    pub result_visibility: String,
    /// Channels where answers are forced to `private`.
    pub restricted_channels: Vec<String>,
    /// Mask paths / tokens / emails before write-back.
    pub redact_output: bool,

    /* ── logging ── */
    /// debug | info | warn | error
    pub log_level: String,
    /// rotate the JSONL file at this size
    pub log_max_mb: u64,
    /// how many rotated files to keep
    pub log_keep: usize,

    /* ── chat CLI bridge ── */
    /// Template for posting into the chat tool, e.g.
    /// `mcli send --to {channel} --text "{text}"`. Split without a shell.
    pub reply_command: Option<String>,

    /* ── updates ── */
    /// Where the release manifest lives (https URL or a local path).
    pub update_endpoint: Option<String>,

    /* ── 历史库（弱监督先验）── */
    /// off：不读历史；shadow：只记录不注入；on：注入 prompt 并加权技能路由
    pub history_mode: String,
    /// 历史库 JSONL 路径（相对 workspace）
    pub history_file: String,
    /// 注入/参考的历史案例数
    pub history_top_k: u32,
    /// 检索最低分，低于它不注入
    pub history_min_score: f32,

    /* ── skill routing ── */
    /// strict：只取 top-1；ambiguous：歧义时把 top-2 注入 prompt
    pub skill_routing: String,
    /// top1 与 top2 的分差小于它算歧义
    pub skill_margin: f32,

    /* ── fast path ── */
    /// 快路径：确定性结论先出（TTFI），agent 结果随后覆盖
    pub fast_path: bool,

    /* ── entities / incident ── */
    /// 实体别名：别名 → 规范名（订单库 → order-db）。triage 与 incident 共用。
    pub entity_aliases: std::collections::BTreeMap<String, String>,
    /// off：不归并；shadow：只记录"本应合并"；on：真的归并
    pub incident_merge: String,
    /// 归并时间窗（毫秒），默认 30 分钟
    pub incident_window_ms: u64,

    /* ── knowledge ── */
    /// 检索索引（按 mtime/size 增量重建）；关闭则每次全量扫描
    pub kb_index: bool,

    /* ── debounce ── */
    /// 自适应去抖：附件到位提前开工、刷屏有总上限
    pub debounce_adaptive: bool,
    /// 最后一条消息带附件时的静默窗口（毫秒）
    pub debounce_attachment_ms: u64,
    /// 从第一条消息算起的总上限（毫秒）
    pub debounce_max_wait_ms: u64,

    /* ── logpack ── */
    /// 多日志流水线：按类型解析、时间对齐、关联键、黑匣子 diff
    pub logpack_enabled: bool,

    /* ── triage ── */
    /// off：旧行为（触发词命中即开工）；shadow：照常开工但记录分数；on：三档生效
    pub triage_mode: String,
    /// Fire 阈值：达到就自动开工
    pub triage_fire_threshold: f32,
    /// Candidate 阈值：达到就进候选，等人确认
    pub triage_candidate_threshold: f32,

    /* ── concurrency ── */
    /// 同时执行的诊断任务上限。超出会排队，而不是并发起 agent 会话。
    pub max_concurrent_jobs: u32,

    /* ── evaluation ── */
    /// prompt 模板版本："v2"（证据包，默认）或 "v1"（旧格式，回退用）
    pub prompt_version: String,

    /// 任务终态时落一份快照到 `workspace/snapshots/`，供评测与离线重放。
    pub snapshot_enabled: bool,

    /* ── shutdown ── */
    /// How long `/restart` and `/shutdown` wait for running jobs before forcing
    /// the exit. A fixed 15s was wrong in both directions: too short for a long
    /// diagnosis, too long for a lab that wants an instant restart.
    pub shutdown_drain_ms: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            agent_mode: None,
            agent_command: None,
            mcp_servers: vec![],
            chat_source: ChatSourceKind::Folder,
            chat_inbox: "chat/inbox".into(),
            chat_outbox: "chat/outbox".into(),
            chat_poll_ms: 3000,
            webhook_url: None,
            sandbox_agent: true,
            notify_on_blocked: true,
            debounce_ms: 4000,
            docs_dir: Some("docs".into()),
            repos: vec![],
            chat_whitelist: ChatWhitelist::default(),
            knowledge_max_files: 400,
            admin_users: vec![],
            command_prefix: "/".into(),
            paused: false,
            result_visibility: "channel".into(),
            restricted_channels: vec![],
            redact_output: true,
            log_level: "info".into(),
            log_max_mb: 8,
            log_keep: 5,
            reply_command: None,
            update_endpoint: None,
            shutdown_drain_ms: 15_000,
            snapshot_enabled: true,
            max_concurrent_jobs: 4,
            history_mode: "off".into(),
            history_file: "history.jsonl".into(),
            history_top_k: 3,
            history_min_score: 2.0,
            skill_routing: "ambiguous".into(),
            skill_margin: 0.25,
            fast_path: true,
            entity_aliases: std::collections::BTreeMap::new(),
            incident_merge: "off".into(),
            incident_window_ms: 30 * 60 * 1000,
            kb_index: true,
            debounce_adaptive: true,
            debounce_attachment_ms: 800,
            debounce_max_wait_ms: 10_000,
            logpack_enabled: true,
            triage_mode: "off".into(),
            triage_fire_threshold: super::triage::DEFAULT_FIRE,
            triage_candidate_threshold: super::triage::DEFAULT_CANDIDATE,
            prompt_version: "v2".into(),
        }
    }
}

impl Config {
    pub fn load(db: &Db) -> Self {
        db.kv_get("config")
            .and_then(|s| serde_json::from_str::<Config>(&s).ok())
            // a very old install may hold the untyped blob; ignore it
            .unwrap_or_default()
    }

    /// Clamp and repair values that would otherwise blow up at runtime.
    ///
    /// Returns human-readable notes; the engine logs them and exposes them via
    /// `/api/schema` so a bad config is visible instead of mysterious.
    pub fn validate_and_repair(&mut self) -> Vec<String> {
        let mut notes = Vec::new();

        if !matches!(self.history_mode.as_str(), "off" | "shadow" | "on") {
            notes.push(format!(
                "historyMode «{}» 非法，已回退为 off",
                self.history_mode
            ));
            self.history_mode = "off".into();
        }
        if !matches!(self.skill_routing.as_str(), "strict" | "ambiguous") {
            notes.push(format!(
                "skillRouting «{}» 非法，已回退为 ambiguous",
                self.skill_routing
            ));
            self.skill_routing = "ambiguous".into();
        }
        if self.history_top_k == 0 || self.history_top_k > 20 {
            let old = self.history_top_k;
            self.history_top_k = self.history_top_k.clamp(1, 20);
            notes.push(format!("historyTopK {old} 越界，已修正为 {}", self.history_top_k));
        }
        if self.skill_margin < 0.0 || self.skill_margin > 5.0 {
            let old = self.skill_margin;
            self.skill_margin = self.skill_margin.clamp(0.0, 5.0);
            notes.push(format!("skillMargin {old} 越界，已修正为 {}", self.skill_margin));
        }

        if self.debounce_ms < 500 || self.debounce_ms > 120_000 {
            let old = self.debounce_ms;
            self.debounce_ms = self.debounce_ms.clamp(500, 120_000);
            notes.push(format!("debounceMs {old} 越界，已修正为 {}", self.debounce_ms));
        }
        if self.chat_poll_ms < 500 || self.chat_poll_ms > 60_000 {
            let old = self.chat_poll_ms;
            self.chat_poll_ms = self.chat_poll_ms.clamp(500, 60_000);
            notes.push(format!("chatPollMs {old} 越界，已修正为 {}", self.chat_poll_ms));
        }
        if !matches!(
            self.result_visibility.as_str(),
            "channel" | "private" | "restricted"
        ) {
            notes.push(format!(
                "resultVisibility «{}» 非法，已回退为 channel",
                self.result_visibility
            ));
            self.result_visibility = "channel".into();
        }
        if !matches!(
            self.log_level.as_str(),
            "debug" | "info" | "warn" | "error"
        ) {
            notes.push(format!("logLevel «{}» 非法，已回退为 info", self.log_level));
            self.log_level = "info".into();
        }
        if self.command_prefix.trim().is_empty() {
            notes.push("commandPrefix 为空，已回退为 \"/\"".into());
            self.command_prefix = "/".into();
        }
        if self.chat_inbox.trim().is_empty() {
            notes.push("chatInbox 为空，已回退为 chat/inbox".into());
            self.chat_inbox = "chat/inbox".into();
        }
        if self.chat_outbox.trim().is_empty() {
            notes.push("chatOutbox 为空，已回退为 chat/outbox".into());
            self.chat_outbox = "chat/outbox".into();
        }
        if self.knowledge_max_files == 0 {
            notes.push("knowledgeMaxFiles 为 0，已回退为 400".into());
            self.knowledge_max_files = 400;
        }
        if !matches!(self.prompt_version.as_str(), "v1" | "v2") {
            notes.push(format!("promptVersion «{}» 非法，已回退为 v2", self.prompt_version));
            self.prompt_version = "v2".into();
        }
        if self.debounce_attachment_ms >= self.debounce_max_wait_ms {
            notes.push("debounceAttachmentMs 必须小于 debounceMaxWaitMs，已回退为 800/10000".into());
            self.debounce_attachment_ms = 800;
            self.debounce_max_wait_ms = 10_000;
        }
        if self.debounce_max_wait_ms < self.debounce_ms {
            notes.push("debounceMaxWaitMs 小于 debounceMs，已抬到 debounceMs".into());
            self.debounce_max_wait_ms = self.debounce_ms;
        }
        if !matches!(self.incident_merge.as_str(), "off" | "shadow" | "on") {
            notes.push(format!("incidentMerge «{}» 非法，已回退为 off", self.incident_merge));
            self.incident_merge = "off".into();
        }
        if self.incident_window_ms < 60_000 {
            notes.push("incidentWindowMs 小于 1 分钟，已抬到 1 分钟".into());
            self.incident_window_ms = 60_000;
        }
        if !matches!(self.triage_mode.as_str(), "off" | "shadow" | "on") {
            notes.push(format!("triageMode «{}» 非法，已回退为 off", self.triage_mode));
            self.triage_mode = "off".into();
        }
        if !(self.triage_candidate_threshold > 0.0
            && self.triage_candidate_threshold < self.triage_fire_threshold)
        {
            notes.push("triage 阈值关系非法（候选必须小于触发），已回退为默认值".into());
            self.triage_candidate_threshold = super::triage::DEFAULT_CANDIDATE;
            self.triage_fire_threshold = super::triage::DEFAULT_FIRE;
        }
        if self.max_concurrent_jobs == 0 || self.max_concurrent_jobs > 16 {
            let old = self.max_concurrent_jobs;
            self.max_concurrent_jobs = old.clamp(1, 16);
            notes.push(format!(
                "maxConcurrentJobs {old} 越界，已修正为 {}",
                self.max_concurrent_jobs
            ));
        }
        if self.shutdown_drain_ms > 300_000 {
            let old = self.shutdown_drain_ms;
            self.shutdown_drain_ms = 300_000;
            notes.push(format!(
                "shutdownDrainMs {old} 过长，已限制为 300000"
            ));
        }

        self.chat_whitelist.sanitize();
        notes.extend(self.sanitize_repos());

        notes
    }

    /// 规范化代码库列表：补全字段、丢弃无效/重名条目、修正非法类型。
    pub fn sanitize_repos(&mut self) -> Vec<String> {
        let mut notes = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut kept = Vec::new();
        for mut r in std::mem::take(&mut self.repos) {
            r.name = r.name.trim().to_string();
            r.path = r.path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            r.url = r.url.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            r.branch = r.branch.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            if r.name.is_empty() || r.name=="." || r.name==".." || r.name.contains(['/', '\\', ':']) {
                notes.push("repos：丢弃 name 为空的条目".to_string());
                continue;
            }
            if !seen.insert(r.name.clone()) {
                notes.push(format!("repos：重名「{}」已丢弃", r.name));
                continue;
            }
            if r.path.is_none() && r.url.is_none() {
                notes.push(format!("repos：「{}」既没有 path 也没有 url，已丢弃", r.name));
                continue;
            }
            if !matches!(r.kind.as_str(), "code" | "docs") {
                notes.push(format!("repos：「{}」类型 {} 非法，已改为 code", r.name, r.kind));
                r.kind = "code".into();
            }
            kept.push(r);
        }
        self.repos = kept;
        notes
    }

    pub fn save(&self, db: &Db) {
        if let Ok(s) = serde_json::to_string(self) {
            db.kv_set("config", &s);
        }
    }

    /// Merge a partial JSON patch, ignoring unknown or wrongly-typed fields.
    pub fn apply_patch(&mut self, patch: &Value) {
        if let Some(v) = patch.get("agentMode").and_then(|v| v.as_str()) {
            self.agent_mode = Some(v.to_string());
        }
        if let Some(v) = patch.get("agentCommand") {
            self.agent_command = v.as_str().filter(|s| !s.trim().is_empty()).map(String::from);
        }
        if let Some(v) = patch.get("mcpServers").and_then(|v| v.as_array()) {
            self.mcp_servers = v.clone();
        }
        if let Some(v) = patch.get("chatSource").and_then(|v| v.as_str()) {
            self.chat_source = match v {
                "folder" => ChatSourceKind::Folder,
                _ => ChatSourceKind::Simulated,
            };
        }
        if let Some(v) = patch.get("chatInbox").and_then(|v| v.as_str()) {
            self.chat_inbox = v.to_string();
        }
        if let Some(v) = patch.get("chatOutbox").and_then(|v| v.as_str()) {
            self.chat_outbox = v.to_string();
        }
        if let Some(v) = patch.get("chatPollMs").and_then(|v| v.as_u64()) {
            self.chat_poll_ms = v.clamp(500, 60_000);
        }
        if let Some(v) = patch.get("webhookUrl") {
            self.webhook_url = v.as_str().filter(|s| !s.trim().is_empty()).map(String::from);
        }
        if let Some(v) = patch.get("sandboxAgent").and_then(|v| v.as_bool()) {
            self.sandbox_agent = v;
        }
        if let Some(v) = patch.get("notifyOnBlocked").and_then(|v| v.as_bool()) {
            self.notify_on_blocked = v;
        }

        if let Some(v) = patch.get("debounceMs").and_then(|v| v.as_u64()) {
            self.debounce_ms = v.clamp(500, 120_000);
        }

        if let Some(v) = patch.get("docsDir") {
            self.docs_dir = v.as_str().filter(|s| !s.trim().is_empty()).map(String::from);
        }
        if let Some(v) = patch.get("repos").and_then(|v| v.as_array()) {
            if let Ok(list) = serde_json::from_value::<Vec<RepoSpec>>(Value::Array(v.clone())) {
                self.repos = list;
                let _ = self.sanitize_repos();
            }
        }
        if let Some(v) = patch.get("chatWhitelist") {
            if let Ok(mut w) = serde_json::from_value::<ChatWhitelist>(v.clone()) {
                w.sanitize();
                self.chat_whitelist = w;
            }
        }
        if let Some(v) = patch.get("knowledgeMaxFiles").and_then(|v| v.as_u64()) {
            self.knowledge_max_files = (v as usize).clamp(20, 5000);
        }

        if let Some(v) = patch.get("adminUsers").and_then(|v| v.as_array()) {
            self.admin_users = v
                .iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect();
        }
        if let Some(v) = patch.get("commandPrefix").and_then(|v| v.as_str()) {
            if !v.trim().is_empty() {
                self.command_prefix = v.to_string();
            }
        }
        if let Some(v) = patch.get("paused").and_then(|v| v.as_bool()) {
            self.paused = v;
        }

        if let Some(v) = patch.get("resultVisibility").and_then(|v| v.as_str()) {
            self.result_visibility = v.to_string();
        }
        if let Some(v) = patch.get("restrictedChannels").and_then(|v| v.as_array()) {
            self.restricted_channels = v
                .iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect();
        }
        if let Some(v) = patch.get("redactOutput").and_then(|v| v.as_bool()) {
            self.redact_output = v;
        }

        if let Some(v) = patch.get("logLevel").and_then(|v| v.as_str()) {
            self.log_level = v.to_ascii_lowercase();
        }
        if let Some(v) = patch.get("logMaxMb").and_then(|v| v.as_u64()) {
            self.log_max_mb = v.clamp(1, 512);
        }
        if let Some(v) = patch.get("logKeep").and_then(|v| v.as_u64()) {
            self.log_keep = (v as usize).clamp(1, 50);
        }
        if let Some(v) = patch.get("replyCommand") {
            self.reply_command = match v.as_str() {
                Some(s) if !s.trim().is_empty() => Some(s.to_string()),
                _ => None,
            };
        }
        if let Some(v) = patch.get("updateEndpoint") {
            self.update_endpoint = match v.as_str() {
                Some(s) if !s.trim().is_empty() => Some(s.to_string()),
                _ => None,
            };
        }
        if let Some(v) = patch.get("shutdownDrainMs").and_then(|v| v.as_u64()) {
            self.shutdown_drain_ms = v;
        }
        if let Some(v) = patch.get("snapshotEnabled").and_then(|v| v.as_bool()) {
            self.snapshot_enabled = v;
        }
        if let Some(v) = patch.get("maxConcurrentJobs").and_then(|v| v.as_u64()) {
            self.max_concurrent_jobs = v as u32;
        }
        if let Some(v) = patch.get("fastPath").and_then(|v| v.as_bool()) {
            self.fast_path = v;
        }
        if let Some(v) = patch.get("historyMode").and_then(|v| v.as_str()) {
            self.history_mode = v.to_ascii_lowercase();
        }
        if let Some(v) = patch.get("historyFile").and_then(|v| v.as_str()) {
            self.history_file = v.to_string();
        }
        if let Some(v) = patch.get("historyTopK").and_then(|v| v.as_u64()) {
            self.history_top_k = v as u32;
        }
        if let Some(v) = patch.get("historyMinScore").and_then(|v| v.as_f64()) {
            self.history_min_score = v as f32;
        }
        if let Some(v) = patch.get("skillRouting").and_then(|v| v.as_str()) {
            self.skill_routing = v.to_ascii_lowercase();
        }
        if let Some(v) = patch.get("skillMargin").and_then(|v| v.as_f64()) {
            self.skill_margin = v as f32;
        }
        if let Some(v) = patch.get("entityAliases").and_then(|v| v.as_object()) {
            self.entity_aliases = v
                .iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect();
        }
        if let Some(v) = patch.get("incidentMerge").and_then(|v| v.as_str()) {
            self.incident_merge = v.to_ascii_lowercase();
        }
        if let Some(v) = patch.get("incidentWindowMs").and_then(|v| v.as_u64()) {
            self.incident_window_ms = v;
        }
        if let Some(v) = patch.get("kbIndex").and_then(|v| v.as_bool()) {
            self.kb_index = v;
        }
        if let Some(v) = patch.get("debounceAdaptive").and_then(|v| v.as_bool()) {
            self.debounce_adaptive = v;
        }
        if let Some(v) = patch.get("debounceAttachmentMs").and_then(|v| v.as_u64()) {
            self.debounce_attachment_ms = v;
        }
        if let Some(v) = patch.get("debounceMaxWaitMs").and_then(|v| v.as_u64()) {
            self.debounce_max_wait_ms = v;
        }
        if let Some(v) = patch.get("logpackEnabled").and_then(|v| v.as_bool()) {
            self.logpack_enabled = v;
        }
        if let Some(v) = patch.get("triageMode").and_then(|v| v.as_str()) {
            self.triage_mode = v.to_ascii_lowercase();
        }
        if let Some(v) = patch.get("triageFireThreshold").and_then(|v| v.as_f64()) {
            self.triage_fire_threshold = v as f32;
        }
        if let Some(v) = patch.get("triageCandidateThreshold").and_then(|v| v.as_f64()) {
            self.triage_candidate_threshold = v as f32;
        }
        if let Some(v) = patch.get("promptVersion").and_then(|v| v.as_str()) {
            self.prompt_version = v.to_ascii_lowercase();
        }
    }

    pub fn is_admin(&self, user_id: &str) -> bool {
        if self.admin_users.is_empty() {
            // no list configured = single-operator mode: anyone may ask status,
            // nothing destructive is exposed by the command set anyway
            return true;
        }
        self.admin_users.iter().any(|u| u == user_id)
    }
}

/// Cursor bookkeeping for chat sources.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SourceCursor {
    pub source: String,
    pub last_key: Option<String>,
    pub at: Ts,
    pub seen: u64,
}

impl SourceCursor {
    pub fn load(db: &Db, source: &str) -> Self {
        db.kv_get(&format!("cursor.{source}"))
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| Self {
                source: source.to_string(),
                ..Default::default()
            })
    }

    pub fn save(&self, db: &Db) {
        if let Ok(s) = serde_json::to_string(self) {
            db.kv_set(&format!("cursor.{}", self.source), &s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_whitelist_allows_everyone() {
        let w = ChatWhitelist::default();
        assert!(w.is_empty());
        assert!(w.allows("U-any", "anyone", "#any"));
    }

    #[test]
    fn whitelist_matches_id_or_name_and_channel() {
        let w = ChatWhitelist {
            users: vec!["U-102".into(), "李维".into()],
            channels: vec!["#ops-db".into()],
        };
        assert!(w.allows("U-102", "李维", "#ops-db"));
        assert!(w.allows("U-999", "李维", "#ops-db"), "显示名也应命中");
        assert!(!w.allows("U-999", "其他人", "#ops-db"), "用户不在名单");
        assert!(!w.allows("U-102", "李维", "#dev-pay"), "频道不在名单");
    }

    #[test]
    fn sanitize_normalizes_channels_and_removes_duplicates() {
        let mut w = ChatWhitelist {
            users: vec![" U-1 ".into(), "U-1".into(), "".into()],
            channels: vec!["ops-db".into(), "#ops-db".into(), " ".into()],
        };
        w.sanitize();
        assert_eq!(w.users, vec!["U-1"]);
        assert_eq!(w.channels, vec!["#ops-db"]);
    }

    #[test]
    fn sanitize_repos_drops_empty_duplicate_and_invalid() {
        let mut cfg = Config::default();
        cfg.repos = vec![
            RepoSpec {
                name: " order-api ".into(),
                path: Some(" C:/src/order ".into()),
                url: None,
                branch: None,
                kind: "code".into(),
            },
            RepoSpec {
                name: "order-api".into(),
                path: Some("C:/other".into()),
                url: None,
                branch: None,
                kind: "code".into(),
            },
            RepoSpec {
                name: "no-target".into(),
                path: None,
                url: None,
                branch: None,
                kind: "code".into(),
            },
            RepoSpec {
                name: "bad-kind".into(),
                path: Some("C:/x".into()),
                url: None,
                branch: None,
                kind: "weird".into(),
            },
        ];
        let notes = cfg.sanitize_repos();
        assert_eq!(cfg.repos.len(), 2, "重名/无目标应被丢弃: {notes:?}");
        assert_eq!(cfg.repos[0].name, "order-api");
        assert_eq!(cfg.repos[0].path.as_deref(), Some("C:/src/order"));
        assert_eq!(cfg.repos[1].kind, "code", "非法类型应回退");
    }
}

