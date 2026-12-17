# 技能路由、诊断流程图与历史库接入：方案分析

> **历史资料** · 本文按原版本保留。当前操作见[现场任务书](../site-adaptation.md)，后续计划见[演进路线](../roadmap.md)。

> 状态（2026-12-13）：
> - **② 诊断流程图已实现**（`DiagnosisFlow.tsx`，含分支显示）。
> - **① 技能路由后端已实现**：`rank_skills()` 打分 + 候选 + 歧义快照。
> - **③ 历史库后端已实现**：JSONL 加载、BM25 变体检索、先验加权、prompt v3 注入、`/api/history/*`。
> - **③ 历史库已闭环**：`scripts/gen-history.mjs`（10k 合成语料）、`eval/history.mjs`（Recall@k）、
>   详情页历史案例卡、`L1.history.injected` 断言都已落地。
> - 基线：合成 10k Recall@3 = 69.0%（未达 70% 门槛），因此生产仍建议 `shadow`。
> 适用对象：准备继续开发 AgentDesk 的工程师（含异地 agent）。

---

## 0. 摘要

三件事，按依赖顺序：

| # | 事项 | 解决的问题 | 依赖 |
|---|---|---|---|
| ① | 技能路由从「猜一个」改成「打分 + 候选 + 有证据才裁决」 | `pick_skill` 纯子串、词等权、无候选，导致选错技能或直接 Blocked | 无 |
| ② | 详情页诊断流程图 | 不知道任务走到哪、卡在哪、为什么回退 | 无（可并行） |
| ③ | 1 万条历史记录 + 代码库接入 | 覆盖窄、冷启动慢、无法证明"更准了" | 依赖 ① 的 prior 接口 |

**一句话结论**：③ 只负责"提出候选与先验"，① 负责"用证据裁决"，② 负责"把过程摊开"。
历史库没有裁决权——这是整个方案的安全边界。

**不做什么**：不微调模型、不让历史结论直接成为结论、不做 embedding（先做 BM25+实体加权）、不为流程新建页面。

---

## 1. 现状与证据

### 1.1 诊断主链路（代码位置）

```
chat/send | CLI 轮询                 http.rs / source/
   → 合并去抖                        conversation.rs
   → 触发判定                        trigger.rs
   → triage 分流 (off/shadow/on)      triage.rs   ← candidate 停泊
   → 策略 / 并发闸门                 policy.rs / gate.rs
   → 附件读取（编码/大小/路径）       attachment.rs
   → 感知（类型/风险）                perception.rs
   → 技能选型                         skills::pick_skill   ← 本次 ① 的目标
   → 日志解析（6 类格式）             logpack/
   → 知识检索                        knowledge.rs
   → 证据装配（prompt v1/v2）         context.rs
   → 规则结论 / ACP agent            mod.rs run_turn / run_acp
   → 结论 / 回写 / 快照               sink.rs / snapshot.rs
```

两个关键事实：

1. **技能是门槛**：`pick_skill` 没命中 → 直接 `Blocked`（"仅返回原始证据"），不会进 agent。
2. **快路径只在 ACP 模式生效**：`is_acp && fastPath` 才先发初步结论；skill 模式本身是确定性输出。

### 1.2 `pick_skill` 的三个缺陷（代码证据）

```rust
// engine/skills.rs
pub fn pick_skill<'a>(skills: &'a [Skill], text: &str) -> Option<&'a Skill> {
    skills
        .iter()
        .map(|s| {
            let score = s.matches.iter()
                .filter(|m| !m.is_empty() && text.contains(m.as_str()))
                .count();
            (score, s)
        })
        .filter(|(score, _)| *score > 0)
        .max_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.id.cmp(&a.1.id)))  // 并列按 id
        .map(|(_, s)| s)
}
```

| 缺陷 | 后果 |
|---|---|
| `text.contains()` 没归一化 | `order_db` 命中不了 skill 里的 `order-db` |
| 所有 `matches` 等权 | 通用词（"超时"）命中的技能，与日志里正则命中的技能同分 |
| 只返回一个技能、并列按 id | 歧义被掩盖，结果不可解释，不可复现 |
| 未命中 → Blocked | 没有 skill 就诊断不了；接入历史路由后会把"选错"放大成错误结论 |

### 1.3 为什么历史路由会放大缺陷

如果历史库直接产出"应该用技能 A"，而 A 与 B 的 `matches` 高度重叠，那么：

