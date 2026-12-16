# AgentDesk

> 2026-12-16 诊断进化版新增[异地 Agent 复盘与发布操作单](docs/evolution-handoff.md)。请从 [快速开始](START-HERE.md) 和 [验收记录](docs/acceptance.md) 进入。下文保留原版背景与设计目标，功能边界按交付指南核对。


> 聊天消息 → 规则命中 → **SKILL 诊断** → 真 ACP 兜底 → 结果回归档。
> **Rust 引擎 + Tauri 2 桌面壳 + React 19**，审批策略 `never-ask`。

![skill 诊断](screenshots/10-skill-diagnosis.png)

---

## 这一版是什么

上一版是 Node mock。这一版按你选的 **「Rust 引擎 + Node ACP 桥」** 重写：

| 层 | 实现 | 状态 |
|---|---|---|
| 桌面壳 | Tauri 2（窗口/托盘/通知/自启钩子） | ✅ 编译通过，⚠️ 窗口在本沙箱起不来（见下） |
| 引擎 | **Rust**：axum + SSE + SQLite + 策略引擎 + 触发规则 + CHAT 模拟 + SKILL | ✅ 实测跑通 |
| ACP 客户端 | Rust JSON-RPC over stdio | ✅ 协议验证；⚠️ 本环境 spawn 有 quirk（见下） |
| ACP 桥 | `scripts/acp-bridge.mjs`（Node，默认路径） | ✅ 独立实测通过 |
| 前端 | React 19 + Vite（6 页 + 新事件卡片） | ✅ 类型检查/构建/渲染全通过 |

代码量：Rust 引擎 **3,192 行**（10 个模块），前端 50+ 文件。

---

## 快速开始

```bash
npm install

# 引擎（Rust，headless）—— 浏览器开发用
cd src-tauri && cargo run -- --headless

# 前端
npm run dev            # http://127.0.0.1:5183

# 桌面端
npm run desktop        # tauri dev
```

**国内网络必读**：`~/.cargo/config.toml` 需要配镜像，否则 crates.io 拉不动：

```toml
[source.crates-io]
replace-with = "rsproxy-sparse"

[source.rsproxy-sparse]
registry = "sparse+https://rsproxy.cn/index/"
```

---

## 端到端链路（实测）

```
① 聊天模拟投递              ② 规则命中            ③ 解析附件
   POST /api/chat/demo  ──▶  tr-mention      ──▶  logs/order-api.log
   (消息 + 日志文件)                               15 行 / 8 ERROR / 5 WARN
                                                     ↓
⑥ 结果卡片                 ⑤ SKILL 分析          ④ Agent 判断
   CRITICAL 根因         ◀── db-connection-pool ◀── "识别到求助语义 + ERROR 聚集，
   4 条 P0/P1/P2 建议       4 项命中（含样本行）      判定需要诊断"
```

实测输出（`JOB-2401`，20 秒）：

| 发现 | 级别 | 命中 | 证据 |
|---|---|---|---|
| 连接槽位耗尽 | critical | ×3 | `FATAL: remaining connection slots are reserved` |
| 长事务占用连接 | critical | ×2 | `idle in transaction for 118s` |
| 连接池饱和度告警 | high | ×3 | `saturation 91% → 100%` |
| 获取连接超时 | high | ×2 | `request timed out after 30000ms` |

---

## SKILL：诊断知识是文件，不是代码

```
skills/db-connection-pool/SKILL.md
skills/gateway-5xx/SKILL.md
```

```markdown
---
name: 数据库连接池耗尽诊断
matches: 连接池, 502, idle in transaction
---
## steps
- slot-exhausted | 连接槽位耗尽 | critical | PG 连接槽位已打满 | remaining connection slots are reserved
- idle-in-transaction | 长事务占用连接 | critical | 长事务持续 {1}s | idle in transaction for (\d+)s
```

- **确定性**：纯正则，同输入同输出。这是 never-ask 敢自动裁决的前提。
- **热加载**：`POST /api/skills/reload`，不用重编译。
- **加领域 = 加目录**。

---

## 扩展点（已预埋）

| 扩展点 | 用法 |
|---|---|
| 换 Agent | `AGENTDESK_ACP_CMD` 或 `POST /api/config {"agentCommand":"..."}` |
| ACP 桥 | `node scripts/acp-bridge.mjs --agent "<任意 CLI agent>"` |
| MCP 工具 | `POST /api/config {"mcpServers":[...]}` → 原样进 `session/new` |
| Skill 热加载 | `POST /api/skills/reload` |
| 规则热更新 | `PATCH /api/rules/:id` · `POST /api/policy/rules/:id/toggle` |
| 审计导出 | `GET /api/audit/export` → JSONL |
| 配置持久化 | `GET/POST /api/config`（存 SQLite `kv` 表） |

详见 [`docs/extension-points.md`](docs/extension-points.md)。

