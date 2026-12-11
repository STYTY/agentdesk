//! Trigger sources.
//!
//! "Should this conversation become a diagnosis?" is a policy question that will
//! change over time: mention today, a custom classifier tomorrow, a schedule
//! next week. So it is a trait plus a registry, not an if-chain inside `ingest`.

use super::conversation::Conversation;
use super::model::{ChatMessage, ChatAuthor, TriggerRule};
use super::rules::{self, TriggerHit};

pub trait TriggerSource: Send + Sync {
    fn name(&self) -> &'static str;
    fn evaluate(&self, conv: &Conversation, rules: &[TriggerRule]) -> Option<TriggerHit>;
}

/* ─────────────────────────── implementations ─────────────────────── */

/// Someone explicitly addressed the bot.
pub struct MentionTrigger;

impl TriggerSource for MentionTrigger {
    fn name(&self) -> &'static str {
        "mention"
    }

    fn evaluate(&self, conv: &Conversation, rules: &[TriggerRule]) -> Option<TriggerHit> {
        if !conv.mentions() {
            return None;
        }
        rules
            .iter()
            .find(|r| r.enabled && r.kind == "mention")
            .map(|r| TriggerHit {
                rule_id: r.id.clone(),
                label: r.label.clone(),
                kind: "mention".into(),
                score: 100,
            })
    }
}

/// Keyword scoring over the whole conversation, not just the last message —
/// that is what makes "日志" + "报错" in two separate messages count once.
pub struct KeywordTrigger;

impl TriggerSource for KeywordTrigger {
    fn name(&self) -> &'static str {
        "keyword"
    }

    fn evaluate(&self, conv: &Conversation, rules: &[TriggerRule]) -> Option<TriggerHit> {
        // announce as a single message so the mention rule does not fire here
        let synthesized = ChatMessage {
            id: conv.first_id(),
            channel: conv.channel.clone(),
            author: ChatAuthor {
                id: conv.author.id.clone(),
                name: conv.author.name.clone(),
            },
            text: conv.text(),
            mentions: false,
            attachments: conv.attachments(),
            at: conv.last_at,
        };
        rules::match_message(&synthesized, rules)
    }
}

/* ───────────────────────────── registry ──────────────────────────── */

pub fn registry() -> Vec<Box<dyn TriggerSource>> {
    vec![Box::new(MentionTrigger), Box::new(KeywordTrigger)]
}

/// Run every source in order; first hit wins. Add a source to `registry()` and
/// it participates everywhere (live ingestion and dry-run alike).
pub fn evaluate(conv: &Conversation, rules: &[TriggerRule]) -> Option<TriggerHit> {
    registry()
        .into_iter()
        .find_map(|s| s.evaluate(conv, rules))
}

pub fn names() -> Vec<&'static str> {
    registry().iter().map(|s| s.name()).collect()
}
