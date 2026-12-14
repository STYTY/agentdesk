//! 小文件直接解码。大文件顺序扫描，只保留有界的故障窗口和头尾样本。
use super::site::Profile;
use std::collections::{BTreeMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

/// 超过该阈值切换到流式取证。
pub const MAX_BYTES: u64 = 8 * 1024 * 1024;

/// 附件路径必须是 `workspace/logs/` 下的相对路径。
///
/// 之前 `workspace.join(&att.path)` 直接拼：`Path::join` 遇到绝对路径会**替换**整个
/// 路径，`..` 也能越出目录。聊天消息或 `/api/chat/send` 的 `attach` 字段一旦可控，
/// 就能让引擎读任意文件并把它写进诊断结论。这里做词法 + 规范化双重校验。
pub fn resolve_log_path(
    workspace: &Path,
    name_or_path: &str,
) -> Result<std::path::PathBuf, String> {
    let p = Path::new(name_or_path);
    if p.is_absolute()
        || p.components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        return Err("附件路径必须是 workspace/logs 下的相对路径".to_string());
    }

    let logs = workspace.join("logs");
    let full = if p.starts_with("logs") {
        workspace.join(p)
    } else {
        logs.join(p)
    };
    let canon = full
        .canonicalize()
        .map_err(|e| format!("附件不存在或不可访问: {e}"))?;
    // 规范化后再确认一次：防符号链接指向目录外
    let root = logs.canonicalize().unwrap_or(logs);
    if !canon.starts_with(&root) {
        return Err("附件不在 logs 目录内".to_string());
    }
    Ok(canon)
}

#[derive(Debug,Clone)]
pub struct Loaded {
    pub text: String,
    /// 需要让用户看到的事实（截断、编码兜底等）
    pub notes: Vec<String>,
    pub original: Vec<usize>,
    pub lines: usize,
    pub clipped: usize,
}

pub fn load(path: &Path) -> Result<Loaded, String> {
    load_with_cap(path, MAX_BYTES)
}
pub fn load_with_cap(path: &Path, cap: u64) -> Result<Loaded, String> {
    let profile = Profile::parse(include_str!("../../../profiles/default/profile.json"))?;
    diagnose(path, cap, &profile, "", &AtomicBool::new(false))
}

