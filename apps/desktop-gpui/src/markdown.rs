use std::{fs, io::Write, path::PathBuf, process::Command, time::SystemTime};

// The editor never receives a database path, attachment path or server-controlled filename.
pub fn draft(content: &str) -> std::io::Result<PathBuf> {
    let dir = std::env::temp_dir().join("agentdesk-drafts");
    fs::create_dir_all(&dir)?;
    let stamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let file = dir.join(format!("draft-{}-{stamp}.md", std::process::id()));
    let mut out = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)?;
    out.write_all(content.as_bytes())?;
    Ok(file)
}
pub fn open(content: &str) -> Result<(PathBuf, std::process::Child), String> {
    let exe = std::env::var_os("AGENTDESK_VELOTYPE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_exe()
                .unwrap_or_default()
                .with_file_name("velotype.exe")
        });
    if !exe.is_absolute() || !exe.is_file() {
        return Err("请用 AGENTDESK_VELOTYPE 指定 Velotype 可执行文件的完整路径".into());
    }
    let file = draft(content).map_err(|e| e.to_string())?;
    let child = Command::new(exe).arg(&file).spawn().map_err(|e| {
        let _ = fs::remove_file(&file);
        e.to_string()
    })?;
    Ok((file, child))
}
#[test]
fn distinct_copies() {
    let a = draft("# 测试").unwrap();
    let b = draft("B").unwrap();
    assert_ne!(a, b);
    assert_eq!(fs::read_to_string(&a).unwrap(), "# 测试");
    for p in [a, b] {
        fs::remove_file(p).unwrap()
    }
}
