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

/// 去抖策略。全部为 0 或 `adaptive=false` 时退化为旧的固定窗口。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DebouncePolicy {
    /// 普通对话的静默窗口
    pub base_ms: u64,
    /// 最后一条消息带附件时的静默窗口（通常远小于 base）
    pub attachment_ms: u64,
    /// 从第一条消息算起的总上限，防止刷屏无限拖住
    pub max_wait_ms: u64,
    /// 关掉就只按 base_ms 走（可回退）
    pub adaptive: bool,
}

impl Default for DebouncePolicy {
    fn default() -> Self {
        Self {
            base_ms: 4_000,
            attachment_ms: 800,
            max_wait_ms: 10_000,
            adaptive: true,
        }
    }
}

impl Conversation {
    /// 最后一条消息是否带附件——附件到位意味着"证据齐了"，不必再等满窗口。
    pub fn last_has_attachment(&self) -> bool {
        self.messages
            .last()
            .map(|m| !m.attachments.is_empty())
            .unwrap_or(false)
    }

    /// 这条对话现在能不能开工。
    pub fn ready(&self, now: Ts, policy: &DebouncePolicy) -> bool {
        let quiet = now - self.last_at;
        if !policy.adaptive {
            return quiet >= policy.base_ms as i64;
        }
        let waited = now - self.opened_at;
        if policy.max_wait_ms > 0 && waited >= policy.max_wait_ms as i64 {
            return true;
        }
        if policy.attachment_ms > 0
            && self.last_has_attachment()
            && quiet >= policy.attachment_ms as i64
        {
            return true;
        }
        quiet >= policy.base_ms as i64
    }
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

    /// Drain every conversation that is ready to be turned into a job.
    ///
    /// 固定去抖要么等太久（用户已经贴完日志还在等），要么被刷屏拖死。
    /// 这里有三条规则，取最先满足的：
    ///
    /// 1. **附件到位提前 flush**：最后一条消息带附件，静默 `attachment_ms` 就开工
    /// 2. **静默窗口**：没有附件的普通对话，静默 `base_ms` 开工
    /// 3. **总上限**：从第一条消息算起超过 `max_wait_ms`，不管还在不在发都开工
    pub fn due(&mut self, now: Ts, policy: &DebouncePolicy) -> Vec<Conversation> {
        let keys: Vec<String> = self
            .open
            .iter()
            .filter(|(_, c)| c.ready(now, policy))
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

#[cfg(test)]
mod debounce_tests {
    use super::*;

    fn msg(id: &str, at: Ts) -> ChatMessage {
        ChatMessage {
            id: id.into(),
            channel: "#ops-db".into(),
            author: crate::engine::model::ChatAuthor {
                id: "U1".into(),
                name: "李维".into(),
            },
            text: "x".into(),
            mentions: false,
            attachments: Vec::new(),
            at,
        }
    }

    fn with_attachment(mut m: ChatMessage) -> ChatMessage {
        m.attachments.push(Attachment {
            name: "order-api.log".into(),
            path: "logs/order-api.log".into(),
            size_bytes: 10,
            mime: "text/plain".into(),
        });
        m
    }

    #[test]
    fn attachment_flushes_before_the_base_window() {
        let mut book = ConversationBook::default();
        book.push(with_attachment(msg("m1", 1_000_000)));
        let p = DebouncePolicy::default();
        assert!(book.due(1_000_500, &p).is_empty(), "500ms 还不该 flush");
        assert_eq!(book.due(1_000_900, &p).len(), 1, "附件到位 800ms 就该开工");
    }

    #[test]
    fn plain_text_waits_for_the_base_window() {
        let mut book = ConversationBook::default();
        book.push(msg("m1", 1_000_000));
        let p = DebouncePolicy::default();
        assert!(book.due(1_000_900, &p).is_empty(), "没有附件不能走快路径");
        assert_eq!(book.due(1_004_000, &p).len(), 1);
    }

    #[test]
    fn max_wait_caps_a_chatty_conversation() {
        let mut book = ConversationBook::default();
        book.push(msg("m1", 1_000_000));
        book.push(msg("m2", 1_009_500)); // 一直在说话，最近一条只有 500ms 前
        let p = DebouncePolicy::default();
        assert!(book.due(1_009_900, &p).is_empty(), "还没到 10s 总上限");
        assert_eq!(book.due(1_010_000, &p).len(), 1, "总上限到了必须开工");
    }

    #[test]
    fn adaptive_off_falls_back_to_the_fixed_window() {
        let mut book = ConversationBook::default();
        book.push(with_attachment(msg("m1", 1_000_000)));
        let p = DebouncePolicy {
            adaptive: false,
            ..DebouncePolicy::default()
        };
        assert!(book.due(1_000_900, &p).is_empty(), "关掉自适应后不能提前");
        assert_eq!(book.due(1_004_000, &p).len(), 1);
    }
}