pub fn diagnose(
    path: &Path,
    cap: u64,
    p: &Profile,
    q: &str,
    cancel: &AtomicBool,
) -> Result<Loaded, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    if size == 0 {
        return Err("文件为空".into());
    }
    if size <= cap {
        let mut bytes = Vec::new();
        file.take(size)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        let text = decode(&bytes)?;
        if text.trim().is_empty() {
            return Err("解码后内容为空".into());
        }
        return Ok(Loaded {
            lines: text.lines().count(),
            text,
            notes: vec![],
            original: vec![],
            clipped: 0,
        });
    }
    let dev = regex::Regex::new(&p.device).map_err(|e| e.to_string())?;
    let req = regex::Regex::new(&p.request).map_err(|e| e.to_string())?;
    let anomaly = regex::Regex::new(&p.anomaly).map_err(|e| e.to_string())?;
    let field = |r: &regex::Regex, s: &str| {
        r.captures(s)
            .and_then(|c| c.get(1))
            .map(|v| v.as_str().to_owned())
    };
    let device = field(&dev, q);
    let request = field(&req, q);
    let budget = cap.min(2 * 1024 * 1024) as usize;
    // Priority buckets share a strict byte budget. Protect early matches and rotate recent ones.
    let mut windows: BTreeMap<(u8, usize), String> = BTreeMap::new();
    let mut bytes = 0;
    let mut prior = VecDeque::<(usize, String)>::new();
    let mut tail = VecDeque::<(usize, String)>::new();
    let mut following = 0usize;
    let mut rank = 0;
    let mut lines = 0;
    let mut clipped = 0;
    let mut first = [0; 6];
    let hints = super::site::query_hints(q);
    let mut keep = |n: usize, s: &str, priority: usize| {
        let early = first[priority] < 8;
        first[priority] += 1;
        let key = ((priority + if early { 6 } else { 0 }) as u8, n);
        if windows.contains_key(&key) {
            return;
        }
        windows.insert(key, s.to_owned());
        bytes += s.len() + 1;
        while bytes > budget * 3 / 4 || windows.len() > 2048 {
            let Some((_, old)) = windows.pop_first() else {
                break;
            };
            bytes -= old.len() + 1;
        }
    };
    let mut visit = |raw: &[u8], long: bool| -> Result<(), String> {
        lines += 1;
        if long {
            clipped += 1
        }
        let mut end = raw.len();
        if long {
            if let Err(e) = std::str::from_utf8(raw) {
                if e.error_len().is_none() {
                    end = e.valid_up_to()
                }
            }
        }
        let text = decode(&raw[..end]).or_else(|e| {
            if long && end > 0 {
                decode(&raw[..end - 1])
            } else {
                Err(e)
            }
        })?;
        let s = text.trim_end_matches('\r');
        let d = device.as_ref().and_then(|_| field(&dev, s));
        let r = request.as_ref().and_then(|_| field(&req, s));
        if (d.is_some() && d != device) || (r.is_some() && r != request) {
            prior.clear();
            following = 0;
            return Ok(());
        }
        let hinted = hints.iter().any(|word| s.contains(word));
        let hit = hinted || anomaly.is_match(s);
        let focus = r.is_some() || (request.is_none() && d.is_some());
        let mut cut = s.len().min((budget / 32).clamp(64, 8192));
        while !s.is_char_boundary(cut) {
            cut -= 1
        }
        if cut < s.len() && !long {
            clipped += 1
        }
        let sample = &s[..cut];
        if hit || focus {
            let level = if hinted {
                5
            } else {
                match (hit, focus) {
                    (true, true) => 4,
                    (true, false) => 3,
                    _ => 2,
                }
            };
            if hit {
                for (idx, t) in &prior {
                    keep(*idx, t, level - 1)
                }
                following = 3;
                rank = level - 1;
            }
            keep(lines, sample, level);
        } else if following > 0 {
            keep(lines, sample, rank)
        } else if lines <= 4 {
            keep(lines, sample, 0)
        }
        following = following.saturating_sub(1);
        prior.push_back((lines, sample.to_owned()));
        if prior.len() > 2 {
            prior.pop_front();
        }
        tail.push_back((lines, sample.to_owned()));
        if tail.len() > 6 {
            tail.pop_front();
        }
        Ok(())
    };
    // Decode UTF-16 across block boundaries. For UTF-8/GBK split on LF before decoding.
    let mut reader = file.take(size);
    let mut buf = vec![0; 128 * 1024];
    let mut line = Vec::new();
    let mut long = false;
    let mut utf16 = None;
    let mut start = true;
    let mut decoded = String::with_capacity(buf.len() * 2);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("已取消扫描".into());
        }
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        let mut block = &buf[..n];
        if start {
            start = false;
            for (bom, enc) in [
                ([255, 254], encoding_rs::UTF_16LE),
                ([254, 255], encoding_rs::UTF_16BE),
            ] {
                if block.starts_with(&bom) {
                    utf16 = Some(enc.new_decoder_without_bom_handling());
                    block = &block[2..];
                    break;
                }
            }
        }
        if let Some(decoder) = &mut utf16 {
            decoded.clear();
            let (_, used, bad) = decoder.decode_to_string(block, &mut decoded, n == 0);
            if bad || used != block.len() {
                return Err("UTF-16 解码失败".into());
            }
            block = decoded.as_bytes();
        }
        for part in block.split_inclusive(|b| *b == b'\n') {
            let data = part.strip_suffix(b"\n").unwrap_or(part);
            let take = data.len().min(65536 - line.len());
            line.extend_from_slice(&data[..take]);
            long |= take < data.len();
            if part.ends_with(b"\n") {
                visit(&line, long)?;
                line.clear();
                long = false;
            }
        }
        if n == 0 {
            break;
        }
    }
    if !line.is_empty() {
        visit(&line, long)?
    }
    if reader.limit() != 0 {
        return Err("扫描期间文件被截短，请重试".into());
    }
    let mut chosen: BTreeMap<usize, String> =
        windows.into_iter().map(|((_, i), s)| (i, s)).collect();
    chosen.extend(tail);
    if chosen.is_empty() {
        return Err("未找到符合设备或请求条件的日志".into());
    }
    let original = chosen.keys().copied().collect::<Vec<_>>();
    let text = chosen.into_values().collect::<Vec<_>>().join("\n");
    let notes = vec![format!(
        "大日志已扫描 {lines} 行，选取 {} 行，长行裁剪 {clipped} 行。引用使用原始行号。",
        original.len()
    )];
    Ok(Loaded {
        text,
        notes,
        original,
        lines,
        clipped,
    })
}

