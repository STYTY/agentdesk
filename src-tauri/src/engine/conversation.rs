//! Conversation aggregation.
//!
//! Real incidents are never one message. Someone describes the symptom, then
//! pastes a log line, then adds "重启也没用". Creating a job per message would
//! spend three agent turns on one question and give three useless answers.
//!
//! So messages are buffered per `(channel, author)` and flushed as ONE job once
//! the conversation has been quiet for `config.debounce_ms`.

use std::collections::HashMap;

use super::model::{Attachment, ChatMessage, Requester, Ts};

#[derive(Clone, Debug)]
pub struct Conversation {
    pub key: String,
    pub channel: String,
    pub author: Requester,
    pub messages: Vec<ChatMessage>,
    pub opened_at: Ts,
    pub last_at: Ts,
}

impl Conversation {
    /// All message texts, in arrival order.
    pub fn text(&self) -> String {
        self.messages
            .iter()
            .map(|m| m.text.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub fn texts(&self) -> Vec<String> {
        self.messages.iter().map(|m| m.text.clone()).collect()
    }

    pub fn mentions(&self) -> bool {
        self.messages.iter().any(|m| m.mentions)
    }

    /// Union of attachments across the whole conversation, deduped by path —
    /// the same log pasted twice must be parsed once.
    pub fn attachments(&self) -> Vec<Attachment> {
        let mut seen = std::collections::HashSet::new();
        let
            mut out = Vec::new();
        for m in &self.messages {
            for a in &m.attachments {
                if seen.insert(a.path.clone()) {
                    out.push(a.clone());
                }
            }
        }
        out
    }

    pub fn first_id(&self) -> String {
        self.messages
            .first()
            .map(|m| m.id.clone())
            .unwrap_or_else(|| format!("conv_{}", self.last_at))
    }

    pub fn len(&self) -> usize {
        self.messages.len()
    }
}

#[derive(Default)]
pub struct ConversationBook {
    open: HashMap<String, Conversation>,
}

impl ConversationBook {
    pub fn key_of(m: &ChatMessage) -> String {
        format!("{}:{}", m.channel, m.author.id)
    }

    /// Buffer a message. Returns the number of messages now pending for this key.
    pub fn push(&mut self, msg: ChatMessage) -> usize {
        let key = Self::key_of(&msg);
        let now = msg.at;
        let entry = self.open.entry(key.clone()).or_insert_with(|| Conversation {
            key,
            channel: msg.channel.clone(),
            author: Requester {
                id: msg.author.id.clone(),
                name: msg.author.name.clone(),
            },
            messages: Vec::new(),
            opened_at: now,
            last_at: now,
        });
        entry.last_at = now;
        entry.messages.push(msg);
        entry.messages.len()
    }

    /// Drain every conversation that has been quiet for `debounce_ms`.
    pub fn due(&mut self, now: Ts, debounce_ms: u64) -> Vec<Conversation> {
        let deadline = now - debounce_ms as i64;
        let keys: Vec<String> = self
            .open
            .iter()
            .filter(|(_, c)| c.last_at <= deadline)
            .map(|(k, _)| k.clone())
            .collect();

        keys.into_iter()
            .filter_map(|k| self.open.remove(&k))
            .collect()
    }

    /// Flush everything (used by the admin `/flush` command and on shutdown).
    pub fn drain_all(&mut self) -> Vec<Conversation> {
        let keys: Vec<String> = self.open.keys().cloned().collect();
        keys.into_iter()
            .filter_map(|k| self.open.remove(&k))
            .collect()
    }

    pub fn open_count(&self) -> usize {
        self.open.len()
    }

    pub fn pending_messages(&self) -> usize {
        self.open.values().map(|c| c.messages.len()).sum()
    }

    /// Snapshot for `/status`: (key, message count, idle ms)
    pub fn snapshot(&self, now: Ts) -> Vec<(String, usize, i64)> {
        self.open
            .values()
            .map(|c| (c.key.clone(), c.messages.len(), now - c.last_at))
            .collect()
    }
}
