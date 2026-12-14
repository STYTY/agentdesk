//! logpack：多日志流水线。
//!
//! 之前不管是什么日志，都按"纯文本前 N 行"塞进 prompt。真实工单里通常一次贴
//! 四种东西：告警（JSON）、应用日志（带级别）、审计（key=value）、黑匣子
//! （key: value 快照）。它们的解析规则完全不同：
//!
//! ```text
//! 告警   {"labels":{...},"startsAt":"..."}     → 时间锚点 + 严重度
//! 故障   ts LEVEL msg / 堆栈                   → 错误行 + 堆栈归属
//! 操作   ts user=alice action=deploy           → 谁在什么时候改了什么
//! 黑匣子 pool.active: 182                      → 两次快照的差异
//! debug  ts LEVEL msg                          → 上下文
//! ```
//!
//! 这里做四件事：
//! 1. **按类型分派解析**（而不是一律按行切）
//! 2. **时间对齐**：多源合并成一条时间线（没有时间戳的行挂在上一行下）
//! 3. **关联键**：trace/req/conn 等重复出现的值 → 可能是同一请求/连接
//! 4. **黑匣子 diff**：两份快照的键值变化
//!
//! 开关：`logpackEnabled`（默认开）。解析失败的行原样保留，不静默丢弃。

use std::collections::{BTreeMap, HashMap};

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Alert,
    /// JSON-lines 应用日志：每行一个 JSON 对象
    Json,
    Fault,
    Ops,
    Blackbox,
    Debug,
    Filesystem,
    Runtime,
    Unknown,
}

