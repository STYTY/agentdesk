# 架构

> 读这一篇能回答：系统由哪几层组成、一次诊断到底发生了什么、状态怎么流转、哪些是不变量。

---

## 1. 全局视图

一个 Rust 二进制，两个运行模式，三种前端承载方式。

```
┌──────────────── AgentDesk.exe（同一个 Rust 二进制）─────────────────┐
│                                                                    │
│  ┌── Tauri 壳（仅桌面模式）─────────────────────────────────────┐  │
│  │  窗口 / 托盘 / 系统通知 / 自定义标题栏                         │  │
│  └──────────────────────────────────────────────────────────────┘  │
│                                                                    │
│  ┌── 引擎（始终运行）──────────────────────────────────────────┐  │
│  │  axum HTTP + SSE                                         ▲   │  │
│  │  ├─ 任务编排（Engine::dispatch / run_job）                 │   │  │
│  │  ├─ 策略引擎（policy.rs，纯函数）                          │   │  │
│  │  ├─ 触发规则（rules.rs）                                   │   │  │
│  │  ├─ SKILL（skills.rs，正则分析）                           │   │  │
│  │  ├─ ACP 客户端（acp.rs，JSON-RPC/stdio）──────────────────┐│   │  │
│  │  ├─ 聊天源（source.rs）← 轮询 inbox                       ││   │  │
│  │  ├─ 回写（sink.rs）→ outbox / webhook                     ││   │  │
│  │  └─ SQLite（db.rs）                                       ││   │  │
│  └───────────────────────────────────────────────────────────┘│   │  │
│                                                                │   │  │
└────────────────────────────────────────────────────────────────┼───┘
                                                                 │
                        ┌────────────────────────────────────────┘
                        ▼
              opencode acp（或 Node ACP 桥 → 任意 CLI agent）
```

| 运行模式 | 命令 | 用途 |
|---|---|---|
| 桌面 | `npm run desktop` | Tauri 窗口 + 引擎 |
| 无头 | `agentdesk.exe --headless` | 只跑引擎，前端用浏览器开发 |
| 打包 | `npm run desktop:build` | 安装包（见 §8 已知缺口） |

**承载方式**：

```
桌面窗口 ──┐
           ├─→ 同一套 React 产物 ─→ /api（相对路径）
浏览器  ───┘
```

前端只用相对路径 `/api/*`。开发时 Vite 代理到 `127.0.0.1:8021`；桌面窗口直接连
`AGENTDESK_UI_URL`（默认 `http://127.0.0.1:5183`）。

---

## 2. 分层与依赖方向

依赖**单向**，上层不知道下层的实现细节：

```
http.rs        路由 + 参数解析 + 序列化       ← 唯一接触 HTTP 的地方
   │
mod.rs         Engine：任务生命周期、事件总线  ← 唯一持有可变状态的地方
   │
   ├── policy.rs   纯函数，无状态、无 IO
   ├── rules.rs    纯函数
   ├── skills.rs   读文件，纯计算
   ├── source.rs   ChatSource trait
   ├── sink.rs     ChatSink trait
   ├── acp.rs      子进程 + JSON-RPC
   └── db.rs       SQLite
```

规则：

- **`policy.rs` 不许有 IO**。它被 `session/request_permission` 同步调用，任何阻塞都会挂住 agent。
- **只有 `Engine` 持有可变状态**。其他模块要么是纯函数，要么通过 `&self` 读取。
- **`http.rs` 不写业务逻辑**。它只做「解析 → 调 Engine → 序列化」，错误统一走 `AppError`。

---

## 3. 任务状态机

```
             规则命中
  ┌─────────┐ ────────▶ ┌─────────┐ ──上下文装配──▶ ┌─────────┐
  │received │           │ matched │                 │ queued  │
  └─────────┘           └─────────┘                 └────┬────┘
                                                          │ 抢到槽位
                                                          ▼
                                                     ┌─────────┐
                                                ┌────│ running │────┐
                                                │    └─────────┘    │
                                                ▼         ▼         ▼
                                           ┌──────┐  ┌────────┐ ┌─────────┐
                                           │ done │  │ failed │ │ blocked │
                                           └──────┘  └────────┘ └─────────┘
                                                ▲                       ▲
                                                └── canceled ───────────┘
```

