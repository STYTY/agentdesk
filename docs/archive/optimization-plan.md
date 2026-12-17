# 优化路线（执行级）

> **历史资料** · 本文按原版本保留。当前操作见[现场任务书](../site-adaptation.md)，后续计划见[演进路线](../roadmap.md)。

> **已汇总**：[optimization.md](optimization.md) 汇总了当时的设计；本文保留为更细的任务拆分底稿。

> 定位：本文是**怎么做、按什么顺序做**。
> 为什么这么做见 [`research-latency.md`](research-latency.md)；要做什么见 [`roadmap.md`](roadmap-legacy.md)。
> 状态：方案稿，**尚未实施**。

---

## 0. 路线总览

```
P0 基线 ──┬─▶ P1 证据进 prompt ──┬─▶ P7 预算/分层（实测暂缓）──▶ P8 因果边/图谱
          │                      │
          ├─▶ P2 检索加速 ───────┘
          │
          ├─▶ P3 并发与并行取证
          │
          ├─▶ P4 triage 三档（需影子期）
          │
          ├─▶ P5 识别链路提速
          │
          └─▶ P6 Incident 去重 + 实体表 ──▶ P8
```

**依赖关系的硬性约束**：

| 不先做 | 就不能做 | 原因 |
|---|---|---|
| P0 基线 | P1~P8 全部 | 没有 before/after 数字，所有优化都是自说自话 |
| P1 上下文包 | P7 结论复用、P8 图谱扩检索 | 它们都是往上下文包里加东西 |
| P2 检索索引 | P5 低延迟目标 | 每次检索 200ms 就达不到 p50 <500ms |
| P3 真并发 | P4 灰度放量 | 没有限流，放量等于打爆 |
| P6 实体表 | P8 图谱 | 图谱的节点就是实体 |

---

## 1. P0：基线（先决条件，约 2~3 天）

> 跳过这一步 = 后面所有"优化了 30%"都无法验证。

### P0.1 指标埋点

现在有结构化日志（`logging.rs`），但没有**业务指标**。

| 指标 | 定义 | 采集点 |
|---|---|---|
| `ttfi` | 消息到达 → 界面出现首个结论 | `ingest()` 记 `t0`；首个 `result` 事件记 `t1` |
| `ttd` | 消息到达 → 结论 confirmed | `run_job` 终态 |
| `agent_turns` | 单次诊断的 ACP 轮次 | `run_acp` 计数 |
| `tool_calls` | agent 发起的工具调用次数 | `on_acp_update` 过滤 tool_call |
| `permission_roundtrips` | 策略裁决次数（每次都是一次往返） | `on_acp_permission` |
| `prompt_tokens` | 送入模型的行数/字符数 | `build_prompt` 出口 |
| `kb_search_ms` | 知识检索耗时 | `knowledge::search` |

落点：

- `engine/logging.rs`：`Record.fields` 里加 `timing` 对象（已有能力，不用改结构）
- `engine/http.rs::metrics`：聚合出 p50/p95
- **不引入新的时序数据库**，从 JSONL 里算即可

### P0.2 评测集

```
desk/eval/
├─ cases.jsonl        # 100~200 条脱敏的真实消息
├─ labels.jsonl       # 人工标注
└─ run.mjs            # 跑批：起 headless 引擎 → 灌入 → 收集结论 → 对比标注
```

`cases.jsonl` 单条格式（复用现有 `ChatMessage`）：

```json
{ "id": "c-001", "channel": "#ops-db", "author": {"id":"U1","name":"张三"},
  "text": "@AgentDesk 订单库连接池打满", "attachments": [{"name":"api.log","path":"eval/data/api.log"}],
  "at": 1797000000000 }
```

`labels.jsonl`：

```json
{ "id": "c-001", "is_incident": true, "root_cause": "连接池耗尽",
  "expect_entities": ["order-db"], "severity": "critical" }
```

**标注从哪来**：先人工标 50 条，剩下 150 条用「当前系统的结论 + 人工修正」的方式补齐。不要等完美的标注规范，先跑起来。

### P0.3 全局开关

```rust
// config.rs
pub optimization: OptimizationConfig {
    pub mode: String,              // "off" | "shadow" | "on"
    pub prompt_version: String,    // "v1" | "v2"
    pub knowledge_index: bool,
    pub triage_mode: String,       // "off" | "shadow" | "on"
    pub incident_merge: bool,
    pub parallel_context: bool,
    pub model_tiering: bool,
}
```

