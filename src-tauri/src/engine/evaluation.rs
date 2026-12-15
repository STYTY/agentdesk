//! Fixed local worker. Input is JSON over stdin; never accept a command or script from the client.
use super::Engine;
use serde_json::{json, Value};
use std::{
    io::Write,
    process::{Command, Stdio},
    sync::Mutex,
};
static STATE: Mutex<Option<Value>> = Mutex::new(None);

fn worker(root: &std::path::Path, body: Value) -> Result<Value, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bin = exe.parent().ok_or("程序路径无效")?;
    let mut script = bin.join("scripts/evaluation.py");
    if !script.exists() && (cfg!(debug_assertions) || bin.ends_with("release")) {
        script = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/evaluation.py");
    }
    if !script.is_file() {
        return Err("缺少 scripts/evaluation.py，请使用完整交付目录".into());
    }
    let mut cmd = Command::new("python");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .args(["-I", "-X", "utf8"])
        .arg(script)
        .arg("--worker")
        .arg(root)
        .arg(std::process::id().to_string())
        .arg(&exe)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("需要 Python 3.10+：{e}"))?;
    child
        .stdin
        .take()
        .ok_or("启动失败")?
        .write_all(body.to_string().as_bytes())
        .map_err(|e| e.to_string())?;
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_slice(&output.stdout).map_err(|_| {
        format!(
            "评测进程异常：{}",
            String::from_utf8_lossy(&output.stderr)
                .chars()
                .take(300)
                .collect::<String>()
        )
    })?;
    if let Some(msg) = v["error"].as_str() {
        return Err(msg.into());
    }
    Ok(v)
}

pub fn execute(e: &Engine, body: Value) -> Result<Value, String> {
    let root = e.workspace.clone();
    let dir = root.join("evaluation");
    let op = body["op"].as_str().unwrap_or("");
    match op {
        "status" => {
            let status = STATE.lock().unwrap().clone();
            let progress = std::fs::read(dir.join("progress.json"))
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
            Ok(json!({"state":status,"progress":progress}))
        }
        "cancel" => {
            if !STATE
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|s| s["busy"] == true)
            {
                return Err("没有运行中的评测".into());
            }
            std::fs::write(dir.join("cancel"), b"1").map_err(|e| e.to_string())?;
            Ok(json!({"ok":true}))
        }
        "start" | "freeze" => {
            let mut guard = STATE.lock().unwrap();
            if guard.as_ref().is_some_and(|s| s["busy"] == true) {
                return Err("已有评测正在执行".into());
            }
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            for name in ["cancel", "progress.json"] {
                let _ = std::fs::remove_file(dir.join(name));
            }
            *guard = Some(json!({"busy":true,"op":op}));
            std::thread::spawn(move || {
                let result = match worker(&root, body) {
                    Ok(v) => json!({"busy":false,"result":v}),
                    Err(message) => json!({"busy":false,"error":message}),
                };
                *STATE.lock().unwrap() = Some(result);
            });
            Ok(json!({"busy":true}))
        }
        "catalog" | "report" | "compare" | "review" => worker(&root, body),
        _ => Err("未知评测操作".into()),
    }
}
