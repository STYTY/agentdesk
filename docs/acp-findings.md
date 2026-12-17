# ACP 并行能力实测

> **历史探测记录** · 当前接入请看[SKILL 操作单](integration/skill-acp-handoff.md)。早期结论见[原版汇总](archive/optimization.md)第 1 节。

> 实测日期：2026-12-12
> 环境：Windows 11 · opencode **1.19.4** · 默认模型 `opencode/deepseek-v4.1-flash-free`
> 脚本：[`scripts/probes/`](../scripts/probes/)（可复跑）
> 性质：**本地实测**，不是文档推断。本文所有数字都是一次真实运行的产物。

---

## 0. 结论摘要

| 问题 | 结论 |
|---|---|
| 客户端能否一条连接并行多会话 | ✅ **可以**，事件按 `sessionId` 正确交错 |
| `session/fork` 能否用 | ✅ **可以**（规范标 UNSTABLE，opencode 已实现） |
| agent 能否调用子 agent | ✅ **能**，`task` 工具有 `explore` / `general` 两个子 agent |
| 子 agent 对客户端可见吗 | ❌ **完全不可见**：无新 `sessionId`、无 `subagent_update`、无 `session_message` |
| 能否按任务难度切模型 | ❌ `session/set_config_option(model)` 报 `model not found` |
| 能否控制思考档位 | ⚠️ 可设置 `effort`，但**无可测量的延迟差异**（2×2 样本） |
| 策略引擎能否拦住写操作 | ❌ **不能**：`bash`/`read`/`task` 直接执行，**权限请求 0 次** |

**最重要的一条**：ACP 的 `session/request_permission` 是 **agent 主动上报**才有机会裁决。agent 不报，客户端就不知道。所以策略引擎不是拦截器，**真正的边界是沙箱工作目录**。

---

## 1. 方法

### 1.1 探针

| 脚本 | 测什么 |
|---|---|
| `scripts/probes/handshake.mjs` | initialize / session/new 的原始帧 |
| `scripts/probes/subagents.mjs` | 能力声明、fork、并发会话、子 agent 诱导 |
| `scripts/probes/tools.mjs` | 工具是否真被调用、权限请求次数 |
| `scripts/probes/task.mjs` | 强制触发 `task` 工具，观察子会话是否可见 |
| `scripts/probes/effort.mjs` | effort / model / mode 配置项与延迟对比 |

### 1.2 复跑方式

```bash
mkdir -p .tmp/probe && echo hello > .tmp/probe/a.txt && echo world > .tmp/probe/b.txt
node scripts/probes/subagents.mjs .tmp/probe
node scripts/probes/tools.mjs   .tmp/probe
node scripts/probes/task.mjs    .tmp/probe
node scripts/probes/effort.mjs  .tmp/probe
```

所有探针共用约定：

- 自动应答 `session/request_permission`（优先 `allow_once`），否则 agent 阻塞
- 未知的 client→ 请求回 `-32601`
- 结束前 `SIGKILL` 子进程

### 1.3 重要：一次早期的错误

第一版探针把 `session/update`（通知，**没有 id**）误判成 client 请求并回了 `-32601`，导致统计里"观察到的事件类型"只有 `request`。agent 报错如下：

```
Invalid message { ... error: { code: -32601, message: "probe does not implement session/update" } }
```

**教训**：判请求看 `id` 是否存在，不要只看 `method`。本文后续数据均来自修正后的探针。

---

