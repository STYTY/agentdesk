//! triage：判断一条消息「是不是真问题」，以及值不值得烧一次 agent。
//!
//! 之前是二值的：关键词命中就建任务，否则丢弃。中间地带（"订单库好像有点慢"）
//! 要么白烧一次 agent，要么被无视。这里改成三档：
//!
//! ```text
//! score < candidate_threshold           Ignore     忽略（只记日志）
//! candidate_threshold ≤ score < fire   Candidate  候选：不烧 agent，等人确认
//! score ≥ fire_threshold                Fire       自动开工
//! ```
//!
//! 三条约束：
//! 1. 打分必须**可解释**——`reasons` 进日志、进快照、进界面
//! 2. 纯规则、无模型调用（模型只允许用在候选区间的二次确认，本版未启用）
//! 3. `triage_mode=off` 时行为与旧版完全一致（可回退）

use serde::{Deserialize, Serialize};

use super::config::Config;

pub const DEFAULT_FIRE: f32 = 0.75;
pub const DEFAULT_CANDIDATE: f32 = 0.40;

/// 症状词：出现就说明"可能真有问题"
const SYMPTOMS: &[&str] = &[
    "报错", "错误", "失败", "超时", "打满", "挂了", "宕机", "雪崩", "502", "503", "500",
    "exception", "timeout", "error", "failed", "panic", "down", "unavailable", "耗尽",
    "一直", "持续", "全部", "大面积", "慢", "延迟", "卡顿", "抖动",
];

/// 反向词：出现就说明"不是现在要处理的事"
const NEGATIVES: &[&str] = &[
    "已解决", "已经解决", "恢复了", "已恢复", "昨天", "上周", "演练", "如果没有",
    "如果挂了", "怎么办", "测试环境", "预发环境", "只是问问", "随便问问",
];

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Band {
    Ignore,
    Candidate,
    Fire,
}

impl Default for Band {
    fn default() -> Self {
        Band::Ignore
    }
}

impl Band {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ignore => "ignore",
            Self::Candidate => "candidate",
            Self::Fire => "fire",
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Triage {
    pub score: f32,
    pub band: Band,
    /// 为什么是这个分——必须可读，否则阈值没法调
    pub reasons: Vec<String>,
    /// 提取到的实体（服务/库名），供 incident 归并和检索收窄
    pub entities: Vec<String>,
}

pub struct Signals<'a> {
    pub text: &'a str,
    pub messages: usize,
    pub attachments: usize,
    pub mentions: bool,
    pub channel: &'a str,
}

/// 从文本里抽"像服务名"的标识：含 `-` 或 `_` 的 ASCII 串，或全大写缩写。
fn entities(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for tok in text.split(|c: char| c.is_whitespace() || ",，。；;：:（）()\"'`".contains(c)) {
        let t = tok.trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '_');
        if t.len() < 3 {
            continue;
        }
        let ascii = t.chars().all(|c| c.is_ascii());
        let looks_named = ascii && (t.contains('-') || t.contains('_'));
        let looks_acronym = t.chars().filter(|c| c.is_ascii_uppercase()).count() >= 3;
        if (looks_named || looks_acronym) && !out.iter().any(|e| e.eq_ignore_ascii_case(t)) {
            out.push(t.to_string());
            if out.len() >= 8 {
                break;
            }
        }
    }
    out
}