impl Format {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Alert => "alert",
            Self::Json => "json",
            Self::Fault => "fault",
            Self::Ops => "ops",
            Self::Blackbox => "blackbox",
            Self::Debug => "debug",
            Self::Filesystem=>"filesystem",
            Self::Runtime=>"runtime",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    /// 来源文件
    pub src: String,
    /// 行级类型：alert / fault / ops / blackbox / json / debug
    #[serde(default)]
    pub kind: String,
    /// 原始行号（1 起）
    pub line: u32,
    /// 毫秒时间戳；没有就是 None
    pub ts: Option<i64>,
    pub level: Option<String>,
    pub text: String,
    /// 从行里抽到的 key=value / key: value
    pub keys: Vec<(String, String)>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Parsed {
    pub name: String,
    pub format: Format,
    pub lines: Vec<Line>,
    /// 解析失败/无法归类的行数（保留原文，只是没打上结构）
    pub unstructured: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LogPack {
    pub formats: Vec<(String, Format)>,
    /// 按类型分组的行（每类最多 40 条），供 prompt 做类型配额
    #[serde(default)]
    pub by_kind: std::collections::BTreeMap<String, Vec<Line>>,
    /// 多源合并后的时间线（按时间排序，最多 30 条）
    pub timeline: Vec<Line>,
    /// 重复出现的关联键：key=value 出现了几次
    pub correlation: Vec<(String, usize)>,
    /// 黑匣子两份快照的差异：key / 前 / 后
    pub blackbox_diff: Vec<(String, String, String)>,
    pub unstructured: usize,
}

impl Default for Format {
    fn default() -> Self {
        Self::Unknown
    }
}

/* ── 时间戳 ─────────────────────────────────────────────────────── */

/// 把常见的两种时间格式转成毫秒。
/// 支持 `2026-12-11T13:58:02.114Z` 与 `2026-12-11 13:58:02`。
pub fn parse_ts(s: &str) -> Option<i64> {
    let t = s.trim();
    let bytes = t.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let num = |a: usize, b: usize| -> Option<i64> { t.get(a..b)?.parse::<i64>().ok() };
    let year = num(0, 4)?;
    let month = num(5, 7)?;
    let day = num(8, 10)?;
    let hour = num(11, 13)?;
    let min = num(14, 16)?;
    let sec = num(17, 19)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // 毫秒：`.114` 或 `.114Z`
    let mut ms = 0i64;
    if let Some(dot) = t.get(19..)?.find('.').filter(|dot|*dot==0) {
        let rest = &t[19 + dot + 1..];
        let digits: String = rest.chars().take(3).take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            ms = digits.parse::<i64>().ok()? * 10i64.pow(3 - digits.len() as u32);
        }
    }
    Some(days_from_civil(year, month, day) * 86_400_000
        + hour * 3_600_000
        + min * 60_000
        + sec * 1_000
        + ms)
}

/// Howard Hinnant 的 days_from_civil，避免引入日期库。
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/* ── 识别与解析 ─────────────────────────────────────────────────── */

pub fn detect(name: &str, content: &str) -> Format {
    let basename=name.rsplit('/').next().unwrap_or(name).to_ascii_lowercase();
    if basename.starts_with("fs.")||basename.contains("filesystem"){return Format::Filesystem}
    if basename.contains("runtime"){return Format::Runtime}
    let n = name.to_ascii_lowercase();
    let head: String = content.chars().take(4096).collect();
    let head_l = head.to_ascii_lowercase();

    if n.contains("alert") || n.contains("alarm") || head_l.trim_start().starts_with("{\"labels\"") {
        return Format::Alert;
    }
    if n.contains("blackbox") || n.contains("snapshot") || n.contains("ring") {
        return Format::Blackbox;
    }
    if n.contains("audit") || n.contains("ops") || n.contains("deploy") {
        return Format::Ops;
    }
    if n.contains("fault") || n.contains("crash") || n.ends_with(".err") || head_l.contains("panic") || head_l.contains("backtrace") {
        return Format::Fault;
    }
    if n.contains("debug") || head_l.contains(" trace=") {
        return Format::Debug;
    }

    // 内容特征：多数行是 `key: value` → 黑匣子。
    // 注意别把 `2026-12-11T13:58:03Z ERROR ...` 认成 key:value——
    // 冒号前是时间戳、键以数字开头，都不是合法配置键。
    let sample: Vec<&str> = content.lines().filter(|l| !l.trim().is_empty()).take(12).collect();

    // JSON-lines 应用日志（每行一个 {"level":..,"msg":..}）。真实环境很常见，
    // 而它在黑匣子判定里会被冒号误伤，所以要排在 kv 之前。
    if !sample.is_empty() {
        let looks_json = sample
            .iter()
            .filter(|l| {
                let t = l.trim();
                if !t.starts_with('{') {
                    return false;
                }
                serde_json::from_str::<serde_json::Value>(t)
                    .map(|v| {
                        v.is_object()
                            && (v.get("level").is_some()
                                || v.get("severity").is_some()
                                || v.get("msg").is_some()
                                || v.get("message").is_some())
                    })
                    .unwrap_or(false)
            })
            .count();
        if looks_json * 2 >= sample.len() {
            return Format::Json;
        }
    }

    if sample.len() >= 2 {
        let kv = sample.iter().filter(|l| looks_like_kv(l)).count();
        if kv * 2 >= sample.len() {
            return Format::Blackbox;
        }
    }

    let with_level = sample.iter().filter(|l| has_level(l)).count();
    if with_level > 0 {
        return Format::Debug;
    }
    Format::Unknown
}

/// 格式 → 行级类型。prompt 的类型配额与选行加权都依赖它。
pub fn kind_of(format: Format) -> &'static str {
    match format {
        Format::Alert => "alert",
        Format::Json => "json",
        Format::Fault => "fault",
        Format::Ops => "ops",
        Format::Blackbox => "blackbox",
        Format::Debug => "debug",
        Format::Unknown=>"unknown",
        Format::Filesystem=>"filesystem",
        Format::Runtime=>"runtime",
    }
}

fn has_level(line: &str) -> bool {
    ["error", "warn", "info", "debug", "fatal", "trace"]
        .iter()
        .any(|lv| line.split_whitespace().any(|w| w.eq_ignore_ascii_case(lv)))
}

/// `key: value` 的宽松判定：键必须是标识符形状、不以数字开头，值非空。
fn looks_like_kv(line: &str) -> bool {
    let Some((k, v)) = line.split_once(':') else {
        return false;
    };
    let key = k.trim();
    if key.is_empty() || v.trim().is_empty() || key.len() > 40 {
        return false;
    }
    !key.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(true)
        && key
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '.' || c == '-')
}