**每一阶段都必须有独立开关**——这是整条路线的安全绳。

### P0.4 验收

```bash
npm run eval -- --baseline    # 产出 baseline.json
```

必须拿到一组数字：精确率 / 召回 / TTFI p50/p95 / TTD p50/p95 / token / 轮次。

**没有 baseline.json 就不许进 P1。**

---

## 2. P1：证据进 prompt（收益最大、成本最低，约 3~4 天）

### 2.1 为什么排第一

调研数据：因果接地类改动能把诊断时间降 63%，而这些改动的共同点是**让 agent 手上有证据**。我们现在的 prompt 只给日志前 40 行，其余全丢。

### 2.2 新增 `engine/context.rs`

```rust
pub struct ContextPack {
    pub summary: String,                    // 合并后的用户描述（≤500 字）
    pub skill_hits: Vec<SkillHit>,          // 技能命中：标题/次数/严重度
    pub log_lines: Vec<String>,             // 按异常度排序的 top-k（默认 20）
    pub citations: Vec<Citation>,           // 知识引用（≤5）
    pub similar: Vec<IncidentDigest>,       // 历史同类（≤2，P6 之后才有）
    pub deps: Vec<EntityEdge>,              // 依赖关系（≤10，P8 之后才有）
    pub readonly_tools: Vec<String>,        // 明确告知可用工具
}

pub fn build(engine: &Engine, job: &Job) -> ContextPack
```

### 2.3 日志行排序（替代硬截断）

现在：`log_text.lines().take(40)` —— 前 40 行，可能全是 INFO。

改成打分排序：

| 特征 | 权重 |
|---|---|
| 含 `ERROR` / `FATAL` / `panic` | 高 |
| 含技能匹配的正则（`skill.steps[].regex`） | 高 |
| 与用户描述的词重叠 | 中 |
| 含 traceid / 请求 ID | 中 |
| 含 `WARN` | 低 |
| 时间戳在末尾（越新越相关） | 微调 |

```rust
pub fn rank_lines(skill: &Skill, log: &str, question: &str, k: usize) -> Vec<String>
```

保留 ±2 行上下文（错误行单独的堆栈没有意义）。

### 2.4 prompt 模板 v2

```
## 现象
{summary}

## 已知特征（确定性分析结果，可信）
{skill_hits：标题 · 命中 N 次 · 严重度}

## 关键日志（按异常度排序，已去重）
{log_lines，带原始行号}

## 参考资料
{citations：path:line + 摘要}

## 历史同类
{similar：事件标题 + 结论摘要 + 时间}

## 依赖关系
{deps：order-api → depends_on → order-db}

## 可用工具（只读）
{read_file, grep, list_dir, terminal(只读命令)}

## 要求
- 只用上述只读工具取证
- 写操作会被策略引擎拒绝，不要尝试
- 结论必须引用具体日志行号或资料 path:line
```

最后一条「必须引用行号」是刻意的：**逼模型接地，抑制幻觉**，同时让结论可验证。

### 2.5 验收

| 指标 | 目标 |
|---|---|
| 根因命中率（eval 集） | 比 baseline 提升 ≥ 10 个百分点 |
| TTD p50 | −20% 以上 |
| prompt 字符数 | 不增加或略增（因为选得更精） |
| 结论中带引用比例 | ≥ 80% |

### 2.6 回退

`optimization.promptVersion = "v1"` 立即回到旧模板。两套模板并存至少两个版本。

### 2.7 风险

- **context rot**：证据越多不一定越好。所以有 k 上限，且要按相关度排
- 日志选错行 → 结论偏离。所以 `rank_lines` 要有单测（给定日志断言选出的行）

---

## 3. P2：检索加速（约 1~2 天）

### 3.1 现状

`knowledge::search()` 每次 `collect_files()` 全量扫目录 + 读文件 + 分词。400 文件约 100~300ms，且随文件数线性增长。

### 3.2 方案

```rust
// engine/knowledge.rs
pub struct Index {
    files: Vec<FileEntry>,          // path, mtime, bytes, tokens
    built_at: i64,
}
impl Index {
    pub fn ensure_fresh(&mut self, root: &Path);  // 只重读 mtime 变过的
    pub fn search(&self, terms: &[String], limit: usize) -> Vec<Citation>;
}
```

挂到 `Engine`：`knowledge_index: RwLock<Index>`。

