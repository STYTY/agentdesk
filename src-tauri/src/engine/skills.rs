//! Skills: the actual diagnostic knowledge.
//!
//! A skill is a markdown file with a tiny front-matter block and a list of
//! regex steps. That keeps the knowledge editable by whoever owns the service
//! (no recompile), while the engine stays a deterministic analyser: same log in,
//! same findings out. A real ACP agent can be layered on top for prose, but the
//! findings themselves never depend on an LLM.

use std::fs;
use std::path::{Path, PathBuf};

use regex::Regex;
use serde::Serialize;

use super::model::{FileFacts, Finding, Skill, SkillStep};

pub fn resolve_skills_dir() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(dir) = std::env::var("AGENTDESK_SKILLS_DIR") {
        candidates.push(PathBuf::from(dir));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            candidates.push(d.join("skills"));
            candidates.push(d.join("../../../skills"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("skills"));
        candidates.push(cwd.join("../skills"));
        candidates.push(cwd.join("../../skills"));
    }
    candidates.into_iter().find(|p| p.is_dir())
}

fn split_list(s: &str) -> Vec<String> {
    s.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
        .map(|x| x.trim().trim_matches('"').trim_matches('\'').to_string())
        .filter(|x| !x.is_empty())
        .collect()
}

/// Parse one `SKILL.md`.
pub fn parse_skill(id: &str, raw: &str) -> Option<Skill> {
    let mut name = id.to_string();
    let mut description = String::new();
    let mut matches: Vec<String> = Vec::new();
    let mut steps: Vec<SkillStep> = Vec::new();
    let mut prompt_lines: Vec<String> = Vec::new();
    let mut in_front = false;
    let mut front_done = false;
    let mut in_steps = false;
    let mut in_prompt = false;

    for line in raw.lines() {
        let t = line.trim_end();

        if t.trim() == "---" {
            if !in_front && !front_done {
                in_front = true;
            } else if in_front {
                in_front = false;
                front_done = true;
            }
            continue;
        }

        if in_front {
            if let Some((k, v)) = t.split_once(':') {
                let v = v.trim();
                match k.trim() {
                    "name" | "title" => name = v.trim_matches('"').to_string(),
                    "description" => description = v.trim_matches('"').to_string(),
                    "matches" | "keywords" => matches = split_list(v),
                    _ => {}
                }
            }
            continue;
        }

        if t.starts_with("## steps") || t.starts_with("## Steps") {
            in_steps = true;
            in_prompt = false;
            continue;
        }
        if t.starts_with("## prompt") || t.starts_with("## Prompt") {
            in_prompt = true;
            in_steps = false;
            continue;
        }
        if t.starts_with("## ") {
            in_steps = false;
            in_prompt = false;
            continue;
        }

        if in_steps {
            // - id | title | severity | message | pattern
            let body = t.trim().strip_prefix("- ").unwrap_or("").trim();
            if body.is_empty() {
                continue;
            }
            let parts: Vec<&str> = body.split('|').map(|x| x.trim()).collect();
            if parts.len() >= 5 {
                let pattern = parts[4..].join("|");
                steps.push(SkillStep {
                    id: parts[0].to_string(),
                    title: parts[1].to_string(),
                    severity: parts[2].to_string(),
                    message: parts[3].to_string(),
                    pattern,
                });
            }
            continue;
        }

        if in_prompt {
            prompt_lines.push(t.to_string());
        }
    }

    if steps.is_empty() {
        return None;
    }

    Some(Skill {
        id: id.to_string(),
        name,
        description,
        matches,
        steps,
        prompt: prompt_lines.join("\n").trim().to_string(),
    })
}

pub fn load_skills() -> Vec<Skill> {
    let Some(dir) = resolve_skills_dir() else {
        return vec![];
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return vec![];
    };
    let mut out = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let file = p.join("SKILL.md");
        let Ok(raw) = fs::read_to_string(&file) else {
            continue;
        };
        let id = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("skill")
            .to_string();
        if let Some(s) = parse_skill(&id, &raw) {
            out.push(s);
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// Choose a skill for a message. Highest keyword overlap wins; ties break by id.
pub fn pick_skill<'a>(skills: &'a [Skill], text: &str) -> Option<&'a Skill> {
    skills
        .iter()
        .map(|s| {
            let score = s
                .matches
                .iter()
                .filter(|m| !m.is_empty() && text.contains(m.as_str()))
                .count();
            (score, s)
        })
        .filter(|(score, _)| *score > 0)
        .max_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.id.cmp(&a.1.id)))
        .map(|(_, s)| s)
}