- 历史命中 A → 直接选 A → A 的正则在本次日志上可能一条都不命中；
- 模型只能硬套 A 的 prompt 与分析框架 → **结论方向性错误，且看起来很有道理**；
- 此时没有任何机制能发现"选错了"，因为结论格式完全合法。

所以历史库的产物必须是**类别候选列表**，进入打分而不是替代打分。

### 1.4 现有数据结构

| 数据 | 位置 | 本次是否要改 |
|---|---|---|
| 任务 | `Job`（含 `triage` / `incidentId` / `skillId` / `ttfiMs`） | 否 |
| 事件 | `job_events` + SSE（`ev_state` / `ev_file` / `ev_result` …） | 否 |
| 快照 | `snapshots/<id>.json`（`schemaVersion=1`） | 是：加 `derived.skillRouting` |
| 配置 | `config.rs`（50 字段） | 是：加 3~4 个开关 |
| 评测 | `eval/run.mjs`（断言）+ `review.mjs`（标注） | 是：加 2~3 条断言 |

---

## 2. 全局方案

![图 1　诊断全链路：现状与本次插入点](../diagrams/flow.png)

读图要点：

- ⑤→⑥→⑦ 是改造核心：先把日志归一成结构化证据，再让技能路由拿到「候选 + 理由」，最后才装配 prompt。
- 历史库（右侧紫色）只向 ⑥ 提供先验分、向 ⑦ 提供 3 条参考案例；它没有裁决权。
- 诊断流程图（右侧蓝色）挂在 ⑨ 的产物上，数据来自已有事件流与快照，不新增链路。

---

## 3. ① 技能路由修复

![图 2　技能路由：从「猜一个」到「打分 + 候选 + 有证据才裁决」](../diagrams/routing.png)

### 3.1 目标行为

1. 同一个 haystack（会话文本 + 日志全文）归一化后再匹配；
2. 用**四路信号**打分，而不是只数关键词；
3. 输出**候选列表**（含分数与理由），而不是单个技能；
4. 歧义时把 top-2 写进 prompt，交 agent 判断；
5. 所有决策落盘，可在快照与流程图里回看。

### 3.2 打分模型

```
score(skill) =
      match_score  × 1.0
    + step_score   × 3.0
    + entity_score × 2.0
    + prior_score  × 1.5     （仅 historyMode=on）
    - generic_penalty
```

| 信号 | 计算 | 说明 |
|---|---|---|
| `match_score` | Σ IDF(词)，词命中 `matches` | IDF = log(技能总数 / 含该词的技能数)；通用词自动降权 |
| `step_score` | 该 skill 的 `steps` 正则在日志上的命中条数 | **最强信号**：规则真的匹配到了数据 |
| `entity_score` | 与 `entity::extract` 的实体交集数 | 复用现有归一化（`订单库 = order-db`） |
| `prior_score` | 历史库给出的「类别 → 技能」置信度 | 只加权，不能单独把分数推过线 |
| `generic_penalty` | IDF 低于阈值的词命中数 × 0.5 | 防止"超时/502"这类词主导 |

> 说明：这不是"语义匹配"，而是**有结构的词法匹配**。它解决的是"归一化 + 权重 + 证据优先"，
> 不解决"同义词召回"——那需要 embedding，本方案明确不做（见 §7）。

### 3.3 裁决规则

| 条件 | 结果 | 后续 |
|---|---|---|
| `top ≥ MIN_SCORE` 且 `top - second ≥ MARGIN(0.25)` | 单技能（confident） | 走原有确定性分析 |
| `top ≥ MIN_SCORE` 且差距 `< MARGIN` | **歧义** | top-2 注入 prompt；`ambiguous=true` |
| `top < MIN_SCORE` | 未命中 | `Blocked`，结论里列出候选与建议类别 |
| 歧义 + `agentMode=skill` | 无法问 agent | 按 step 命中数决选；仍并列则**降级为候选**转人工 |

**硬规则**：`prior_score` 不能使某个技能越过"step 命中 0 条"的门槛。历史只能在你已经找到证据的方向上帮你排序。

### 3.4 落盘结构