---

## 桌面端已跑通 ✅

![桌面窗口](screenshots/20-desktop-window.png)

上图是**真实 Tauri 窗口的 WebView2 截图**（1280×820 CSS，DPR 2，由 CDP 直接抓取，非浏览器渲染）。

### 运行方式

```bash
cd C:\Users\70700\Documents\deepseek-harness\default-workspace\desk
npm run desktop
```

> ⚠️ 必须在 **项目目录** 下执行。直接在 `C:\Users\70700` 跑会报
> `ENOENT: Could not read package.json` —— 那里没有 package.json。

### 踩过的坑（都已修）

| 现象 | 根因 | 修法 |
|---|---|---|
| `Failed to setup app: 拒绝访问 (os error 5)` | WebView2 **配置数据目录**不可写 | 显式 `.data_directory()`，默认 `%LOCALAPPDATA%\AgentDesk`，失败回退 exe 同级 |
| 窗口白屏 | 启动时 5183 还没起来 | 先起 UI，再起窗口（`tauri dev` 会自动等 `devUrl`） |
| 内容被放大 / 右侧裁切 | 用 DPI-unaware 方式截图造成的假象 | 实际渲染正确；用 CDP 截图即可证实 |
| 关闭窗口后引擎退出 | 默认 close 即 destroy | `CloseRequested` → `prevent_close` + `hide()`，收进托盘 |
| 托盘创建失败拖垮整个 app | setup 里 `?` 直接冒泡 | 托盘失败只打日志，不影响启动 |

### 验证用的两个脚本

```bash
# 从运行中的 WebView2 里读真实指标
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222" npm run desktop
node scripts/cdp.mjs eval "({dpr:devicePixelRatio, w:innerWidth, h:innerHeight})"
node scripts/cdp.mjs shot out.png
```

---

## 一个环境 quirk（不影响 skill 诊断）

Rust 直接 spawn `opencode` 时，它会在 logger 初始化阶段失败：

```
[acp] Unknown: FileSystem.open (…\opencode\log\opencode.log)
```

对照实验：Node 直接 spawn ✅ / Rust 经 Node 桥 ❌ / 同一桥在 pwsh 里手跑 ✅。
协议本身没问题（`scripts/probe-prompt.mjs` 实测 8 秒出根因）。
所以默认走 Node 桥（也符合选型），`AGENTDESK_ACP_CMD` 留作覆盖入口。

---

## 验证状态

| 项 | 结果 |
|---|---|
| `cargo build`（Tauri + axum + rusqlite，400 crates） | ✅ 通过 |
| **Tauri 窗口实际显示** | ✅ **通过（见上图，托盘+通知均已加载）** |
| Rust 引擎 headless 启动 + 全部 18 个 API | ✅ 通过 |
| SQLite 落盘（jobs/events/decisions/rules/kv） | ✅ 通过 |
| SKILL 选择 + 正则分析 + 发现排序 | ✅ 通过（4 项命中） |
| 聊天模拟（消息 + 日志文件）→ 任务 | ✅ 通过 |
| 前端 typecheck / build / 渲染 | ✅ 通过 |
| 真 ACP 协议（Node 侧） | ✅ 通过（8s 出根因） |
| 真 ACP 经 Rust 引擎 spawn | ⚠️ 环境 quirk，已默认走 Node 桥 |

---

## 文档

入口：[`docs/README.md`](docs/README.md)（按「你想干什么」选路径）

| 文档 | 内容 |
|---|---|
| [architecture.md](docs/architecture.md) | 分层、依赖方向、状态机、一次诊断的完整时序、不变量、存储模型 |
| [api.md](docs/api.md) | 28 个端点、错误信封、SSE 事件契约、数据模型、curl 速查 |
| [frontend.md](docs/frontend.md) | **脚手架是怎么搭的**、**每个界面元素的出处**、数据层、样式分层 |
| [build.md](docs/build.md) | 环境要求、crates 镜像、构建步骤、依赖理由、故障排查 |
| [packaging.md](docs/packaging.md) | NSIS 打包、安装布局、schema 迁移与回滚 |
| [testing.md](docs/testing.md) | 69 个用例、抓出的 5 个真 bug |
| [versions.md](docs/versions.md) | 版本锁定策略、固定版本表、有意升级流程 |
| [logging.md](docs/logging.md) | 日志落点、字段、快速查看、排查路径 |
| [daemon.md](docs/daemon.md) | 守护进程、自重启、重启回执 |
| [updates.md](docs/updates.md) | 更新检查与安装前置条件 |
| [extending.md](docs/extending.md) | 9 个扩展点的具体操作 |
| [framework-research.md](docs/framework-research.md) | 为什么不用现成模板 |

> `apps/engine/`（上一版 Node 原型）已移除，需要时从 commit `28a25ee` 取回。






