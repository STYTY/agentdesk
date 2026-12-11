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
    /// "skill" | "opencode"; `None` = auto-detect from what is installed.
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