- 启动时异步建索引（不阻塞引擎就绪）
- `POST /api/skills/reload` 时一并重建
- 单文件 >256KB 跳过（已有约束保留）

### 3.3 再加一层结果缓存

同样的（问题词 + 索引版本）→ 复用上次的 `Vec<Citation>`，TTL 10 分钟或索引变更即失效。

### 3.4 验收

- 检索 p95 < 50ms（400 文件）
- eval 集检索结果与「全量扫」一致（回归用例：同一查询比对新旧结果集）

### 3.5 回退

`optimization.knowledgeIndex = false`。

---

## 4. P3：并发与并行取证（约 2~3 天）

### 4.1 真并发上限（当前「4 槽位」是假的）

```rust
// Engine
pub slots: tokio::sync::Semaphore,   // maxConcurrentJobs，默认 4
```

在 `dispatch()` 里 `acquire()`，超出则排队（`JobState::Queued`），而不是起新会话。

同时校正误导性的显示：

```rust
// 之前：job.slot = active.len() % 4   ← 只是取模
// 之后：slot 由信号量实际许可决定
```

### 4.2 并行取证

`run_turn` 里现在串行做：解析日志 → skill 分析 → 检索 → （之后 P6/P8 还要加相似事件、依赖）。

改成：

```rust
let (skill_hits, citations, similar, deps) = tokio::join!(
    tokio::task::spawn_blocking(move || skills::analyze(&skill, &log)),
    search_task,
    similar_task,   // P6 后启用
    deps_task,      // P8 后启用
);
```

### 4.3 验收

- 突发 10 条消息：并发会话数 ≤ `maxConcurrentJobs`，其余排队
- 单任务取证阶段耗时从 (a+b+c) 降到 max(a,b,c)
- 无数据竞争（现有 69 用例 + 新增并发用例）

### 4.4 回退

`optimization.parallelContext = false`；调度退回「有多少跑多少」（仅测试用）。

---

## 5. P4：triage 三档（行为改变，必须影子先行，约 4~5 天 + 2 周观察）

### 5.1 这是唯一会改变「建不建任务」的阶段

前三个阶段不改变行为，只是更快更准。P4 开始会**少建任务**，所以必须谨慎。

### 5.2 实施顺序（不可颠倒）

```
① 实现 triage 打分（engine/triage.rs），只在日志里输出
② 影子模式跑 2 周，收集 score 分布 + 最终人工判定
③ 用真实数据定阈值（不要拍脑袋用 0.75/0.40）
④ on 模式只对 10% 频道生效
⑤ 观察一周，无异常再放到 50% / 100%
```

### 5.3 数据结构

```rust
pub struct Triage {
    pub score: f32,
    pub band: Band,          // Ignore | Candidate | Fire
    pub reasons: Vec<String>,
    pub entities: Vec<String>,
    pub model: String,       // "rules" | "llm:xxx"
}
```

`Job` 增加 `triage: Option<Triage>`；`JobState` 增加 `Candidate`。

### 5.4 候选状态的完整生命周期

```
候选产生 → 界面「疑似事件」卡片
   ├─ 运维点「诊断」   → 升级为 Job
   ├─ 运维点「误报」   → 归档 + 写入标注（这就是评测数据来源）
   └─ 2 小时无操作     → 自动归档
```

**误报按钮是整条路线的数据引擎**——没有它，P6/P7 的调参就没有依据。

### 5.5 验收

| 指标 | 目标 |
|---|---|
| 自动开工精确率 | ≥ 90% |
| 漏报率 | ≤ 5% |
| 候选转化率 | 20~40% |
| 任务总量 | 下降（噪声被挡在候选） |

### 5.6 回退

`optimization.triageMode = "off"` → 完全回到「关键词命中即建任务」。**必须保证这条路径永远可用。**

---

## 6. P5：识别链路提速（约 2 天）

### 6.1 推送接入

`POST /api/chat/send` 已存在。让聊天工具 webhook 直接打进来：

```
webhook → /api/chat/send → ingest() → （P4 的 triage）→ 建任务/候选
```

轮询保留兜底，间隔从 3s 放宽到 10s。

### 6.2 自适应去抖

替代固定 4s（`conversation.rs::due()`）：

| 条件 | 行为 |
|---|---|
| 带附件 | 500ms 后 flush |
| 出现堆栈 / traceid / 错误码 | 立即 flush |
| 末尾是「?」且无附件 | 继续等 |
| 其他 | 固定窗口 |
| 总上限 | 10s 强制 flush |

