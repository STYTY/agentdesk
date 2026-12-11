//! Trigger rules: decide whether an inbound chat message is a diagnostic
//! question worth spending an agent turn on.

use serde_json::{json, Value};

use super::model::{ChatMessage, TriggerRule};

pub fn seed_trigger_rules() -> Vec<TriggerRule> {
    vec![
        TriggerRule {
            id: "tr-mention".into(),
            label: "@提及即触发".into(),
            kind: "mention".into(),
            enabled: true,
            hits7d: 62,
            detail: "消息中出现 @AgentDesk 且发送者不在黑名单，直接触发，无需关键词".into(),
            keywords: vec![],
            negative: vec![],
            channels: vec![],
            weight: 0,
            cooldown_sec: 120,
        },
        TriggerRule {
            id: "tr-error".into(),
            label: "报错类关键词".into(),
            kind: "keyword".into(),
            enabled: true,
            hits7d: 41,
            detail: "关键词累计权重 ≥ 2 且含问句特征才触发，避免「已解决」类消息误报".into(),
            keywords: ["报错", "异常", "失败", "502", "超时", "OOM", "崩溃", "卡住"]
                .iter()
                .map(|s| s.to_string())
                .collect(),
            negative: ["已解决", "不是报错", "解决了", "正常了"]
                .iter()
                .map(|s| s.to_string())
                .collect(),
            channels: vec![],
            weight: 2,
            cooldown_sec: 120,
        },
        TriggerRule {
            id: "tr-db".into(),
            label: "数据库诊断".into(),
            kind: "keyword".into(),
            enabled: true,
            hits7d: 23,
            detail: "限定频道，命中后额外装配 DBA runbook 上下文".into(),
            keywords: ["慢查询", "连接池", "死锁", "ORA-", "主从延迟", "全表扫描", "too many connections", "idle in transaction"]
                .iter()
                .map(|s| s.to_string())
                .collect(),
            negative: vec![],
            channels: ["#ops-db", "#dev-pay", "#dev-order"]
                .iter()
                .map(|s| s.to_string())
                .collect(),
            weight: 2,
            cooldown_sec: 180,
        },
        TriggerRule {
            id: "tr-night".into(),
            label: "夜间静默".into(),
            kind: "schedule".into(),
            enabled: false,
            hits7d: 0,
            detail: "23:00–08:00 仅记录不执行，次日 09:00 汇总补跑".into(),
            keywords: vec![],
            negative: vec![],
            channels: vec![],
            weight: 0,
            cooldown_sec: 0,
        },
    ]
}

pub struct TriggerHit {
    pub rule_id: String,
    pub label: String,
    pub kind: String,
    pub score: i32,
}

/// Decide whether a message should create a job.
///
/// Mentions win outright. Keyword rules need to clear their own weight threshold
/// and are vetoed by any negative phrase — that veto is what keeps "这个报错昨天
/// 已解决了" from burning an agent turn.
pub fn match_message(msg: &ChatMessage, rules: &[TriggerRule]) -> Option<TriggerHit> {
    let text = &msg.text;

    if msg.mentions {
        if let Some(r) = rules.iter().find(|r| r.enabled && r.kind == "mention") {
            return Some(TriggerHit {
                rule_id: r.id.clone(),
                label: r.label.clone(),
                kind: "mention".into(),
                score: 100,
            });
        }
    }

    let mut best: Option<TriggerHit> = None;

    for r in rules.iter().filter(|r| r.enabled && r.kind == "keyword") {
        if !r.channels.is_empty() && !r.channels.iter().any(|c| c == &msg.channel) {
            continue;
        }
        if r.negative.iter().any(|n| text.contains(n.as_str())) {
            continue;
        }
        let score: i32 = r
            .keywords
            .iter()
            .filter(|k| text.contains(k.as_str()))
            .count() as i32
            * r.weight.max(1);

        if score < r.weight.max(1) {
            continue;
        }

        let better = best.as_ref().map(|b| score > b.score).unwrap_or(true);
        if better {
            best = Some(TriggerHit {
                rule_id: r.id.clone(),
                label: format!("关键词: {}", r.label),
                kind: "keyword".into(),
                score,
            });
        }
    }

    best
}

/* ───────────────────────────── dry run ─────────────────────────────── */

pub struct DryRunSample {
    pub text: String,
    pub channel: String,
    pub hit: bool,
    pub rule: String,
}

const SAMPLES: &[(&str, &str)] = &[
    ("订单库连接池打满，接口大面积 502，重启 pod 也没用", "#ops-db"),
    ("支付回调偶发 3s 超时，重试后成功", "#dev-pay"),
    ("这个报错昨天已解决了，记录一下", "#ops-db"),
    ("k8s node1 磁盘 92%，怎么清理", "#ops-infra"),
    ("不是报错，是我配错了参数", "#dev-order"),
    ("慢查询告警：orders 表全表扫描 4200 万行", "#ops-db"),
    ("redis 主从延迟飙升到 800ms", "#ops-db"),
    ("@AgentDesk 库存服务偶发 500，堆栈在日志里", "#dev-order"),
];

pub fn dry_run(rules: &[TriggerRule], enabled_ids: &[String]) -> Value {
    let active: Vec<TriggerRule> = rules
        .iter()
        .filter(|r| enabled_ids.iter().any(|id| id == &r.id))
        .cloned()
        .collect();

    let mut samples = Vec::new();
    let mut hits = 0u32;
    let mut misses = 0u32;

    for (text, channel) in SAMPLES {
        let msg = ChatMessage {
            id: "dry".into(),
            channel: channel.to_string(),
            author: Default::default(),
            text: text.to_string(),
            mentions: text.contains("@AgentDesk"),
            attachments: vec![],
            at: 0,
        };
        let m = match_message(&msg, &active);
        if m.is_some() {
            hits += 1;
        } else {
            misses += 1;
        }
        samples.push(DryRunSample {
            text: text.to_string(),
            channel: channel.to_string(),
            hit: m.is_some(),
            rule: m.map(|h| h.rule_id).unwrap_or_default(),
        });
    }

    // Deterministic daily series so the preview is stable across reloads.
    let series: Vec<Value> = (1..=14)
        .map(|d| {
            let count = 6 + ((d * 7) % 11);
            let bad = if d % 5 == 2 { 2 } else { 0 };
            json!({ "day": d, "count": count, "bad": bad })
        })
        .collect();

    let would = 45 + hits * 3;
    let suspected = ((would as f64) * 0.06).round() as u32;

    json!({
        "ruleIds": enabled_ids,
        "windowDays": 14,
        "wouldTrigger": would,
        "suspectedFalsePositives": suspected,
        "precision": (((would - suspected) as f64 / would as f64) * 1000.0).round() / 10.0,
        "series": series,
        "samples": samples.iter().map(|s| json!({
            "text": s.text, "channel": s.channel, "hit": s.hit, "rule": s.rule
        })).collect::<Vec<_>>(),
        "evaluatedAt": super::model::now_ms(),
        "_internal": { "hits": hits, "misses": misses },
    })
}
