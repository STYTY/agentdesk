# 构建与运行

---

## 1. 环境要求

| 组件 | 版本 | 检查命令 | 说明 |
|---|---|---|---|
| Node.js | ≥ 20（实测 24.22.1） | `node -v` | 前端构建 + ACP 桥 |
| Rust | ≥ 1.77（实测 1.97.1） | `rustc -V` | **host 必须是 `x86_64-pc-windows-msvc`** |
| MSVC Build Tools | VS 2022 生成工具 | `vswhere.exe` 存在即可 | 链接需要 `link.exe`（cargo 自动探测，无需在 PATH） |
| WebView2 Runtime | 任意新版本 | 注册表 `EdgeUpdate\Clients\{F3017226-…}` | Win10/11 通常预装 |
| Python + Pillow | 可选 | `python -c "import PIL"` | 仅重新生成图标时需要 |

> 只跑前端（`npm run dev` + 浏览器）**不需要** Rust 和 MSVC。

---

## 2. 必做：crates 镜像

**这是整条链路上最容易卡住的地方。** 直连 `index.crates.io` 在国内会表现为：

```
Updating crates.io index
warning: spurious network error: transfer too slow: failed to transfer more than 10 bytes in 30s
```

cargo 需要约 400 次成功的索引请求，任意一次超时就整体中止。

写入 `~/.cargo/config.toml`：

```toml
[source.crates-io]
replace-with = "rsproxy-sparse"

[source.rsproxy-sparse]
registry = "sparse+https://rsproxy.cn/index/"

[registries.rsproxy]
index = "sparse+https://rsproxy.cn/index/"

[net]
retry = 10
```

实测 `rsproxy.cn` 索引 155ms、crate 下载 757ms。备选：`mirrors.aliyun.com/crates.io-index`。

配置生效后 `cargo fetch` 会把 835 个 crate 拉进缓存，之后离线可编。

---

## 3. 从零构建

```bash
# 0. 进入项目目录（不是 home 目录！）
cd C:\Users\70700\Documents\deepseek-harness\default-workspace\desk

# 1. 前端依赖
npm install

# 2. 前端产物（桌面窗口和预览都要它）
npm run build            # → apps/ui/dist/

# 3. Rust 引擎 + 桌面壳
cd src-tauri
cargo build              # → target/debug/agentdesk.exe（首次约 3–8 分钟）
```

### 三种运行方式

```bash
# A. 无头引擎（浏览器开发用）
cd src-tauri && cargo run -- --headless     # 监听 127.0.0.1:8021

# B. 浏览器
npm run dev                                  # http://127.0.0.1:5183（代理 /api → 8021）

# C. 桌面窗口（会自动拉起 UI 和引擎）
npm run desktop
```

`npm run desktop` 的机制：`tauri dev` → `beforeDevCommand` 跑 `npm run dev:ui`（只起 Vite）
→ 等 `devUrl` 可达 → 启动窗口 → Rust `setup` 里起引擎线程。

### 打包

```bash
npm run desktop:build    # → src-tauri/target/release/bundle/{msi,nsis}
```