## 2. 能力声明（原始帧）

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "mcpCapabilities": { "http": true, "sse": true },
    "promptCapabilities": { "embeddedContext": true, "image": true },
    "sessionCapabilities": { "close": {}, "fork": {}, "list": {}, "resume": {} }
  },
  "authMethods": [
    { "id": "opencode-login", "name": "Login with opencode" }
  ],
  "agentInfo": { "name": "OpenCode", "version": "1.19.4" }
}
```

关键观察：

- **没有 `subagents` 字段** → 不把子会话暴露成 ACP 子会话
- 有 `sessionCapabilities.fork` → fork 受支持
- 我们即便在 `clientCapabilities` 里声明 `subagents: true`，agent 也没有相应变化

### `session/new` 返回的可配置项

```json
"configOptions": [
  { "id": "model",  "category": "model",        "type": "select",
    "currentValue": "opencode/deepseek-v4.1-flash-free", "options": [9 个免费模型] },
  { "id": "effort", "category": "thought_level", "type": "select",
    "currentValue": "low", "options": ["low", "high", "max", "default"] },
  { "id": "mode",   "category": "mode",          "type": "select",
    "currentValue": "build", "options": ["build", "plan"] }
]
```

`mode=plan` 的描述是 "Plan mode. Disallows all edit tools."——看起来像一个可用的只读开关（见 §4.5 的待验证项）。

---

## 3. 三个并行方案

### 3.1 客户端多会话 —— ✅ 可用

一条连接上开两个会话，两个 `session/prompt` 同时发出：

```
sessionA = ses_...1effeO5eNdC1UBlnbDL
sessionB = ses_...10ffevKB1BSRcIxxRD2
A result: {"stopReason":"end_turn","usage":{"inputTokens":6223,"outputTokens":3,...}}
B result: {"stopReason":"end_turn","usage":{"inputTokens":6223,"outputTokens":3,...}}
事件按会话分布: [[sessionB, 3], [sessionA, 2]]
```

结论：**并发成立，事件按 sessionId 正确区分**。这是我们唯一能完全控制的并行方式。

### 3.2 子 agent —— ✅ 会跑，❌ 看不见

提示词强制它使用 `task` 工具：

> 必须使用 task 工具派生一个子 agent（explore 类型）…不要自己直接执行命令

它的回答（原文节选）：

```
子 agent（explore）返回结果：当前目录下共有 2 个 .txt 文件：
- ...\.tmp\acp-probe\a.txt
- ...\.tmp\acp-probe\b.txt
```

子 agent **确实执行了**，但对客户端的可见性：

```
所有出现过的 sessionId: ses_d9537a3caffesW1B4ZQ1lSAT4G   ← 只有父会话
子会话（非父会话）: (无)
本轮事件类型: ["available_commands_update","agent_thought_chunk","tool_call",
              "tool_call_update","agent_message_chunk","usage_update"]
task 相关 tool_call: 1  [{"kind":"tool_call","title":"task"}]
权限请求次数: 0
出现 subagent_update: 否
出现 session_message: 否
```

**判定：子 agent 是黑盒。** 客户端只看到一条标题为 `task` 的 `tool_call`，子 agent 的具体动作与**它消耗的 token 完全不透明**：

- 父会话 usage 仅 `input=497 / output=105`
- 子 agent 内部的消耗**没有上报**

这与 [opencode#21801](https://github.com/anomalyco/opencode/pull/21801) 描述一致：`ACPSessionManager` 只登记客户端显式创建/加载的会话，`task` 工具内部 `Session.create({parentID})` 产生的子会话没有登记，事件因此不转发。

### 3.3 `session/fork` —— ✅ 可用

```json
{ "sessionId": "ses_...ffeOizfdwp6Nfj2Z2", "configOptions": [ ... ] }
```

返回一个**新的 sessionId** 和完整 configOptions。规范标注为 UNSTABLE，但 opencode 已实现（`sessionCapabilities.fork: {}`）。

用途：同一批证据、分别验证多个假设时，比新建会话更省。

> **注意：fork 是否继承会话历史，多跑几次结果不一致**（探测里用"记住数字 7391"行为验证，出现过 true/false 两种）。
> 别把它当成保证：需要历史时把上下文重述进 prompt，或先探 3 次取多数。

---

## 4. 四个发现

### 4.1 策略引擎不是拦截器（最重要）

**证据**：

```
$ node scripts/probes/tools.mjs
=== 列目录（期望用工具） (9409ms) ===
tool_calls: 7  [{"kind":"tool_call","title":"bash","status":"pending"},
                {"kind":"tool_call_update","title":"Get-ChildItem -Force | Select-Object Name, Mode","status":"completed"}]
answer: 当前目录下有 2 个文件：`a.txt`、`b.txt`。

=== 读文件（期望用工具） (6064ms) ===
tool_calls: 3  [{"kind":"tool_call","title":"read"}, ...]
answer: 内容为：`hello`

