# 优化实现

> **历史资料** · 本文按原版本保留。当前操作见[现场任务书](../site-adaptation.md)，后续计划见[演进路线](../roadmap.md)。

> 本文记录早期优化方案及其设计依据。
> 底稿（保留原始数据与引用）：[roadmap](roadmap-legacy.md) · [research-latency](research-latency.md) · [optimization-plan](optimization-plan.md) · [eval](eval.md) · [log-analysis](log-analysis.md) · [acp-findings](../acp-findings.md)。
> 状态：方案定稿，**未实施**。

---

## 0. 目标

让诊断**又快又准**，且在证据不足时**不乱报**。

拆成四个可度量的目标：

| 目标 | 指标 | 现状 | 目标 |
|---|---|---|---|
| 认得快 | `L2.ttfi` 消息→首个可见结论 | ~7s+（轮询 3s + 去抖 4s） | p50 < 2s |
| 判得准 | `L3.precision` 自动开工中真问题占比 | 未测 | ≥ 90% |
| 医得深 | `L3.rootcause` 根因命中 | 未测 | ≥ 70% |
| 不白跑 | `L2.tokens` / `L2.ttd` | 单次 ~20s | token −30%，p50 < 15s |

---

## 1. 实测约束（先读这一节，它推翻了三个原计划）

2026-12 用 `scripts/probes/` 对 opencode 1.19.4 实测，结论直接改变实施路线：

| 实测结论 | 对原计划的影响 |
|---|---|
| **策略引擎不是拦截器**：`bash`/`read`/`task` 实际执行，权限请求 **0 次** | 「写操作会被拒」是**无法兑现的承诺**，必须改文案；真正的边界是 **sandbox cwd** |
| **`effort` 无效果**：low 均值 5691ms vs max 3882ms（2×2，max 反而更快） | P7 的思考预算分级**暂缓** |
| **模型切换可用但列表会漂移**：部分值（beam-free/glm）报 not found，`big-pickle` 可成功设置 | P7 的模型分层**可行**，但必须逐个试、且在目标环境用 `probe:acp` 确认 |
| **子 agent 不可见**：`task` 会跑子 agent，但无新 sessionId、无 `subagent_update`，token 不上报 | 并行**只做客户端多会话**；放弃子 agent 观测 |
| **并发会话可用**：一条连接 2 会话，事件按 sessionId 交错 | 并行主路径成立 |
| **`session/fork` 可用** | 多假设可复用同史 |
| **prompt 缓存生效**：`cachedReadTokens 7936` vs `inputTokens 179~497` | 优化重点不是省 token，而是**给对证据** |

**一句话**：不要再去优化"让模型想得少"或"让 agent 自己并行"，这两条在当前后端都不成立。**把证据准备好，是唯一确定有效的事。**