只构建便携程序可运行 `npm run desktop:build -- --no-bundle`。窗口支持内嵌资源，详见[已知缺口](#8-已知缺口)。

---

## 4. 直接依赖与理由

### Rust（8 个直接依赖）

| crate | 版本 | 为什么用它 |
|---|---|---|
| `tauri` | 2.13 | 桌面壳；启用 `tray-icon` + `image-png` |
| `tauri-plugin-notification` | 2.8 | 系统通知 |
| `axum` | 0.8 | HTTP + SSE，与 tokio 天然配合 |
| `tokio` | 1.54 | 运行时 |
| `tower-http` | 0.6 | 只用了 CORS 一层 |
| `rusqlite` | 0.32（`bundled`） | 内嵌 SQLite，不依赖系统库 |
| `serde` / `serde_json` | 1 | 一切 JSON |
| `regex` | 1.13 | SKILL 的匹配与分析 |
| `rand` | 0.8 | 会话 ID |

**没有依赖**：`reqwest`（用了 `curl` 子进程）、`chrono`（手写 `civil_from_days`）、
`thiserror`（手写 `AppError`）、`anyhow`。

### 前端（运行时 5 个）

`react` `react-dom` `react-router-dom` `@tanstack/react-query` `@tauri-apps/api`
（+ `@tauri-apps/plugin-notification`）。见 [frontend.md](frontend.md#技术栈实际版本)。

---

## 5. 构建产物

```
apps/ui/dist/                     index.html + assets/（约 370KB JS / 115KB gzip）
src-tauri/target/debug/agentdesk.exe      调试二进制（约 25MB）
src-tauri/target/debug/agentdesk-data/    WebView2 profile（运行时生成）
src-tauri/target/release/bundle/          安装包（打包时）
workspace/                                运行期数据（SQLite、日志、inbox/outbox）
```

`workspace/`、`target/`、`dist/`、`node_modules/` 都在 `.gitignore` 里。

---

## 6. 运行时配置

### 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `AGENTDESK_WORKSPACE` | 数据目录（SQLite / 日志 / inbox） | exe 同级 `workspace/` |
| `AGENTDESK_SKILLS_DIR` | SKILL 目录 | 依次找 `./skills`、`../skills`、`../../skills` |
| `AGENTDESK_ACP_CMD` | 覆盖 ACP 启动命令 | `node scripts/acp-bridge.mjs` |
| `AGENTDESK_BRIDGE` | 指定桥脚本路径 | 同目录 `scripts/acp-bridge.mjs` |
| `AGENTDESK_NODE_BIN` | 指定 node | PATH 里找 |
| `AGENTDESK_DATA_DIR` | WebView2 profile 目录 | `%LOCALAPPDATA%\AgentDesk` |
| `AGENTDESK_UI_URL` | 窗口加载的 URL | `http://127.0.0.1:5183` |
| `AGENTDESK_NO_NOTIFY` | 置任意值可禁用通知插件 | 未设置 |
| `AGENTDESK_DEBUG_WS` | 置任意值可打印数据目录的每一跳选择理由 | 未设置 |
| `OPENCODE_BIN` | 指定 opencode 路径 | 探测 PATH / npm global |

### 端口

| 端口 | 谁 |
|---|---|
| 8021 | 引擎 HTTP + SSE（`http.rs::PORT`，固定） |
| 5183 | Vite（dev / preview），strictPort |
| 9222 | WebView2 CDP（仅设了 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222` 时） |

---

## 7. 故障排查

按「症状 → 根因 → 修法」排列，都是实际踩过的。

| 症状 | 根因 | 修法 |
|---|---|---|
| `ENOENT: Could not read package.json` | 在 `C:\Users\70700` 跑的 | `cd` 到 `…\default-workspace\desk` |
| `Updating crates.io index` 卡死 / `transfer too slow` | crates.io 直连不通 | 配 rsproxy 镜像（§2） |
| `Blocking waiting for file lock on package cache` | 有残留 `cargo` 进程 | `taskkill /F /T /PID <pid>`，删 `~/.cargo/.package-cache*` |
| `failed to remove file …agentdesk.exe: 拒绝访问` | 旧实例还占着 exe | 先 kill 所有 `agentdesk` 进程再编 |
| `Failed to setup app: 拒绝访问 (os error 5)` | WebView2 默认 profile 目录不可写 | 已修：显式 `.data_directory()`，可用 `AGENTDESK_DATA_DIR` 覆盖 |
| 窗口白屏 | 打包版的窗口应加载内嵌 UI，白屏说明内嵌资源缺失 | 确认 `frontendDist` 指向 `apps/ui/dist` 并先 `npm run build`；开发时先起 5183 |
| 窗口内容被放大、右侧裁切 | 用 DPI-unaware 方式截图造成的假象（渲染其实正确） | 用 CDP 截图：`node scripts/cdp.mjs shot out.png` |
| 关窗后引擎还在跑 | 故意行为 | 托盘菜单里「退出 AgentDesk」才真的退 |
| `[acp] Unknown: FileSystem.open (…opencode.log)` | Rust 直拉 Bun 编译的 opencode 时的环境 quirk | 已默认走 Node 桥；`AGENTDESK_ACP_CMD` 可覆盖 |
| 端口 8021 被占 | 有旧引擎在跑 | `Get-NetTCPConnection -LocalPort 8021` 后 kill |

### 排查工具

```bash
# 引擎健康
curl localhost:8021/api/health

# 聊天源与游标
curl localhost:8021/api/chat/sources

# 当前生效的 ACP 命令与配置
curl localhost:8021/api/config | jq '{acpCommand, config}'

# ACP 协议握手探针（不经过引擎）
node scripts/probe-acp.mjs
node scripts/probe-prompt.mjs        # 完整 turn，约 8 秒出根因

# 从运行中的 WebView2 读真实指标 / 截图
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 npm run desktop
node scripts/cdp.mjs eval "({dpr:devicePixelRatio,w:innerWidth,h:innerHeight})"
node scripts/cdp.mjs shot window.png

# 重新生成应用图标
python scripts/gen-icons.py
```

---

## 8. 已知缺口

| 缺口 | 影响 | 修法 |
|---|---|---|
| ~~窗口 URL 写死 dev server~~ | 已修：`ui_target()` 依次尝试 `AGENTDESK_UI_URL` → 5183 → 内嵌 `index.html` | — |
| 引擎未作为 sidecar 打包 | 安装包需要用户自带 Node 才能跑 ACP 桥 | Node SEA 打成单 exe，塞进 `bundle.externalBin` |
| 通知插件在部分环境会拒绝初始化 | 已可 `AGENTDESK_NO_NOTIFY` 关掉 | 保持可选即可 |