/// UTF-8 → UTF-16(BOM) → GBK。无法识别时返回错误而不是空串。
fn decode(bytes: &[u8]) -> Result<String, String> {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8(bytes[3..].to_vec())
            .map_err(|_| "UTF-8 BOM 但内容不是合法 UTF-8".to_string());
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (s, _, had_errors) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        if had_errors {
            return Err("按 UTF-16LE 解码失败".to_string());
        }
        return Ok(s.into_owned());
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (s, _, had_errors) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        if had_errors {
            return Err("按 UTF-16BE 解码失败".to_string());
        }
        return Ok(s.into_owned());
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return Ok(s.to_string());
    }

    // 中文企业日志里 GBK 很常见。注意 GBK 几乎不会"解码失败"，
    // 猜错时表现为大量替换字符，所以还要看替换比例。
    let (s, _, had_errors) = encoding_rs::GBK.decode(bytes);
    if had_errors {
        return Err("不是 UTF-8/UTF-16，也无法按 GBK 解码".to_string());
    }
    let total = s.chars().count();
    let replaced = s.chars().filter(|c| *c == '\u{FFFD}').count();
    if total == 0 || replaced * 20 > total {
        return Err("编码无法识别（按 GBK 解码后替换字符过多）".to_string());
    }
    Ok(s.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tmp(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("agentdesk-att-{}-{}", name, std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    #[test]
    fn utf8_passes_through() {
        let p = tmp("utf8.log");
        std::fs::write(&p, "2026-12-11T13:58:02Z ERROR boom\n").unwrap();
        let v = load(&p).unwrap();
        assert!(v.text.contains("ERROR boom"));
        assert!(v.notes.is_empty());
    }

    #[test]
    fn gbk_is_decoded_not_dropped() {
        let p = tmp("gbk.log");
        let (bytes, _, _) = encoding_rs::GBK.encode("订单库连接池打满\n");
        let mut f = std::fs::File::create(&p).unwrap();
        f.write_all(&bytes).unwrap();
        let v = load(&p).unwrap();
        assert!(v.text.contains("订单库连接池打满"), "got: {}", v.text);
    }

    #[test]
    fn utf16le_with_bom_is_decoded() {
        let p = tmp("u16.log");
        let mut bytes = vec![0xFF, 0xFE];
        for u in "订单库 ERROR".encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        std::fs::write(&p, bytes).unwrap();
        let v = load(&p).unwrap();
        assert!(v.text.contains("订单库 ERROR"), "got: {}", v.text);
    }

    #[test]
    fn unreadable_encoding_is_an_error_not_empty_text() {
        let p = tmp("junk.log");
        // 0xFF 在 UTF-8 与 GBK 里都不是合法字节：必须报错，而不是变成空串。
        std::fs::write(&p, vec![0xFFu8; 4096]).unwrap();
        let err = load(&p).expect_err("必须报错");
        assert!(err.contains("GBK") || err.contains("编码"), "got: {err}");
    }

    #[test]
    fn large_utf16_and_gbk_keep_original_positions() {
        for be in [false, true] {
            let path = tmp(if be { "be.log" } else { "le.log" });
            let mut data = Vec::new();
            let s = format!(
                "\u{feff}{}\r\n异常 配置读取失败\r\n末行",
                "界".repeat(65533)
            );
            for w in s.encode_utf16() {
                data.extend(if be { w.to_be_bytes() } else { w.to_le_bytes() })
            }
            std::fs::write(&path, data).unwrap();
            let v = load_with_cap(&path, 4096).unwrap();
            assert_eq!(v.original, [1, 2, 3]);
            assert_eq!(v.clipped, 1);
            assert!(v.text.contains("异常 配置读取失败\n末行"));
        }
        let path = tmp("large-gbk.log");
        let data = format!(
            "{}ERROR 读取失败\n{}",
            "正常\n".repeat(3000),
            "正常\n".repeat(3000)
        );
        std::fs::write(&path, encoding_rs::GBK.encode(&data).0).unwrap();
        let v = load_with_cap(&path, 4096).unwrap();
        assert!(v.original.contains(&3001));
        assert!(v.text.contains("读取失败"));
    }

    #[test]
    fn dense_log_prioritizes_requested_error_and_handles_cancel() {
        let path = tmp("dense.log");
        std::fs::write(
            &path,
            format!(
                "{}ERROR E4711\n{}",
                "WARN noisy\n".repeat(5000),
                "WARN noisy\n".repeat(5000)
            ),
        )
        .unwrap();
        let p = Profile::parse(include_str!("../../../profiles/default/profile.json")).unwrap();
        let v = diagnose(&path, 4096, &p, "E4711", &AtomicBool::new(false)).unwrap();
        assert!(v.original.contains(&5001));
        let mut files = vec![("debug.log".to_string(), v.text.clone())];
        let rows = super::super::site::scan(&p, &mut files, "E4711", &AtomicBool::new(false));
        assert!(rows.iter().any(|row| v.original[row.line - 1] == 5001));
        assert!(v.text.len() <= 4096);
        assert!(diagnose(&path, 4096, &p, "", &AtomicBool::new(true)).is_err());
    }

    #[test]
    fn oversized_file_keeps_the_tail_on_a_line_boundary() {
        let p = tmp("big.log");
        let mut f = std::fs::File::create(&p).unwrap();
        for i in 0..5000 {
            writeln!(f, "line {i:04} filler").unwrap();
        }
        drop(f);
        let v = load_with_cap(&p, 4096).unwrap();
        assert!(!v.notes.is_empty(), "截断必须写进 notes");
        assert!(v.text.len() <= 4096);
        assert!(
            v.text.starts_with("line "),
            "不能以半行开头: {:?}",
            &v.text[..20]
        );
        assert!(v.text.contains("line 4999"), "必须保留尾部（最新日志）");
    }

    #[test]
    fn attachment_paths_cannot_escape_the_logs_directory() {
        let ws = std::env::temp_dir().join(format!("agentdesk-path-{}", std::process::id()));
        std::fs::create_dir_all(ws.join("logs")).unwrap();
        std::fs::write(ws.join("logs/ok.log"), "x").unwrap();
        std::fs::write(ws.join("secret.txt"), "s").unwrap();

        assert!(resolve_log_path(&ws, "ok.log").is_ok());
        assert!(resolve_log_path(&ws, "logs/ok.log").is_ok());
        assert!(
            resolve_log_path(&ws, "../secret.txt").is_err(),
            ".. 必须被拒"
        );
        assert!(
            resolve_log_path(&ws, "C:/Windows/win.ini").is_err(),
            "绝对路径必须被拒"
        );
        assert!(
            resolve_log_path(&ws, "logs/../../secret.txt").is_err(),
            "嵌套 .. 必须被拒"
        );
    }
}
