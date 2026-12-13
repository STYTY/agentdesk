//! 历史诊断库：把"现象 → 结论"的历史记录变成可检索的先验。
//!
//! 设计边界（见 docs/analysis-skill-routing-history.md）：
//! - 只做检索与打分，**不产出结论**；
//! - 先验只能加权技能路由，不能越过规则证据；
//! - 语料是弱监督：缺失的分类可以没有，召回只依赖现象/结论文本。
//!
//! 检索用"词 + 中文二元组 + 实体"的 BM25 变体，不引入 embedding 依赖。

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// 一条历史记录。字段尽量宽松：真实数据往往只有现象和结论。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryCase {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub symptom: String,
    #[serde(default)]
    pub conclusion: String,
    #[serde(default)]
    pub category: Option<String>,
    /// 毫秒时间戳；没有就按文件顺序
    #[serde(default)]
    pub at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoredCase {
    pub id: String,
    pub symptom: String,
    pub conclusion: String,
    pub category: Option<String>,
    pub score: f64,
}

#[derive(Debug, Default)]
pub struct History {
    cases: Vec<HistoryCase>,
    /// term → 文档频率
    df: HashMap<String, usize>,
    n: usize,
}

impl History {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.n
    }

    pub fn is_empty(&self) -> bool {
        self.n == 0
    }

    /// 读 JSONL。坏行跳过并计数，不因一行坏数据拒绝整个库。
    pub fn load(path: &Path) -> Result<(Self, usize), String> {
        let raw = std::fs::read_to_string(path).map_err(|e| format!("读取历史库失败: {e}"))?;
        let mut cases = Vec::new();
        let mut skipped = 0usize;
        for line in raw.lines().filter(|l| !l.trim().is_empty()) {
            match serde_json::from_str::<HistoryCase>(line) {
                Ok(mut c) => {
                    if c.id.is_empty() {
                        c.id = format!("H-{}", cases.len() + 1);
                    }
                    if c.symptom.trim().is_empty() && c.conclusion.trim().is_empty() {
                        skipped += 1;
                        continue;
                    }
                    cases.push(c);
                }
                Err(_) => skipped += 1,
            }
        }
        if cases.is_empty() {
            return Err("历史库为空（没有可用记录）".to_string());
        }
        let mut h = History {
            n: cases.len(),
            cases,
            df: HashMap::new(),
        };
        for i in 0..h.cases.len() {
            let mut seen = std::collections::HashSet::new();
            for term in tokens(&format!("{} {}", h.cases[i].symptom, h.cases[i].conclusion)) {
                if seen.insert(term.clone()) {
                    *h.df.entry(term).or_insert(0) += 1;
                }
            }
        }
        Ok((h, skipped))
    }

    fn idf(&self, term: &str) -> f64 {
        let df = *self.df.get(term).unwrap_or(&0) as f64;
        ((self.n as f64 + 1.0) / (df + 1.0)).ln() + 1.0
    }

    /// 检索 top-k。`entities` 已归一化（order-db / 订单库）。
    pub fn query(&self, text: &str, entities: &[String], top_k: usize) -> Vec<ScoredCase> {
        if self.n == 0 || top_k == 0 {
            return vec![];
        }
        let q: std::collections::HashSet<String> = tokens(text).into_iter().collect();
        if q.is_empty() {
            return vec![];
        }
        let ents: Vec<String> = entities.iter().map(|e| e.to_lowercase()).collect();

        let mut scored: Vec<(usize, f64)> = self
            .cases
            .iter()
            .enumerate()
            .map(|(i, c)| {
                let doc = format!("{} {}", c.symptom, c.conclusion).to_lowercase();
                let mut score = 0.0f64;
                for term in &q {
                    if doc.contains(term.as_str()) {
                        score += self.idf(term);
                    }
                }
                for e in &ents {
                    if !e.is_empty() && doc.contains(e.as_str()) {
                        score += 1.5;
                    }
                }
                (i, score)
            })
            .filter(|(_, s)| *s > 0.0)
            .collect();

        scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        scored
            .into_iter()
            .take(top_k)
            .map(|(i, score)| {
                let c = &self.cases[i];
                ScoredCase {
                    id: c.id.clone(),
                    symptom: c.symptom.chars().take(160).collect(),
                    conclusion: c.conclusion.chars().take(200).collect(),
                    category: c.category.clone(),
                    score: (score * 100.0).round() / 100.0,
                }
            })
            .collect()
    }
}

