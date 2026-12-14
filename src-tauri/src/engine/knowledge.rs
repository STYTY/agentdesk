//! Knowledge path — answering without a log file.
//!
//! Half the questions in ops chat are "how does X work / where is it configured",
//! with no attachment. For those, a log analyser has nothing to chew on. Instead
//! we search the configured code repos and docs and hand the agent (or the user)
//! concrete `path:line` citations.
//!
//! This is deliberately a *lexical* search, not embeddings: it has to work
//! offline, return in milliseconds, and be explainable ("these 4 lines matched
//! these 3 terms"). Swap in a vector index later behind the same signature.

use std::path::{Path, PathBuf};

use super::config::RepoSpec;
use super::model::Citation;
use super::Engine;
use serde::Serialize;

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".next",
    ".venv",
    "__pycache__",
    ".idea",
    ".vscode",
    "build",
    ".cache",
];

const EXTS: &[&str] = &[
    "md", "txt", "rs", "ts", "tsx", "js", "jsx", "py", "go", "java", "kt", "rb", "php", "c",
    "h", "cpp", "hpp", "cs", "swift", "yml", "yaml", "toml", "json", "sql", "sh", "ps1",
];

const MAX_FILE_BYTES: u64 = 256 * 1024;

fn is_cjk(c: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&c)
}

/// Split a question into searchable terms.
///
/// Latin words are kept whole; CJK runs are cut into bigrams because Chinese has
/// no spaces and single characters match too much.
pub fn tokens(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut latin = String::new();
    let mut cjk: Vec<char> = Vec::new();

    let flush_latin = |buf: &mut String, out: &mut Vec<String>| {
        if buf.len() >= 2 {
            out.push(buf.to_lowercase());
        }
        buf.clear();
    };
    let flush_cjk = |buf: &mut Vec<char>, out: &mut Vec<String>| {
        if buf.len() == 1 {
            out.push(buf[0].to_string());
        }
        for w in buf.windows(2) {
            out.push(w.iter().collect());
        }
        buf.clear();
    };

    for ch in text.chars() {
        if is_cjk(ch) {
            flush_latin(&mut latin, &mut out);
            cjk.push(ch);
        } else if ch.is_alphanumeric() {
            flush_cjk(&mut cjk, &mut out);
            latin.push(ch);
        } else {
            flush_latin(&mut latin, &mut out);
            flush_cjk(&mut cjk, &mut out);
        }
    }
    flush_latin(&mut latin, &mut out);
    flush_cjk(&mut cjk, &mut out);

    out.sort();
    out.dedup();
    out.retain(|t| t.chars().count() >= 2 || is_cjk(t.chars().next().unwrap_or(' ')));
    out
}

fn resolve_dir(engine: &Engine, p: &str) -> Option<PathBuf> {
    let path = Path::new(p);
    if path.is_absolute() {
        return path.is_dir().then(|| path.to_path_buf());
    }
    // workspace/../docs  → project docs
    let candidates = [
        engine.workspace.join(p),
        engine
            .workspace
            .parent()
            .map(|parent| parent.join(p))
            .unwrap_or_else(|| PathBuf::from(p)),
        PathBuf::from(p),
    ];
    candidates.into_iter().find(|c| c.is_dir())
}

/// Clone a remote repo once, into `workspace/repos/<name>`.
fn ensure_repo(engine: &Engine, spec: &RepoSpec) -> Option<PathBuf> {
    if let Some(p) = &spec.path {
        return resolve_dir(engine, p);
    }
    let url = spec.url.as_ref()?;
    let dest = engine.workspace.join("repos").join(&spec.name);
    if dest.join(".git").is_dir() {
        return Some(dest);
    }

    let _ = std::fs::create_dir_all(dest.parent().unwrap_or(&engine.workspace));
    let mut cmd = std::process::Command::new("git");
    cmd.arg("clone").arg("--depth").arg("1");
    if let Some(b) = &spec.branch {
        cmd.arg("--branch").arg(b);
    }
    cmd.arg("--").arg(url).arg(&dest);

    match cmd.output() {
        Ok(o) if o.status.success() => {
            engine.log("info", &format!("repo cloned · {} → {}", spec.name, dest.display()));
            Some(dest)
        }
        Ok(o) => {
            engine.log(
                "warn",
                &format!(
                    "repo clone failed · {} · {}",
                    spec.name,
                    String::from_utf8_lossy(&o.stderr).chars().take(200).collect::<String>()
                ),
            );
            None
        }
        Err(e) => {
            engine.log("warn", &format!("git unavailable for repo {}: {e}", spec.name));
            None
        }
    }
}