> 上面是**本地**实测。换环境后这些结论可能变，**先跑 `npm run probe:acp`，再按 [handbook.md §2 能力分支矩阵](handbook.md#2-能力分支矩阵) 选择路线**——同一个阶段在不同分支下改法不同。

---

## 2. 现状基线（代码事实）

| 事实 | 位置 | 后果 |
|---|---|---|
| prompt 只含「技能描述 + 日志前 40 行」 | `mod.rs::build_prompt` | 已算出的引用/历史/实体全部丢弃 |
| 多附件**只保留最后一个** | `mod.rs:594` `log_text = content` | 传 5 个日志文件，模型只看到最后一个 |
| 「4 槽位」是取模显示 | `mod.rs` `slot = len % 4` | 无真实并发上限 |
| 检索每次全量扫盘 | `knowledge.rs::search` | 400 文件 ~100~300ms |
| 轮询 3s + 固定去抖 4s | `config.rs` | 识别延迟 ~7s 起步 |
| 只有 69 个单测 | `tests/engine.rs` | 守得住逻辑，守不住效果 |

### 必须最先修的两处

```rust
// ① mod.rs:594 —— 多附件覆盖
log_text = content;            // → 改为 LogPack 聚合

// ② mod.rs:1356 —— 无法兑现的承诺
"注意：任何写操作都会被策略引擎拒绝，请只用只读方式取证。"
```

第 ② 处还有配套的一句**给运维看的**（`mod.rs:709`）：

```rust
"…never-ask 策略下写操作全部自动拒绝，0 次人工介入。"
```

这两句都要改成陈述事实 + 声明统计口径，而不是承诺。

---

## 3. 决策记录（为什么这么做）

| 决策 | 依据 | 后果 |
|---|---|---|
| **证据前置 > 让模型少想** | 业界因果接地 −63% TTD，抑制过度思考仅 −28% 开销 | P1 排第一 |
| **不微调** | 新事实准确率 37%，且增加幻觉 | 知识走上下文，不走权重 |
| **不上图数据库** | 几千节点 SQLite 递归 CTE 足够 | 图谱只到"边表 + 三个查询" |
| **不做向量库（暂）** | 先量出词法检索的召回上限 | 词法 + 索引缓存先上 |
| **并行只在客户端** | 子 agent 黑盒、成本不可归因 | 多会话 + 信号量 |
| **triage 先采集后调参** | 没有标注就没有阈值 | 影子模式 2 周 |
| **sandbox 是安全边界** | policy 只在 agent 上报时生效 | 文案改正，沙箱补强 |

---

## 4. 度量标准

### 4.1 四层

| 层 | 回答什么 | 需模型 | 需标注 | 频率 |
|---|---|---|---|---|
| **L0** 正确性 | 逻辑有没有坏 | 否 | 否 | 每次提交 |
| **L1** 确定性断言 | 组装出来对不对 | 否 | 否 | 每次提交 |
| **L2** 过程指标 | 快了/省了/接地了没有 | 部分 | 否 | 每次跑批 + 线上 |
| **L3** 效果指标 | 结论准不准 | 是 | 是 | 每周/发布前 |

**L3 不得进 CI**（慢、贵、不稳定）。

### 4.2 指标表

| ID | 定义 | 门禁 |
|---|---|---|
| `L1.prompt.complete` | prompt 含现象/技能命中/日志行/引用/工具清单 | =100%，Block |
| `L1.loglines.error` | 选出的日志行至少含 1 条 ERROR/堆栈 | =100%，Block |
| `L1.loglines.bounded` | ≤k 行且每行带原始行号 | Block |
| `L1.retrieval.stable` | 新索引结果 == 全量扫结果 | 全等，Block |
| `L1.concurrency.cap` | 并发会话 ≤ `maxConcurrentJobs` | Block |
| `L1.entities.normalized` | 别名都归一到 canonical | =100%，Block |
| `L2.ttfi` | 消息→首个可见结论 | ↓ Warn >10% |
| `L2.ttd` | 消息→结论 confirmed | ↓ Block >10% |
| `L2.tokens` | 单事件 token | ↓ Warn >10% |
| `L2.tool_calls` | 单次诊断 tool_call 次数 | ↓ Warn >10% |
| `L2.ttfc` | 首个 tool_call 前是否已有结论 | ↑ Warn |
| `L2.cite_rate` | 结论含 `path:line`/行号的比例 | Block <80% |
| `L2.evidence_consistency` | 结论中实体/数字**不在证据里**的比例 | Block >10% |
| `L2.evidence_coverage` | prompt 含四类必需证据的比例 | Block =100% |
| `L3.precision` | 自动开工中真问题占比 | Rollback −5pp |
| `L3.recall` | 真问题被发现的比例 | Rollback −5pp |
| `L3.rootcause` | 根因命中 | Rollback −5pp |
| `L3.candidate_conv` | 候选升级为任务的比例 | 20~40% Warn |

> **`L2.evidence_consistency` 是唯一的自动幻觉检测**：结论里的实体/数字必须能在证据中找到。不需要人判。
> ~~`L2.roundtrips`（权限往返）~~ 已废弃：实测 agent 不上报，恒为 0。

### 4.3 判定规则

| 条件 | 动作 |
|---|---|
| L0 或 L1 任一失败 | **Block**（不许合并） |
| L2 退化 >10% 且无解释 | **Block** |
| `evidence_consistency` >10% | **Block**（在编造） |
| L3 precision 下降 >5pp | **Rollback** |
| 提升 <5% 但新增依赖/维护面 | 不采纳（"不值得做"判定） |

### 4.4 单次改动的准入清单

- [ ] L0 全绿；[ ] L1 全绿；[ ] L2 有 before/after 数字
- [ ] 有独立开关可一键回退；[ ] 有机制解释；[ ] 回退方式写在提交里

**缺任一项视为未完成。**

### 4.5 数据契约（快照）

每次诊断落一份快照，供重放/标注/回归：

```json
{
  "schemaVersion": 1, "jobId": "JOB-2403", "at": 0,
  "input":   { "messages": [], "attachments": [] },
  "derived": { "triage": {}, "skillHits": [], "logLines": [], "citations": [], "entities": [] },
  "prompt":  { "version": "v2", "chars": 1832, "text": "..." },
  "timing":  { "ttfi": 812, "ttd": 15340, "kbMs": 23, "turns": 3, "toolCalls": 2, "ttfc": true },
  "result":  { "state": "done", "severity": "critical", "verdict": "...", "citedLines": [], "citedPaths": [] },
  "feedback": null
}
```

硬约束：`prompt.text` **原文保存**（否则无法重放）；`feedback` 由人工填 `true_positive`/`false_positive`；脱敏用 `redact_secrets`（**保留路径**）。

---

## 5. 核心设计

### 5.1 证据包（替代"日志前 40 行"）

```rust
pub struct ContextPack {
    pub summary: String,              // 合并后的用户描述（≤500 字）
    pub skill_hits: Vec<SkillHit>,    // 技能命中：标题/次数/严重度
    pub log_lines: Vec<Line>,         // 按异常度排序 top-k（默认 20，带行号）
    pub citations: Vec<Citation>,     // 知识引用 ≤5
    pub similar: Vec<IncidentDigest>, // 历史同类 ≤2（P6 后）
    pub deps: Vec<EntityEdge>,        // 依赖 ≤10（P8 后）
    pub readonly_tools: Vec<String>,  // 明确告知可用工具
    pub meta: EvidenceMeta,           // 时间校正/关联键/跳过项/新模式
}
```

**日志行排序**（替代硬截断）：含 `ERROR/FATAL/panic`（高）> 命中技能正则（高）> 与描述词重叠（中）> 含 traceId（中）> `WARN`（低）> 时间接近锚点（微调）。每条保留 ±2 行上下文。

**prompt v2 结构**：

```
## 现象        {summary}
## 已知特征    {skill_hits：标题·命中N次·严重度}
## 关键日志    {log_lines，带行号}
## 参考资料    {citations：path:line + 摘要}
## 历史同类    {similar}
## 依赖关系    {deps}
## 可用工具    {readonly_tools}
## 约束        沙箱说明 + 只读要求 + 明确"工具调用不保证被拦截"
## 要求        结论必须引用具体行号或 path:line
```

最后一条是故意的：**逼模型接地**，让结论可验证。

### 5.2 多日志流水线

五类日志按**因果链位置**分工：

| 类型 | 角色 | 窗口 |
|---|---|---|
| 告警 | **时间锚点** | 全量 |
| 故障 | 硬证据 | 全量 |
| **操作** | **因果候选**（最常被忽略） | `[T−30m, T]` |
| 黑匣子 | 时间分辨率最高 | `[T−2m, T+30s]` |
| debug | 机制细节（巨大） | **不预取**，按 traceId 定向抽 |

七步流水线（全在客户端，确定性）：

```
① 归一化 → ② 时间对齐 → ③ 锚点切片 → ④ 关联键串联
        → ⑤ 异常打分 → ⑥ 前后 diff → ⑦ 证据包
```

**关键点**：

- **时间对齐**：同一事件跨源配对 → 时间差中位数作偏移 → 统一 UTC → 输出用 `T−5m` 相对时间
- **关联键优先级**：`traceId` > 变更单号 > 实体+时间窗 > 用户ID > 模板相似
- **黑匣子只做 diff**：锚点前最后一条正常 vs 锚点后第一条异常，逐字段比较（`wait_queue 0→47` 这类输出往往直接是根因）
- **新模式检测**：模板归一化后与历史比对，**首次出现的模板**是强信号

**没有操作日志，结论会停在现象层**（"连接池打满"而不是"13:55 有人把 max_pool_size 改成 50"）。

### 5.3 triage 三档

```
score < 0.40        忽略（记日志可回溯）
0.40 ≤ score < 0.75 候选 Candidate（不烧 agent，界面出现「疑似事件」）
score ≥ 0.75        自动开工
```

特征（全部可解释）：症状词(+) / 实体命中(+) / 证据结构(++) / 会话信号(+) / 反向词(−−) / 语用(疑问+假设、复读)(−) / bot 自激(硬过滤)。

输出必须带 `reasons[]`，进日志也进界面。

**候选态是数据采集器**：升级/误报各点一次，就是一条标注。

### 5.4 Incident 去重

```sql
incidents(id, title, state, first_seen, last_seen, entities, summary, root_cause)
incident_evidence(incident_id, kind, msg_id, attachment_path, at)
jobs.incident_id
```

入组（三条同时）：实体重叠 ≥1 / 时间窗 ≤30min 或共享 traceId / 症状重叠 ≥2。

并入后**只追加证据，不起新任务**。

**必须配 `POST /api/incidents/{id}/split`**——自动合并错了运维要能纠正，没有拆分控件就不要上线合并。

### 5.5 并行策略（按实测裁剪）

| 场景 | 用什么 | 理由 |
|---|---|---|
| 默认 | **单会话 + 预切证据** | 最便宜、结论自洽 |
| 证据量大 | 客户端**并行解析**（`tokio::join!`） | 确定性，毫秒级 |
| 多假设 | **客户端开 2~3 个会话** | 我们开的，可限流可审计 |
| 同证据不同问法 | **`session/fork`** | 继承历史与缓存 |
| 上下文装不下 | fan-out 子 agent | ⚠️ 放弃观测与成本归因 |

**fan-out 硬约束**：每个会话输出结构化 JSON（假设 + 证据引用 + 置信度），客户端**机械合并**；证据引用在 `LogEvidence` 里找不到的**整条丢弃**。禁止拼接散文。

真并发上限：`Semaphore(maxConcurrentJobs)`，默认 4；超出排队而非并发起会话。

---

## 6. 分阶段实施

> 每阶段：**改哪些文件 / 验收 / 回退**。一次只改一层，不许"顺手重构"。

### P0 基线（2~3 天）

| 项 | 内容 |
|---|---|
| 改动 | `logging.rs` 加 `timing` 字段；`http.rs::metrics` 聚合 p50/p95；新建 `eval/`（cases / labels / run.mjs） |
| 额外 | **全局开关组** `optimization: {mode, prompt_version, knowledge_index, triage_mode, incident_merge, parallel_context}` |
| 验收 | 产出 `eval/runs/baseline.json`：精确率/召回/TTFI/TTD/token |
| 回退 | 不改变行为，无需回退 |

**没有 baseline 不许进 P1。**

### P1 证据进 prompt（3~4 天）★ 最高收益

| 项 | 内容 |
|---|---|
| 改动 | 新增 `engine/context.rs`；改 `build_prompt(&ContextPack)`；修 `mod.rs:594` 多附件覆盖；**改正两处误导文案** |
| 验收 | `L1.prompt.complete`=100%；`L2.cite_rate` ≥80%；`L2.ttd` −20% |
| 回退 | `optimization.promptVersion = "v1"` |

### P2 检索加速（1~2 天）

| 项 | 内容 |
|---|---|
| 改动 | `knowledge::Index`（mtime 缓存）；结果缓存 TTL 10min |
| 验收 | `L1.retrieval.stable` 全等；检索 p95 <50ms |
| 回退 | `optimization.knowledgeIndex = false` |

### P3 并发与并行取证（2~3 天）

| 项 | 内容 |
|---|---|
| 改动 | `Semaphore` 真限流；`tokio::join!` 并行取证；修正 `slot` 显示 |
| 验收 | `L1.concurrency.cap` 不超出；突发 10 条不炸 |
| 回退 | `optimization.parallelContext = false` |

### P4 多日志流水线（5~7 天）

| 项 | 内容 |
|---|---|
| 改动 | 新增 `engine/logpack/{mod,parsers,time,correlate,anomaly,blackbox}.rs` |
| 验收 | 每类 parser 3 个样例解析正确；注入 5 种故障，新模式全部识别 |
| 回退 | 解析失败必须进 `meta.omitted`，**不静默丢弃** |

### P5 triage 三档（4~5 天 + 2 周观察）

| 项 | 内容 |
|---|---|
| 改动 | `engine/triage.rs`；`JobState::Candidate`；`GET /api/candidates` + promote/dismiss；界面「疑似事件」 |
| 顺序 | ① 只写日志 → ② 影子 2 周 → ③ 用真实分布定阈值 → ④ 10%→50%→100% |
| 验收 | `L3.precision` ≥90%；漏报 ≤5%；候选转化 20~40% |
| 回退 | `triageMode = "off"` → 回到"命中即建任务"（**这条路必须永远可用**） |

### P6 识别提速（2 天）

| 项 | 内容 |
|---|---|
| 改动 | `POST /api/chat/send` 接 webhook；`conversation::due()` 自适应去抖（带附件 500ms / 有堆栈立即 / 疑问句继续等 / 总上限 10s）；轮询放宽到 10s |
| 验收 | `L2.ttfi` p50 <500ms（推送路径）；连发 3 条只建 1 个任务 |
| 回退 | `webhookEnabled = false` 回轮询 |

### P7 Incident 去重 + 实体表（5~7 天）

| 项 | 内容 |
|---|---|
| 改动 | `entities` / `edges` 表（schema v4/v5）；`engine/incident.rs`；入组规则；**拆分控件**；跨频道合并 |
| 验收 | 同一事件跨两频道 → 1 incident 1 job；重复任务率 <5% |
| 回退 | `incidentMerge = false`（不影响单任务流程） |

### P8 因果边与图谱（5~7 天，按效果决定）

| 项 | 内容 |
|---|---|
| 改动 | 从日志连接串/仓库配置抽 `depends_on`；三个查询：依赖闭包、别名归一、事件相似=共享邻居数 |
| 验收 | 三个查询都证明有用才进"图谱扩检索" |
| **停止条件** | 依赖闭包没缩检索范围 / 相似度不如文本 / 根因提升 <3pp → **停** |
| 不做 | 图数据库（几千节点 SQLite 足够）、图谱可视化先不做 |

### 暂缓（实测否决）

| 项 | 原因 |
|---|---|
| ~~P7 思考预算分级~~ | `effort` 无可测差异（max 反而更快） |
| ~~模型分层~~ | `set_config_option(model)` 全部失败 |
| ~~子 agent 并行~~ | 黑盒且成本不上报 |

替代路径：agent 侧配置文件/环境变量切换模型（待验证，见附录 C）。

---

## 7. 时间与优先级

| 阶段 | 工期 | 主要收益 | 风险 |
|---|---|---|---|
| P0 基线 | 2~3d | 使后续可度量 | 无 |
| **P1 证据进 prompt** | 3~4d | **质量最大单点** | 低 |
| P2 检索加速 | 1~2d | −150ms | 低 |
| P3 并发/并行 | 2~3d | 防雪崩 | 低 |
| P4 多日志 | 5~7d | 证据质量 | 中 |
| P5 triage | 4~5d + 2 周 | 误报↓、任务↓ | **中高** |
| P6 识别提速 | 2d | TTFI <500ms | 低 |
| P7 Incident | 5~7d | 重复任务 −90% | 中 |
| P8 图谱 | 5~7d | 检索收敛 | 中（易过度设计） |

**累计 5~7 周**；只做 P0+P1+P2 约 **1 周** 即可看到质量与延迟明显改善。

**若只有 3 天**：只做 P0.1（指标）+ P1 的 prompt v2，日志行用最简版（ERROR 行 ±1 行，取 20 行）。若这一步测不出改善，**后面全部要重新评估**。

---

## 8. 反模式与停止条件

### 反模式

| 反模式 | 问题 |
|---|---|
| 说"优化了 30%"却拿不出 before/after | 无法验证 |
| 只测准确率不测延迟 | 我们要解决的是延迟 |
| 评测集 == 调参集 | 过拟合，上线必崩 |
| 用 LLM 当裁判且不校准 | 两层不确定性 |
| 放宽阈值让门禁变绿 | 作弊 |
| 合成数据上升为生产指标 | 外部效度为零 |
| 把 L3 放进 CI | 慢/贵/不稳 |
| 无开关的大改动 | 出事无法回退 |
| 一次提交既优化又重构 | 指标无法归因 |
| 五类日志拼成一个大文本 | context rot + 成本爆炸 |
| debug 全量扫后截断前 N 行 | 截掉的往往是故障时刻 |
| 用绝对时间戳做跨源对齐 | 时钟差 3s 就能让因果顺序反掉 |
| 忽略操作日志 | 结论停在现象层 |
| 黑匣子只看内容不做 diff | 白扔最大价值 |
| 拼接子 agent 的散文结论 | 矛盾无法裁决 |

### 停止条件

| 情况 | 判断 |
|---|---|
| 连续两轮改动 L2/L3 都没动 | 假设错了，换方向 |
| 提升 <5% 却增加维护面 | 不采纳 |
| 图谱三个查询都没让引用更相关 | 不上图谱 |
| 某个改动无法被 L1 断言覆盖 | 先补断言，不推进 |

**"无法度量"等于"不该做"。**

---

## 附录 A：新增模块与数据结构

| 文件 | 职责 |
|---|---|
| `engine/context.rs` | `ContextPack` 组装 |
| `engine/logpack/mod.rs` | 类型识别、调度 parser |
| `engine/logpack/parsers/*.rs` | 五类日志各一个 |
| `engine/logpack/time.rs` | 时钟偏移估计与校正 |
| `engine/logpack/correlate.rs` | 关联键提取与串联 |
| `engine/logpack/anomaly.rs` | 模板归一化、新模式检测、打分 |
| `engine/logpack/blackbox.rs` | 环形缓冲 diff |
| `engine/triage.rs` | 特征 + 打分 + band |
| `engine/incident.rs` | 事件表、入组规则、相似度 |
| `engine/entity.rs` | 实体归一、别名、依赖边 |
| `eval/{cases,labels,runs}` + `eval/run.mjs` | 评测集与跑批 |

## 附录 B：配置项

```
optimization.mode              off | shadow | on
optimization.promptVersion     v1 | v2
optimization.knowledgeIndex    bool
optimization.parallelContext   bool
triage.mode                    off | shadow | on
triage.fireThreshold           0.75（初始，待校准）
triage.candidateThreshold      0.40（初始，待校准）
incident.merge                 bool
incident.windowMs              1800000
maxConcurrentJobs              4
webhookEnabled                 bool
```

新增项必须同时进 `Config::validate_and_repair`（越界修正 + 说明），否则升级时静默沿用默认。

## 附录 C：待验证清单

| 项 | 怎么验 | 影响 |
|---|---|---|
| `mode=plan` 是否阻止写工具 | 让模型明确执行 write，看 tool_call | 可能替代 policy 做只读防线 |
| 付费模型是否支持 `effort` | 换模型重跑 `probes/effort.mjs` | 决定 P7 是否恢复 |
| 付费模型是否支持模型切换 | 同上，改 `model` | 决定模型分层是否可行 |
| 其他 ACP agent 是否暴露子会话 | 用 `claude-agent-acp` 跑 `probes/task.mjs` | 决定子 agent 方案是否有前途 |
| 权限请求触发条件 | 用 `edit`/`write` 观察是否 `request_permission` | 决定 policy 的覆盖面 |
| fork 是否继承缓存 | fork 后立即 prompt 看 `cachedReadTokens` | 影响多假设成本 |

## 附录 D：底稿索引

| 底稿 | 保留的内容 |
|---|---|
| [roadmap.md](roadmap-legacy.md) | 方向与原始论证 |
| [research-latency.md](research-latency.md) | 47 条外部引用 + A–E 可信度分级 |
| [optimization-plan.md](optimization-plan.md) | 更细的每阶段任务拆分 |
| [eval.md](eval.md) | 完整指标定义、评测集管理、跑批报告格式 |
| [log-analysis.md](log-analysis.md) | 多日志流水线的完整数据结构与示例走查 |
| [acp-findings.md](../acp-findings.md) | 实测原始数据（能力 JSON、延迟样本、tool_call 证据） |

---

## 一句话

**先修"模型拿不到证据"（P0+P1，一周，零风险），再修"判定太粗"（P5，需数据），最后才谈图谱（P8，按效果决定）。思考预算与子 agent 在当前后端不可行，别投。**


