# 多日志定位分析设计

> **历史资料** · 本文按原版本保留。当前操作见[现场任务书](../site-adaptation.md)，后续计划见[演进路线](../roadmap.md)。

> **已汇总**：[optimization.md](optimization.md) §5.2 是精简版设计；本文保留完整数据结构与示例走查。

> 定位：如何从**打包好的多类日志 + 用户描述的现象**出发，稳定地定位到根因。
> 关联：证据怎么喂进模型见 [`optimization-plan.md`](optimization-plan.md) P1；验收标准见 [`eval.md`](eval.md)。
> 状态：设计稿，未实施。

---

## 0. 一句话

**五类日志的价值密度差两个数量级。把它们平铺着交给模型是浪费上下文；正确做法是在客户端做确定性预处理，只把「已经对齐、已经关联、已经差分」的几百行证据交出去。**

---

## 1. 问题

用户给一份日志包，通常包含：

| 类型 | 典型文件名 | 内容 |
|---|---|---|
| 操作日志 | `ops.log` / `audit.log` | 谁在什么时候改了什么、发布了什么 |
| debug 日志 | `debug.log` / `app-debug.log` | 完整调用链、参数、耗时 |
| JSON 应用日志 | `*.jsonl` / 每行一个 `{"level","msg"}` | 结构化程度最高，时间戳/级别/请求 id 都在字段里；**已由 `Format::Json` 支持** |
| 告警日志 | `alerts.json` / `alertmanager.json` | 何时哪个指标超阈值 |
| 黑匣子日志 | `blackbox.log` / `ring.log` | 环形缓冲里最近的运行状态 |
| 故障日志 | `fault.log` / `crash.log` / `stderr.log` | panic、栈、退出原因 |

体量差异极大：debug 可能几 GB，告警可能十几条，黑匣子几 MB 但是**滚动覆盖**的。

直接把这些丢给模型会同时踩三个坑：上下文腐烂、成本爆炸、跨源关系丢失。

---

## 2. 并行能力边界（先确认协议事实）

这一节决定"并行该放在哪一侧"。

### 2.1 ACP 规范怎么说（文档层面）