### 6.3 验收

- 推送路径 TTFI p50 < 500ms
- 含去抖 p95 < 2s
- 不出现「消息还没发完就开始诊断」（用用例覆盖：连发 3 条 → 只建 1 个任务）

---

## 7. P6：Incident 去重 + 实体表（约 5~7 天）

### 7.1 实体表

```sql
entities(id TEXT PK, type TEXT, canonical TEXT, aliases TEXT, meta TEXT);
-- type: service | db | cache | queue | host | runbook | skill | incident
```

抽取优先级：**配置登记 → 正则 → 模型（可选）**。

配置里加：

```json
{ "entityRegistry": [
  { "type": "db", "canonical": "order-db", "aliases": ["订单库","orderdb","orderdb-prod"] },
  { "type": "service", "canonical": "order-api", "aliases": ["订单服务","orderapi"] }
] }
```

### 7.2 Incident 表

```sql
incidents(id TEXT PK, title TEXT, state TEXT, first_seen INTEGER, last_seen INTEGER,
          entities TEXT, summary TEXT, root_cause TEXT);
incident_evidence(incident_id, kind, msg_id, attachment_path, at);
jobs.incident_id  -- 外键
```

### 7.3 入组规则

```rust
pub fn should_join(job: &Job, inc: &Incident) -> Option<f32> {
    // 1) 实体重叠 ≥ 1
    // 2) 时间窗 ≤ 30 分钟 或 共享 traceid
    // 3) 症状集合重叠 ≥ 2
    // 分数 = 实体重叠数 * 2 + 症状重叠数
}
```

并入后：**只追加证据，不起新任务**；给 incident 发一条 `evidence_added` 事件，界面在原结论下追加。

### 7.4 必须做「拆开」

```
POST /api/incidents/{id}/split  { "jobIds": ["JOB-2"] }
```

自动合并出错时运维能纠正——**没有这个控件就不要上线合并**。

### 7.5 验收

- 同一事件跨两个频道 → 1 个 incident、1 个 job
- 重复任务率 < 5%
- 拆开后数据完整可分

### 7.6 回退

`optimization.incidentMerge = false` → 每条消息独立建任务（回到现状）。

---

## 8. P7：思考预算与模型分层（**实测暂缓**）

> **2026-12 实测结论**（[acp-findings.md](../acp-findings.md)）：
> - `effort`（思考档位）可以设置，但 2×2 样本下**没有可测量的延迟差异**（max 反而略快）
> - `session/set_config_option(model)` 对 `configOptions` 里列出的模型**全部报 model not found**
>
> 因此本节**优先级下调为"待后端支持"**，不要在此投入。想要分层的替代路径：agent 侧配置文件或环境变量，需另外验证。

### 8.1 分档

| 场景 | 模型档位 | 依据 |
|---|---|---|
| triage 分类 | 最小思考档 / 小模型 | 只需要判断"是不是问题" |
| 常规诊断（skill 命中明确） | 中档 | 证据齐全，不需要长链推理 |
| 疑难（skill 未命中 / 结论低置信） | 高档 | 唯一值得付深度推理价格的地方 |

### 8.2 快慢双路径

```
消息 → triage → skill 分析（毫秒）
   ├─ 命中 critical 且特征明确 → 立刻给「初步结论」（provisional）
   │                              ACP 后台跑，完成后升级为 confirmed
   └─ 否则 → 直接 ACP，界面显示「诊断中」
```

**关键**：结论卡片必须区分 `provisional` / `confirmed`。不能让运维把初步判断当定论。

### 8.3 结论复用

新事件命中历史事件（实体 + 症状相似）且新日志无新增异常类型 → 直接引用旧结论 + delta 说明。

### 8.4 验收

- TTFI p50 < 2s
- token −30%
- 完成时间 p50 < 15s
- provisional 被 confirmed 推翻的比例 < 15%（太高说明初步判断不可信）

---

## 9. P8：因果边与图谱（约 5~7 天，按效果决定是否继续）

### 9.1 边表

```sql
edges(src, dst, type, weight, evidence, updated_at,
      PRIMARY KEY(src, dst, type));
-- type: depends_on | runs_on | documented_by | caused_by | resolved_by
```

### 9.2 先做三个查询，证明有用再往下