```json
{
  "derived": {
    "skillRouting": {
      "chosen": "db-connection-pool",
      "ambiguous": false,
      "margin": 0.62,
      "candidates": [
        { "skillId": "db-connection-pool", "score": 8.4,
          "reasons": ["step 命中 3 条", "实体 order-db", "match: 连接池/502"] },
        { "skillId": "gateway-5xx", "score": 2.9,
          "reasons": ["match: 502"] }
      ],
      "stepsHit": ["slot-exhausted", "conn-timeout", "idle-in-transaction"]
    }
  }
}
```

### 3.5 配置与回退

| 配置 | 默认 | 说明 |
|---|---|---|
| `skillRouting` | `ambiguous` | `strict` 保留旧行为（只取 top-1） |
| `skillRoutingMargin` | `0.25` | 分数差小于它算歧义 |
| `skillMinScore` | `1.0` | 低于它算未命中 |
| `historyPrior` | `off` | 历史先验开关（shadow/on） |

回退：`skillRouting=strict` 即回到"单个技能"行为，不需要回滚代码。

### 3.6 测试矩阵（先写）

| 用例 | 期望 |
|---|---|
| 两技能都含"超时"，日志仅 A 的 step 命中 | A 当选；`stepsHit` 只含 A |
| 两技能分数相近 | `ambiguous=true`，候选 2 条，prompt 含两段 |
| `order_db` 写法 | 归一化后命中 `order-db` 技能 |
| 无任何技能命中 | `Blocked` + 候选类别列表（不再是空结论） |
| 历史先验把 B 抬到第一 | **B 不能当选**（A 仍有 step 证据） |

### 3.7 上线步骤

```
strict（对比基线 1 周） → ambiguous + historyPrior=shadow（2 周，只看分歧率）→ 默认开启
```

---

## 4. ② 诊断流程图（详情页）

### 4.1 目标

在任务详情页加一条**阶段条**，一眼看到：走到哪一步、每步耗时、哪里失败/回退/停泊。

### 4.2 阶段定义（与引擎一一对应）

| # | 阶段 | 数据来源 | 状态 |
|---|---|---|---|
| 1 | 接收 | `job.createdAt` / 事件 | done |
| 2 | 合并去抖 | 事件（conversation） | done / skipped |
| 3 | 触发 | `job.trigger` | done |
| 4 | triage | `job.triage.band` | fire / candidate（停） |
| 5 | 策略 + 队列 | `job.policy` / `job.slot` | done |
| 6 | 证据收集 | 事件 `ev_file` / `perception` | done / warn |
| 7 | 技能路由 | `derived.skillRouting`（快照） | done / ambiguous / none |
| 8 | 日志解析 | `derived.logpack` | done / skipped |
| 9 | 知识检索 | `job.citations` | done / empty |
| 10 | 上下文 | prompt 长度 / coverage | done |
| 11 | 快路径 | `job.ttfiMs` | done / off |
| 12 | agent | `acpSessionId` / tokens | running / done / fallback / off |
| 13 | 结论 | `job.verdict` / severity | done / failed / blocked |
| 14 | 回写 + 快照 | 事件 / 快照是否存在 | done / missing |

### 4.3 线框

```
┌─ JOB-2515 ───────────────────────────────────────────────────────────┐
│ 接收 ✓ ─ 合并 ✓ ─ 触发 ✓ ─ triage ✓ ─ 策略 ✓ ─ 证据 ✓ ─ 路由 ⚠ ─ … │
│  12ms     4.0s     1ms      0ms       0ms      12ms      3ms        │
│            └ 合并 3 条消息           └ 2 个附件，1 条风险            │
│                              ⚠ 路由：2 个候选（连接池 / 网关 5xx）    │
└──────────────────────────────────────────────────────────────────────┘
```

异常态示例：

```
triage 候选 → 停在这里等人工（后续阶段灰掉，标注"等待确认"）
证据 ✗ 附件编码无法识别 → 任务失败（后续灰掉）
agent 回退 → 标黄："ACP 不可用，已用确定性结论"
```

### 4.4 数据来源与实现

| 项 | 方案 |
|---|---|
| 组件 | `features/job-detail/DiagnosisFlow.tsx`，纯展示 |
| 数据 | 复用 `job` + `events`（SSE）+ 已加载快照；**不新增请求** |
| 图元 | 现有 `Icon` + CSS 变量；状态色 ok/warn/err/text-4 |
| 交互 | 点阶段 → 滚动到对应事件/证据卡；hover 显示理由 |
| 空状态 | snapshot 未加载时阶段 7/8 显示"待查看"，不猜测 |
| 后端 | 第一版**不需要**新接口；事件太多再考虑服务端聚合 `/api/jobs/{id}/flow` |

