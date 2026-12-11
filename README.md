# AgentDesk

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

## 两个环境限制（不是代码问题，如实说明）

### 1. 桌面窗口在本沙箱起不来

```
thread 'main' panicked: Failed to setup app: 拒绝访问。 (os error 5)
  at tauri-2.13.0/src/app.rs:1534
```

发生在 **Tauri 创建窗口**阶段。已排除：通知插件（`AGENTDESK_NO_NOTIFY=1`）、托盘（已改成非致命降级）、WebView2 用户目录、`--no-sandbox`。
判定为沙箱阻断 WebView2 的进程/IPC 创建。**`cargo build` 是成功的**，同一二进制加 `--headless` 能正常跑引擎。

### 2. Rust 直拉 opencode 会挂在 logger 初始化

```
[acp] Unknown: FileSystem.open (…\opencode\log\opencode.log)
```

- Node 直接 spawn opencode：✅ 通（`scripts/probe-prompt.mjs` 实测 8s 出根因）
- Rust 经 Node 桥 spawn：❌ 同一错误
- 同一桥在 pwsh 里手动跑：✅ 通

所以差异在引擎进程派生链路，不在协议、不在桥。已把 Node 桥设为默认路径（符合选型），并把 `AGENTDESK_ACP_CMD` 留作覆盖入口。

---

## 验证状态

| 项 | 结果 |
|---|---|
| `cargo build`（Tauri + axum + rusqlite，400 crates） | ✅ 通过 |
| Rust 引擎 headless 启动 + 全部 18 个 API | ✅ 通过 |
| SQLite 落盘（jobs/events/decisions/rules/kv） | ✅ 通过 |
| SKILL 选择 + 正则分析 + 发现排序 | ✅ 通过（4 项命中） |
| 聊天模拟（消息 + 日志文件）→ 任务 | ✅ 通过 |
| 前端 typecheck / build / 渲染 | ✅ 通过 |
| 真 ACP 协议（Node 侧） | ✅ 通过（8s 出根因） |
| 真 ACP 经 Rust 引擎 | ❌ 环境 quirk |
| 桌面窗口显示 | ❌ 沙箱限制 |

---

## 文档

- [`docs/architecture.md`](docs/architecture.md) — 状态机、事件契约、ACP 落地
- [`docs/extension-points.md`](docs/extension-points.md) — 已预埋的扩展点 + 后续路线
- [`docs/framework-research.md`](docs/framework-research.md) — 现成框架调研

> `apps/engine/` 是上一版 Node 原型的存档，已被 `src-tauri/src/engine/` 取代，保留仅作对照。