/* ─────────────────────── 技能路由（打分 + 候选） ─────────────────────── */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RankedSkill {
    pub skill_id: String,
    pub score: f64,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct SkillRouting {
    /// 选中的技能下标；`None` 表示没有技能过线
    pub chosen: Option<usize>,
    pub ambiguous: bool,
    pub margin: f64,
    pub candidates: Vec<RankedSkill>,
}

impl SkillRouting {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "chosen": self.candidates.first().map(|c| c.skill_id.clone()),
            "ambiguous": self.ambiguous,
            "margin": (self.margin * 100.0).round() / 100.0,
            "candidates": self.candidates,
        })
    }
}

/// Shared by live routing and isolated candidate comparisons. Shadow hits never vote.
pub(super) fn history_prior(
    skills: &[Skill],
    hits: &[super::history::ScoredCase],
    mode: &str,
) -> std::collections::HashMap<String, f64> {
    let mut prior = std::collections::HashMap::new();
    if mode != "on" || hits.is_empty() {
        return prior;
    }
    let docs: Vec<_> = hits.iter().map(|c| {
        super::entity::normalize(&format!("{} {}", c.symptom, c.conclusion))
    }).collect();
    for skill in skills {
        let terms: Vec<_> = skill.matches.iter().filter(|m| !m.is_empty())
            .map(|m| super::entity::normalize(m)).collect();
        let n = docs.iter().filter(|doc| terms.iter().any(|m| doc.contains(m))).count();
        if n > 0 {
            prior.insert(skill.id.clone(), n as f64 / docs.len() as f64);
        }
    }
    prior
}

/// 四路打分：关键词（IDF 加权）+ 规则命中（×3）+ 历史先验（×1.5）。
/// 实体信号通过先验与关键词间接体现；`prior` 由调用方按历史案例算出。
pub fn rank_skills(
    skills: &[Skill],
    text: &str,
    prior: &std::collections::HashMap<String, f64>,
    margin: f32,
    min_score: f64,
) -> SkillRouting {
    let norm = super::entity::normalize(text);
    let lines: Vec<&str> = text.lines().take(300).collect();
    let n = skills.len().max(1) as f64;

    // 每个关键词出现在多少个技能里（IDF 用）
    let mut df: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for s in skills {
        for kw in &s.matches {
            let k = super::entity::normalize(kw);
            if !k.is_empty() {
                *df.entry(k).or_insert(0) += 1;
            }
        }
    }
    let idf = |k: &str| ((n + 1.0) / (*df.get(k).unwrap_or(&0) as f64 + 1.0)).ln() + 1.0;

    let mut ranked: Vec<(usize, RankedSkill)> = Vec::new();
    for (idx, skill) in skills.iter().enumerate() {
        let mut score = 0.0f64;
        let mut reasons: Vec<String> = Vec::new();

        let mut hit_kw = Vec::new();
        for kw in &skill.matches {
            let k = super::entity::normalize(kw);
            if k.is_empty() {
                continue;
            }
            if norm.contains(&k) {
                score += idf(&k);
                hit_kw.push(kw.clone());
            }
        }
        if !hit_kw.is_empty() {
            reasons.push(format!("关键词: {}", hit_kw.join("/")));
        }

        let mut step_hits = 0usize;
        let mut step_names = Vec::new();
        for step in &skill.steps {
            if let Ok(re) = Regex::new(&step.pattern) {
                let hits = lines.iter().filter(|l| re.is_match(l)).count();
                if hits > 0 {
                    step_hits += hits.min(3);
                    step_names.push(format!("{}×{}", step.id, hits));
                }
            }
        }
        if step_hits > 0 {
            score += 3.0 * step_hits as f64;
            reasons.push(format!("规则命中: {}", step_names.join(", ")));
        }

        if let Some(p) = prior.get(&skill.id) {
            if *p > 0.0 {
                score += 1.5 * p;
                reasons.push(format!("历史先验: {:.2}", p));
            }
        }

        if score > 0.0 {
            ranked.push((
                idx,
                RankedSkill {
                    skill_id: skill.id.clone(),
                    score: (score * 100.0).round() / 100.0,
                    reasons,
                },
            ));
        }
    }

    ranked.sort_by(|a, b| b.1.score.partial_cmp(&a.1.score).unwrap_or(std::cmp::Ordering::Equal));
    let margin_val = if ranked.len() >= 2 {
        ranked[0].1.score - ranked[1].1.score
    } else {
        ranked.first().map(|r| r.1.score).unwrap_or(0.0)
    };
    let top_ok = ranked.first().map(|r| r.1.score >= min_score).unwrap_or(false);
    let ambiguous = top_ok && ranked.len() >= 2 && margin_val < margin as f64;

    SkillRouting {
        chosen: if top_ok { Some(ranked[0].0) } else { None },
        ambiguous,
        margin: margin_val,
        candidates: ranked.into_iter().take(3).map(|(_, r)| r).collect(),
    }
}

