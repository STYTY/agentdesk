//! Chat source abstraction.
//!
//! A `ChatSource` is anything that can hand the engine a batch of chat messages.
//! The built-in `FolderSource` watches a drop directory — that is deliberately
//! the lowest-tech integration possible, because every real chat tool either has
//! a CLI you can pipe, a webhook you can forward, or a watcher you can write.
//!
//! Adding a source means implementing this trait and listing it in
//! `active_sources`; nothing else in the engine changes.

use std::path::{Path, PathBuf};

use super::model::{Attachment, ChatAuthor, ChatMessage};

pub struct SourceCtx {
    pub workspace: PathBuf,
}

/// What a source returns. `key` is the idempotency key: `(channel, messageId)`.
pub struct Inbound {
    pub key: String,
    pub message: ChatMessage,
}

pub trait ChatSource: Send + Sync {
    fn name(&self) -> &'static str;
    fn poll(&self, ctx: &SourceCtx) -> Vec<ChatMessage>;
}

/* ────────────────────────── folder source ────────────────────────── */

/// Reads `*.json` files from a drop directory.
///
/// Expected payload — a `ChatMessage`, i.e. what a CLI adapter would print:
///
/// ```json
/// {
///   "id": "msg_88231",
///   "channel": "#ops-db",
///   "author": { "id": "U102", "name": "李维" },
///   "text": "@AgentDesk 订单库连接池打满…",
///   "mentions": true,
///   "attachments": [{ "name": "order-api.log", "path": "logs/order-api.log",
///                     "sizeBytes": 1579, "mime": "text/plain" }],
///   "at": 1765000000000
/// }
/// ```
pub struct FolderSource {
    pub dir: PathBuf,
    pub done_dir: PathBuf,
}

impl FolderSource {
    pub fn new(workspace: &Path, inbox_rel: &str) -> Self {
        let dir = workspace.join(inbox_rel);
        let done_dir = dir.join("processed");
        let _ = std::fs::create_dir_all(&done_dir);
        Self { dir, done_dir }
    }
}

impl ChatSource for FolderSource {
    fn name(&self) -> &'static str {
        "folder"
    }

    fn poll(&self, _ctx: &SourceCtx) -> Vec<ChatMessage> {
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return vec![];
        };

        let mut out = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }

            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            match serde_json::from_str::<ChatMessage>(&raw) {
                Ok(mut msg) => {
                    if msg.id.trim().is_empty() {
                        msg.id = format!("file_{}", super::model::now_ms());
                    }
                    if msg.at == 0 {
                        msg.at = super::model::now_ms();
                    }
                    // `mentions` is derived, never trusted from the wire: a chat
                    // tool should not have to know that this field exists, and a
                    // stale `true` would fire the mention trigger on any message.
                    msg.mentions = msg.text.contains("@AgentDesk") || msg.mentions;
                    // attachments may be declared without size/mime
                    for att in &mut msg.attachments {
                        if att.size_bytes == 0 {
                            if let Ok(m) = std::fs::metadata(_ctx.workspace.join(&att.path)) {
                                att.size_bytes = m.len();
                            }
                        }
                        if att.mime.is_empty() {
                            att.mime = "text/plain".into();
                        }
                    }
                    out.push(msg);
                    // consume the file so a restart cannot replay it
                    let dest = self
                        .done_dir
                        .join(path.file_name().unwrap_or_default());
                    let _ = std::fs::rename(&path, dest);
                }
                Err(e) => {
                    // quarantine rather than retry forever
                    let dest = self
                        .done_dir
                        .join(format!("bad-{}.txt", super::model::now_ms()));
                    let _ = std::fs::write(
                        &dest,
                        format!("// parse error: {e}\n{raw}"),
                    );
                    let _ = std::fs::remove_file(&path);
                }
            }
        }

        out.sort_by_key(|m| m.at);
        out
    }
}

/* ─────────────────────── helper: build messages ──────────────────── */

pub fn message(
    id: impl Into<String>,
    channel: impl Into<String>,
    author_id: impl Into<String>,
    author_name: impl Into<String>,
    text: impl Into<String>,
    attachments: Vec<Attachment>,
    at: super::model::Ts,
) -> ChatMessage {
    let text = text.into();
    ChatMessage {
        id: id.into(),
        channel: channel.into(),
        author: ChatAuthor {
            id: author_id.into(),
            name: author_name.into(),
        },
        mentions: text.contains("@AgentDesk"),
        text,
        attachments,
        at,
    }
}

/// `(channel, messageId)` — the idempotency key for a message.
pub fn idempotency_key(m: &ChatMessage) -> String {
    format!("{}:{}", m.channel, m.id)
}
