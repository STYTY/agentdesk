# ACP 探针

对着**真实 agent** 验证协议行为，而不是对着规范猜。

```bash
# 全部探针都需要一个工作目录作为 agent 的 cwd
mkdir -p .tmp/probe && echo hello > .tmp/probe/a.txt && echo world > .tmp/probe/b.txt

node scripts/probes/handshake.mjs .tmp/probe
node scripts/probes/subagents.mjs .tmp/probe
node scripts/probes/tools.mjs   .tmp/probe
node scripts/probes/task.mjs    .tmp/probe
node scripts/probes/effort.mjs  .tmp/probe
```

> 这些探针会**真实调用模型**，每次几秒到几十秒，且消耗额度（当前用的是免费模型）。
> `effort.mjs` 跑 7 次调用、`task.mjs` 跑 1 次长调用。

---

## 各探针测什么

| 探针 | 测什么 | 输出 |
|---|---|---|
| `handshake.mjs` | initialize / session/new 的**原始帧** | 每一帧原文（`>>>` 发出、`<<<` 收到） |
| `subagents.mjs` | 能力声明、`session/fork`、**并发会话**、子 agent 诱导 | 能力 JSON、fork 结果、按 sessionId 的事件分布 |
| `tools.mjs` | 工具是否真的被调用、**权限请求次数** | tool_call 列表、权限计数、回答文本 |
| `task.mjs` | 强制触发 `task` 工具，观察**子会话是否可见** | 是否出现新 sessionId / `subagent_update` |
| `effort.mjs` | `effort` / `model` / `mode` 配置项与延迟对比 | 每次调用的耗时与 usage |

所有探针共用同一套约定：

- 自动应答 `session/request_permission`（优先 `allow_once`），否则 agent 会阻塞
- 未知的 client→ 请求回 `-32601`，避免 agent 卡死
- 结束前 `SIGKILL` 子进程

---

## 实测记录（2026-12）

环境：Windows 11 · opencode **1.19.4** · 模型 `opencode/deepseek-v4.1-flash-free`
原始数据与结论见 [`docs/acp-findings.md`](../../docs/acp-findings.md)。

| 结论 | 实测 |
|---|---|
| 客户端并发多会话 | ✅ 一条连接开 2 个会话，事件按 sessionId 交错 |
| `session/fork` | ✅ 可用（规范标 UNSTABLE，opencode 已实现） |
| 子 agent 可见性 | ❌ `task` 工具会跑子 agent，但**不暴露子会话**：无新 sessionId、无 `subagent_update` |
| 模型切换 | ❌ `session/set_config_option(model)` 报 `model not found` |
| `effort` 思考档位 | ⚠️ 可设置，但 **2×2 样本无显著延迟差异**（max 反而略快） |
| 写操作拦截 | ❌ `bash` / `read` / `task` 实际执行，**权限请求 0 次** |

**最重要的一条**：ACP 的 `session/request_permission` 是 **agent 主动上报**才有机会裁决。agent 不报，客户端就不知道。所以策略引擎不是拦截器，**真正的边界是沙箱 cwd**。

---

## 复跑注意

- agent 二进制解析顺序：`OPENCODE_BIN` → npm 全局 → `~/.local/bin` → `/usr/local/bin`
- 所有探针接受 `[cwd]` 参数；不传则用当前目录
- 免费模型对**简单问题**几乎不产出思考 token（37~60），所以测 `effort` 要用**需要推理的问题**，否则测不出差异
- `effort.mjs` 每个条件都新建会话，避免历史累积污染 token 计数
