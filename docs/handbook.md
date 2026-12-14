# 实施手册

> 2026-12-15 框架交付版请从 [快速开始](../START-HERE.md) 和 [验收记录](../docs/acceptance.md) 进入。下文保留原版背景与设计目标，功能边界按交付指南核对。


> **跨环境接手请先看[交付指南](handoff.md)**。下面的用例数、能力画像及指标是历史记录。新环境应使用独立工作区重测。当前历史库 shadow 仍可影响技能排名，评测退出码也不能替代非空快照检查。

> 给**在另一个环境里动手的人（或 agent）**的操作说明书。
> 依据：[roadmap.md](roadmap.md)（战略）· [research-latency.md](research-latency.md)（业界依据）· [optimization-plan.md](optimization-plan.md)（执行）· [eval.md](eval.md)（判定）· [log-analysis.md](log-analysis.md)（多日志）
> 状态：随代码与探测结果同步维护。**改动前必读 §4 边界，动手前必读 §2 分支。**

---

## 当前状态（2026-12-13）

一句话：**能跑、能评测、能交接**；主要缺口是"真实数据"而不是功能。

### 已验证可用

| 能力 | 状态 | 入口 |
|---|---|---|
| ACP 真实诊断 | ✅ 握手、工具调用、tokens、TTFI 都有数据 | `agentMode=opencode` |
| 证据包 + 引用 | ✅ 排序日志行、`path:line` 引用、覆盖率 | prompt v2（默认） |
| 快路径 | ✅ 确定性结论先出（实测 **TTFI 58–71ms** vs TTD 25–77s） | `fastPath=true` |
| triage 三档 + 候选 | ✅ `/api/candidates`，promote/dismiss 写标注 | `triageMode` |
| logpack 六类日志 | ✅ JSON-lines / alert / fault / ops / blackbox / debug；**行级类型参与选行加权与 prompt 配额**（§2.19） | `logpackEnabled` |
| 编码与大小 | ✅ UTF-8/UTF-16/GBK；>8MB 取尾部；不可读 **失败退出** | 自动 |
| incident 归并 | ✅ 实体交集 + 时间窗，`/api/incidents` + 界面 | `incidentMerge`（默认 off） |
| 历史库 | ✅ 10k 合成语料、离线评测、详情页案例卡、路由先验 | `historyMode`（默认 off） |
| 接入管理 | ✅ 设置页管理代码库与聊天白名单，保存即生效 | `/settings` |
| MCP | ✅ 客户端注入与 agent 预装两条路都实测可用 | `mcpServers` / 隔离配置 |
| 诊断流程图 | ✅ 14 阶段 + 4 处分支，只高亮实际路径 | 详情页 |
| 浅色主题 / 大字号 | ✅ 默认浅色、可切换；正文 15px、密度已调 | 标题栏 / CSS |
| 并发闸门 / 突发 | ✅ 10 条突发峰值=上限，真正排队 | `maxConcurrentJobs` |

### 指标基线

| 指标 | 当前值 | 说明 |
|---|---|---|
| 用例 | **157**（77 单测 + 80 集成） | `npm run check` |
| 评测 | **Pass**（5 项建议项未达标） | `npm run eval` |
| 历史检索 Recall@3 | **69.0%**（合成 10k） | 类别召回，不能推断现场准确率。需要保持正式路由不变时使用 `off` |
| 人工标注 | **2 / 10** | `L3.precision` 尚不计算 |

### 未达标 / 待办（按优先级）

1. **真实语料**：`npm run history -- --file <真实 JSONL 路径>` 需要至少 20 条有 category 的记录。仅有现象和原因时先做数据质量检查，另建留出事件评估根因。
2. **标注到 10 条**：`npm run review -- --list`，否则 `L3.precision` 永远是"样本不足"。
3. **`config-error` / `dns` / `upstream-timeout` 召回差**：需要同义表达或语义召回。
4. `.gz` 压缩日志与轮转文件的自动发现（§8.6 已有规格，未实现）。

### 默认开关

```
agentMode 未配置时根据 OpenCode 可用性选择，离线基线显式设为 skill。triageMode=off
incidentMerge=off（先 shadow）        historyMode=off（当前 shadow 仅在独立副本试验）
promptVersion=v2                      skillRouting=ambiguous
fastPath=true  kbIndex=true  logpackEnabled=true  snapshotEnabled=true
```

---

## 0. 先做三件事