### 4.5 验收

- 5 种任务（skill 完成 / acp 完成 / candidate / Blocked / Failed）阶段正确；
- 无快照时不显示证据阶段；
- 阶段枚举与引擎常量同源，不允许前端自己推导"到哪了"。

---

## 5. ③ 1 万条历史 + 代码库

![图 3　10k 历史库 + 代码库：数据 → 检索 → 注入 → 验证](../diagrams/history.png)

### 5.1 数据定位

| 有 | 能做什么 | 不能做什么 |
|---|---|---|
| 现象文本 | 建"症状 → 类别"检索 | 学不到"哪行日志关键" |
| 结论文本 | 提类别、常见处置 | 不能当正确标签 |
| 频次分布 | 先验、优先做哪些技能 | 不能直接当 triage 阈值 |
| 代码库 | 代码类根因的锚点/旁证 | 验证不了运维类根因 |

### 5.2 P0 数据工程（2–3 天，门槛不过就停）

| 步骤 | 产出 | 门槛 |
|---|---|---|
| 精确 + 近似去重（SimHash） | 去重后条数 | 重复率 < 5% |
| 脱敏（IP/token/用户名） | 语料 | 抽样 100 条人工过 |
| 实体归一（复用 `entity::normalize`） | `entities[]` | `订单库/order_db` 归一 |
| 根因分类法（30–50 类） | `taxonomy.json` | 200 条抽样一致率 ≥ 85% |
| 时间切分 | train/dev/test | 无泄漏、无近似重复 |

### 5.3 P1 检索层（3–5 天，不调模型）

- 索引：现象 + 结论 + 实体 + 类别；FTS5/BM25 + 实体加权；查询 < 10ms。
- 脚本：`eval/history.mjs` → Recall@1/3/5、MRR、类别分布、对抗集。
- **门槛：留出集 Recall@3 ≥ 70%**；低于 50% 直接停，别进 P2。

### 5.4 P2 在线注入（5–7 天）

| 注入点 | 形式 | 约束 |
|---|---|---|
| ⑥ 技能路由 | `prior_score` 加权 | 不能越过 step 证据（见 §3.3） |
| ⑦ prompt v3 | 「历史相似案例」top-3 | 每条 ≤ 200 字，必须用本次日志验证 |
| ⑧ 快路径 | 高置信 → 候选结论（TTFI） | shadow 先观察误命中 |

新断言：

- `L1.history.injected`：prompt 是否真带上了案例；
- `L2.history_grounded`：结论是否引用了本次证据（而不是照抄历史）；
- `L2.history_precision`：金标上"引用历史且结论正确"的比例。

### 5.5 验证设计（防自欺）

| 项 | 规则 |
|---|---|
| 切分 | test = 最近 10%，train 更早；严格按时间 |
| 泄漏 | 测试样本从检索结果剔除，近似重复（SimHash > 0.9）也剔除 |
| 金标 | 300 条人工核验；代码类根因用代码库旁证 |
| 对抗 | 100 条"相似症状不同根因" + 100 条噪音消息 |
| 消融 | v2 / v3 / 只检索 / 只快路径，四个数字分开报 |
| 回流 | 只有人工核验的结论能进金标；模型自产结论永不回流 |

### 5.6 分阶段门槛

| 阶段 | 产出 | 门槛（不达标就停） |
|---|---|---|
| P0 | 分类法 + 切分 | 一致率 ≥ 85% |
| P1 | 检索 + 评估脚本 | Recall@3 ≥ 70% |
| P2 | prompt v3 + 300 金标 + A/B | 准确率 ≥ v2 且 ≥ 70% |
| P3 | Top10 类别 → 新技能 | 每类 ≥ 50 条可命中 |
| P4 | 快路径 shadow | 误命中 < 5%，TTFI 百毫秒级 |

---

## 6. 三者关系

| 维度 | SKILL（规则） | 历史库（经验） | 代码库（引用） |
|---|---|---|---|
| 覆盖 | 窄 | 广 | 仅代码/文档类 |
| 精度 | 高（正则可审） | 中（结论可能错） | 高（路径可查） |
| 成本 | 0 | 低（检索） | 低（索引） |
| 冷启动 | 慢 | 快 | 快 |
| 裁决权 | **有** | 无 | 无 |