permission 请求次数: 0
```

**机制**：ACP 的 `session/request_permission` 由 **agent 主动发起**。opencode 默认对 `bash` / `read` / `task` 不询问，因此：

- `policy::evaluate` 一行都没执行
- `never-ask` 策略在这条路径上**空转**
- 「任何写操作都会被拒绝」不是一个我们能兑现的承诺

**真正的边界**是工作目录沙箱：

```
sandbox/<jobId>/     ← agent 的 cwd，只含本次诊断的日志副本
```

policy 只能作为"能拦就拦"的补充，不能当作防线。

#### 误导性文案（需要改）

**① 给模型的**（`src-tauri/src/engine/mod.rs:1356`）：

```rust
format!(
    "...\n## 要求\n{}\n注意：任何写操作都会被策略引擎拒绝，请只用只读方式取证。",
    guidance
)
```

这句话对模型是一个**我们无法兑现的断言**。

**② 给用户的**（`src-tauri/src/engine/mod.rs:709`）：

```rust
"确定性 skill「{}」产出，{} 步规则命中 {} 项；never-ask 策略下写操作全部自动拒绝，0 次人工介入。"
```

这比 prompt 那句更严重——它是**给运维看的结论**。运维看到「全部自动拒绝」，会以为写操作不可能发生；实际只要模型用 `bash` 写文件，我们就看不见。

#### 建议改法

prompt 的约束段换成**事实**而非承诺：

```
## 约束
- 当前工作目录是临时沙箱，只包含本次诊断的日志副本。
- 请只用只读方式分析。如果确实需要写操作，先说明理由并停止，等待人工确认。
- 工具调用不保证被拦截，请自行遵守只读约束。
```

给用户的结论应写明统计口径：

```
…；策略本应裁决 N 次、实际收到 0 次请求（agent 未上报的操作不在统计内）。
```

### 4.2 模型切换：可用，但列表会漂移

第一次测试时试了两个值，全部失败：

```
model=opencode/beam-free          → Invalid params: model not found
model=opencode/glm-5.3-flash-free → Invalid params: model not found
```

于是当时判断"模型切换不可用"。**这个结论是错的**——后来用 `opencode/big-pickle` 设置成功，
返回的 `currentValue` 真的变成了它。

真实情况：**免费模型名单会轮换**，`configOptions` 里可能混有已下线的值：

| 尝试 | 结果 |
|---|---|
| `opencode/beam-free` | ✗ model not found |
| `opencode/glm-5.3-flash-free` | ✗ model not found |
| `opencode/big-pickle` | ✓ 设置成功，currentValue 生效 |

所以：

- 不能因为某几个值失败就判定"不支持"
- 也不能因为某一个值成功就判定"全部可用"
- 正确做法：**逐个试前几个，只要有一个成功即视为可用**（`eval/probe.mjs` 已改成这样）

这条也是给整个调研的教训：**能力结论有保质期**，换环境或隔一段时间都要重测。

### 4.3 `effort` 可设置，但没有可测量的效果

两次独立样本、每次全新会话、同一个问题（避免历史污染）：

| 档位 | 第 1 次 | 第 2 次 | 均值 | thoughtTokens |
|---|---|---|---|---|
| `low` | 6394ms | 4988ms | **5691ms** | 45 / 37 |
| `max` | 4059ms | 3705ms | **3882ms** | 60 / 39 |

`max` **反而更快**，思考 token 也没有显著增加（37~60，属噪声范围）。

对比：未经校正的第一轮测试（同一会话里先低后高，历史累积）得出的是相反结论（max 慢 67%），说明**会话历史会污染这种对比**——测 effort 必须每次新会话。

结论：在当前后端上，**「思考预算」这个杠杆不存在**。它依赖后端真正实现 effort 语义，这里没有。

### 4.4 Prompt 缓存已生效

每次调用的 usage 都显示极高的缓存命中：

```
inputTokens: 179   cachedReadTokens: 7936
inputTokens: 242   cachedReadTokens: 7936
inputTokens: 497   cachedReadTokens: 7936   （含子 agent 那次）
```

输入侧成本已经很低。进一步说明：**优化重点不在"省 token"，而在"给对证据"**。

### 4.5 只读模式（plan）：不可靠

`mode=plan` 描述是 "Disallows all edit tools"，看起来像只读开关。实测**不能当写屏障**：

| 运行 | plan 模式 | build 对照 | 结论 |
|---|---|---|---|
| 第 1 次（无对照） | 未创建文件 | — | 当时误以为"阻止了" |
| 第 2 次（加对照） | **创建了文件** | 创建了文件 | plan 没有阻止写 |

**教训**：没有对照组的"阻止了"根本站不住——模型可能只是没尝试。加了 build 对照才看出 plan 并没有拦住。

结论：**只读约束只能落在文件系统上**（sandbox cwd + OS 权限），不能依赖 agent 的 plan 模式，更不能写进 prompt 当承诺。

---

## 5. 对现有文档的影响

| 文档 | 原内容 | 实测后 |
|---|---|---|
| `eval.md` §4.1 | `L2.roundtrips` 作为"缺先验"的代理指标 | **失效**：agent 不上报，恒为 0。改用 `tool_call` 次数 + "首个 tool_call 前是否已有结论" |
| `optimization-plan.md` P7 | 思考预算分级 | **暂缓**：当前后端 effort 无效果 |
| `optimization-plan.md` P7 | 模型分层 | **不可用**：`set_config_option(model)` 失败，只能走 agent 配置文件 |
| `log-analysis.md` §2 | 子 agent 与 fork 的能力判断 | 已替换为本文实测结论 |
| `log-analysis.md` §7 | fan-out 到子 agent | 保留，但补充"子 agent 不可观测、成本不可归因" |
| `architecture.md` | never-ask 策略是写操作防线 | **需要修正**：防线是 cwd 沙箱 |

---

## 6. 局限

| 局限 | 说明 |
|---|---|
| 样本量小 | effort 对比仅 2×2，延迟方差本身有 ±1.3s |
| 只有免费模型 | 付费模型可能真正实现 effort 与模型切换 |
| 只有一个 agent 实现 | `claude-agent-acp` 声明了 `subagents`，行为可能完全不同 |
| 单机单次 | 未排除网络与调度噪声 |
| `mode=plan` 未定论 | 见 §4.5 |

**结论只对"当前这组版本"成立**，不是 ACP 的通性。

---

## 7. 待验证清单

| 项 | 怎么验 |
|---|---|
| `mode=plan` 是否真的阻止写工具 | 让模型明确执行 `write`，观察 tool_call 是否出现 |
| 付费模型是否支持 effort | 切换模型后重跑 `effort.mjs` |
| 付费模型是否支持 model 切换 | 同上 |
| 其他 ACP agent 是否暴露子会话 | 用 `claude-agent-acp` 跑 `task.mjs` |
| 权限请求的触发条件 | 尝试 `edit` / `write` 工具，看是否触发 `request_permission` |
| fork 是否继承缓存 | fork 后立即 prompt，看 `cachedReadTokens` |

---

## 6. 采样与稳定性

能力结论会随模型随机性翻转（plan 阻止写、fork 继承历史都出现过 true/false 两种）。
eval/probe.mjs --repeat N 对这三项各跑 N 次取多数，平票算否；evidence 里保留每次投票。

踩过的坑：`prompt()` 把超时错误放进返回值的 `error` 字段而不是抛出，第一版循环只 `try/catch`，于是**超时被当成投了反对票**（耗时 12005ms 的"false"）。现在每个采样点都检查 `error`，失败的样本进 `errors`、不给票；全部失败 → 结论 `null`。
推荐：npm run probe:acp -- --repeat 3

## 7. ACP 握手失败的两个原因（实测，易混淆）

两者都会表现为 `initialize timed out`，但根因不同，必须分开：

| 现象 | 根因 | 判定 |
|---|---|---|
| opencode 自己的日志出现 `AI_APICallError: Free usage limit reached` | 免费额度用尽 | 看 `%USERPROFILE%\.local\share\opencode\log\opencode.log` |
| `Error: Unexpected error` + `Unknown: FileSystem.open (...opencode.log)`，**一行 stdout 都没有** | 数据目录（`~/.local/share/opencode`）对该子进程不可写，Bun 的 logger 初始化失败 | 用 `AgentDesk.exe --acp-probe` 复现；换一个可写的 `XDG_DATA_HOME` 立刻正常 |

第二条曾经被我误判为额度问题：当时 `opencode.log` 里确实有额度报错，但额度恢复后仍然失败。
真正的判别点是 **reader 有没有收到任何一行**：

- `reader EOF after 0 lines` → 进程起来就死了 → 数据目录/权限类问题
- 有行但超时 → 协议层（能力字段/版本）问题

**修复**：引擎现在给 agent 子进程设置隔离的 `XDG_DATA_HOME / XDG_CONFIG_HOME / XDG_CACHE_HOME`
（默认落在 `<workspace>/.opencode`），不再依赖家目录可写。实测修复后：

```
acpSession = ses_d92c2ea43ffeF6BGlyAnDt3Wa4
tokens     = 3011 / 1074
toolCalls  = 6
ttfi=71ms  ttd=25495ms
```

排查工具：`AgentDesk.exe --acp-probe [--env-clear] [--no-stderr] [--no-stdout] [--cmd "..."]`。
它就是"把 spawn 方式做成开关"，上面那张判别表就是这么得出的。

## 8. 协议不暴露的东西

`session/prompt` 的 result 只有 `stopReason` 与 `usage`；`usage` 实测字段是 `{inputTokens, outputTokens, totalTokens, cachedReadTokens}`。
**没有回合数（turns）**，也没有"第几轮"标记。

因此快照里的 `timing.turns` 已删除——留一个永远是 null 的字段只会让人以为"还没实现"。
想估计轮次只能用 `toolCalls`（每次工具调用通常对应一轮），它已经是可观测量。