fn level_of(line: &str) -> Option<String> {
    for w in line.split_whitespace() {
        for lv in ["error", "warn", "warn ", "info", "debug", "fatal", "trace"] {
            if w.eq_ignore_ascii_case(lv.trim()) {
                return Some(lv.trim().to_ascii_lowercase());
            }
        }
    }
    None
}

fn kv_regex() -> &'static Regex {
    static KV: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    KV.get_or_init(|| {
        Regex::new(r#"(?P<k>[A-Za-z_][A-Za-z0-9_.-]{1,40})(?P<sep>=|:\s|:\s*)(?P<v>[A-Za-z0-9_./:@-]{2,80})"#)
            .expect("kv regex")
    })
}

fn keys_of(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for cap in kv_regex().captures_iter(text) {
        let k = cap["k"].to_ascii_lowercase();
        let v = cap["v"].to_string();
        // 时间戳本身不该被当成关联键
        if k == "t" || k == "ts" || v.chars().all(|c| c.is_ascii_digit()) && v.len() > 10 {
            continue;
        }
        if !out.iter().any(|(ek, ev)| ek == &k && ev == &v) {
            out.push((k, v));
        }
        if out.len() >= 6 {
            break;
        }
    }
    out
}

pub fn parse(name: &str, content: &str) -> Parsed {
    let format = detect(name, content);
    let kind = kind_of(format).to_string();
    let mut lines: Vec<Line> = Vec::new();
    let mut unstructured = 0usize;
    let mut last_ts: Option<i64> = None;

    for (idx, raw) in content.lines().enumerate() {
        let n = idx as u32 + 1;
        if raw.trim().is_empty() {
            continue;
        }
        let mut ts = None;
        let mut level = None;
        let mut text = raw.trim().to_string();
        // JSON 分支自己抽扁平字段；其它格式用正则从文本里捞。
        let mut json_keys: Vec<(String, String)> = Vec::new();

        match format {
            Format::Alert => match serde_json::from_str::<serde_json::Value>(raw) {
                Ok(v) => {
                    ts = v
                        .get("startsAt")
                        .and_then(|x| x.as_str())
                        .and_then(parse_ts)
                        .or_else(|| v.get("startsAt").and_then(|x| x.as_str()).and_then(parse_ts));
                    level = v
                        .pointer("/labels/severity")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_ascii_lowercase());
                    let summary = v
                        .pointer("/annotations/summary")
                        .and_then(|x| x.as_str())
                        .unwrap_or("");
                    let alert = v
                        .pointer("/labels/alertname")
                        .and_then(|x| x.as_str())
                        .unwrap_or("");
                    if !summary.is_empty() || !alert.is_empty() {
                        text = format!("{alert} {summary}").trim().to_string();
                    }
                }
                Err(_) => unstructured += 1,
            },
            Format::Blackbox => {
                // `key: value`，没有时间戳
                if raw.split_once(':').is_none() {
                    unstructured += 1;
                }
            }
            Format::Json => match serde_json::from_str::<serde_json::Value>(raw) {
                Ok(v) => {
                    let pt = |x: Option<&serde_json::Value>| -> Option<i64> {
                        match x? {
                            serde_json::Value::String(s) => parse_ts(s),
                            serde_json::Value::Number(n) => n.as_i64().map(|n| {
                                // 秒 vs 毫秒：10 位是秒，13 位是毫秒
                                if n > 1_000_000_000_000 { n } else { n * 1000 }
                            }),
                            _ => None,
                        }
                    };
                    ts = pt(v.get("ts"))
                        .or_else(|| pt(v.get("time")))
                        .or_else(|| pt(v.get("timestamp")))
                        .or_else(|| pt(v.get("@timestamp")));
                    level = v
                        .get("level")
                        .or_else(|| v.get("severity"))
                        .or_else(|| v.get("lvl"))
                        .or_else(|| v.get("loglevel"))
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_ascii_lowercase());
                    if let Some(m) = v
                        .get("msg")
                        .or_else(|| v.get("message"))
                        .or_else(|| v.get("text"))
                        .or_else(|| v.get("event"))
                        .and_then(|x| x.as_str())
                    {
                        text = m.to_string();
                    }
                    // 扁平字段进关联键（trace/req/…）
                    if let Some(obj) = v.as_object() {
                        for (k, val) in obj {
                            if json_keys.len() >= 6 {
                                break;
                            }
                            match val {
                                serde_json::Value::String(s) if s.len() <= 80 => {
                                    json_keys.push((k.to_ascii_lowercase(), s.clone()));
                                }
                                serde_json::Value::Number(n) => {
                                    json_keys.push((k.to_ascii_lowercase(), n.to_string()));
                                }
                                _ => {}
                            }
                        }
                    }
                    if level.is_none() && ts.is_none() {
                        unstructured += 1;
                    }
                }
                Err(_) => unstructured += 1,
            },
            _ => {
                ts = parse_ts(&text[..text.len().min(32)]);
                if ts.is_none() {
                    // 行首可能是 `[2026-12-11 13:58:02]`
                    let inner = text.trim_start_matches('[');
                    ts = parse_ts(&inner[..inner.len().min(32)]);
                }
                level = level_of(&text);
                if ts.is_none() && level.is_none() {
                    unstructured += 1;
                }
            }
        }

        // 堆栈/续行：没有时间戳也没有级别 → 挂到上一行的同一时刻
        if ts.is_none() && format != Format::Blackbox {
            ts = last_ts;
        }
        if ts.is_some() {
            last_ts = ts;
        }

        lines.push(Line {
            src: name.to_string(),
            kind: kind.clone(),
            line: n,
            ts,
            level,
            keys: if json_keys.is_empty() {
                keys_of(&text)
            } else {
                json_keys
            },
            text,
        });
    }

    Parsed {
        name: name.to_string(),
        format,
        lines,
        unstructured,
    }
}