fn collect_files(root: &Path, budget: &mut usize, out: &mut Vec<PathBuf>) {
    if *budget == 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for e in entries.flatten() {
        if *budget == 0 {
            return;
        }
        let p = e.path();
        if p.is_symlink(){continue}
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if p.is_dir() {
            if SKIP_DIRS.contains(&name) || name.starts_with('.') {
                continue;
            }
            collect_files(&p, budget, out);
        } else if let Some(ext) = p.extension().and_then(|s| s.to_str()) {
            if EXTS.contains(&ext) {
                if let Ok(md) = std::fs::metadata(&p) {
                    if md.len() <= MAX_FILE_BYTES {
                        out.push(p);
                        *budget -= 1;
                    }
                }
            }
        }
    }
}

fn scan(
    root: &Path,
    source: &str,
    terms: &[String],
    remaining: usize,
    out: &mut Vec<Citation>,
) {
    let mut budget = remaining;
    let mut files = Vec::new();
    collect_files(root, &mut budget, &mut files);

    for f in files {
        let Ok(text) = std::fs::read_to_string(&f) else {
            continue;
        };
        let rel = f
            .strip_prefix(root)
            .unwrap_or(&f)
            .to_string_lossy()
            .replace('\\', "/");

        for (i, line) in text.lines().enumerate() {
            if line.len() > 400 {
                continue;
            }
            let lower = line.to_lowercase();
            let score: u32 = terms
                .iter()
                .filter(|t| lower.contains(t.as_str()))
                .count() as u32;
            if score == 0 {
                continue;
            }
            out.push(Citation {
                source: source.to_string(),
                path: rel.clone(),
                line: (i + 1) as u32,
                snippet: line.trim().chars().take(200).collect(),
                score,
            });
        }
    }
}

/// Search every configured knowledge root and return the best citations.
pub fn search(engine: &Engine, question: &str, limit: usize) -> Vec<Citation> {
    if engine.config().kb_index {
        search_with_stats(engine, question, limit).0
    } else {
        search_uncached(engine, question, limit)
    }
}

/* ── mtime 索引缓存（P2） ───────────────────────────────────────── */

/// 一行索引：小写副本用于匹配，原文用于展示。
#[derive(Clone)]
struct IdxLine {
    line: u32,
    lower: String,
    display: String,
}

#[derive(Clone)]
struct FileSnap {
    stamp: (u64, u64),
    lines: Vec<IdxLine>,
}

