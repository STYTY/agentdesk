//! `--acp-probe`：把 ACP 的 spawn 方式做成可对照的实验。
//!
//! 背景：引擎 spawn 的 agent 进程 380ms 就 EOF（一行 stdout 都没有），
//! 而 node 用同样的参数/cwd/管道 spawn 同一个二进制却正常握手。
//! 这里把「差异」变成开关，逐个排除，而不是继续猜。
//!
//! 用法：
//!   AgentDesk.exe --acp-probe              # 与引擎完全相同的 spawn
//!   AgentDesk.exe --acp-probe --env-clear  # 只保留最小环境变量
//!   AgentDesk.exe --acp-probe --no-stderr  # stderr 不接管（继承）
//!   AgentDesk.exe --acp-probe --no-stdout  # stdout 不接管
//!   AgentDesk.exe --acp-probe --cmd "node .../acp-bridge.mjs"
//!
//! 成功判据：10 秒内读到一行包含 `"result"` 的 JSON。

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

const INIT: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":true,"writeTextFile":false},"terminal":false},"clientInfo":{"name":"agentdesk-probe","version":"0"}}}"#;

fn default_agent() -> (String, Vec<String>) {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    let candidates = [
        format!("{home}/Apps/npm-global/node_modules/opencode-ai/bin/opencode.exe"),
        format!("{home}/.local/bin/opencode"),
    ];
    for c in candidates {
        if std::path::Path::new(&c).is_file() {
            return (c, vec!["acp".to_string()]);
        }
    }
    ("opencode".to_string(), vec!["acp".to_string()])
}

pub fn run() {
    let argv: Vec<String> = std::env::args().collect();
    let flag = |f: &str| argv.iter().any(|a| a == f);
    let env_clear = flag("--env-clear");
    let no_stderr = flag("--no-stderr");
    let no_stdout = flag("--no-stdout");

    let (program, args) = match argv.iter().position(|a| a == "--cmd") {
        Some(i) => {
            let raw = argv.get(i + 1).cloned().unwrap_or_default();
            let mut parts = raw.split_whitespace();
            let p = parts.next().unwrap_or("").to_string();
            (p, parts.map(String::from).collect::<Vec<_>>())
        }
        None => default_agent(),
    };

    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".into());

    let variant = match (env_clear, no_stderr, no_stdout) {
        (true, _, _) => "env-clear",
        (_, true, _) => "no-stderr",
        (_, _, true) => "no-stdout",
        _ => "default",
    };
    println!("[acp-probe] variant={variant}");
    println!("[acp-probe] program={program}");
    println!("[acp-probe] args={args:?}");
    println!("[acp-probe] cwd={cwd}");

    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(if no_stdout {
            Stdio::inherit()
        } else {
            Stdio::piped()
        })
        .stderr(if no_stderr {
            Stdio::inherit()
        } else {
            Stdio::piped()
        });

    if env_clear {
        cmd.env_clear();
        for k in [
            "SYSTEMROOT",
            "SYSTEMDRIVE",
            "WINDIR",
            "PATH",
            "USERPROFILE",
            "TEMP",
            "TMP",
            "LOCALAPPDATA",
            "APPDATA",
            "HOME",
            "COMSPEC",
        ] {
            if let Ok(v) = std::env::var(k) {
                cmd.env(k, v);
            }
        }
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[acp-probe] spawn failed: {e}");
            std::process::exit(2);
        }
    };
    println!("[acp-probe] spawned pid={}", child.id());

    if let Some(err) = child.stderr.take() {
        std::thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                eprintln!("[acp-probe/stderr] {line}");
            }
        });
    }

    let (tx, rx) = mpsc::channel::<String>();
    if let Some(out) = child.stdout.take() {
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                let _ = tx.send(line);
            }
        });
    }

    // 与引擎一致：spawn 后立刻写 initialize
    if let Some(mut stdin) = child.stdin.take() {
        let frame = format!("{INIT}\n");
        match stdin.write_all(frame.as_bytes()) {
            Ok(()) => {
                let _ = stdin.flush();
                println!("[acp-probe] wrote initialize ({} bytes)", frame.len());
                // 保持 stdin 打开：与引擎一样，不关闭
                std::mem::forget(stdin);
            }
            Err(e) => println!("[acp-probe] write failed: {e}"),
        }
    }

    let mut lines = 0usize;
    let mut ok = false;
    loop {
        match rx.recv_timeout(Duration::from_secs(10)) {
            Ok(line) => {
                lines += 1;
                if lines <= 5 {
                    println!("[acp-probe/stdout#{lines}] {}", &line[..line.len().min(180)]);
                }
                if line.contains("\"result\"") {
                    ok = true;
                }
                if ok {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => break,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    let status = child.try_wait().ok().flatten();
    println!(
        "[acp-probe] 结论: lines={lines} initialized={ok} exited={}",
        match status {
            Some(s) => format!("{:?}", s.code()),
            None => "still-running".to_string(),
        }
    );
    let _ = child.kill();
    std::process::exit(if ok { 0 } else { 1 });
}