| 状态 | 含义 | 回写 |
|---|---|---|
| `queued` | 已建任务，等槽位 | — |
| `running` | 解析附件 / 跑 skill / ACP turn | — |
| `done` | 有结论 | ✅ 发结论 + @提问者 |
| `blocked` | 只读路径耗尽，需人工 | ✅ 发「需人工接手」 |
| `failed` | 引擎或 agent 出错 | ✅ 发失败通知 |
| `canceled` | 人工取消 | ✅ 发取消通知 |

**终态结算**：进入终态时，该任务所有 `outcome: pending` 的非放行裁决会被结算为
`recovered`（done）或 `blocked`。这是「改道恢复率」指标的数据来源。

---

## 4. 一次诊断的完整时序

```
ChatSource          Engine              policy.rs        ACP agent        Sink
    │                 │                    │                │              │
    │ 消息文件落 inbox │                    │                │              │
    ├────poll────────▶│                    │                │              │
    │                 │ claim_key((ch,id))  │                │              │
    │                 │  ├ 已存在 → 丢弃     │                │              │
    │                 │  └ 新消息 → 建任务   │                │              │
    │                 │ rules::match → 命中  │                │              │
    │                 │──emit(trigger)──────▶（SSE 推给 UI）   │              │
    │                 │ 解析附件 → FileFacts │                │              │
    │                 │──emit(file)                        │              │
    │                 │──emit(agent_thought)  ← 为什么判定要诊断            │
    │                 │ skills::pick + analyze              │              │
    │                 │──emit(skill + findings)              │              │
    │                 │                    │                │              │
    │                 │ spawn agent（cwd = sandbox/<jobId>）│              │
    │                 │────────────────────────────────────▶│              │
    │                 │◀── session/request_permission ──────│              │
    │                 │──evaluate(call,rules)▶│              │              │
    │                 │◀── {allow|deny|redirect} 0.3ms ─────│              │
    │                 │── 同步回复 + 落库 ────▶│              │              │
    │                 │────────────────────────────────────▶│              │
    │                 │◀── session/update（流式）────────────│              │
    │                 │──emit(assistant_text|tool_call)      │              │
    │                 │◀── stopReason ──────────────────────│              │
    │                 │                                    │              │
    │                 │──emit(result)                       │              │
    │                 │ 状态 → done                          │              │
    │                 │─────────────────────────────────────────────────▶│
    │                 │                                    │    outbox/webhook
```

**关键点**：请求权限是**反向调用**——agent 调用 client。所以 `policy::evaluate`
必须在同一次调用栈里同步返回，否则 agent 一直挂着直到超时。

---

## 5. 事件总线与 SSE

引擎内所有状态变化都产生事件，落库后广播：

```
Engine::emit(job_id, payload)
   ├─ seq = db.next_seq(job_id)        ← 单调递增，持久化
   ├─ db.append_event(...)             ← 先落库
   └─ bus.send(BusMsg{job_id, data})   ← 再广播
```

- `/api/jobs/{id}/events`：单任务流，按 `seq > from` 先补历史再无缝合流。
- `/api/stream`：全局流（`job_updated`、`chat_message`、`system_event`）。
- 断线重连靠 `seq` 去重（前端 `useJobStream` 按 seq 合并 REST 快照与 SSE）。

**三条约束**：

1. `seq` 单调递增且落库——这是可重放的唯一依据。
2. 终态只能由 `state` 事件表达，不能用 `session/prompt` 的返回值判断。
3. 先落库再广播——UI 会断线，审计不能丢。

