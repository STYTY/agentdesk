//! 附件读取：编码与大小。
//!
//! 之前是 `std::fs::read_to_string(path).unwrap_or_default()`：非 UTF-8 的日志
//! （中文企业环境里 GBK 很常见）会**静默读成空**，然后任务退化成"无日志咨询"，
//! 用户得到的是一份看起来正常、实际没看日志的结论。
//!
//! 这里做三件事：
//! 1. 编码：UTF-8 → UTF-16(BOM) → GBK 依次尝试；都失败就**报错**，不再装没事
//! 2. 大小：超过 8 MB 只读**尾部**（日志越新越有用），并丢掉半行
//! 3. 把降级/截断写成 note，交给调用方展示，而不是悄悄发生

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// 单个附件最多读入多少字节。再大就只取尾部。
pub const MAX_BYTES: u64 = 8 * 1024 * 1024;

/// 附件路径必须是 `workspace/logs/` 下的相对路径。
///
/// 之前 `workspace.join(&att.path)` 直接拼：`Path::join` 遇到绝对路径会**替换**整个
/// 路径，`..` 也能越出目录。聊天消息或 `/api/chat/send` 的 `attach` 字段一旦可控，
/// 就能让引擎读任意文件并把它写进诊断结论。这里做词法 + 规范化双重校验。
pub fn resolve_log_path(workspace: &Path, name_or_path: &str) -> Result<std::path::PathBuf, String> {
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

#[derive(Debug)]
pub struct Loaded {
    pub text: String,
    /// 需要让用户看到的事实（截断、编码兜底等）
    pub notes: Vec<String>,
}

pub fn load(path: &Path) -> Result<Loaded, String> {
    load_with_cap(path, MAX_BYTES)
}

pub fn load_with_cap(path: &Path, cap: u64) -> Result<Loaded, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读取文件失败: {e}"))?;
    if meta.len() == 0 {
        return Err("文件为空".to_string());
    }

    let mut notes: Vec<String> = Vec::new();
    let bytes = if meta.len() > cap {
        let mut f = std::fs::File::open(path).map_err(|e| format!("打开文件失败: {e}"))?;
        f.seek(SeekFrom::End(-(cap as i64)))
            .map_err(|e| format!("定位到文件尾失败: {e}"))?;
        let mut buf = Vec::with_capacity(cap as usize);
        f.read_to_end(&mut buf)
            .map_err(|e| format!("读取文件尾失败: {e}"))?;
        // 从中间截断时第一行通常是半行，丢掉它
        if let Some(pos) = buf.iter().position(|b| *b == b'\n') {
            buf.drain(..=pos);
        }
        notes.push(format!(
            "附件 {:.0} MB，超过上限，只分析最后 {:.0} MB",
            meta.len() as f64 / 1_048_576.0,
            cap as f64 / 1_048_576.0
        ));
        buf
    } else {
        std::fs::read(path).map_err(|e| format!("读取文件失败: {e}"))?
    };

    let text = decode(&bytes)?;
    if text.trim().is_empty() {
        return Err("解码后内容为空".to_string());
    }
    Ok(Loaded { text, notes })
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
        let dir = std::env::temp_dir().join(format!("agentdesk-att-{}-{}", name, std::process::id()));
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
        assert!(v.text.starts_with("line "), "不能以半行开头: {:?}", &v.text[..20]);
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
        assert!(resolve_log_path(&ws, "../secret.txt").is_err(), ".. 必须被拒");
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