/* ── 合并 / 关联 / diff ─────────────────────────────────────────── */

/// 多源合并：有时间戳的按时间排，没时间戳的保持原顺序放在最前。
pub fn merge(parsed: &[Parsed], cap: usize) -> Vec<Line> {
    let mut out: Vec<Line> = parsed.iter().flat_map(|p| p.lines.iter().cloned()).collect();
    out.sort_by(|a, b| match (a.ts, b.ts) {
        (Some(x), Some(y)) => x.cmp(&y).then(a.src.cmp(&b.src)).then(a.line.cmp(&b.line)),
        (Some(_), None) => std::cmp::Ordering::Greater,
        (None, Some(_)) => std::cmp::Ordering::Less,
        (None, None) => std::cmp::Ordering::Equal,
    });
    out.truncate(cap);
    out
}

/// 关联键：同一个值在多行/多文件里重复出现，很可能是同一次请求或连接。
pub fn correlation(parsed: &[Parsed], min_hits: usize) -> Vec<(String, usize)> {
    let mut counts: HashMap<String, (usize, std::collections::BTreeSet<String>)> = HashMap::new();
    for p in parsed {
        for l in &p.lines {
            for (k, v) in &l.keys {
                let id = format!("{k}={v}");
                let e = counts.entry(id).or_insert((0, Default::default()));
                e.0 += 1;
                e.1.insert(l.src.clone());
            }
        }
    }
    let mut out: Vec<(String, usize)> = counts
        .into_iter()
        .filter(|(_, (n, _))| *n >= min_hits)
        .map(|(k, (n, _))| (k, n))
        .collect();
    out.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    out.truncate(8);
    out
}

fn blackbox_map(p: &Parsed) -> BTreeMap<String, String> {
    let mut m = BTreeMap::new();
    for l in &p.lines {
        if let Some((k, v)) = l.text.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            if !key.is_empty() && key.len() <= 60 {
                m.insert(key, v.trim().to_string());
            }
        }
    }
    m
}