| 事实 | 出处 |
|---|---|
| **v1 已稳定子会话**：客户端声明 `clientCapabilities.subagents`；agent 用 `subagent_update` 在父会话上宣告子会话，子会话的消息/计划/工具调用带自己的 `sessionId` 作为普通 `session/update` 到达 | [subagents stabilized](https://agentclientprotocol.com/announcements/subagents-stabilized) |
| **v2 基线强制处理**：没有 capability 开关，所有客户端都必须处理子会话 | [ACP v2 preview](https://agentclientprotocol.com/announcements/acp-v2-preview) · [subagents 规范](https://agentclientprotocol.com/protocol/v2/draft/subagents) |
| **v1 允许一条连接上多个并发会话** | ACP v1 架构文档 |
| `session/fork` 是**未稳定**能力（分叉相同历史做不同分支） | [acp-go-sdk](https://pkg.go.dev/github.com/coder/acp-go-sdk)（标注 UNSTABLE） |
| opencode 的 Task 工具会 spawn 子 agent，但其 ACP 适配层曾有"不转发子会话事件"的问题 | [opencode#21801](https://github.com/anomalyco/opencode/pull/21801) |

**结论**：规范层面能力存在，但**是否真的并行、开几个，完全由 agent 实现决定**，跨 agent 不可移植。

> **本地实测（2026-12，opencode 1.19.4）**：`task` 工具确实会派生子 agent 并执行，但**对客户端完全不可见**——无新 `sessionId`、无 `subagent_update`、子 agent 的 token 也不上报。详见 [acp-findings.md](../acp-findings.md)。

### 2.2 我们的现状（两个真实缺口）

```
acp.rs:297   initialize 的 clientCapabilities 里没有 subagents
mod.rs       fn on_acp_update(&self, job_id: &str, u: Value) 忽略 sessionId
```

后果：即使 agent 开了子会话，子会话事件也会被**平铺记到父任务上**，界面与审计分不出谁做的。

### 2.3 三种并行方案对比

| 方案 | 谁控制并行 | 可审计 | 成本可归因 | 可移植 | 定位 |
|---|---|---|---|---|---|
| **A. 客户端多会话** | 我们（`Semaphore`） | ✅ 每会话独立 job | ✅ | ✅ | **主力** |
| **B. agent 内部子 agent** | agent | 部分 | ❌ | ❌ | 机会性增强 |
| **C. `session/fork`** | 我们触发 | ✅ | ✅ | ❌ 未稳定 | 仅评估 |

### 2.4 一个容易忽略的副作用

子 agent 的每次工具调用同样会走 `session/request_permission`。在 never-ask 策略下我们能同步裁决，但**权限往返次数会乘以子 agent 数量**——而 `L2.roundtrips` 正是我们用来度量"prompt 里先验是否足够"的指标，子 agent 会让它失真。

**因此：默认不启用子 agent。**

---

## 3. 五类日志的分工

按**在因果链上的位置**分工，而不是按文件类型：

| 日志类型 | 提供什么 | 角色 | 典型体量 | 缺失后果 |
|---|---|---|---|---|
| **告警** | 何时、哪个指标、什么阈值 | **时间锚点** | 小 | 不知道从哪一刻开始看 |
| **故障** | 栈、错误码、退出原因 | **硬证据** | 小 | 无法确认故障形态 |
| **操作** | 谁在何时改了什么 | **因果候选** | 中 | 系统事故常见根因 |
| **黑匣子** | 故障前最近状态 | **时间分辨率最高** | 小 | 拟合不出前后变化 |
| **debug** | 调用链、参数、耗时 | **机制细节** | 巨大 | 无法验证因果链 |

### 最关键的一条

**大部分系统性故障的根因在「操作日志」里，而它最常被当成无关文件忽略。**

只有告警 + 故障日志，结论会停在"连接池打满"——那是**现象**，不是根因。加上操作日志才可能得到"13:55 有人把 max_pool_size 从 200 改成 50"。

---

## 4. 三个难点

| 难点 | 表现 | 处理策略 |
|---|---|---|
| **时间不同步** | 各源时钟偏差、时区不同，无法对齐事件 | 统一 UTC + 偏移校正 + 输出相对时间 |
| **标识不统一** | 有的日志有 traceId，有的只有主机名；pod 名会变 | 分层关联键，找不到就降级 |
| **量级悬殊** | debug 几 GB，告警几十条 | 锚点切片 + 定向抽取，**不对 debug 做全量** |

---

## 5. 处理流水线

```
① 归一化 → ② 时间对齐 → ③ 锚点切片 → ④ 关联键串联
        → ⑤ 异常打分 → ⑥ 前后 diff → ⑦ 证据包
                          ↓
              交给模型的是 ⑦（几百行），不是原始日志
```

### 5.1 ① 归一化

统一结构：

```rust
pub enum LogKind { Alert, Fault, Ops, Blackbox, Debug }  // logpack::Format 另有 Json（JSON-lines）

pub struct LogLine {
    pub ts: i64,                 // UTC 毫秒（已校正偏移）
    pub raw_ts: String,          // 原始时间串，便于回溯
    pub source: LogKind,
    pub level: Level,            // debug|info|warn|error|fatal
    pub msg: String,
    pub fields: BTreeMap<String, String>,  // 解析出的结构化字段
    pub trace: Option<String>,
    pub entity: Option<String>,  // service / db / host
    pub line_no: u32,            // 原始行号（结论要引用它）
}
```

每种日志一个 parser，可独立替换：

```rust
pub trait LogParser: Send + Sync {
    fn kind(&self) -> LogKind;
    fn detect(&self, path: &str, head: &str) -> bool;
    fn parse(&self, path: &Path) -> Vec<LogLine>;
}
```

**识别顺序**：先按文件名/扩展名（`*.json` 且含 `alerts`），再按内容特征（含 `panic`/`stack backtrace` → Fault；含 `user=`/`action=` → Ops；含循环序号 → Blackbox）。

### 5.2 ② 时间对齐

```rust
pub struct ClockOffset { pub source: LogKind, pub offset_ms: i64 }
```

| 步骤 | 做法 |
|---|---|
| 1. 收集同一事件在多个源出现的时刻（同 traceId、同请求 ID） | 跨源配对 |
| 2. 计算每对的时间差 | `Δ = ts_a − ts_b` |
| 3. 取中位数作为该源的偏移 | 抗个别异常值 |
| 4. 全部转 UTC，应用偏移 | 统一坐标系 |

**输出一律用相对时间**：`T−5m12s`、`T+0`。理由：

- 人眼对齐更快
- 模型对相对时间的推理更稳（绝对时间戳容易算错）
- 跨时区不会错

### 5.3 ③ 锚点切片

```rust
pub struct Window { pub anchor: i64, pub before: i64, pub after: i64 }
```

**锚点定义**（按优先级）：

1. 最早的 **Fault** 日志时刻（比告警更接近真实起点）
2. 第一条 **Alert** 时刻
3. 用户描述里的时间（若可解析）

**窗口按类型分别设定**：

| 类型 | 窗口 | 理由 |
|---|---|---|
| Alert | 全量 | 本来就小 |
| Fault | 全量 | 硬证据，不能漏 |
| Ops | `[T−30m, T]` | 变更只可能在过去 |
| Blackbox | `[T−2m, T+30s]` | 环形缓冲，取故障前后 |
| Debug | **先不取** | 等 ④ 拿到关联键后定向抽取 |

### 5.4 ④ 关联键串联（决定成败）

| 优先级 | 键 | 提取方式 | 说明 |
|---|---|---|---|
| 1 | `traceId` / `requestId` | 正则 `trace[_-]?id[=:]\s*(\w+)` | 最强，能拉出完整链路 |
| 2 | 变更单号 / 部署 ID | Ops 日志字段 | 变更与告警之间的桥 |
| 3 | 实体 + 时间窗 | 服务名/db 名/主机名 + ±2min | 无 traceId 时的主力 |
| 4 | 用户/会话 ID | 应用日志字段 | 仅用户态问题 |
| 5 | 日志模板相似度 | 归一化后比对 | 最后兜底 |

**拿到 traceId 之后才回抽 debug**：

```rust
pub fn extract_by_trace(lines: &[LogLine], trace: &str, cap: usize) -> Vec<LogLine>
```

这就是「debug 巨大但不全看」的解法——**定向抽取，不是扫描后截断**。

### 5.5 ⑤ 异常打分（不靠模型）

| 特征 | 权重 | 计算 |
|---|---|---|
| **模式从未出现过**（新模式） | 5 | 与历史模板库比对（首次出现加分最多） |
| **频次突变** | 4 | 同模板 60s 内计数 / 基线计数 |
| 错误级别 | 3 | fatal > error > warn |
| 与用户描述词重叠 | 2 | 分词交集 |
| 距锚点 < 60s | 1 | 时间衰减 |

**「新模式检测」比关键词匹配强得多**：故障往往表现为一个以前没出现过的日志模板。

模板归一化：把数字、UUID、IP、时间戳替换为占位符，得到稳定模板。

```rust
fn template(msg: &str) -> String {
    // "connection 192.168.1.5:5432 timed out after 12000ms"
    // → "connection <ip> timed out after <num>ms"
}
```

### 5.6 ⑥ 前后 diff（黑匣子的核心用法）

黑匣子是环形缓冲，**价值不在内容，而在差分**。

```rust
pub struct BlackboxDiff {
    pub before: BTreeMap<String, String>,  // T−30s 最后一条正常记录的关键字段
    pub after: BTreeMap<String, String>,   // T+0 第一条异常记录
    pub changed: Vec<FieldChange>,
}

pub struct FieldChange {
    pub field: String,
    pub from: String,
    pub to: String,
    pub delta_numeric: Option<f64>,  // 能算差值就算
}
```

算法：

1. 在黑匣子里找锚点前最后一条 `level <= warn` 的记录 → `before`
2. 找锚点后第一条 `level >= error` 的记录 → `after`
3. 两者字段取并集，逐字段比较
4. 输出变化，数值字段附 delta

典型输出只有几十 token，但往往直接就是根因证据：

```
wait_queue:      0 → 47          (+47)
active:        182 → 199         (+9.3%)
last_deploy:     — → 13:55       (新增)
```

### 5.7 ⑦ 证据包

```rust
pub struct LogEvidence {
    pub symptom: Vec<LogLine>,       // Alert ≤5 + Fault ≤10
    pub changes: Vec<LogLine>,       // Ops，锚点前 30min，≤20
    pub trace: Vec<LogLine>,         // 按 traceId 抽的 debug，≤50
    pub blackbox_diff: BlackboxDiff,
    pub timeline: Vec<Anchor>,       // 归一后的关键时间点
    pub meta: EvidenceMeta,          // 每段「为什么选它」
}

pub struct EvidenceMeta {
    pub time_corrections: Vec<ClockOffset>,
    pub correlation: CorrelationUsed,   // 用了哪一级关联键
    pub omitted: Vec<String>,           // 明确告诉模型「哪些被跳过了」
    pub new_patterns: Vec<String>,      // 首次出现的模板
}
```

### 5.8 为什么要有 `meta`

`meta` 是给模型看的**置信度提示**：

- "时间已校正：ops 源落后 3 秒" → 模型不会怀疑时间线
- "关联键：traceId（最强）" → 模型知道证据链完整
- "已跳过：debug 的 2.3GB 中仅保留该 trace 的 47 行" → 模型不会以为这是全部
- "新模式：3 个模板首次出现" → 模型优先怀疑它们

**没有 meta，模型会假设"看到的即全部"，从而过度自信。**

---

## 6. 示例走查

> 现象：`#ops-db` 有人报「订单接口 502，从 13:58 开始」

### 6.1 各步产出

| 步骤 | 输入 | 产出 |
|---|---|---|
| ① 归一化 | 5 个文件 | 12,481 条 `LogLine`（debug 占 12,000+） |
| ② 时间对齐 | 跨源同 traceId | `order-api` 节点慢 3.2s，已校正 |
| ③ 锚点切片 | — | 锚点 `13:58:01`；Ops 取 13:28~13:58；黑匣子取 13:56~13:58:31 |
| ④ 关联 | traceId `a3f9…` | 从 debug 抽出 47 行调用链 |
| ⑤ 打分 | — | 新模式 2 个：`PoolTimeout`、`hikari pool exhausted` |
| ⑥ diff | 黑匣子 | `wait_queue 0→47`、`active 182→199` |
| ⑦ 证据包 | — | 约 180 行 |

### 6.2 五类日志各自的贡献

| 类型 | 贡献了什么 |
|---|---|
| 告警 | 锚点：`pg_connections_used > 95%` @13:58:01 |
| 故障 | 硬证据：`PoolTimeout` 栈指向 HikariCP @13:59:12 |
| **操作** | **根因候选**：13:55 `config_change max_pool_size 200→50` by `deploy-bot` |
| debug（定向） | 机制：该 trace 13:58:03 开始排队，等待 12.0s 后超时 |
| 黑匣子 | 状态变化：wait_queue 从 0 变 47 |

### 6.3 结论

```
根因：13:55 连接池上限从 200 调整为 50，容量不足
证据链：
  13:55 ops: max_pool_size 200→50
  13:58:01 alert: 连接数 95%
  13:58:03 debug(trace a3f9): 请求开始排队
  13:59:12 fault: PoolTimeout
  黑匣子: wait_queue 0→47
建议：回滚该配置变更到 200（需人工执行，写操作受策略限制）
```

**注意**：没有操作日志这一步，结论会停在"连接池打满"——现象，不是根因。

---

## 7. 并行策略

### 7.1 默认：单会话 + 预切证据

绝大多数情况下日志总量经切片后只有几百行，**单次会话足够**。这样：

- 结论内部自洽（不会两个子 agent 给出矛盾结论）
- 成本可归因
- 审计简单

### 7.2 并行抽取（不是并行推理）

真正的并行应该发生在**客户端**、且是确定性的：

```rust
let (alerts, faults, ops, blackbox, debug) = tokio::join!(
    parse_alerts(paths[0]),
    parse_faults(paths[1]),
    parse_ops(paths[2]),
    parse_blackbox(paths[3]),
    parse_debug_head(paths[4]),   // 只扫头部做类型识别
);
```

这是**毫秒到秒级**的并行，不需要模型，也不产生不确定性。

### 7.3 何时才 fan-out 到多会话

| 条件 | 做法 |
|---|---|
| 证据总量 > 单上下文 60% | 按日志域拆 2~3 个会话，各自产出结构化结论 |
| 需要验证多个互斥假设 | 每会话一个假设，**必须先给统一证据包**，只改提问 |
| 单一域内部就需要长时间探索 | 让 agent 自己决定（子 agent），我们只观测 |

### 7.4 fan-out 的硬约束

**每个会话必须输出结构化 JSON，客户端机械合并。禁止拼接散文。**

```json
{
  "hypothesis": "配置变更导致连接池容量不足",
  "confidence": 0.86,
  "evidence": [
    { "source": "ops",    "line": 118, "ts": "T-3m", "quote": "max_pool_size 200→50" },
    { "source": "fault",  "line": 42,  "ts": "T+1m", "quote": "PoolTimeout" }
  ],
  "refutes": [],
  "needs": ["确认该变更是否已回滚"]
}
```

合并规则：

1. 证据引用必须能在 `LogEvidence` 里找到，找不到的**整条丢弃**（防幻觉）
2. 结论互相矛盾时，进入"未决"，交给人或追加取证
3. 置信度不取平均，取**证据支撑数量**加权

---

## 8. 代码落点

### 8.1 新增模块

| 文件 | 职责 | 依赖 |
|---|---|---|
| `engine/logpack/mod.rs` | 类型识别、调度 parser、产出 `LogPack` | 无 |
| `engine/logpack/parsers/*.rs` | 五类日志各一个 parser | 无 |
| `engine/logpack/time.rs` | 时钟偏移估计与校正 | 无 |
| `engine/logpack/correlate.rs` | 关联键提取与串联 | 无 |
| `engine/logpack/anomaly.rs` | 模板归一化、新模式检测、打分 | 无 |
| `engine/logpack/blackbox.rs` | 环形缓冲 diff | 无 |
| `engine/context.rs` | `LogEvidence` → prompt 证据包 | logpack |

### 8.2 必须同时修的现有缺陷

**多附件只保留最后一个**：

```rust
// mod.rs:581-596
for att in &conv.attachments() {
    let content = std::fs::read_to_string(&path)...;
    let facts = skills::parse_file(...);
    ...
    log_text = content;      // ← 覆盖！五个附件只有最后一个进 prompt
    log_name = att.name.clone();
}
```

这就是"给一份五类日志包"场景下**第一个必须修的 bug**：现在传 5 个文件，模型只看到最后一个。

改成 `LogPack` 聚合：

```rust
pub struct LogPack {
    pub files: Vec<ParsedFile>,      // 每个附件一条
    pub lines: Vec<LogLine>,         // 合并后的归一化流水
    pub evidence: Option<LogEvidence>,
}
```

### 8.3 与其它模块的接口

```rust
// context.rs
pub fn build(engine: &Engine, job: &Job, pack: &LogPack) -> ContextPack;

// run_turn 里
let pack = logpack::load(&self.workspace, &conv.attachments())?;
let evidence = logpack::analyze(&pack, &conv.text(), &skill)?;
let prompt = build_prompt(&skill, &evidence);
```

---

## 9. 分阶段实施与验收

指标 ID 定义见 [`eval.md`](eval.md)。

| 阶段 | 内容 | 验收（L1/L2） |
|---|---|---|
| **S1** | 修 `log_text` 覆盖 bug；`LogPack` 聚合多附件 | `L1.prompt.complete` 含全部附件摘要 |
| **S2** | 五类 parser + 类型识别 | 每类至少 3 个样例解析正确（单测） |
| **S3** | 时间对齐 + 锚点切片 | 构造 3 个不同时钟偏差的样例，校正后事件顺序一致 |
| **S4** | 关联键 + 定向抽 debug | 给定 traceId，抽出的行全部含该 trace |
| **S5** | 黑匣子 diff | diff 输出字段变化与人工比对一致 |
| **S6** | 证据包进 prompt | `L1.prompt.complete` 100%；`L2.evidence_coverage` 100% |
| **S7** | 新模式检测 + 打分 | 注入 5 种已知故障，新模式全部被识别 |
| **S8** | 客户端多会话（可选） | 并发上限生效；合并结果无矛盾 |

**S1~S6 不需要模型就能验证**，这是这条路线最划算的部分。

---

## 10. 反模式

| 反模式 | 问题 |
|---|---|
| 把五类日志拼成一个巨大文本 | context rot + 成本爆炸 |
| debug 日志全量扫描后截断前 N 行 | 截掉的很可能是故障时刻 |
| 用绝对时间戳 | 模型算时间差容易错，跨时区更乱 |
| 不做时间校正直接对齐 | 时钟差 3 秒就能让因果顺序反掉 |
| 忽略操作日志 | 结论会停在现象层 |
| 黑匣子只看内容不做 diff | 白扔了它最大的价值 |
| 让模型自己"在日志里找" | 它没有随机访问能力，只会瞎猜 |
| 子 agent 输出散文再拼接 | 结论矛盾无法裁决 |
| 没有 meta 就交证据 | 模型会假设"看到的即全部"，过度自信 |

---

## 11. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 解析器覆盖不全，新日志格式解析失败 | 证据缺失 | 解析失败要显式记录并进 `meta.omitted`，不静默丢弃 |
| 时间校正估错 | 因果顺序反 | 中位数 + 只在配对 ≥3 时启用 |
| 关联键全都拿不到 | 退化成"看前 N 行" | `meta.correlation` 标明用了哪一级，让结论降置信度 |
| 模板归一化过粗 | 新模式检测失效 | 保留原始 msg，模板只用于计数 |
| 证据包太大 | 反而更慢 | 每段都有上限，总数控制在 200 行内 |

---

## 12. 附：日志类型识别规则（初始版）

| 类型 | 文件名特征 | 内容特征 |
|---|---|---|
| Alert | `alert*`, `alertmanager*` | JSON 含 `labels`/`annotations`/`alerts` |
| Fault | `fault*`, `crash*`, `stderr*`, `*.err` | 含 `panic`/`thread '.*' panicked`/`backtrace`/`segfault` |
| Ops | `ops*`, `audit*`, `change*`, `deploy*` | 含 `user=`/`actor=`/`action=`/`changed`/`rev` |
| Blackbox | `blackbox*`, `ring*`, `snapshot*` | 连续序号/固定宽度字段/短时间跨度 |
| Debug | `debug*`, `app*`, `*.log`（兜底） | 高频时间戳 + 低级别为主 |

识别优先级：**文件名 → 内容特征 → 兜底为 Debug**。

---

## 13. 一句话总结

**并行不是目的，"证据齐、可解释、少轮次"才是。**

真正的并行应该发生在客户端的解析与关联（确定性、毫秒级），而不是让 agent 分头猜。子 agent 只在"单上下文装不下"时才有价值——而现在我们的问题是证据太少，不是太多。