事件类型见 [`api.md`](api.md#sse-事件契约)。

---

## 6. 存储模型

SQLite（WAL），文档式存储 + 少量索引列。选择理由：事件流是 append-only 且 schema 松散，
几千行规模下不需要正经范式化。

| 表 | 主键 | 用途 |
|---|---|---|
| `jobs` | `id` | 任务快照（JSON 全文） |
| `events` | `(job_id, seq)` | 每次 turn 的事件流，可重放 |
| `decisions` | `id` | 策略裁决审计（never-ask 的唯一凭据） |
| `rules` | `(kind, id)` | 触发规则 / 策略规则 |
| `chat_messages` | `id` | 入站消息原文 |
| `processed_keys` | `k` | 幂等键 `(channel, messageId)` |
| `system_events` | — | 引擎日志 |
| `kv` | `k` | 配置、游标、任务号自增 |

数据落在 `AGENTDESK_WORKSPACE`（默认 exe 同级 `workspace/`）：

```
workspace/
├─ agentdesk.db
├─ logs/                  ← 附件源
├─ chat/inbox/            ← 聊天源投递目录（处理后移到 processed/）
├─ chat/outbox/           ← 回写产物
└─ sandbox/<jobId>/logs/  ← agent 只能看到这里
```

---

## 7. never-ask 策略语义

`session/request_permission` 是阻塞式客户端回调。既然不问人，就必须**同步**给出确定性裁决。

| 裁决 | 含义 | agent 收到 |
|---|---|---|
| `allow` | 只读工具 / 白名单命令 | 执行 |
| `deny_redirect` | 写操作 / 外联 / 未分类 | 拒绝 + 改道指令（改用只读取证） |
| `deny` | 破坏性命令 | 拒绝，终止 |

**没有第四种**。任何「等一等」的语义都会把 agent 挂住。

`deny_redirect` 是原来「升级到人」的替身：升级回 **agent**，带一句「不要重试，改用只读方式」。

### 不变量

1. `evaluate()` **同步且必然返回**。
2. `pr-default` 兜底规则**不可关闭**（closed by default），否则某些请求永远不回答。
3. 裁决**先落库再发事件**。
4. 前端**不许自己推断**某条命令是否该被允许——`policy_decision` 是唯一数据源。

ACP 规范本身支持这一点：`request_permission` 有 `allow_once / allow_always / reject_once /
reject_always` 四种 kind，文档明确写 *Clients MAY automatically allow or reject permission
requests according to the user settings*。

---

## 8. SKILL 机制

诊断知识是**文件**，不是代码：

```
skills/<id>/SKILL.md
├─ frontmatter: name / description / matches（命中词）
├─ ## steps: 每行一条 `id | 标题 | 级别 | 文案 | 正则`
└─ ## prompt: 给真 ACP agent 的补充指引
```

两个模式共用同一份 skill：

| 模式 | 谁做分析 | 特点 |
|---|---|---|
| `skill` | 引擎正则 | 确定性，永远可用，无网络 |
| `opencode` | skill 选型 + 真 agent 补充 | 有 LLM 推理，依赖 ACP |

**确定性是 never-ask 的前提**：同输入同输出，才敢自动裁决。

---

## 10. 对话、知识、命令、可见性

这四层是后加的，改变的是「一条消息 = 一个任务」这个最初的简化假设。

### 10.1 对话聚合（`conversation.rs` + `trigger.rs`）

真实故障从来不是一条消息：先说现象，再贴日志，再补一句「重启也没用」。

```
消息1 ─┐
消息2 ─┤ 同一个 (channel, author) 的缓冲
消息3 ─┘        │ 静默 debounce_ms（默认 4s）
                ▼
           trigger::evaluate()   ← 在「整段对话」上判定，不是单条
                ▼
             一个 job（messageCount = 3）
```

- 幂等仍然在**单条消息**上（`processed_keys`），聚合只影响「何时建任务」。
- 多消息的附件按 `path` 去重——同一份日志贴两次只解析一次。
- 触发判定在**合并后的文本**上做，所以「报错」在第 1 条、「超时」在第 3 条也能凑够权重。

`trigger.rs` 是 `TriggerSource` trait + 注册表。加一种触发逻辑 = 实现 trait + 加进
`registry()`，`ingest` 和 dry-run 都会自动用上。

### 10.2 知识路径（`knowledge.rs`）

没有附件 → 不是事故，是咨询。硬找日志特征只会得到空结论。

```
无附件 → run_knowledge()
   ├─ 分词（拉丁整词 + CJK 二元组）
   ├─ 扫 docsDir + 每个 repo（跳过 .git/node_modules/target…，单文件 ≤256KB）
   ├─ 按「命中词数」排序，同一文件最多 3 条
   └─ 输出 citations: [{source, path, line, snippet, score}]
```

**故意是词法检索而不是向量检索**：离线可用、毫秒级返回、可解释（「这几行命中了这几个词」）。
换向量索引时保持 `search(&Engine, question, limit) -> Vec<Citation>` 签名即可。

远端 repo 在首次检索时 `git clone --depth 1` 到 `workspace/repos/<name>`；
本地路径直接用。`/api/knowledge/health` 会暴露「配了但不存在」的目录。

### 10.3 操作员命令（`commands.rs`）

命令在 `ingest` 的最前面被拦截，**不进入对话缓冲、不建任务**：

```
/status /jobs /blocked /policy /skills /conversations /pause /resume /flush /help
```

- 支持 `/status` 和 `@AgentDesk /status` 两种写法。
- `adminUsers` 为空 = 单操作员模式（谁都可用）；非空则只允许名单内的人。
- 回复固定以 `private` 可见性写入 outbox。

> 踩坑记录：`/status` 最初在同一个 `format!` 里对 `Mutex` 取了两次锁，
> 第一个 guard 活到语句结束，第二次 lock 直接死锁。现在所有锁都先落到局部变量。

### 10.4 可见性（`access.rs`）

「谁能看到答案」和「答案里有什么」是两个问题，分开处理：

| 关注点 | 时机 | 规则 |
|---|---|---|
| `visibility` | 建任务时 | 受限频道 > 引擎默认 > `channel` |
| 脱敏 | 产出结论后、回写前 | 遮 Windows/Unix 绝对路径、`ghp_`/`sk-` 类令牌、邮箱 |

结论卡片带 `visibility` 与 `redacted`，outbox 的投递文本末尾会追加
「（该频道结论受限，仅发送给提问者）」。

---

## 11. 扩展点地图

| 想加什么 | 改哪里 | 文档 |
|---|---|---|
| 聊天源 | 实现 `ChatSource` | [extending.md](extending.md#加一个聊天源) |
| 回写通道 | 实现 `ChatSink` | [extending.md](extending.md#加一个结果回写通道) |
| 触发逻辑 | 实现 `TriggerSource` + 进 `registry()` | [extending.md](extending.md) |
| 操作员命令 | `commands.rs::execute` 加一个 match 分支 | [extending.md](extending.md) |
| 诊断 skill | 加目录 | [extending.md](extending.md#加一个诊断-skill) |
| 策略规则 | `policy.rs` 或 API 开关 | [extending.md](extending.md#加一个策略规则) |
| HTTP 接口 | `http.rs` 的 `router()` | [extending.md](extending.md#加一个-http-接口) |
| 前端页面 | `app/pages.tsx` 加一项 | [extending.md](extending.md#加一个页面) |
| 流式事件卡片 | `stream/registry.tsx` 注册 | [extending.md](extending.md#加一个流式事件卡片) |

---

## 12. 已知缺口

这些是真实的，不是待办清单式的客套：

| 缺口 | 影响 | 方向 |
|---|---|---|
| `ChatSource` 只有 `FolderSource` | 真实聊天工具还没接 | 写一个 `poll()`：跑 CLI → JSON → 写 inbox |
| `desktop:build` 的窗口 URL | 打包后仍指向 `127.0.0.1:5183` | 非 dev 时改用 `WebviewUrl::App("index.html")` |
| ACP 一 job 一线程 | 并发上限 = 线程数 | 换 tokio 任务 + 信号量 |
| Rust 直拉 opencode 失败 | 已默认走 Node 桥绕过 | 见 [build.md](build.md#已知环境问题) |
| ~~无自动化测试~~ | 已有 69 个用例（含端到端与并发），见 [testing.md](testing.md) | — |
| Webhook 依赖 `curl` | 目标机无 curl 时静默跳过 | 换 `ureq`（多约 30 个 crate） |