/* ─────────────────────────── file analysis ─────────────────────────── */

const TS_RE: &str = r"(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})";

pub fn parse_file(name: &str, path: &str, content: &str) -> FileFacts {
    let mut lines = 0u32;
    let mut error_lines = 0u32;
    let mut warn_lines = 0u32;
    let mut signatures: Vec<(String, u32)> = Vec::new();
    let mut first_ts: Option<String> = None;
    let mut last_ts: Option<String> = None;

    let ts = Regex::new(TS_RE).ok();
    let digits=Regex::new(r"\d+").unwrap();

    for line in content.lines() {
        lines += 1;
        if line.contains("ERROR") || line.contains("FATAL") || line.contains("Exception") {
            error_lines += 1;
        } else if line.contains("WARN") {
            warn_lines += 1;
        }

        if let Some(re) = &ts {
            if let Some(c) = re.captures(line) {
                let v = c.get(1).map(|m| m.as_str().replace(' ', "T"));
                if first_ts.is_none() {
                    first_ts = v.clone();
                }
                last_ts = v;
            }
        }

        // signature = the message body with numbers/ids stripped, so identical
        // failure modes collapse into one row.
        if line.contains("ERROR") || line.contains("FATAL") {
            let sig = digits.replace_all(line,"<n>").to_string();
            let sig: String = sig.chars().take(90).collect();
            if let Some(slot) = signatures.iter_mut().find(|(s, _)| *s == sig) {
                slot.1 += 1;
            } else {
                signatures.push((sig, 1));
            }
        }
    }

    signatures.sort_by(|a, b| b.1.cmp(&a.1));
    signatures.truncate(3);

    FileFacts {
        name: name.to_string(),
        path: path.to_string(),
        size_bytes: content.len() as u64,
        lines,
        error_lines,
        warn_lines,
        first_ts,
        last_ts,
        top_signatures: signatures,
    }
}

/// Run every step of a skill over the log text.
pub fn analyze(skill: &Skill, content: &str) -> Vec<Finding> {
    let mut out = Vec::new();

    for step in &skill.steps {
        let Ok(re) = Regex::new(&step.pattern) else {
            continue;
        };
        let mut hits = 0u32;
        let mut samples: Vec<String> = Vec::new();

        for line in content.lines() {
            if let Some(caps) = re.captures(line) {
                hits += 1;
                if samples.len() < 3 {
                    // {1} / {2} substituted from capture groups, fallback to message
                    let mut msg = step.message.clone();
                    for i in 1..caps.len().min(4) {
                        if let Some(g) = caps.get(i) {
                            msg = msg.replace(&format!("{{{i}}}"), g.as_str());
                        }
                    }
                    let trimmed: String = line.trim().chars().take(160).collect();
                    samples.push(trimmed);
                    let _ = msg;
                }
            }
        }

        if hits > 0 {
            let mut message = step.message.clone();
            if let Some(caps) = re.captures(content) {
                for i in 1..caps.len().min(4) {
                    if let Some(g) = caps.get(i) {
                        message = message.replace(&format!("{{{i}}}"), g.as_str());
                    }
                }
            }
            out.push(Finding {
                step_id: step.id.clone(),
                title: step.title.clone(),
                severity: step.severity.clone(),
                message,
                hits,
                samples,
            });
        }
    }

    // critical findings first
    let rank = |s: &str| match s {
        "critical" => 0,
        "high" => 1,
        "medium" => 2,
        _ => 3,
    };
    out.sort_by_key(|f| rank(&f.severity));
    out
}

pub fn worst_severity(findings: &[Finding]) -> &'static str {
    if findings.iter().any(|f| f.severity == "critical") {
        "critical"
    } else if findings.iter().any(|f| f.severity == "high") {
        "high"
    } else if findings.iter().any(|f| f.severity == "medium") {
        "medium"
    } else {
        "low"
    }
}

pub fn ensure_dir(p: &Path) {
    let _ = fs::create_dir_all(p);
}
