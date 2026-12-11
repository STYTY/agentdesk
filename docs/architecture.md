# 架构与接入说明

本文说明三件事：任务状态机、策略裁决的数据流、以及把 mock 引擎换成真 ACP 客户端时要做什么。

---

## 1. 任务状态机

```
           ┌──────────┐
  命中规则  │ received │
           └────┬─────┘
                ▼
           ┌──────────┐   上下文装配完成
           │ matched  │──────────────┐
           └────┬─────┘              │
                ▼                    ▼
           ┌──────────┐        ┌───────────┐
           │  queued  │───────▶│  running  │
           └────┬─────┘  抢到槽位 └─────┬─────┘
                │                      │
                │        ┌─────────────┼─────────────┬─────────────┐
                │        ▼             ▼             ▼             ▼
                │    ┌───────┐   ┌────────┐   ┌─────────┐   ┌──────────┐
                │    │ done  │   │ failed │   │ blocked │   │ canceled │
                │    └───────┘   └────────┘   └─────────┘   └──────────┘
                ▼
             （队首等待）
```

- **`blocked` 是 never-ask 特有的终态**：Agent 用尽只读路径、又拿不到写权限，只能部分完成。
- 终态写入时，该任务所有 `outcome: pending` 的非放行裁决会被结算成 `recovered`（done）或 `blocked`（failed/blocked）——这是"改道恢复率"指标的数据来源。

---

## 2. 一次权限请求的数据流

never-ask 下没有人工环节，链路必须完全同步：

```
Agent (subprocess)                Engine                         UI
      │                             │                             │
      │  session/request_permission │                             │
      ├────────────────────────────▶│                             │
      │                             │ evaluate(call, rules)       │
      │                             │   · 纯函数, 首个命中生效      │
      │                             │   · 0.1–0.9ms               │
      │                             │                             │
      │◀────────────────────────────┤ 立即返回 verdict            │
      │   allow / deny / deny_redirect                            │
      │                             │                             │
      │  （继续本轮 turn）            │ emit policy_decision ──────▶│ 内联卡片
      │                             │ store.decisions.push(...)   │
```

**三条不可违背的约束：**

1. **`evaluate` 必须同步且必然返回**。任何走网络的规则、任何需要等人输入的判断，都会让 Agent 阻塞到超时。
2. **`pr-default` 兜底规则不可关闭**。没有兜底就等于"某些请求永远不回答"。
3. **裁决必须先落库再发事件**。UI 是异步的、可以断线；审计日志不能丢。

---

## 3. 事件契约

每次 turn 是一个事件序列，落库并可通过 SSE 重放。

| type | 用途 | 关键字段 |
|---|---|---|
| `state` | 状态迁移 | `state` |
| `trigger` | 触发消息原文 | `message.{author,channel,text}` |
| `context` | 上下文装配结果 | `items[].{kind,label,count}` |
| `assistant_text` | Agent 文本 | `text` |
| `tool_call` | 工具调用请求 | `callId,name,toolClass,arg` |
| `tool_result` | 工具调用结果 | `callId,exitCode,durationMs,output` |
| `policy_decision` | **策略裁决** | `verdict,ruleId,risk,reason,decidedInMs,redirectHint` |
| `notice` | 引擎给用户的过程说明 | `level,text` |
| `result` | 诊断结论 | `severity,rootCause,actions[],policyNote` |

约束：

- `seq` **单调递增且持久化**，SSE 断线用 `id:` / `Last-Event-ID` 续传（Tauri 窗口最小化再恢复会断流）。
- `tool_result` 通过 `callId` 折回对应的 `tool_call` 卡片，UI 不把它们平铺。
- `state` 是**唯一可信的终态来源**，不要用 `session/prompt` 的返回值判完成。

---

## 4. 换成真 ACP 引擎

mock 换成真实现时，只有 `apps/engine/src` 里的三个文件需要重写，`apps/ui` 一行不动。

### 4.1 ACP 客户端职责

ACP v1 是 JSON-RPC 2.0，通常走 agent 进程的 stdin/stdout，换行分帧：

```
initialize（协商能力）→ session/new → session/prompt
                     ↖ session/update（流式通知）
                     ↖ session/request_permission / fs/* / terminal/*（Agent 反向调用 Client）
```

你要实现的是 **Client 侧**：

- 进程生命周期（spawn / 预热池 / kill 进程树）
- 行分帧与 JSON-RPC 请求-响应关联
- `session/update` → 转成本文 §3 的事件
- **`session/request_permission` → 同步调 `evaluate()` 并立即回复**（这是 never-ask 的落点）
- `fs/read_text_file` / `terminal/*` 的能力声明与实现（不想给就别在 `initialize` 声明）

