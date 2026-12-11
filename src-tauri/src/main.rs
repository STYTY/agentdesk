// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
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