/// 两份黑匣子快照的差异（只列变化与新增，删掉的也列）。
pub fn blackbox_diff(a: &Parsed, b: &Parsed) -> Vec<(String, String, String)> {
    let (ma, mb) = (blackbox_map(a), blackbox_map(b));
    let mut out = Vec::new();
    for (k, v) in &mb {
        match ma.get(k) {
            Some(old) if old != v => out.push((k.clone(), old.clone(), v.clone())),
            None => out.push((k.clone(), "∅".into(), v.clone())),
            _ => {}
        }
    }
    for (k, v) in &ma {
        if !mb.contains_key(k) {
            out.push((k.clone(), v.clone(), "∅".into()));
        }
    }
    out.truncate(20);
    out
}

/// 一揽子：一次工单里的所有附件 → 结构化视图。
pub fn build(files: &[(String, String)], cap: usize) -> LogPack {
    let parsed: Vec<Parsed> = files.iter().map(|(n, c)| parse(n, c)).collect();
    let formats: Vec<(String, Format)> = parsed.iter().map(|p| (p.name.clone(), p.format)).collect();
    let timeline = merge(&parsed, cap);
    let correlation = correlation(&parsed, 2);
    let unstructured = parsed.iter().map(|p| p.unstructured).sum();

    let blackboxes: Vec<&Parsed> = parsed.iter().filter(|p| p.format == Format::Blackbox).collect();
    let blackbox_diff = if blackboxes.len() >= 2 {
        blackbox_diff(blackboxes[0], blackboxes[1])
    } else {
        Vec::new()
    };

    // 按类型分组：每类最多 40 行，供 prompt 做配额（不能只靠合并时间线的 30 条）
    let mut by_kind: std::collections::BTreeMap<String, Vec<Line>> = std::collections::BTreeMap::new();
    for p in &parsed {
        for l in &p.lines {
            let bucket = by_kind.entry(l.kind.clone()).or_default();
            if bucket.len() < 40 {
                bucket.push(l.clone());
            }
        }
    }

    LogPack {
        formats,
        by_kind,
        timeline,
        correlation,
        blackbox_diff,
        unstructured,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_timestamps_in_both_formats() {
        let a = parse_ts("2026-12-11T13:58:02.114Z").unwrap();
        let b = parse_ts("2026-12-11 13:58:02").unwrap();
        assert!(a > b, "带毫秒的应当更大");
        assert_eq!(a - b, 114);
        assert!(parse_ts("not a time").is_none());
    }

    #[test]
    fn detects_all_five_formats() {
        assert_eq!(detect("alerts.json", "{}"), Format::Alert);
        assert_eq!(detect("crash.log", "thread 'main' panicked"), Format::Fault);
        assert_eq!(detect("audit.log", "x"), Format::Ops);
        assert_eq!(detect("blackbox.env", "x"), Format::Blackbox);
        assert_eq!(
            detect("app.log", "2026-12-11T13:58:02Z ERROR boom"),
            Format::Debug
        );
        assert_eq!(detect("mystery.dat", "hello"), Format::Unknown);
    }

    #[test]
    fn json_lines_are_detected_and_parsed() {
        let content = "{\"ts\":\"2026-12-11T13:58:02Z\",\"level\":\"error\",\"msg\":\"boom\",\"trace\":\"abc123\"}\n{\"ts\":\"2026-12-11T13:58:03Z\",\"level\":\"info\",\"msg\":\"ok\"}\n";
        let p = parse("app.jsonl", content);
        assert_eq!(p.format, Format::Json);
        assert_eq!(p.lines.len(), 2);
        assert!(p.lines[0].ts.is_some(), "ts 必须被解析");
        assert_eq!(p.lines[0].level.as_deref(), Some("error"));
        assert!(p.lines[0].text.contains("boom"));
        assert!(
            p.lines[0].keys.iter().any(|(k, _)| k == "trace"),
            "扁平字段要进关联键: {:?}",
            p.lines[0].keys
        );
    }

    #[test]
    fn json_log_with_a_bad_line_counts_it_as_unstructured() {
        let content = "{\"level\":\"error\",\"msg\":\"boom\"}\nnot json\n";
        let p = parse("app.jsonl", content);
        assert_eq!(p.format, Format::Json);
        assert_eq!(p.unstructured, 1);
        assert_eq!(p.lines.len(), 2, "坏行保留原文");
    }

    #[test]
    fn lines_carry_their_kind_and_are_grouped_by_it() {
        let alert = r#"{"labels":{"alertname":"ConnPoolDown","severity":"critical"},"annotations":{"summary":"pool exhausted"},"startsAt":"2026-12-11T13:58:02Z"}"#;
        let fault = "2026-12-11T13:58:03Z ERROR remaining connection slots\n    at foo::bar\n";
        let ops = "2026-12-11T13:57:00Z deploy order-api v2 rolled out\n";
        let lp = build(
            &[
                ("alerts.json".to_string(), alert.to_string()),
                ("fault.log".to_string(), fault.to_string()),
                ("audit.log".to_string(), ops.to_string()),
            ],
            30,
        );
        assert_eq!(lp.by_kind.get("alert").map(|v| v.len()), Some(1));
        assert!(lp.by_kind.get("fault").map(|v| v.len()).unwrap_or(0) >= 2);
        assert!(lp.by_kind.get("ops").map(|v| v.len()).unwrap_or(0) >= 1);
        assert!(lp.timeline.iter().any(|l| l.kind == "alert"));
        assert!(lp.by_kind["alert"][0].text.contains("ConnPoolDown"));
    }

    #[test]
    fn alert_json_becomes_a_time_anchored_line() {
        let content = r#"{"labels":{"alertname":"ConnPoolDown","severity":"critical"},"annotations":{"summary":"pool exhausted"},"startsAt":"2026-12-11T13:58:00Z"}"#;
        let p = parse("alerts.json", content);
        assert_eq!(p.format, Format::Alert);
        assert_eq!(p.lines.len(), 1);
        assert!(p.lines[0].ts.is_some());
        assert_eq!(p.lines[0].level.as_deref(), Some("critical"));
        assert!(p.lines[0].text.contains("pool exhausted"));
    }

    #[test]
    fn stack_lines_inherit_the_previous_timestamp() {
        let content = "2026-12-11T13:58:02Z ERROR boom\n\tat a.b.C(C.java:1)\n\tat a.b.D(D.java:2)\n";
        let p = parse("crash.log", content);
        assert_eq!(p.format, Format::Fault);
        let ts0 = p.lines[0].ts.expect("first line has ts");
        assert_eq!(p.lines[1].ts, Some(ts0), "堆栈行必须挂在上一行");
    }

    #[test]
    fn merge_orders_by_time_across_files() {
        let a = parse("a.log", "2026-12-11T13:58:03Z ERROR later\n");
        let b = parse("b.log", "2026-12-11T13:58:01Z ERROR earlier\n");
        let m = merge(&[a, b], 10);
        assert!(m[0].text.contains("earlier"), "{:?}", m.iter().map(|l| &l.text).collect::<Vec<_>>());
        assert!(m[1].text.contains("later"));
    }

    #[test]
    fn correlation_finds_repeated_values() {
        let content = "2026-12-11T13:58:01Z ERROR req=abc123 timeout\n2026-12-11T13:58:02Z ERROR req=abc123 retry\n";
        let p = parse("app.log", content);
        let c = correlation(&[p], 2);
        assert!(c.iter().any(|(k, n)| k == "req=abc123" && *n == 2), "{c:?}");
    }

    #[test]
    fn blackbox_diff_reports_changes() {
        let a = parse("bb-before.env", "pool.active: 182\npool.idle: 12\npool.waiting: 36\n");
        let b = parse("bb-after.env", "pool.active: 200\npool.idle: 0\npool.waiting: 210\n");
        let d = blackbox_diff(&a, &b);
        let get = |k: &str| d.iter().find(|(kk, _, _)| kk == k).map(|(_, o, n)| (o.clone(), n.clone()));
        assert_eq!(get("pool.active"), Some(("182".into(), "200".into())));
        assert_eq!(d.len(), 3);
    }

    #[test]
    fn unstructured_lines_are_counted_not_dropped() {
        let p = parse("mystery.dat", "hello\nworld\n");
        assert_eq!(p.format, Format::Unknown);
        assert_eq!(p.unstructured, 2);
        assert_eq!(p.lines.len(), 2, "解析不出结构也要保留原文");
    }
}