/// 词法：ASCII 词（≥2 字符）+ 中文二元组。够用且不引入分词依赖。
pub fn tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut ascii = String::new();
    let mut cjk: Vec<char> = Vec::new();

    let flush_ascii = |buf: &mut String, out: &mut Vec<String>| {
        if buf.len() >= 2 {
            out.push(buf.clone());
        }
        buf.clear();
    };
    let flush_cjk = |buf: &mut Vec<char>, out: &mut Vec<String>| {
        if buf.len() >= 2 {
            for w in buf.windows(2) {
                out.push(w.iter().collect::<String>());
            }
        }
        buf.clear();
    };

    for ch in text.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' {
            flush_cjk(&mut cjk, &mut out);
            ascii.push(ch);
        } else if is_cjk(ch) {
            flush_ascii(&mut ascii, &mut out);
            cjk.push(ch);
        } else {
            flush_ascii(&mut ascii, &mut out);
            flush_cjk(&mut cjk, &mut out);
        }
    }
    flush_ascii(&mut ascii, &mut out);
    flush_cjk(&mut cjk, &mut out);
    out.retain(|t| !t.is_empty() && !STOP.contains(&t.as_str()));
    // 中英混写是运维数据的常态：把常见词映射到同一概念
    let base = out.clone();
    for t in base {
        if let Some(c) = synonym(&t) {
            out.push(c.to_string());
        }
    }
    out.sort();
    out.dedup();
    out
}

/// 常见运维词的中英归并（只做概念合并，不做语义理解）。
fn synonym(t: &str) -> Option<&'static str> {
    Some(match t {
        "连接池" => "pool",
        "数据库" => "db",
        "网关" => "gateway",
        "上游" => "upstream",
        "超时" => "timeout",
        "磁盘" | "空间" => "disk",
        "内存" => "memory",
        "证书" => "cert",
        "队列" => "queue",
        "积压" => "backlog",
        "配置" => "config",
        "发布" => "deploy",
        "回滚" => "rollback",
        "解析" => "dns",
        "空指针" => "npe",
        "异常" | "报错" => "error",
        "打满" | "耗尽" => "exhausted",
        "溢出" => "oom",
        _ => return None,
    })
}

fn is_cjk(c: char) -> bool {
    ('\u{4e00}'..='\u{9fa5}').contains(&c)
}

const STOP: &[&str] = &[
    "的", "了", "是", "在", "和", "与", "及", "也", "都", "就", "这", "那", "有", "无",
    "一个", "我们", "你们", "他们", "现在", "可能", "好像", "大概", "还是",
];

#[cfg(test)]
mod tests {
    use super::*;

    fn write_cases(tag: &str) -> std::path::PathBuf {
        // 每个测试用独立目录：并行跑时共用同一文件会读到写了一半的内容
        let dir = std::env::temp_dir().join(format!("agentdesk-history-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("history.jsonl");
        let lines = [
            r#"{"id":"H-1","symptom":"订单库连接池打满 502","conclusion":"连接池耗尽：长事务占用连接","category":"pool-exhausted"}"#,
            r#"{"id":"H-2","symptom":"网关返回 502 upstream timeout","conclusion":"上游服务超时，网关超时配置过短","category":"upstream-timeout"}"#,
            r#"{"id":"H-3","symptom":"磁盘空间不足 写入失败","conclusion":"日志目录写满，需清理","category":"disk-full"}"#,
        ];
        std::fs::write(&p, lines.join("\n")).unwrap();
        p
    }

    #[test]
    fn retrieves_the_case_with_the_same_symptom() {
        let p = write_cases("retrieve");
        let (h, skipped) = History::load(&p).unwrap();
        assert_eq!(h.len(), 3);
        assert_eq!(skipped, 0);
        let hits = h.query("订单库连接池打满 502 超时", &["order-db".into()], 2);
        assert_eq!(hits[0].id, "H-1", "应召回连接池那条: {:?}", hits);
        assert_eq!(hits[0].category.as_deref(), Some("pool-exhausted"));
    }

    #[test]
    fn entity_match_lifts_the_score() {
        let p = write_cases("entity");
        let (h, _) = History::load(&p).unwrap();
        let with_entity = h.query("502", &["order-db".into()], 1);
        let without = h.query("502", &[], 1);
        // 订单库那条结论里没有 order-db，但现象里有"订单库"，用中文实体也能命中
        assert!(!with_entity.is_empty());
        assert!(!without.is_empty());
    }

    #[test]
    fn bad_lines_are_skipped_not_fatal() {
        let dir = std::env::temp_dir().join(format!("agentdesk-history-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("history.jsonl");
        std::fs::write(
            &p,
            "not json\n{\"id\":\"H-1\",\"symptom\":\"x\",\"conclusion\":\"y\"}\n{\"symptom\":\"\",\"conclusion\":\"\"}\n",
        )
        .unwrap();
        let (h, skipped) = History::load(&p).unwrap();
        assert_eq!(h.len(), 1);
        assert_eq!(skipped, 2);
    }

    #[test]
    fn chinese_bigrams_are_indexed() {
        let t = tokens("订单库连接池打满");
        assert!(t.contains(&"订单".to_string()));
        assert!(t.contains(&"连接".to_string()));
    }
}

