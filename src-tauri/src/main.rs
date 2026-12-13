// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `--watchdog` turns this binary into the supervisor for a child copy of
    // itself. `/restart` in chat only works under it, because something has to
    // start the new process.
    if std::env::args().any(|a| a == "--watchdog") {
        agentdesk_lib::watchdog::run();
        return;
    }

    // `--acp-probe` 是 ACP spawn 的可对照实验（诊断握手失败用）。
    if std::env::args().any(|a| a == "--acp-probe") {
        agentdesk_lib::engine::acp_probe::run();
        return;
    }

    // `--migrate-dry-run` prints the pending migration steps and changes nothing.
    if std::env::args().any(|a| a == "--migrate-dry-run") {
        agentdesk_lib::engine::run_migrate_dry_run();
        return;
    }

    // `--rollback-to <name>` restores a specific backup, not just the newest one.
    let argv: Vec<String> = std::env::args().collect();
    if let Some(i) = argv.iter().position(|a| a == "--rollback-to") {
        match argv.get(i + 1) {
            Some(name) if !name.starts_with('-') => {
                agentdesk_lib::engine::run_rollback_to(name);
                return;
            }
            _ => {
                eprintln!("[agentdesk] 用法: AgentDesk.exe --rollback-to <备份目录名>");
                eprintln!("[agentdesk] 备份目录名可从 AgentDesk.exe --rollback 的输出里看到");
                std::process::exit(1);
            }
        }
    }

    // `--rollback` restores the newest database backup and exits. This is the
    // escape hatch when a new build refuses to start on an incompatible schema.
    if std::env::args().any(|a| a == "--rollback") {
        agentdesk_lib::engine::run_rollback();
        return;
    }

    // `--headless` runs the engine + HTTP API without opening a window. That is
    // how browser development works: `cargo run -- --headless` then point Vite
    // at 127.0.0.1:8021.
    let headless = std::env::args().any(|a| a == "--headless");
    if headless {
        agentdesk_lib::engine::run_blocking();
        return;
    }
    agentdesk_lib::run();
}