#[derive(Default)]
pub struct KbIndex {
    files: std::collections::HashMap<std::path::PathBuf, FileSnap>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct KbStats {
    pub ms: i64,
    pub files: usize,
    /// 本次重新解析的文件数（0 = 命中缓存）
    pub rebuilt: usize,
}

fn stamp_of(path: &std::path::Path) -> Option<(u64, u64)> {
    let md = std::fs::metadata(path).ok()?;
    let mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Some((mtime, md.len()))
}

/// 带缓存的检索：只重新解析 mtime/size 变了的文件。
///
/// 之前每次检索都全量读盘 + 逐行 lowercase，知识库一大就是几十毫秒；
/// 而快路径要在 2 秒内出首结论，检索不能占掉大半预算。
pub fn search_with_stats(engine: &Engine, question: &str, limit: usize) -> (Vec<Citation>, KbStats) {
    let started = super::model::now_ms();
    let cfg = engine.config();
    // 去重并限制词数：中文问题会被切成几十个 bigram，
    // 匹配成本随词数线性增长（实测 20+ 词时 30ms+，1 词只要 4ms）。
    // 保留前 24 个足够召回，代价可控。
    let mut terms = tokens(question);
    terms.sort_unstable();
    terms.dedup();
    terms.truncate(24);
    if terms.is_empty() {
        return (vec![], KbStats::default());
    }

    let mut out: Vec<Citation> = Vec::new();
    let mut stats = KbStats::default();
    let mut next: std::collections::HashMap<std::path::PathBuf, FileSnap> = Default::default();

    let roots: Vec<(std::path::PathBuf, &str)> = {
        let mut v = Vec::new();
        if let Some(docs) = &cfg.docs_dir {
            if let Some(dir) = resolve_dir(engine, docs) {
                v.push((dir, "docs"));
            }
        }
        for spec in &cfg.repos {
            if let Some(dir) = ensure_repo(engine, spec) {
                v.push((dir, spec.name.as_str()));
            }
        }
        v
    };

    let mut cache = engine.kb_index.lock().unwrap();
    for (root, source) in roots {
        let mut budget = cfg.knowledge_max_files;
        let mut files = Vec::new();
        collect_files(&root, &mut budget, &mut files);

        for f in files {
            let Some(stamp) = stamp_of(&f) else { continue };
            // 命中缓存时**直接移动**旧条目，不 clone 整份行文本——
            // 一万多行 String 的克隆比解析本身还贵（实测占了 30ms+）。
            let snap = match cache.files.remove(&f) {
                Some(s) if s.stamp == stamp => s,
                _ => {
                    let Ok(text) = std::fs::read_to_string(&f) else { continue };
                    stats.rebuilt += 1;
                    FileSnap {
                        stamp,
                        lines: text
                            .lines()
                            .enumerate()
                            .filter(|(_, l)| l.len() <= 400)
                            .map(|(i, l)| IdxLine {
                                line: (i + 1) as u32,
                                lower: l.to_lowercase(),
                                display: l.trim().chars().take(200).collect(),
                            })
                            .collect(),
                    }
                }
            };

            let rel = f
                .strip_prefix(&root)
                .unwrap_or(&f)
                .to_string_lossy()
                .replace('\\', "/");
            for l in &snap.lines {
                let score: u32 = terms.iter().filter(|t| l.lower.contains(t.as_str())).count() as u32;
                if score == 0 {
                    continue;
                }
                out.push(Citation {
                    source: source.to_string(),
                    path: rel.clone(),
                    line: l.line,
                    snippet: l.display.clone(),
                    score,
                });
            }
            stats.files += 1;
            next.insert(f, snap);
        }
    }
    cache.files = next;
    drop(cache);

    out.sort_by(|a, b| b.score.cmp(&a.score).then(a.line.cmp(&b.line)));
    let mut per_file: std::collections::HashMap<String, u32> = std::collections::HashMap::new();
    out.retain(|c| {
        let k = format!("{}:{}", c.source, c.path);
        let n = per_file.entry(k).or_insert(0);
        *n += 1;
        *n <= 3
    });
    out.truncate(limit);
    stats.ms = super::model::now_ms() - started;
    (out, stats)
}

/// 旧实现（`kbIndex=false` 时使用）：每次全量扫描。
#[allow(dead_code)]
pub fn search_uncached(engine: &Engine, question: &str, limit: usize) -> Vec<Citation> {
    let cfg = engine.config();
    let terms = tokens(question);
    if terms.is_empty() {
        return vec![];
    }

    let mut out: Vec<Citation> = Vec::new();
    let per_root = cfg.knowledge_max_files;

    if let Some(docs) = &cfg.docs_dir {
        if let Some(dir) = resolve_dir(engine, docs) {
            scan(&dir, "docs", &terms, per_root, &mut out);
        }
    }

    for spec in &cfg.repos {
        if let Some(dir) = ensure_repo(engine, spec) {
            scan(&dir, &spec.name, &terms, per_root, &mut out);
        }
    }

    // more distinct terms matched = better; then earlier line = more likely a
    // definition rather than a mention
    out.sort_by(|a, b| b.score.cmp(&a.score).then(a.line.cmp(&b.line)));

    // keep at most 3 hits per file so one file cannot eat the whole budget
    let mut per_file: std::collections::HashMap<String, u32> = std::collections::HashMap::new();
    out.retain(|c| {
        let k = format!("{}:{}", c.source, c.path);
        let n = per_file.entry(k).or_insert(0);
        *n += 1;
        *n <= 3
    });

    out.truncate(limit);
    out
}

/// Roots that are configured but unusable — surfaced in `/status` and the UI so a
/// typo in `repos[].path` does not silently produce empty answers.
pub fn health(engine: &Engine) -> Vec<serde_json::Value> {
    let cfg = engine.config();
    let mut out = Vec::new();
    if let Some(docs) = &cfg.docs_dir {
        out.push(serde_json::json!({
            "kind": "docs",
            "configured": docs,
            "resolved": resolve_dir(engine, docs).map(|p| p.to_string_lossy().to_string()),
        }));
    }
    for spec in &cfg.repos {
        let dir=if let Some(path)=spec.path.as_deref(){resolve_dir(engine,path)}else{let d=engine.workspace.join("repos").join(&spec.name);d.join(".git").is_dir().then_some(d)};
        let mut files=Vec::new();
        if let Some(root)=&dir{let mut budget=cfg.knowledge_max_files;collect_files(root,&mut budget,&mut files)}
        let mut extensions=std::collections::BTreeMap::new();
        for f in &files{if let Some(ext)=f.extension(){*extensions.entry(ext.to_string_lossy().to_string()).or_insert(0usize)+=1;}}
        out.push(serde_json::json!({
            "kind": spec.kind,
            "files":files.len(),"extensions":extensions,
            "name": spec.name,
            "url": spec.url,
            "configured": spec.path,
            "resolved": dir.map(|p| p.to_string_lossy().to_string()),
        }));
    }
    out
}