飞轮：

```
历史库发现高频模式 → 人工确认 → 写成 SKILL → 上线零成本命中
        ↑                                        │
        └──────── 标注 / 线上数据回流 ←──────────┘
```

---

## 7. 风险与不做什么

| 风险 | 对策 |
|---|---|
| 历史标签噪声 | 只做参考；金标人工核验；断言强制引用证据 |
| 历史先验选错技能 | prior 权重 1.5 < step 权重 3×命中数；未命中证据不得越级 |
| 歧义导致 prompt 变长 | 候选限 2、案例限 3，每条有字数上限 |
| 流程图与真实阶段不一致 | 阶段枚举与引擎同源；缺失时显示"未知" |
| 池化测试互相干扰 | CI 串行跑；测试临时目录已带纳秒后缀 |

**不做**：

- 不微调模型（弱标签、无证据链、不可回退）；
- 不让历史直接出结论；
- 不上 embedding（先 BM25 + 实体加权；召回不够再说）；
- 不为流程图新建页面；
- 不用模型自动生成金标。

---

## 8. 里程碑

| 周 | 事项 | 交付 |
|---|---|---|
| W1 | ① 路由打分 + 单测 + `skillRouting` 落盘 | 147→~152 用例，strict 默认 |
| W1–W2 | ② 流程图组件 + 5 种状态截图 | 详情页可见 |
| W2–W3 | ③ P0 数据工程 | 分类法 + 切分 + 统计报告 |
| W3–W4 | ③ P1 检索 + `eval/history.mjs` | Recall@3 基线 |
| W4–W5 | ③ P2 prompt v3 + 金标 300 + A/B | 消融报告 |
| W6 | ③ P3 技能蒸馏 + P4 快路径 shadow | 新技能 + TTFI 对比 |

---

## 9. 文件级改动清单

| 文件 | 改动 | 归属 |
|---|---|---|
| `src-tauri/src/engine/skills.rs` | `score_skill` / `rank_skills` / `resolve_skill`；IDF 表 | ① |
| `src-tauri/src/engine/mod.rs` | 替换 `pick_skill` 调用；歧义/未命中事件 | ① |
| `src-tauri/src/engine/context.rs` | 候选技能段、历史案例段、prompt v3 | ①③ |
| `src-tauri/src/engine/config.rs` | `skillRouting`、`skillMargin`、`historyMode`、`historyTopK` | ①③ |
| `src-tauri/src/engine/snapshot.rs` | `derived.skillRouting` / `derived.history` | ①③ |
| `src-tauri/src/engine/history.rs`（新） | 建库、查询、打分、实体加权 | ③ |
| `eval/run.mjs` | `L1.skill.routing`、`L2.history_grounded` | ①③ |
| `eval/history.mjs`（新） | 离线检索评估 | ③ |
| `eval/gold.jsonl`（新） | 300 条金标 | ③ |
| `apps/ui/src/features/job-detail/DiagnosisFlow.tsx`（新） | 阶段条 | ② |
| `apps/ui/src/features/job-detail/JobDetailPage.tsx` | 挂载阶段条 | ② |
| `docs/archive/handbook.md` | §2.17 路由裁决、§8.7 历史库接入 | 全部 |
| `docs/engineering/frontend.md` | 流程图组件与数据来源 | ② |

---

## 10. 验收指标汇总

| 指标 | 现状 | 目标 | 采集 |
|---|---|---|---|
| 用例数 | 148 | ≥ 160（新增路由/历史断言） | `npm run check` |
| `L1.skill.routing` | 无 | 100% 快照有 `chosen` 与 `candidates` | eval |
| 歧义误判 | 未知 | 金标上"歧义但选错"< 10% | A/B |
| TTFI | 58–71ms（仅确定性） | 快路径 + 历史：常见类别 < 200ms | 快照 `timing` |
| TTD | 25–77s | 降 20–40% | 快照 `timing` |
| 根因类别准确率 | 无法计算 | ≥ 70%（300 金标） | `eval` |
| 检索 Recall@3 | — | ≥ 70% | `eval/history.mjs` |
| 对抗集误报 | — | ≤ 10% | eval |

---

## 附：复现图的生成方式

```bash
python docs/diagrams/build.py     # 生成三张 SVG
# 再用 Chrome 转 PNG（见 docs/diagrams/README.md）
```