pub fn evaluate(sig: &Signals, cfg: &Config) -> Triage {
    let text = sig.text.to_ascii_lowercase();
    let mut score = 0.30_f32;
    let mut reasons: Vec<String> = Vec::new();

    let hits: Vec<&str> = SYMPTOMS
        .iter()
        .copied()
        .filter(|k| text.contains(&k.to_ascii_lowercase()))
        .collect();
    if !hits.is_empty() {
        let bonus = (hits.len().min(3) as f32) * 0.10;
        score += bonus;
        reasons.push(format!("症状词: {}（+{:.2}）", hits.join("/"), bonus));
    }

    if sig.attachments > 0 {
        score += 0.25;
        reasons.push(format!("证据: {} 个附件（+0.25）", sig.attachments));
    }
    if text.contains("trace") || text.contains("stack") || text.contains("at ") {
        score += 0.15;
        reasons.push("证据: 含堆栈/trace（+0.15）".into());
    }
    if sig.mentions {
        score += 0.10;
        reasons.push("被 @ 明确点名（+0.10）".into());
    }
    if sig.messages > 1 {
        score += 0.10;
        reasons.push(format!("合并了 {} 条消息（+0.10）", sig.messages));
    }

    let negs: Vec<&str> = NEGATIVES.iter().copied().filter(|k| text.contains(k)).collect();
    if !negs.is_empty() {
        let penalty = (negs.len().min(2) as f32) * 0.25;
        score -= penalty;
        reasons.push(format!("反向词: {}（-{:.2}）", negs.join("/"), penalty));
    }

    let score = score.clamp(0.0, 1.0);
    let fire = cfg.triage_fire_threshold.clamp(0.05, 0.99);
    let cand = cfg.triage_candidate_threshold.clamp(0.01, fire - 0.01);
    let band = if score >= fire {
        Band::Fire
    } else if score >= cand {
        Band::Candidate
    } else {
        Band::Ignore
    };

    Triage {
        score,
        band,
        reasons,
        entities: entities(sig.text),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> Config {
        Config::default()
    }

    fn sig<'a>(text: &'a str, attachments: usize) -> Signals<'a> {
        Signals {
            text,
            messages: 1,
            attachments,
            mentions: true,
            channel: "#ops-db",
        }
    }

    #[test]
    fn incident_with_log_and_symptoms_fires() {
        let t = evaluate(
            &sig("@AgentDesk 订单库连接池打满，接口大面积 502，日志见 order-api.log", 1),
            &cfg(),
        );
        assert_eq!(t.band, Band::Fire, "score={} reasons={:?}", t.score, t.reasons);
        assert!(t.reasons.iter().any(|r| r.contains("附件")));
        assert!(t.reasons.iter().any(|r| r.contains("症状词")));
    }

    #[test]
    fn vague_complaint_lands_in_candidate() {
        let mut s = sig("@AgentDesk 订单库好像有点慢", 0);
        s.mentions = false;
        let t = evaluate(&s, &cfg());
        assert_eq!(t.band, Band::Candidate, "score={} reasons={:?}", t.score, t.reasons);
    }

    #[test]
    fn settled_incident_is_ignored() {
        let t = evaluate(&sig("@AgentDesk 这个报错昨天已解决了", 0), &cfg());
        assert_eq!(t.band, Band::Ignore, "score={} reasons={:?}", t.score, t.reasons);
        assert!(t.reasons.iter().any(|r| r.contains("反向词")));
    }

    #[test]
    fn thresholds_are_configurable() {
        let mut c = cfg();
        c.triage_fire_threshold = 0.95;
        c.triage_candidate_threshold = 0.10;
        let t = evaluate(
            &sig("@AgentDesk 订单库连接池打满 502", 1),
            &c,
        );
        assert_eq!(t.band, Band::Candidate, "提高门槛后从 fire 降到 candidate");
    }

    #[test]
    fn entities_are_extracted_for_grouping() {
        let t = evaluate(
            &sig("@AgentDesk order-db 连接池打满，API_GATEWAY 也超时", 0),
            &cfg(),
        );
        assert!(t.entities.iter().any(|e| e == "order-db"), "{:?}", t.entities);
        assert!(t.entities.iter().any(|e| e == "API_GATEWAY"), "{:?}", t.entities);
    }

    #[test]
    fn score_is_always_in_range() {
        let long = "报错 超时 打满 502 503 exception timeout error failed panic down".repeat(5);
        let t = evaluate(&sig(&long, 3), &cfg());
        assert!(t.score <= 1.0 && t.score >= 0.0);
        assert_eq!(t.band, Band::Fire);
    }
}