| 查询 | 用途 |
|---|---|
| 依赖闭包 | 把检索范围从「全库」缩到「服务 + 2 跳依赖」 |
| 别名归一 | 提升 P6 的合并准确率 |
| 事件相似 = 共享邻居数 | 比文本相似度稳 |

### 9.3 只有三个查询都证明有效，才做「图谱扩检索」

把 1~2 跳邻居的日志/文档加进 `ContextPack.deps` 和 `citations`。

### 9.4 停止条件（很重要）

**任一条件成立就停在这一阶段，不上图谱**：

- 依赖闭包没让检索结果更相关
- 事件相似度没有比文本相似度更准
- eval 集根因命中率提升 < 3 个百分点

图数据库（Neo4j 等）**不在本路线内**——几千节点 SQLite 递归 CTE 足够。

---

## 10. 横切纪律

### 10.1 每一步都必须

1. 有独立开关，可一键回退
2. 跑 `npm run check`（69 用例）+ `npm run eval`
3. 把 before/after 数字写进提交说明
4. **一次只改一层**——不许「顺手重构」

### 10.2 提交粒度

```
feat(p1): context pack into prompt
  baseline: precision 0.72 / TTD p50 21.3s / tokens 1.8k
  after:    precision 0.81 / TTD p50 14.1s / tokens 1.9k
```

数字进提交说明，未来回看时不用翻 eval 日志。

### 10.3 测试补齐（每阶段配套）

| 阶段 | 必须新增的用例 |
|---|---|
| P1 | `rank_lines` 选行正确；prompt 包含必要段落；引用行号存在 |
| P2 | 索引结果 == 全量扫结果；mtime 变化触发重读 |
| P3 | 并发上限生效；取证并行不串数据 |
| P4 | 打分边界；band 分档；影子模式不改行为 |
| P5 | 连发 3 条只建 1 个任务；带附件提前 flush |
| P6 | 该合/不该合；跨频道；拆开后可分 |
| P7 | 分档选择；provisional→confirmed 状态迁移 |
| P8 | 依赖闭包；别名归一；相似度 |

---

## 11. 时间与收益估算

| 阶段 | 相对工期 | 主要收益 | 风险 |
|---|---|---|---|
| P0 基线 | 2~3 天 | 使后续可度量 | 无 |
| P1 证据进 prompt | 3~4 天 | **质量最大单点提升** | 低 |
| P2 检索加速 | 1~2 天 | 延迟 −150ms | 低 |
| P3 并发与并行 | 2~3 天 | 防雪崩 + 取证提速 | 低 |
| P4 triage 三档 | 4~5 天 + 2 周观察 | 误报下降、任务量下降 | **中高（改变行为）** |
| P5 识别提速 | 2 天 | TTFI 进 1s | 低 |
| P6 Incident | 5~7 天 | 重复任务 −90% | 中 |
| P7 预算/分层 | 3~4 天 | token −30%、TTFI <2s | 中 |
| P8 因果边 | 5~7 天 | 检索收敛、准确率 | 中（易过度设计） |

**累计约 5~7 周**（不含 P4 的 2 周观察期）。如果只做 P0+P1+P2，约 **1 周**即可看到质量与延迟的明显改善。

---

## 12. 如果只有 3 天

按这个顺序砍：

1. **只做 P0.1（指标）+ P1.3（prompt 模板 v2）**
2. 日志行排序用最简版本：优先 ERROR 行 + 前后各 1 行，取 20 行
3. 知识引用直接复用现有 `knowledge::search` 的 top-3

这三步不需要新建模块、不动架构，但能立刻验证「证据进 prompt 到底有没有用」这个最关键的假设。

**如果这一步都测不出改善，后面 P4~P8 全部要重新评估。**

---

## 13. 风险登记

| 风险 | 影响 | 缓解 |
|---|---|---|
| eval 集样本偏差（只有 100 条） | 指标不可信 | 标注集随灰度持续扩充；每阶段重跑 |
| prompt 变长导致 context rot | 质量反而下降 | 严格 k 上限；A/B 对比 prompt v1/v2 |
| 影子期太短导致阈值定错 | 误报或漏报 | 至少 2 周；用真实 score 分布定阈值 |
| 自动合并 incident 出错 | 运维失去信任 | 「拆开」控件 + 默认保守阈值 |
| 新逻辑互相干扰，无法定位 | 调优困难 | 每阶段独立开关 + 一次只改一层 |
| 只做「让它想得少」 | 收益有限（−28% vs −63%） | 严格按 P1 优先的顺序，不要跳步 |