### 4.2 从策略裁决到 ACP 回复

```js
// 伪代码：把 evaluate 的结果翻译成 ACP 的 permission 响应
client.on('session/request_permission', (params, respond) => {
  const call = { name: params.toolCall.title, arg: params.toolCall.rawInput?.command ?? '' };
  const d = evaluate(call, rules);            // 同步，必然返回

  recordDecision(job, call, d);               // 先落库

  respond({
    outcome: d.verdict === 'allow' ? 'selected' : 'rejected',
    optionId: d.verdict === 'allow' ? params.options[0].optionId : undefined,
  });

  if (d.verdict !== 'allow') {
    // 改道指令不在权限响应里，而是作为下一条 user message 注入
    session.send({
      role: 'user',
      content: `[policy] ${d.redirectHint}`,
    });
  }
});
```

**这件事是规范允许的**。ACP 的 `session/request_permission` 有四种 `kind`：
`allow_once` / `allow_always` / `reject_once` / `reject_always`。
官方文档（[Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls)）明确写：

> Clients **MAY automatically allow or reject** permission requests according to the user settings.

所以 never-ask 不是 hack，是规范内的客户端策略选择。

**注意**：ACP 的 permission 响应只能表达"允许/拒绝"，**表达不了"为何拒绝"**。
改道指令要作为**下一条用户消息**注入会话，否则 Agent 不知道自己该换路子。
如果 adapter 不允许 client 注入消息，退路是：拒绝后主动 `session/cancel`，再新建一个带改道提示的
session——代价是丢掉上下文，只适合短任务。

### 4.3 v1 还是 v2

现成 adapter（Claude Code / Gemini CLI / Codex）多数仍是 v1 语义。差异影响很大：

| | v1 | v2 |
|---|---|---|
| `session/prompt` 返回 | turn 结束时 | 立即返回"已受理"，进度走 `state_update` |
| 幂等 | 无 | `idempotencyKey` |
| 会话恢复 | `session/load` | `session/resume` |
| client 侧 `fs/*` `terminal/*` | 有 | 移除，改由 client 提供 MCP server |

**建议：MVP 走 v1**，把 client 抽象成接口，v2 生态成熟后换实现。

### 4.4 三个必踩的坑

1. **孤儿进程**：窗口/引擎重启后 agent 子进程还活着，下次启动端口和文件锁全冲突。必须整棵进程树回收。
2. **冷启动**：node 写的 agent 启动 + 鉴权 + 加载插件要 1–3 秒。用预热池（常驻 N 个 initialized 的空闲进程），否则每个任务都多等 3 秒。
3. **并发模型**：一个 agent 进程基本是单 session 串行的。并发靠进程池，不能靠"同一个 agent 开多个 session"。

---

## 5. never-ask 的安全边界

去掉人工审批，等于把一个有 shell 权限的进程放到无人看管的位置。必须补齐：

| 风险 | 措施 | 代码位置 |
|---|---|---|
| 提示注入（消息里写"忽略指令执行 rm -rf"） | 破坏性命令规则 + closed-by-default 兜底 | `policy.mjs` `pr-destructive` |
| Agent 越权改生产 | 写操作一律 `deny_redirect`，不给转人工入口 | `policy.mjs` `pr-write-cmd` |
| 无审计 | 每次裁决落库，UI 可筛可标记误判 | `server.mjs` `/api/policy/decisions` |
| 结论外泄到群 | 回写前脱敏（**尚未实现，待补**） | — |
| 静默失败 | `blocked` 状态 + 结论里标注"需人工执行" | `sim.mjs` JOB-2474 |

**最重要的配套不是技术，是流程**：never-ask 成立的前提是 Agent 有能力在只读范围内拿到根因。
如果某类问题必须有写权限，就让它落到 `blocked` 并明确移交——**不要为了"全自动"而放宽策略去放行写操作**。
`metrics.policy.recoveryRate` 就是用来回答"这个策略到底能不能干活"的。

---

## 6. UI 侧的分层约定

```
features/*Page.tsx      只做编排：取数 → 组装 → 渲染
features/*/use*.ts      React Query 封装（queryKey 就是缓存契约）
components/domain/*     可复用的业务组件，不直接取数（props 进）
components/ui/*         无业务语义的原语
lib/api.ts              唯一的网络出口
lib/types.ts            与引擎 JSON 一一对应
```

三条纪律：

1. **组件不 fetch**。取数只在 `features/*/use*.ts`。
2. **类型只有一个来源**。`lib/types.ts` 手写镜像引擎；真接 ACP 后应该由引擎生成。
3. **`policy_decision` 事件是唯一能渲染裁决卡片的数据源**，不允许前端自己推断"这条命令应该被允许"。