先在独立工作区完成[离线基线](handoff.md#2-在新环境建立基线)，再按需要选择下列命令。调用模型前确认数据使用范围。

```bash
npm run probe:acp          # ① 探测本环境的 ACP 能力（会调模型，约 1~3 分钟）
npm run probe:acp -- --env-only   # 只想体检环境时用这个：不调模型、秒级
npm run probe:acp -- --repeat 3   # 要拿能力结论做架构决策时：跑 3 次取多数，消除翻转
npm run probe:selftest         # 采样聚合逻辑的离线自检（不调模型）
npm run check              # ② 确认基线绿（当前 157 用例：77 单测 + 80 集成 + 类型 + 版本锁定）
npm run eval               # ③ 拿当前基线指标
```

然后**先读 §2 决定走哪条路**，再动代码。

### 为什么必须先探测

框架里的开关都建立在「agent 支持 X」的假设上，而**换 agent / 换模型会让假设静默失效**——代码不报错，只是不生效。探测把假设变成事实，写进 `eval/runs/capabilities.json`，并会被 `npm run eval` 的报告自动引用。

---

## 1. 环境

### 1.1 工具链（已锁定）

| 组件 | 版本 | 校验方式 |
|---|---|---|
| Node | 24.22.1 | `.nvmrc` |
| Rust | 1.97.1 | `rust-toolchain.toml` |
| 依赖 | 精确 `=x.y.z` | `Cargo.lock` + `npm run verify:lock` |

### 1.2 启动

```bash
npm run engine        # 无窗口 + HTTP 8021（开发/评测）
npm run desktop       # Tauri 窗口（需要 Vite 5183）
cargo run -- --headless
<exe> --watchdog --headless    # 守护模式（/restart 需要）
```

### 1.3 关键路径

```
<workspace>/                  AGENTDESK_WORKSPACE 可覆盖
├─ agentdesk.db               SQLite（任务/事件/裁决/配置）
├─ snapshots/<jobId>.json     ★ 评测与重放的唯一输入
├─ logs/agentdesk.jsonl       结构化日志
├─ logs/watchdog.log
├─ backups/                   schema 升级前快照
├─ chat/{inbox,outbox}/
├─ .opencode/                   ACP agent 的 XDG 数据目录（不可写会让握手直接 EOF）
└─ sandbox/<jobId>/           ★ agent 的 cwd —— 真正的安全边界
```

`AGENTDESK_DEBUG_WS=1` 打印数据目录选择理由。

### 1.4 接入真实日志前先确认

这四条不过，后面的"适配"都是在错误输入上做优化：

| 检查 | 为什么 | 现在怎么处理 |
|---|---|---|
| **编码** | 支持 UTF-8 / UTF-16(BOM) / GBK 自动识别；都识别不了时**任务直接 Failed**，结论写明「附件无法读取」，不会伪装成咨询 | 无需预处理；失败会有明确事件与结论 |
| **单文件不要太大** | 超过 **8 MB** 只读尾部（丢弃半行），并给出截断提示 | 大文件优先给尾部；截断会写进事件流 |
| **日志类型在支持范围内** | `detect()` 认 **json / alert / fault / ops / blackbox / debug** 六类（json 指 JSON-lines 应用日志） | 其它格式见 §8.1 加 parser；未知格式会进 `unstructured` 计数但保留原文 |
| **脱敏** | 结论会回写到聊天频道 | `redactOutput` + `restrictedChannels`，见 §5.1 |
| **附件路径** | 只允许 `<workspace>/logs/` 下的相对路径；绝对路径与 `..` 会被拒绝（否则聊天消息能让引擎读任意文件） | 把日志放 `logs/` 下；非法路径会让任务 Failed 并说明原因 |

另外：**cargo 镜像不随仓库生效**（示例见 `.cargo/config.toml.example`）。换环境需要自备可达的 crates 源；仓库不硬编码镜像，避免把某个地区的网络假设带进代码。

---

## 2. 能力分支矩阵

**这一节是手册的核心。** 探测结果决定后续优化的形状；同样是"做优化"，不同分支改的东西完全不同。

### 2.1 七个维度

| 维度 | 探测字段 | 影响 |
|---|---|---|
| 工具调用 | `supports.toolCalls` | agent 能不能自己取证 —— **最大的分叉** |
| 权限请求 | `supports.permissionRequests` | 策略引擎是不是真门禁 —— **安全相关** |
| 并发会话 | `supports.concurrentSessions` | 能否并行 |
| fork | `supports.sessionFork` | 多假设是否便宜 |
| 子 agent 可见 | `supports.subagentsVisible` | fan-out 是否可观测 |
| 模型切换 | `supports.modelSwitch` | 能否分层 |
| 思考档位 | `supports.effortSwitch` + **自测** | 能否按难度调预算 |

> ⚠️ **区分"可设置"与"有效果"**：`effortSwitch=true` 只说明配置项能改，不说明它改变延迟。
> 本地实测：可设置，但 low vs max 无可测差异。**必须自测**（见 §2.8）。

---

### 2.2 分支 A：工具调用（最关键）

**探测到 `toolCalls = true`**

含义：agent 能自己 `read`/`grep`/`bash`/`task`，是一个**能在沙箱里探索的执行体**。

| 怎么改 | 说明 |
|---|---|
| 证据包给"索引 + 关键片段"，不必全塞 | 让 agent 按需深挖；prompt 里给**工具白名单**与文件树 |
| 允许多轮（复用同一会话连续追问） | 这是优势，不要人为限制轮次 |
| `L2.tool_calls` / `L2.ttfc` 成为有效指标 | 工具次数多 = 在试探 = 先验不足 |
| 沙箱必须**最小化** | agent 真能执行命令，边界就是 cwd 内容 |

验收：`L2.ttfc`（先结论后工具）比例应随证据质量提升；`L2.tool_calls` 应下降。

**未探测到 `toolCalls`（`false`）**

含义：agent 只是**纯推理器**，拿到什么就答什么，不会去看文件。

| 怎么改 | 说明 |
|---|---|
| **客户端必须预取全部证据** | `LogPack` 的七步流水线从"可选"变成"必须"（§log-analysis） |
| prompt 必须自足 | 日志行、引用、历史同类、依赖关系全要塞进去 |
| `L1.evidence_coverage` 成为**主门禁** | 因为 agent 没有第二次机会 |
| 放弃 `L2.tool_calls` / `L2.ttfc` | 恒为 0，无意义（在报告里注明） |
| 多日志预处理要更彻底 | 黑匣子 diff、时间对齐的收益在这里最大 |

验收：改为看 `L1.evidence_coverage`=100% + `L2.cite_rate` + `L3.rootcause`。

**不要做**（两种分支共有）：不要在 prompt 里声称"agent 会去查日志"——它不会，除非有工具。

---

### 2.3 分支 B：权限请求（安全相关）

**探测到 `permissionRequests = true`**

含义：agent 会为工具调用询问客户端 → **策略引擎是真正的门禁**。

| 怎么改 | 说明 |
|---|---|
| 保留 never-ask 三态语义 | `allow / deny / deny_redirect` 是审计契约 |
| prompt 可以声明"写操作会被拒绝" | 这次是**能兑现**的承诺 |
| 审计口径 = 「策略作出 N 次裁决」 | 与事实一致 |
| 重点变成"裁决质量" | `L2.roundtrips` 类指标重新有意义 |

**未探测到 `permissionRequests`（`false`）** ← 本地实测就是这一支

含义：agent 直接执行工具，不问客户端 → **策略引擎没有机会介入**。

| 必须改 | 说明 |
|---|---|
| **改掉两处承诺文案** | `mod.rs:1356`（给模型的）与 `mod.rs:709`（给运维的）。见 §2.3.1 |
| 安全边界改为 **sandbox cwd + OS 权限** | 只把该任务的日志副本放进 `sandbox/<jobId>/`，并设只读 |
| 审计口径改为「策略应裁决 N 次、实收 0 次」 | 别把"没收到请求"说成"全部拒绝" |
| ~~评估 `mode=plan` 是否可用~~ | **已实测：不可靠**。加对照组后，plan 模式下仍创建了文件。**不要把它当写屏障** |
| 在交接报告里写明 | 运维不能以为写操作被拦住了 |

**不要做**：不要靠"prompt 里要求只读"来保证安全——模型可以不听。**约束必须落在文件系统上。**

#### 2.3.1 需要改的两处文案（现状）

```rust
// src-tauri/src/engine/mod.rs:1356（拼进 prompt）
"注意：任何写操作都会被策略引擎拒绝，请只用只读方式取证。"

// src-tauri/src/engine/mod.rs:709（给用户看的结论）
"…never-ask 策略下写操作全部自动拒绝，0 次人工介入。"
```

建议改为**事实 + 口径**：

```
## 约束
- 当前工作目录是临时沙箱，只包含本次诊断的日志副本。
- 请只用只读方式分析。如需写操作，先说明理由并停止，等待人工确认。
- 工具调用不保证被拦截，请自行遵守只读约束。
```

给用户的结论：

```
…；策略本应裁决 N 次、实际收到 0 次请求（agent 未上报的操作不在统计内）。
```

---

### 2.4 分支 C：并发会话

**`concurrentSessions = true`**：可在一条连接上开多个会话（本地实测成立，事件按 `sessionId` 正确交错）。

| 怎么改 | 说明 |
|---|---|
| 用 `Semaphore(maxConcurrentJobs)` 限流（默认 4） | 现在的"4 槽位"是取模显示，不是限流 |
| 多假设：客户端开 2~3 个会话并行 | 我们开的，可审计可归因 |
| 必须给每个会话**结构化输出契约** | 假设 + 证据引用 + 置信度，客户端机械合并 |

**`false`**：只能串行。

| 怎么改 | 说明 |
|---|---|
| P3 退化为「只做客户端并行取证」 | 解析/检索/关联仍可并行（不涉及模型） |
| 多假设改为**单会话多轮追问** | 一次问一个假设，串行但省会话 |
| 在报告里标注"并发不可用" | 延迟指标不能按并行预期 |

---

### 2.5 分支 D：fork

**`sessionFork = true`**：可复制同史分支（本地实测成立，虽规范标 UNSTABLE）。

| 怎么改 | 说明 |
|---|---|
| 多假设用 fork，而不是新建会话 | 继承历史与 **prompt 缓存**，成本显著低 |
| 适合"同一批证据、不同提问" | 例如分别问"是配置问题吗/是依赖问题吗" |

**`false`**：每个假设各建会话，或改用单会话追问。成本会明显上升，需在预算上留余量。

---

### 2.6 分支 E：子 agent 可见性

**`subagentsVisible = true`**：agent 会把子会话暴露给客户端（`subagent_update` + 子 `sessionId`）。

| 怎么改 | 说明 |
|---|---|
| 可以 fan-out，并**归因成本** | 子会话的 token 可统计 |
| `on_acp_update` 要按 `sessionId` 区分 | 现在是把所有事件算到父任务上 |
| UI 可显示子会话 | 便于排查"它到底查了什么" |

**`subagentsVisible = false`** ← 本地实测就是这一支

| 怎么改 | 说明 |
|---|---|
| **禁用 fan-out** | 子 agent 是黑盒：无子会话、无事件、token 不上报 |
| `L2.tokens` 要标注"未含子 agent" | 否则成本被严重低估 |
| 并行只走「客户端多会话」 | 唯一可观测的路径 |
| 接受"质量提升但成本不透明" | 若 agent 内部用子 agent，你只能接受 |

> 实测证据：强制使用 `task` 工具后，子 agent 真的执行了（返回了真实文件数），但父会话只收到一条 `title=task` 的 `tool_call`，`sessionId` 集合里没有新增。
> 详见 [acp-findings.md](acp-findings.md) §3.2。

---

### 2.7 分支 F：模型切换

注意：**`configOptions` 里列出的模型不一定能设**。免费模型名单会轮换，可能混有已下线的值。

本地实测：
```
opencode/beam-free          → ✗ model not found
opencode/glm-5.3-flash-free → ✗ model not found
opencode/big-pickle         → ✓ 设置成功（currentValue 真的变了）
```

**`modelSwitch = true`**（探测已改成逐个试前 3 个，有一个成功即为 true）：

| 怎么改 | 说明 |
|---|---|
| 按阶段分层：triage 用便宜快模型 / 根因用强模型 | 省 token 与延迟 |
| **缓存"可用模型"列表** | 每次启动或探测时刷新，别把失效值写死 |
| 把模型选择做成配置 | `POST /api/config` 可改 |

验收：`L2.tokens` 下降且 `L3.rootcause` 不降。

**`false`**：单模型。

| 怎么改 | 说明 |
|---|---|
| 放弃分层，改为**靠证据前置 + prompt 精简**降成本 | 这条在任何分支都有效 |
| 若确实需要分层，改走 agent 侧配置文件 | 需另测，且不可移植 |

---

### 2.8 分支 G：思考档位（必须自测效果）

`effortSwitch = true` 只代表**可设置**。是否有效必须自测：

```bash
node scripts/probes/effort.mjs <cwd>   # 每个条件新建会话，对比延迟与 thoughtTokens
```

本地实测（opencode 1.19.4 + 免费模型）：

| 档位 | 样本 | 均值 | thoughtTokens |
|---|---|---|---|
| `low` | 6394ms / 4988ms | 5691ms | 45 / 37 |
| `max` | 4059ms / 3705ms | **3882ms**（反而更快） | 60 / 39 |

**`effort` 有可测差异**：

| 怎么改 | 说明 |
|---|---|
| triage 用最低档、根因用中档、疑难升档 | 按 `severity`/`band` 选择 |
| 把档位做成配置 | 便于异地调参 |

**`effort` 无差异（本地实测）**：

| 怎么改 | 说明 |
|---|---|
| **不要基于它做优化** | 收益不可测等于没有 |
| 保留为"无害开关" | 设了不亏，但别写进收益账本 |
| 优化重点回到证据前置 | 这是唯一确定有效的杠杆 |

---

### 2.9 组合决策树

```
探测
│
├─ toolCalls = false
│    └─▶ 客户端预取全部证据（logpack 必须做）
│        ├─ L1.evidence_coverage 为主门禁
│        ├─ 弃用 L2.tool_calls / L2.ttfc
│        └─ permissionRequests 无从谈起（没有工具）
│
├─ toolCalls = true
│    ├─ permissionRequests = true
│    │     └─▶ policy 是真门禁：保留承诺、审计按"裁决数"
│    ├─ permissionRequests = false
│    │     └─▶ 改文案 + 靠 sandbox + 评估 mode=plan
│    │
│    ├─ concurrentSessions = true
│    │     └─▶ Semaphore + 多会话并行（多假设）
│    │           └─ fork = true ? 用 fork 复用同史 : 各建会话
│    └─ concurrentSessions = false
│          └─▶ 串行；只保留客户端并行取证
│
└─ modelSwitch
     ├─ true  → 分层：triage 小模型 / 根因强模型（并缓存可用列表）
     └─ false → 单模型 + 证据前置 + prompt 精简

（effort 单独判断，见 §2.8，不与上面耦合）
```

### 2.10 不同分支下指标是否可用

指标失效时**必须在报告里注明**，否则会拿一个恒为 0 的数字做决策。

| 指标 | 可用条件 | 失效时替代 |
|---|---|---|
| `L2.tool_calls` | `toolCalls = true` | 用 `L1.evidence_coverage` |
| `L2.ttfc` | `toolCalls = true` | 同上 |
| `L2.tokens` | `subagentsVisible = true` | 标注"未含子 agent"，只看相对变化 |
| `L2.roundtrips` | `permissionRequests = true` | **已废弃**（本地恒为 0） |
| 模型分层收益 | `modelSwitch = true` | 不做，或走 agent 配置 |
| 思考预算收益 | effort 自测有效 | 不做 |
| 并发延迟收益 | `concurrentSessions = true` | 不做并行 |

### 2.11 探测结果与预期不符时怎么办

**能力结论有保质期**——本地就踩过：最初判定"模型切换不可用"，后来发现只是试的两个模型已下线。

遇到不符时按顺序：

1. **重测**：换时间再跑一次 `npm run probe:acp`；模型/能力会漂移
2. **换值重试**：模型列表逐个试（探测已自动试前 3 个）
3. **查证据**：`eval/runs/capabilities.json` 的 `evidence` 段有原始返回值
4. **对照**：[acp-findings.md](acp-findings.md) 里的实测记录，看是否同类
5. **记进 findings**：勘误要写进 `acp-findings.md`，**不能只改 handbook**——否则下一个人会重踩
6. **同步受影响文档**：至少检查 `optimization.md §1`、`optimization-plan.md` 的对应阶段

> 反模式：因为一次探测失败就下"不支持"的结论，并据此改架构。**先怀疑探测值有问题。**

> **探测本身有噪声**：同一环境连跑两次，`planBlocksWrites` 与 `forkInheritsHistory` 都出现过翻转。
> 探针支持 --repeat N 取多数（平票算否），evidence 里保留每次投票；全部失败时结论写 null（未知）而不是 false——"测不了"和"没有"是两件事。
> 对**会改变架构**的关键项（plan 只读、fork 继承、子 agent 可见），至少跑 3 次取多数，并把结论写成"实测 N/3"。

### 2.12 已定论 / 仍待验证

**已定论**（本环境，`--repeat 3` 采样；换环境必须重测，见 §2.11）：

| 能力 | 结论 | 证据 |
|---|---|---|
| `plan` 阻止写 | **否** | 3 次采样 `[✓,✗,✗]`；带 build 对照，plan 下文件仍被创建 → 只读只能靠 sandbox |
| fork 继承会话历史 | **是** | 3 次采样 `[✓,✓,✓]`（数字 7391 三次都答对） |
| 子 agent 可见 | **否** | 3 次采样 `[✗,✗,✗]`；`task` 跑了但无子会话、token 不上报 |
| 思考档位是否有效 | **无可测差异** | low 均值 5691ms vs max 3882ms（max 反而更快），thoughtTokens 37–60 |
| 模型切换 | **可用但名单漂移** | `big-pickle` 可设；`beam-free`/`glm-5.3` 已下线，探测改为逐个试前 3 个 |

**仍待验证**（换了才有结论，别拿本环境的数字外推）：

| 待验 | 怎么验 | 影响 |
|---|---|---|
| 付费模型的 effort / 分层收益 | 换付费模型跑 `probes/effort.mjs` 与 `probe:acp` | §2.7 / §2.8 |
| 其他 ACP agent 是否暴露子会话 | 用 `claude-agent-acp` 跑 `probes/task.mjs` | §2.6 |
| fork 是否继承 **prompt 缓存**（不只是历史） | fork 后立刻 prompt，比 `cachedReadTokens` | §2.5 的成本估算 |

---

### 2.13 分支落地表（阶段 / 验收 / 回退 / 风险）

每个分支必须落到这四列，否则"该不该改"没有依据。

| 分支 | 条件 | 改哪一阶段 | 验收指标变化 | 回退开关 | 风险 |
|---|---|---|---|---|---|
| 工具调用可用 | `toolCalls=true` | P1：给索引+关键片段，允许多轮 | `L2.ttfc`↑、`L2.tool_calls`↓ | `promptVersion=v1` | agent 探索耗时变长 |
| 工具不可用 | `false` | P1：预取全部证据；P4 logpack 必做 | `L1.evidence_coverage`=100% | 同上 | 证据不足时结论靠猜 |
| 权限请求会来 | `true` | P4 后：policy 作真门禁 | 审计口径=裁决数 | — | 无 |
| 权限请求不来 | `false` | 立即改文案 + 收紧 sandbox | policy 计数**不作**指标 | — | 误以为写操作被拦 |
| 并发会话可用 | `true` | **✅ 已实现** `gate.rs` 真限流 + 多会话 | `L1.concurrency.cap`=100%、`L2.ttd` p95↓ | `maxConcurrentJobs=1` | 会话争抢上游限流 |
| 并发不可用 | `false` | 只做客户端并行取证（`gate.rs` 仍生效） | 延迟不变 | — | 多假设只能串行 |
| fork 可用 | `true` | P7：多假设复用同史 | `L2.tokens`↓ | 改回新建会话 | 继承历史可能污染提问 |
| fork 不可用 | `false` | 各建会话 / 单会话追问 | tokens↑ | — | 成本上升 |
| 子 agent 可见 | `true` | 可 fan-out 并归因成本 | `L2.tokens` 可信 | 禁用 fan-out | 子会话事件要按 sessionId 归属 |
| 子 agent 不可见 | `false` | **禁用 fan-out** | `L2.tokens` 标注"未含子 agent" | — | 成本被低估 |
| 模型切换可用 | `true` | P7：按阶段分层 | `L2.tokens`↓、`L3.rootcause` 不降 | 单模型 | 列表会漂移，需缓存可用值 |
| 模型切换不可用 | `false` | 单模型 + prompt 精简 | 只靠证据前置降本 | — | 无分层收益 |
| effort 有效 | 自测通过 | P7：档位分级 | `L2.ttd`↓ | `effort=default` | 低档可能降结论质量 |
| effort 无效 | 自测不通过 | **不投入** | — | — | 白花时间 |
| plan 阻止写 | `planBlocksWrites=true` | 只读防线 = plan 模式 | 写类 `tool_call`=0 | `mode=build` | 依赖 agent 实现，换 agent 失效 |
| plan 不阻止写 | `false` | 只读靠 sandbox + OS 权限 | — | — | 必须做文件系统约束 |

### 2.14 感知与误关联

**为什么单列一节**：诊断的前提是"这条日志属于这个问题"。前提错了，后面全错，而且看起来一切正常。

三类误关联，都在 `engine/perception.rs` 里检测并写进 `Job.perception` / 快照 `derived.perception`：

| 风险 | 检测方式 | 触发后 |
|---|---|---|
| 贴错日志 | 问题关键词在日志中命中率为 0（`entityOverlap == 0`） | 事件流 `warn` notice + 界面横幅 |
| 附件重复 | 两个附件前 10 行完全相同 | 同上，提示只需分析一份 |
| 合并跨太久 | 合并消息的时间跨度 > 10 分钟 | 同上，建议拆开诊断 |
| 类型无法识别 | 所有附件都判为 `unknown` | 同上，提示可信度下降 |

**日志类型识别**（`perception::classify`）：文件名优先（alert/fault/ops/blackbox/debug），其次内容特征，最后兜底——带级别词或时间戳的普通应用日志归为 `debug`，**不要判成 unknown**，否则会对正常日志产生假风险、削弱告警可信度。

**前端适配已完成**（见 §2.15）：详情页在 `risks` 非空时显示风险横幅，并列出识别到的日志类型与问题词命中率。

**验收**：`L1.loglines.present` 通过 + 快照 `derived.perception` 存在；风险只提示、**不阻断建任务**（误报的代价小于漏报）。

### 2.15 前端冻结边界（异地 agent 不要改）

前端适配**已一次性做完**，异地 agent 只改后端与配置。

**已完成的适配**（对应后端新增能力）：

| 后端能力 | 前端已就绪 |
|---|---|
| 感知与关联风险（`Job.perception`） | 详情页风险横幅 + 日志类型标签（含行数/错误数/问题词命中率 tooltip） |
| 证据包引用（`Job.citations`，日志任务也会写） | 详情页「参考资料」标签（`path:line`，hover 显示摘要） |
| 结论引用行号 | 结论文本直接渲染（`（依据日志 第 12 行…）`） |
| `promptVersion` / `snapshotEnabled` / `agentMode` / `logLevel` | 系统页「优化开关」卡（`/api/config` 驱动，15s 刷新） |
| 日志轮转与 jobId | 日志页 jobId 可点击跳转任务详情 |
| 故障归并（`/api/incidents`） | 新增「故障归并」页：按 incident 分组、任务跳转、已归并/全部筛选 |
| 任务归并关系（`Job.incidentId`） | 详情页「归并组」行，点进列表只看同组任务（`/jobs?incident=`） |
| 日志证据（`/api/jobs/{id}/snapshot`） | 详情页「日志证据」卡：格式、证据覆盖、合并时间线、关联键、黑匣子差异 |
| 诊断流程 | 详情页「诊断流程」卡：14 个阶段 + 4 处分支（triage 三叉 / 证据失败 / 路由歧义与未命中 / ACP 回退）；**只高亮实际走过的路径**，没走的分支是灰色虚线。数据来自事件流 + 快照，不新增请求 |

**规则**：

1. **不改 `apps/ui/`**。需要改就说明理由，由维护者统一做。
2. 后端新增字段必须**向后兼容**（`#[serde(default)]`），否则老前端会白屏。
3. 不要在前端重新推导后端已经给出的判断（如"是不是真问题""风险等级"）——单一事实来源在后端。

**为什么冻结**：前端只消费契约（`Job` / 快照 / SSE）。契约稳定后，前端改动只有在**新增可视化**时才必要；而异地优化主要动的是阈值、证据组装与分支选择，不需要碰 UI。

---

### 2.16 Incident 归并（off / shadow / on）

同一起故障常从多个渠道涌进来。规则很窄：**实体有交集 + 落在时间窗内** → 同一次 incident。

- `off`（默认）：不归并
- `shadow`：照常计算、日志记录"本应合并到哪个 incident"，但**不**给任务赋值——先观察误合并率
- `on`：任务带上 `incidentId`，`GET /api/incidents` 按它分组

实体由 `entity.rs` 抽取：别名优先（`entityAliases`：`订单库 → order-db`），再抽 ASCII 标识与中文服务名（`XX库/服务/网关/集群/缓存/数据库/队列/中间件`）；比较时按 `normalize()` 折叠大小写与 `-`/`_`，所以 `order-db`、`order_db`、`OrderDB` 是同一个实体。

进程重启后内存里的打开 incident 会从时间窗内的任务重建，不需要额外持久化。

**验收**：两个频道同时报同一服务 → `/api/incidents` 里 1 个 `merged:true` 的 incident、2 个 job；`shadow` 下两个 job 的 `incidentId` 都是空。

### 2.17 界面排版与可读性（2026-12 起）

低分辨率屏幕上 10–11px 的小字不可读。2026-12 做了两轮整体 `+1px`，并同步调整密度。

**字号基线**（`apps/ui/src/styles/*.css`）：

| 用途 | 字号 |
|---|---|
| 正文（`body`） | **15px** |
| 表格正文 / 导航项 | 14.5px |
| 表头 / 状态栏 | 12.5px |
| 辅助文字 `.meta-sm` | 13px |
| 详情右栏键值 / 元信息带 | 13–13.5px |
| 最小标签 | ≥ 11px |

**布局基线**：标题栏 46px、状态栏 30px、侧栏 226px、页面 padding 24/28、详情右栏 320px、表格单元格纵向 padding 11px。

**详情页头部**：面包屑 → 标题（右侧操作）→ **一条可换行的元信息带**（状态 / 触发 / 作者 / 时间 / SSE / triage / 归并组 / 日志类型 / 参考引用）。triage 的长理由只放在 tooltip；参考最多显示 4 条。目的：1440×900 下不用滚动就能看到诊断流程图。

**改字号时的注意事项**：

1. 先改 CSS，再改内联样式与 SVG 文字（`DiagnosisFlow.tsx`），否则会出现"这页大一号、那页小一号"。
2. 表格列宽是固定的，字号变大后 `问题摘要` 会更早截断——改完要检查任务列表。
3. 右栏列表不要用负 margin 贴边：字号一大，频道名会被卡片 `overflow: hidden` 裁掉（已踩过）。

### 2.18 MCP 接入与使用

**前提**：MCP 只在 `agentMode=opencode`（ACP）下生效。`skill` 模式不启动 agent，也就没有 MCP。

两条路都**已实测可用**（2026-12-13）：

| 方式 | 配法 | 生效时间 | 实测 |
|---|---|---|---|
| 客户端注入（新 MCP） | `POST /api/config` 的 `mcpServers` | 下一个任务 | `echo_echo` 被调用，返回 `ECHO: mcp-ok` |
| agent 预装（它自己的配置） | `<workspace>/.opencode/config/opencode/opencode.jsonc` 的 `mcp` 节 | 下一个 ACP 会话 | `pre_echo` 被调用，返回 `ECHO: pre-ok` |

#### 方式 A：客户端注入（推荐）

```bash
# 1. 写配置（env 是 ACP 的 [{name,value}] 数组；带鉴权的 server 用这个）
curl -X POST localhost:8021/api/config -H 'Content-Type: application/json' -d '{
  "agentMode": "opencode",
  "mcpServers": [
    { "name": "echo", "command": "node",
      "args": ["C:/abs/path/scripts/mcp-echo.mjs"], "env": [] }
  ]
}'

# 2. 确认模式（应为 opencode）
curl localhost:8021/api/health

# 3. 下一个任务生效，不需要重启引擎
# 4. 验证：发一条触发诊断的消息，问「调用 echo 工具，参数 text=ok，把返回原文告诉我」
#    事件里应出现 echo_echo，assistant 文本里应出现 ECHO: ok

# 5. 停用
curl -X POST localhost:8021/api/config -H 'Content-Type: application/json' \
  -d '{"mcpServers": []}'
```

#### 方式 B：agent 预装

```jsonc
// <workspace>/.opencode/config/opencode/opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "pre": { "type": "local", "command": ["node", "C:/abs/path/scripts/mcp-echo.mjs"], "enabled": true }
  }
}
```

下一个 ACP 会话生效（引擎不必重启）；`enabled: false` 即停用。鉴权参数放 `environment` 对象（opencode 本地 MCP 的字段，未实测）。

#### 注意事项

1. **全局配置不生效**：agent 的 `XDG_CONFIG_HOME` 指向 `<workspace>/.opencode/config`（见 §1.4/§9），用户全局的 `~/.config/opencode/opencode.json` 不会被读取；预装 MCP 必须写进上面那个隔离配置。
2. **工具名**：事件与 agent 输出里是 `<server>_<tool>`（如 `echo_echo`、`pre_echo`）。
3. **策略**：MCP 工具调用同样走策略引擎；未知 MCP 工具的类型可能被判成写操作，接生产 MCP 前先确认不会被 `never-ask` 误拦。
4. **只验证了 stdio**：`command` + `args` 的本地 MCP 已实测；远程/HTTP MCP、带鉴权的 `env` 未验证。
5. **验证脚本**：`scripts/mcp-echo.mjs` 是无依赖的 stdio MCP，只暴露一个 `echo` 工具。

#### 工具没出现时怎么查

| 现象 | 先查 |
|---|---|
| agent 完全没调 MCP 工具 | `GET /api/health` 的 `mode` 是否 `opencode`；`POST /api/agent/mode {"mode":"opencode"}` |
| 客户端注入没生效 | 配置是否真的写进去了（`GET /api/config` 的 `mcpServers`）；是否在**下一个任务**才验证 |
| 预装没生效 | 隔离配置路径是否正确；`command` 的绝对路径在该机器是否可执行 |
| 启动失败 | `workspace/logs/agentdesk.jsonl` 里的 `acp.stderr`；手动执行一遍 MCP 命令看是否报错 |

### 2.19 多类型日志的分工与利用

一份文件可能混有多种日志；`logpack` 先按格式解析，再给**每一行**打上类型（`kind`），类型同时参与**选行**和**prompt 配额**。

| 类型 | 识别方式 | 选行权重 | prompt 配额 | 诊断用途 |
|---|---|---|---|---|
| alert | 文件名含 alert/alarm，或内容以 `{"labels"` 开头 | **+6** | 全量（≤10 行） | 时间锚点、严重度、告警名 |
| fault | 文件名/内容含 panic/backtrace，或 `.err` | **+5** | 首尾各 4 行 | 异常栈、致命错误 |
| ops | 文件名含 audit/ops/deploy | **+4** | 含「发布/变更/重启/deploy/rollback/config」的行（≤10） | 疑似触发因素（发布、配置变更） |
| blackbox | 文件名含 blackbox/snapshot/ring | **+2** | 两份快照的 diff（≤20 行） | 状态变化（pool.active、restarts…） |
| json | 每行是含 level/msg 的 JSON | 0 | 含关联键的行（≤8，与 debug 合并） | 结构化字段、关联键 |
| debug | 兜底 | 0 | 含关联键的行（≤8） | 兜底上下文 |

**在流程里的位置**：

```
附件读取 → perception 判类型（风险提示）
        → logpack 逐行打 kind + 按类型分组（byKind）
        → context::rank_lines 按类型加权选行
        → render_logpack 按配额渲染（告警全量 / 崩溃首尾 / 变更行 / 黑匣子 diff）
        → prompt / 快照 / 证据卡
```

**已做 / 未做**：

| 项 | 状态 |
|---|---|
| 行级 `kind`、`byKind` 分组 | ✅ |
| 选行按类型加权 | ✅（alert 6 / fault 5 / ops 4 / blackbox 2） |
| prompt 按类型配额 | ✅（告警全量、崩溃首尾、变更行、黑匣子 diff） |
| `L2.kind_coverage` 断言 | ✅ |
| alert 时间锚定窗口 | ❌（仍按分数取，未按告警时间裁剪） |
| 关联键成组进 prompt | ❌（已有 correlation 统计，但同键行未打包） |
| 类型冲突检测（告警说 A、日志说 B） | ❌ |
| 规则按类型分派（SKILL.md 的 `type` 字段） | ❌ |

#### 后续待办（设计草案，暂不实现）

以下四项**不在当前排期**，等真实日志证明需要时再做；先记下意图、落点和验收，避免重复设计。

| 待办 | 意图 | 落点 | 验收 | 风险 |
|---|---|---|---|---|
| alert 时间锚定窗口 | 用首个告警的 `startsAt` 前后 5 分钟裁剪候选行，避免长日志淹没 | `context::build`：`rank_lines` 前按行级 `ts` 过滤 | 长日志任务的 prompt 只含窗口内行，`L1.loglines.has_error` 仍通过 | 时区/时钟偏差；无 alert 时退回全量 |
| 关联键成组 | 同一 `trace`/`req` 的入口、错误、超时行**整组**进 prompt，而不是按分数各取几条 | `logpack::build` 输出 `groups: key → 行索引`；`render_logpack` 按组渲染（≤3 组） | 一个 trace 的多条相关行同时出现；`L2.evidence_consistency` 不掉 | 组太大时需要截断策略 |
| 类型冲突检测 | 告警说"数据库不可用"，fault 里却有正常连接日志 → 输出"证据冲突"，降低置信度 | `perception` 或 `context` 生成 risk，进 prompt 与详情页风险横幅 | 构造矛盾样本能触发提示；正常多源不误报 | 规则容易误伤，需要真实样本校准 |
| 规则按类型分派 | `SKILL.md` 的 step 增加 `type: alert,fault`，只对适用类型的行跑正则 | `skills::parse_skill` 解析字段；`analyze` 接收 kind 向量并过滤 | 单测：debug 行不触发 fault 专用规则 | 无 `type` 字段时须默认"全部类型"，否则旧技能失效 |

**验证方式**：一次任务挂 5 个附件（alert / fault / ops / 2 份 blackbox），检查
`derived.logpack.byKind` 四类齐全，prompt 含「告警 / 崩溃 / 变更 / 黑匣子」四段，
`L2.kind_coverage` 通过。界面示例见 `screenshots/current/types-evidence.png`（JOB-2528，
格式栏显示 5 个来源、覆盖率 5/5）。

### 2.20 接入管理（设置页：代码库 + 聊天白名单）

入口：侧栏「管理 → 设置」（`/settings`）。两项都通过 `POST /api/config` 保存，打开页面即读
`GET /api/config`。

#### 代码库（诊断用）

| 字段 | 说明 |
|---|---|
| `name` | 必填且唯一；引用里会带这个名字 |
| `path` / `url` | 二选一：本地绝对路径，或 Git URL（首次检索时 clone 到 `workspace/repos/<name>`） |
| `branch` | 可选，只对 URL 有意义 |
| `kind` | `code` 或 `docs`（非法值会被修成 `code`） |

保存时后端会规范化：去空白、丢弃空名/重名/既无 path 又无 url 的条目、非法类型回退 `code`。
**路径当前不存在不会拒绝保存**（可能稍后才挂载），界面状态列显示「不可用」。

索引：知识检索按文件 mtime 增量重建，保存后**下一次检索**自动生效，不需要重启。卡片底部的
「测试检索」直接调 `GET /api/knowledge/search?q=...`，返回命中条数与 `path:line`。

#### 聊天白名单

| 条件 | 语义 |
|---|---|
| `users` 为空且 `channels` 为空 | 不限制（兼容升级） |
| `users` 非空 | 作者 **ID** 精确命中，或**显示名**命中 |
| `channels` 非空 | 频道名精确命中（缺 `#` 会自动补） |
| 两者都非空 | 用户与频道**都要**命中 |
| 显式列出的管理员 | 始终放行（`admin_users` 非空且命中） |

**注意**：`admin_users` 为空时 `is_admin()` 会放行所有人（单操作员模式），所以白名单的豁免
必须用「显式列出的管理员」判断；实现里已按此处理。

被拦下的消息不会建任务，但会：记一条 `warn` 日志、`GET /api/health` 的 `whitelistDenied`
加一、发一个 `whitelist_denied` 全局事件。`/命令` 不受白名单影响（仍由 `admin_users` 控制）。

#### 验证

```bash
curl -X POST localhost:8021/api/config -H 'Content-Type: application/json' -d '{
  "repos": [{"name":"order-api","path":"C:/src/order-api","kind":"code"}],
  "chatWhitelist": {"users":["U102"], "channels":["ops-db"]}
}'
curl "localhost:8021/api/knowledge/search?q=连接池&limit=3"
curl localhost:8021/api/health          # 看 whitelistDenied
```

---

## 3. 快速验证一个改动

```bash
npm run check                                          # 当前 157 用例 + 类型 + 锁
curl -X POST localhost:8021/api/config -H 'Content-Type: application/json' -d '{"agentMode":"skill"}'
curl -X POST localhost:8021/api/chat/demo              # skill 模式最快，不调模型
ls workspace/snapshots/
npm run eval                                           # 断言 + 报告
npm run burst                                          # 并发压测：10 条突发，验证上限没被绕过
```

输出里 `!` 是建议项（advisory），`✗` 是阻断项（critical）。`--strict` 时 critical 失败 → 退出码 1（CI 用）。

---

## 4. 边界：能改什么、不能改什么

### 4.1 可以改

| 类别 | 位置 |
|---|---|
| 配置值 | `POST /api/config`（不改代码） |
| 诊断知识 | `skills/*/SKILL.md` |
| 日志解析 | `logpack/parsers/*` |
| prompt 模板 | `promptVersion`（v1/v2 并存） |
| triage 特征与权重 | `triage.rs` |
| 评测语料 | `eval/cases/*.jsonl` |

### 4.2 不能改（要改先讨论）

| 不可变 | 原因 |
|---|---|
| 策略三态 `allow / deny / deny_redirect` | 审计契约依赖；加第四态历史裁决无法解释 |
| `pr-default` 兜底规则 | 空规则集必须等于拒绝，红线 |
| schema 迁移纪律（只追加、不改已发布步骤、可回滚） | 改历史步骤会让老数据被另一段逻辑执行 |
| 快照字段语义（可加不可改） | `eval/run.mjs` 依赖它 |
| `Engine::ingest` 是唯一消息入口 | 幂等在那里 |
| 事件 `seq` 单调 | SSE 重连依赖 |
| **终态顺序**：快照与回写必须先于「done 对外可见」 | 否则外部看到 done 立刻读快照/outbox 会偶发读不到（已踩过，测试连跑 5 轮才稳定） |
| 审计导出格式 | 对外契约 |

---

## 5. 配置面

### 5.1 现有分组（`GET /api/config` → `config`）

| 分组 | 字段 |
|---|---|
| agent | `agentMode` `agentCommand` `mcpServers` `sandboxAgent`（默认 true：agent 的 cwd 是任务沙箱） |
| 聊天 | `chatSource` `chatInbox` `chatOutbox` `chatPollMs` `debounceMs` `webhookUrl` |
| 知识 / 接入 | `docsDir` `repos[]` `knowledgeMaxFiles` `chatWhitelist` `kbIndex`（默认 true） |
| 结果 | `resultVisibility` `restrictedChannels[]` `redactOutput` `replyCommand` |
| 命令 | `adminUsers[]` `commandPrefix` |
| 日志 | `logLevel` `logMaxMb` `logKeep` |
| 运维 | `paused` `shutdownDrainMs` `notifyOnBlocked` `updateEndpoint` |
| 并发 | `maxConcurrentJobs`（默认 4，1~16） |
| triage | `triageMode`（off/shadow/on）`triageFireThreshold`（0.75）`triageCandidateThreshold`（0.40） |
| 去抖 | `debounceMs`（4000）`debounceAdaptive`（true）`debounceAttachmentMs`（800）`debounceMaxWaitMs`（10000） |
| 归并 | `incidentMerge`（off/shadow/on）`incidentWindowMs`（1800000）`entityAliases`（别名→规范名） |
| logpack | `logpackEnabled`（默认 true） |
| 历史库 | `historyMode`（off/shadow/on，默认 off）`historyFile`（history.jsonl）`historyTopK`（3）`historyMinScore`（2.0） |
| 技能路由 | `skillRouting`（strict/ambiguous，默认 ambiguous）`skillMargin`（0.25） |
| 评测 | `snapshotEnabled` |
| 快路径 | `fastPath`（默认 true：确定性结论先出，agent 结果随后覆盖） |

### 5.2 加一个配置项（三步）

```rust
// ① config.rs：字段 + 默认值
pub my_option: u64,
// ② validate_and_repair：越界修正并 notes.push(说明)
// ③ apply_patch：接受 camelCase 更新
if let Some(v) = patch.get("myOption").and_then(|v| v.as_u64()) { self.my_option = v; }
```

`GET /api/config` 自动带上（整体序列化）。

验证：`POST /api/config {"myOption":99999}` → 被修正，且 `/api/schema` 的 `configNotes` 有说明。

---

## 6. 快照与评测

### 6.1 快照

任务终态写 `workspace/snapshots/<jobId>.json`（`snapshotEnabled=false` 可关）。

| 字段 | 用途 |
|---|---|
| `input.{messages,attachments,question}` | 输入样本 |
| `derived.{skillId,kind,logLines,citations,toolCalls,triage,perception,logpack,evidence,incidentId,history,skillRouting,kbRebuiltFiles,slot,maxConcurrentJobs}` | 用了哪些证据、怎么判断的 |
| `derived.logpack.{formats,timeline,correlation,blackboxDiff,byKind,unstructured}` | 每行类型、时间线、关联键、黑匣子差异（`byKind` 是 prompt 类型配额的来源） |
| `prompt.{version,chars,text}` | **原文**，离线重放（skill 模式为空是合法的） |
| `timing.{ttfi,ttd,toolCalls,ttfc,debounceMs,kbMs}` | 过程指标（ACP 不暴露回合数，`turns` 已删除；`toolCalls` 是它的可用代理） |
| `result.{state,severity,verdict}` | 结论 |
| `feedback` | 候选 promote/dismiss 写入的人工标注；**离线复核标签在 `<repo>/eval/labels.jsonl`**，不进快照（重跑不丢） |

### 6.2 断言读什么

| 断言 | 读什么 | 级别 |
|---|---|---|
| `L1.snapshot.contract` | 五段齐全 | critical |
| `L1.prompt.saved` | ACP 任务 prompt 非空；skill 允许空 | critical/advisory |
| `L1.loglines.present` / `L1.loglines.bounded` / `L1.loglines.numbered` | `derived.logLines` 有行、有界（≤40）、带行号 | critical |
| `L1.loglines.has_error` | 是否选中错误行 | advisory |
| `L1.snapshot.parse` | 快照 JSON 能否解析（坏文件直接 critical） | critical |
| `L1.citations.present` | 知识路径任务确实带回了引用 | advisory |
| `L2.cite_rate` | 结论带 `path:line`/行号 | advisory |
| `L2.evidence_consistency` | 结论标识能否在证据中找到（幻觉代理） | advisory |
| `L2.debounce` | 去抖等待 ≤ 总上限（自适应去抖回归门禁） | advisory |
| `L2.kb_latency` | 检索耗时 ≤ 50ms（索引命中检查） | advisory |
| `L1.ttfi.present` | 首结论时间存在且 ≤ 2s | advisory |
| `L2.evidence_coverage` | 可用证据（附件 + 错误行）都进了 prompt | advisory |
| `L3.labeled` | 人工标注 ≥10 条才通过（不足时明说样本不足） | advisory |
| `L3.precision` | 根因正确率 ≥60%（仅有 ≥10 条标注时计算） | advisory |
| `L1.logpack.present` | 多附件时每个来源都被识别且有合并时间线 | advisory |
| `L1.triage.present` | 档位合法、分数在 0..1 | advisory |
| `L1.history.injected` | 快照有历史案例时，ACP prompt 必须含「历史相似案例」段；skill 模式豁免 | advisory |
| `L2.kind_coverage` | alert/fault/ops 有行时，prompt 每类至少含一条代表行（skill 模式豁免） | advisory |

### 6.3 加一条评测用例

1. 日志放 `eval/data/<文件名>`
2. `eval/cases/basic.jsonl` 追加一行：

   ```json
   {"id":"c-003","channel":"#ops-db","authorId":"U-eval-3","author":"eval",
    "text":"@AgentDesk 502，见附件","attach":"order-api.log"}
   ```

   | 字段 | 说明 |
   |---|---|
   | `text` | 必填，消息正文 |
   | `channel` | 会话频道，默认 `#ops-db` |
   | `authorId` | **会话键的一部分**；不填会全部并到 `U-eval`，用例互相干扰 |
   | `author` | 显示名（字符串），不是对象 |
   | `attach` | `eval/data/` 下的文件名；`--live` 会自动复制到 `<workspace>/logs/` |
   | `withLog` | 为 true 时让引擎生成一份 demo 日志（不需要样例文件） |

3. `node eval/run.mjs --live http://127.0.0.1:8021`

   `--live` 不调模型（用引擎当前模式），只负责把用例灌进去再断言快照。附件如果复制不到 `<workspace>/logs/`，任务会退化成"无日志咨询"——`--live` 会打印警告，别忽略。

现在没有金标，只能算过程指标与断言，**不能算精确率**。

### 6.4 离线重放

```bash
npm run eval -- --from <旧快照目录>
```

---

## 7. 改动纪律

1. **一次只改一层**（不要同时改行为与性能、不要跨阶段、不要顺手重构）
2. **提交必须带数字**（before/after 写进提交说明）
3. **新逻辑必须有开关**，默认值在"行为不变"一侧
4. 每次改完：`npm run check && npm run eval`

---

## 8. 任务配方

### 8.1 加一个日志 parser（P4 已落地）

现在只有 `engine/logpack/mod.rs` 一个文件，六类格式（含 JSON-lines）共用一套解析（按 `Format` 分派）。加一种格式：

1. 在 `Format` 里加变体，并在 `detect()` 里加识别规则（文件名 → 内容特征 → 兜底）
2. 在 `parse()` 的 `match format` 里加分支：填 `ts`/`level`/`text`
3. `eval/data/` 放一份真实样例，`logpack::tests` 加断言（行数、时间戳、关联键）
4. `npm run check`，再看 `npm run eval` 的 `L1.logpack.present`

**现成模板**：`Format::Json` 就是最近一次按这套流程加的（JSON-lines 应用日志）——detect 判断、parse 抽 `ts/level/msg`、扁平字段进关联键、坏行进 `unstructured`，可以照着改。
**附件读取**（编码/8MB 尾部裁剪）在 `engine/attachment.rs`，不在 logpack 里；新增格式不需要动它。

**别做的事**：不要在 `detect()` 里放宽到"含冒号就算 key:value"——时间戳 `2026-12-11T13:58:03Z` 也含冒号，会整份日志被误判成黑匣子（已踩过，`looks_like_kv` 就是为此加的）。
解析失败必须进 `meta.omitted`，**不静默丢弃**。

### 8.2 改 prompt 模板

新增 `promptVersion="v2"`，**不要直接改 v1**；两版并存对比；指标变好才切默认。

### 8.3 调 triage 阈值（P5 已落地）

前提：≥100 条带 `feedback` 的样本。先 `triageMode="shadow"` 只记录不改变行为，观察一周再放量。

样本从哪来：`triageMode="on"` 后，候选任务被 promote（`true_positive`）或 dismiss（`false_positive`）时自动写入 `Job.feedback`。`GET /api/candidates` 是人工入口。

调参顺序：
1. 先看 `band=fire` 但 `feedback=false_positive` 的样本 → 提高 `triageFireThreshold` 或补反向词
2. 再看 `band=ignore` 但事后确实是问题的样本（漏报，只能从聊天记录回捞）→ 降低阈值或补症状词
3. 每次只动一个阈值，用 `npm run eval` 对比 `L1.triage.present` 与误报率
4. 没有 ≥100 条样本之前**不要动阈值**——否则是在拟合噪声

### 8.3.1 标注与复核（L3 的数据来源）

```bash
npm run review -- --list 20                        # 最近 20 条，✓ 表示已标注
npm run review -- --show JOB-2401                  # 看结论与证据再决定
npm run review -- --set JOB-2401 true_positive "根因正确"
npm run review -- --set JOB-2402 wrong_root "把噪声当根因"
npm run review -- --stats
```

- 标签写进 `eval/labels.jsonl`（**不在快照里**）：快照会被重新生成，标签不能跟着丢。
- `eval` 读标签后产出 `L3.labeled` 与 `L3.precision`；**少于 10 条不计算精确率**，报告写"样本不足"。
- 标签只统计"有对应快照"的记录，旧标签不会虚增样本。
- 想清掉某条：`npm run review -- --unset JOB-2401`。

### 8.4 加知识引用

文档放 `docsDir` 或 `repos[]` → `POST /api/skills/reload` → 用 `/api/knowledge/search?q=` 验证命中。

---

### 8.5 新增一种日志类型（端到端 checklist）

> 这一节和 §8.6 是**留给异地 agent 独立完成**的两件事，互不依赖：
> §8.5 扩的是"日志内容怎么解析"，§8.6 扩的是"日志文件怎么读进来"。
> 先做哪件都行；顺序建议 8.5 → 8.6（8.5 会先积累样例与用例，8.6 直接复用）。

按顺序做，每步都有验收：

| # | 做什么 | 改哪 / 怎么验 |
|---|---|---|
| 1 | 放一份**真实脱敏**样例（正常行 + 错误行） | `eval/data/<name>` |
| 2 | 加枚举与字符串名 | `logpack/mod.rs`：`Format` 加变体 + `as_str()` |
| 3 | 加识别规则（文件名 → 内容特征 → 兜底） | `detect()`；**放在 `looks_like_kv` 之前**，否则 JSON 的冒号会被误判成黑匣子 |
| 4 | 加解析分支：`ts` / `level` / `text` / 关联键 | `parse()` 的 `match format` |
| 5 | 边角：坏行 → `unstructured`；无时间戳 → 继承上一行 | `parse()` |
| 6 | 同步感知层（否则界面会报"无法识别类型"） | `perception::classify()` |
| 7 | 补单测：识别 / 字段 / 坏行 | `logpack::tests`，`cargo test --lib logpack` |
| 8 | 加带附件的评测用例 | `eval/cases/basic.jsonl`（`attach` 字段，见 §6.3） |
| 9 | 跑真实链路 | `node eval/run.mjs --live http://127.0.0.1:8021` |
| 10 | 看证据质量 | 快照 `derived.logpack.formats` / `timeline` / `unstructured` |
| 11 | 文档同步 | `docs/log-analysis.md` 格式表 + §1.4 支持范围 |
| 12 | UI：默认**不做**（走快照/证据卡） | 需要展示再引用 §2.15 |

**验收**：真实样例端到端 `done`；`formats` 出现新类型；`unstructured` 可解释；`check` 绿、`eval` Pass。
**模板**：`Format::Json`（`49efcfd`）就是照这套加的，照抄改字段即可。

### 8.6 `.gz` 与轮转日志（异地 agent 独立完成）

范围先划清，避免做成无底洞：

| 子项 | 做不做 | 说明 |
|---|---|---|
| 单个 `.gz` 附件 | ✅ | 解压后走现有解析 |
| 多个轮转文件一起附（`app.log`、`app.log.1`、`app.log.2.gz`） | ✅ 已可用 | `logpack::merge` 按时间戳排序，多源合并本来就是它的工作 |
| 自动发现轮转兄弟文件 | ❌ | 需要目录访问与通配，会破坏"附件只能来自 `logs/`"的边界 |

实现步骤：

1. `Cargo.toml` 加 `flate2 = "=<版本>"`（**精确锁定**，`npm run verify:lock` 会校验）
2. `engine/attachment.rs`：按扩展名 `.gz` 分支，用 `GzDecoder` 流式解压
3. **解压上限**：最多读 `MAX_BYTES`（8MB），超出截断并写 note；防压缩炸弹
4. 解压后的字节复用 `decode()`（UTF-8/UTF-16/GBK 一样适用）
5. 非 `.gz` 保持"超 8MB 取尾部"；gz 不能尾部解压，这个语义差异要写进 note
6. 单测：正常解压 / 解压超限截断 / 损坏 gz 返回 Err
7. 集成：`attach: "app.log.gz"` → 任务 `done`，快照 `formats` 正确
8. 文档：§1.4 加一行，写清"解压上限"与"轮转文件请一并附上"

**验收**：`.gz` 端到端 `done`；损坏 gz → 任务 `Failed` 且写明原因；压缩炸弹不撑爆内存；`check` 绿。

### 8.7 历史诊断库（10k 弱监督语料）

> **状态**：已闭环（2026-12-13）——后端、语料生成、离线评测、界面展示都已完成。
> 但**检索基线未达 70% 门槛**（见文末），所以生产默认仍是 `off`。
> 设计取舍见 `docs/analysis-skill-routing-history.md`。

**定位**：历史库只提供"候选与先验"，不产出结论。先验只能参与技能路由排序，**不能越过规则证据**（step 命中 0 条的技能，prior 再高也不能当选）。

**数据格式**（JSONL，每行一条，字段可缺省）：

```json
{"id":"H-001","symptom":"订单库连接池打满 502","conclusion":"长事务占用连接，连接池耗尽","category":"pool-exhausted","at":1765000000000}
```

| 字段 | 说明 |
|---|---|
| `id` | 可缺省，缺省时自动编号 |
| `symptom` | 现象（必填，或 conclusion 必填） |
| `conclusion` | 当时的结论（**可能错**，只作参考） |
| `category` | 分类（可选；评测 Recall 靠它） |
| `at` | 毫秒时间戳（可选，用于时间切分） |

**加载与接口**：

| 项 | 说明 |
|---|---|
| 文件 | 默认 `<workspace>/history.jsonl`（`historyFile` 可改） |
| 启动 | `historyMode != off` 时自动加载；坏行跳过并计数 |
| 重载 | `POST /api/history/reload`（改完文件不用重启） |
| 状态 | `GET /api/history/stats` → `{count, mode, file}` |
| 检索 | ASCII 词 + 中文二元组 + 实体加权（BM25 变体），**不引入 embedding 依赖** |

**历史库的三种模式**

| `historyMode` | 行为 |
|---|---|
| `off` | 不读文件，完全不参与 |
| `shadow` | 计算先验并参与**技能路由排序**，但不写进 prompt |
| `on` | 额外把 top-k 案例写进 prompt v3：`## 历史相似案例（仅供参考，必须用本次日志验证）` |

**技能路由（随历史一起落地）**：`rank_skills()` 用四路信号打分——关键词（IDF 加权）、`steps` 正则在日志上的命中（×3）、历史先验（×1.5）、以及候选差；`skillRouting=ambiguous` 时歧义会写进事件与快照。路由结果落在 `derived.skillRouting`：`{chosen, ambiguous, margin, candidates:[{skillId,score,reasons}]}`。

**快照与界面**：`derived.history` 与 `derived.skillRouting` 已在快照里；详情页「日志证据」卡会展示历史案例（类别 / 现象 → 结论 / 分数）与技能路由结果（歧义时显示候选与分差）。

**语料生成与评测**：

```bash
node scripts/gen-history.mjs --count 10000 --out workspace/history.jsonl   # 合成 10k（可复现）
node scripts/gen-history.mjs --count 300   --out eval/data/history-sample.jsonl
npm run history -- --file workspace/history.jsonl                          # Recall@1/3/5 + MRR
```

生成的是**合成数据**（固定 seed + 固定基准时间），只用于验证管线，不代表真实分布。最后 10% 用**未在索引中出现过的措辞**，避免评测退化成模板记忆。

**当前基线（2026-12-13）**：

| 语料 | 索引/测试 | Recall@1 | Recall@3 | Recall@5 | MRR |
|---|---|---|---|---|---|
| 合成 10k | 9000 / 1000 | 68.2% | **69.0%** | 71.4% | 0.691 |
| 仓库样例 300 | 270 / 30 | 56.7% | 66.7% | 66.7% | 0.600 |

按方案门槛（Recall@3 ≥ 70%）**尚未达标**：`config-error`、`dns`、`upstream-timeout` 三类的测试措辞与索引措辞几乎不重叠，词法检索抓不住。结论：**在生产上继续用 `shadow`**，换真实语料并补语义召回（或给这三类补同义表达）后再评估 `on`。

**验收门槛**（进入 `on` 之前必须全过）：

1. 语料 10k 条；去重率 < 5%；分类法抽样一致率 ≥ 85%。
2. `eval/history.mjs` 的 **Recall@3 ≥ 70%**（离线，不调模型；低于 50% 直接停）。
3. 开 `on` 后金标准确率不低于 v2，且 `L2.history_grounded` 通过（新断言，待实现）。
4. 回归：`skillRouting` 歧义时，不得让没有 step 命中的技能当选。

---

## 9. 故障排查

> 具体症状查下表；**系统性失效模式、优先级与可加的检测信号**见 [failure-modes.md](failure-modes.md)。

| 症状 | 查什么 |
|---|---|
| 引擎起不来 | 8021 是否被占；`--headless` 首行报错 |
| 快照不落盘 | `snapshotEnabled`；日志搜 `snapshot` |
| `eval` 找不到快照 | `--from` 指定；或先跑一次诊断 |
| 诊断很慢 | 日志看 `timing`；ACP 默认 20s 超时；换 skill 模式对比 |
| ACP 总是 initialize timed out，`reader EOF after 0 lines` | 数据目录不可写（Bun logger 挂了）。用 `AgentDesk.exe --acp-probe` 复现；引擎已默认把 `XDG_*` 指到 `<workspace>/.opencode` |
| ACP 超时但 opencode.log 里有 `Free usage limit reached` | 免费额度用尽，与网络/权限无关，隔一段时间再跑 |
| 写操作没被拦 | 正常——见 §2.3；边界是 sandbox cwd |
| 子 agent 看不到 | 正常——见 §2.6 |
| 模型设置失败 | 值可能已下线——见 §2.7，逐个试 |
| eval 报 critical | 看 `eval/runs/<ts>.md` 明细 |

---

## 10. 交接检查清单

- [ ] `npm run check` 全绿（当前 157 用例，见输出）
- [ ] `npm run probe:acp -- --repeat 3` 已跑，`eval/runs/capabilities.json` 里三项关键能力有 `votes`
- [ ] `npm run burst` 通过（10 条突发，`running` 峰值 ≤ 上限、`waiting` 出现过）
- [ ] `<workspace>/.opencode` 可写（否则 ACP 会 `reader EOF after 0 lines`）
- [ ] `npm run review -- --stats` 记录了标注进度（`L3` 需要 ≥10 条）
- [ ] 若启用历史库：`npm run history -- --file <语料>` 有基线，并确认 `historyMode` 是 `shadow` 还是 `on`（§8.7 门槛）
- [ ] 若启用 MCP：按 §2.18 跑一次工具调用，事件里能看到 `<server>_<tool>` 与返回
- [ ] **已按 §2 确定本环境走哪条分支**，并写进交接报告
- [ ] `npm run eval` 有基线数字，时间戳记录在案
- [ ] 快照目录可写，`snapshotEnabled = true`
- [ ] 已读 §4 边界表
- [ ] 已读 §2.3（策略引擎边界）
- [ ] 沙箱目录确实是 agent 的 cwd，且只含本任务文件
- [ ] 两组开关默认值正确：`promptVersion`、`triageMode`（应为 `off` 或 `shadow`）
- [ ] §2.10 里"本环境失效的指标"已在交接报告里标注

---

## 11. 一句话

**先探测，按分支选路，再一次只改一层、每次都带数字。**
拿不出数字的改动，不要合；探测不出能力的假设，不要建。
