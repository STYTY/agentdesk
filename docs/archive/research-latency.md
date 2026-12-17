# 调研报告：Agent 诊断慢在哪，业界怎么解决

> **历史资料** · 本文按原版本保留。当前操作见[现场任务书](../site-adaptation.md)，后续计划见[演进路线](../roadmap.md)。

> **已汇总**：[optimization.md](optimization.md) 汇总了当时的设计；本文保留为外部调研证据（引用与可信度分级）。

> 调研时间：2026-12
> 范围：LLM Agent 在故障诊断场景下的**延迟**与**先验知识**问题
> 性质：二手调研（公开资料 + 论文 + 厂商案例），**未做本地实验**
> 结论可信度分级见 §10，请务必先读那一节再引用本文数字

---

## 摘要

我们观察到的两个症状是：

1. Agent **思考过于复杂**，单次诊断慢（当前 ~20s 量级）
2. Agent **缺乏领域先验**，在证据不足时反复试探

调研后的核心结论：

| 结论 | 依据 |
|---|---|
| 两个症状都真实存在，且是业界共识 | §3、§4 |
| **但「补先验」的收益远大于「让它少想」** | 因果接地 −63% 诊断时间 vs 抑制过度思考 −28% 推理开销 |
| 业界**没有一家**靠微调模型解决知识问题 | 反例数据见 §4.4 |
| 主流解法是**上下文工程 + 实时工具 + 结构化知识** | §4.1 |
| 有一个被低估的约束：**上下文越长，模型越不可靠** | §5 |
| 我们的差距主要在「已有证据没进 prompt」，而不是「模型不够强」 | §7 |

**一句话**：先让 agent 拿到证据（几乎零成本），再谈换模型、调思考预算、建图谱。

---

## 1. 调研方法与局限

### 做了什么

- 检索 AI SRE / LLM Agent 延迟优化 / 根因分析（RCA）/ 上下文工程 / 知识图谱 五个方向
- 优先采用：厂商官方技术文档、顶会论文、可复现的 benchmark
- 交叉验证：同一结论至少两个独立来源才写入结论

### 没做什么（重要）

- **没有本地实验**。所有数字均来自公开资料，不是我们在自己环境里的测量
- **没有找到同类产品**：本项目的形态（chat 触发 → triage → ACP agent → 回写聊天）在公开资料里没有完全对应的产品。这意味着**没有现成经验可抄**，只能借鉴相邻领域
- 部分链接是论文聚合站/镜像（如 `zenodo.org`、`browse-export.arxiv.org`），原始出处需自行核对

---

## 2. 问题定义

### 2.1 我们的现状（代码事实）

| 事实 | 位置 | 含义 |
|---|---|---|
| prompt 只含「技能描述 + 日志前 40 行」 | `mod.rs::build_prompt()` | 已算出的知识引用、历史事件、实体关系全部丢弃 |
| 所有任务走同一模型、同一思考档 | `run_acp()` | 简单问题付深度推理的价 |
| 严格串行：一条消息一个会话 | `run_turn()` | 无并行取证 |
| 「4 槽位」是取模显示 | `mod.rs` `slot = len % 4` | 无真实并发上限 |
| 检索每次全量扫盘 | `knowledge.rs::search()` | 无索引缓存 |

### 2.2 业界如何描述这两个症状

- **症状一**被描述为 "paying deep-reasoning prices for questions a lightweight configuration already answers accurately"（[Google](https://developers.googleblog.com/cost-per-task-using-cheap-classifiers-to-route-across-gemini-models-and-thinking-levels/)）
- **症状二**被描述为缺乏 "domain expertise / procedural knowledge"，解法是把它打包成 agent 可读的文件或工具（[Anthropic Skills](https://claude.com/resources/articles/building-agents-with-skills-equipping-agents-for-specialized-work)）

---

## 3. 症状一：思考过载 —— 五种业界做法

### 3.1 思考预算分级（vendor 提供的原生开关）

主流厂商都已把「思考深度」做成显式参数：

| 厂商 | 参数 | 取值 |
|---|---|---|
| Google Gemini | `thinkingBudget` | 0 / 1024 / 8192 / 16384 / 24576 |
| OpenAI | `reasoning_effort` | minimal / low / medium / high / max |
| Google Gemini 3 Pro | 统一档位映射 | off / low / medium / high |

来源：[引擎档位映射表](https://pypi.org/project/ai_api_unified/3.39.0/#files)、[Azure Databricks 推理模型文档](https://learn.microsoft.com/en-us/azure/databricks/machine-learning/model-serving/query-reason-models)

**要点**：档位不是「有/无推理」，而是**连续预算**。同一模型在 minimal 档和中档的价格与延迟差可达数倍。

### 3.2 模型路由与级联

- **路由（routing）**：分类器为每个请求选一个模型
- **级联（cascading）**：先用便宜模型，答不好再升级
- 两者结合优于任一单独使用；混合复杂度负载下报告 **60–80% 成本节省**（[综述](https://zenodo.org/records/18916800/preview/20260309-article.md?include_deleted=0#1)）

Google 的实践更具体：**用便宜分类器同时决定「模型 + 思考档」**，把例行决策拦在昂贵推理模型之前。

### 3.3 并行化

| 技术 | 机制 | 报告效果 |
|---|---|---|
| LLMCompiler | Planner 拆任务 + Executor 并发调用，支持动态重规划 | 更好延迟与成本（[Berkeley TR](http://www2.eecs.berkeley.edu/Pubs/TechRpts/2024/Archive/EECS-2024-210.pdf)） |
| SpecHop | 多跳检索中**投机执行**后续步骤，异步验证 | 最多 **−40% 延迟**（[NeurIPS 2026](https://neurips.cc/virtual/2026/loc/atlanta/poster/150381#1)） |
| RCLAgent | 多智能体递归思维链 | 比 ReAct/RCAgent/mABC/GALA 快 **1.49–2.11×**（[IEEE](https://ieeexplore.ieee.org/abstract/document/11575089#4)） |
| Resolve AI | 多智能体 + 并行假设评估 | 根因质量翻倍（内部评测） |

Datadog 的新 harness 也强调「plan investigations, evaluate competing hypotheses」——即**并行评估多个假设**而不是串行试错（[官方博客](https://www.datadoghq.com/blog/bits-ai-sre-deeper-reasoning/)）。

### 3.4 抑制过度思考（训练-free）

- **TrimR**：观察到推理模型存在「结构化过度思考 / 思考不足」两种模式，用验证器在推理后裁剪冗余 CoT，同精度下显著省算力（[ICLR 2026](https://proceedings.iclr.cc/paper_files/paper/2026/hash/1eeacdf8770e6dd5164cdeec8bcfa8cc-Abstract-Conference.html#1)）
- **DynRCA**：动态采样替代固定采样，多智能体 RCA 上推理开销 **−28.5%**，精度 64.25%（[IEEE](https://ieeexplore.ieee.org/document/11728860#1)）

### 3.5 上下文侧的成本/延迟手段

| 手段 | 效果 |
|---|---|
| **Prompt caching** | 缓存命中时输入只按 1/10 计价（部分模型 1/20、1/40），并**降低首 token 延迟**；实测 agent 循环中 **89%–93% 的输入 token 来自缓存**（[Claude 官方文档](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence#1)） |
| **语义缓存** | LLM-Cache 在 Qwen3-30B 上比 ContextCache 快 **2.79×**，精度高 8.93%（[论文](https://www.computer.org/csdl/proceedings-article/icdcsw/2026/364700a119/2iG09heuFOM#1)） |

缓存对延迟的意义常被低估：**它是唯一能把「已经很长的上下文」变快的办法**。

---

## 4. 症状二：先验知识不足 —— 四条路径

### 4.1 主流答案：上下文工程（不做训练）

最有力的案例是 JWX 的内部助手 DJ（[原文](https://jwx.com/blog/we-never-trained-dj)）：

> 「我们从没训练过任何东西。没有模型、没有微调，**连 embedding 索引都没建**。」

它的架构：

```
Claude 模型（权重不变） + ~25 个实时工具模块 + 上下文窗口
工具：GitLab / Datadog / JIRA / Buildkite / Sentry / Notion /
      Google Drive / Slack / Snowflake / 部署系统 …
记忆：Slack 线程与置顶消息，每轮重新读入
```

三个可直接借鉴的点：

1. **"记忆"可以是外部系统本身**，不必自建向量库——我们的聊天记录就是天然的记忆载体
2. **知识错了改文档，不要重训**——文档修正后下一问立即正确
3. **换模型只改配置**——因为没有任何东西被"训进去"

这正是 [Anthropic 的 context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) 所定义的：**给模型正确信息与工具，在正确的时机、以正确的格式**。

### 4.2 程序性知识：Skills

Anthropic 的 [Agent Skills](https://claude.com/resources/articles/building-agents-with-skills-equipping-agents-for-specialized-work) 把领域专长（工作流、最佳实践、脚本）打包成文件，模型按需读取 `SKILL.md`。定位是「把通才变成有知识的专才」。

这与本项目的 `skills/*/SKILL.md` 是同一形态。**路径正确，但执行偏薄**：我们现在只有匹配正则和文案，缺少「常见根因 → 验证步骤 → 处置动作」的完整知识。

### 4.3 因果接地：知识图谱的正确用法

Causely 把它定义为 "causal intelligence layer"，价值不在画图，而在**让 agent 不必猜组件依赖**。

受控 benchmark（24 微服务 OTel demo，注入故障，[论文](https://browse-export.arxiv.org/abs/2605.18327#1)）：

| 指标 | 相对基线 |
|---|---|
| 平均诊断时间 | **−63%** |
| token 消耗 | **−60%** |
| 排查足迹 | 压缩 **4.8×** |
| 直接 API 成本 | **−57%** |
| 根因准确率 | 75% → **100%** |

另有中文文献把知识图谱用于微服务根因定位（[自动化技术与应用 2025](https://cnki.sris.com.tw/kcms/detail/detailall.aspx?filename=zdhj202506016&dbcode=CJFD&dbname=CJFD2025)），方向一致。

**注意**：这里的"知识图谱"是**从观测数据抽取的因果边**，不是手写本体论。

### 4.4 为什么不推荐微调（有反例数据）

| 证据 | 结论 |
|---|---|
| [arXiv 2405.05904](https://arxiv.org/abs/2405.05904) | 用新知识微调**增加幻觉** |
| [arXiv 2411.05059](https://arxiv.org/abs/2411.05059) | 商业微调 API 在新事实上平均 **37%** 准确率 |
| JWX 实践 | **微调教行为与格式，不教知识**；runbook 每周变，微调还没训完就过期 |

**推论**：微调适合"教风格/格式/工具调用习惯"，不适合"灌知识"。我们的问题恰好是后者。

---

## 5. 被低估的约束：上下文会腐烂

Chroma 的 [Context Rot](https://research.trychroma.com/context-rot#3) 实测：模型对长上下文中的第 10,000 个 token 的处理可靠性**显著低于**第 100 个，即使任务本身很简单。

他们的后续工作是 [Context-1](https://www.trychroma.com/research/context-1#1)：让 agent **主动决定丢弃哪些检索结果**（self-editing context），在有界窗口中完成长程搜索。

### 对我们的直接含义

我们现在的 `build_prompt` 是**日志前 40 行硬截断**——不是"太少"，而是"**既少又没筛选**"。

正确方向：

```
按异常度排序取 top-20 行  +  3~5 条知识引用  +  2 条历史同类事件
```

而不是：

```
前 40 行  +  把所有文档塞进去
```

**"更多上下文"经常是负优化**，这条在调研中出现频率很高。

---

## 6. 市面产品地图

| 产品/项目 | 核心打法 | 公开数据 | 来源类型 |
|---|---|---|---|
| **Datadog Bits Investigation** | 新 agent harness（长任务编排）+ 深度 MCP 工具集成，可并行评估竞争假设 | "推理更深、快一倍" | 厂商官方博客 |
| **Resolve AI** | 读源码 / 部署历史 / 配置 / 遥测，把症状连到变更 | DoorDash 根因定位时间最多 **−87%**；一案例 agent 15 分钟定位正确、人 2 小时后才回到同一结论 | 厂商客户案例 |
| **Causely** | 因果接地层 | 见 §4.3 | 受控 benchmark |
| **JWX DJ** | 不做训练、不建索引；25 个实时工具 + Slack 记忆 | 无量化指标 | 厂商工程博客 |
| **AIOpsLab**（微软开源） | 端到端评测：自动部署、注入故障、编排 agent 交互 | 评测平台，非产品 | 学术论文 |
| **市场全景** | 有人评测了 **64 个** AI SRE 工具 | 分类已清晰（agentic / 因果 / 可观测插件） | 第三方综述 |

全景综述：[Bronto AI SRE landscape 2026](https://bronto.io/blog/ai-sre-landscape-2026-66-tools-evaluated)

### 共同点

1. 没有一家靠"训个模型"解决知识问题
2. 都在做**实时工具 + 结构化知识 + 并行假设**
3. 都在强调**缩短"证据收集"时间**，而不是"让模型想得更快"

---

## 7. 横向对照：我们的架构 vs 业界

| 业界做法 | 我们的现状 | 差距性质 |
|---|---|---|
| 实时工具查询 | ✅ ACP + 只读策略引擎 | 有，但 prompt 没告知可用工具 |
| 程序性知识（Skills） | ✅ `SKILL.md` + 确定性分析 | **太薄**，且结果未进 prompt |
| 因果接地 | ❌ 无 | 完全缺失 |
| 上下文筛选 | ❌ 前 40 行硬截断 | 选错了，不是缺 |
| 思考预算分级 | ❌ 单一档位 | 完全缺失 |
| 模型路由 | ❌ 单一模型 | 完全缺失 |
| 并行取证 | ❌ 严格串行 | 完全缺失 |
| Prompt 缓存 | ❌ 未利用 | 缺失（且我们是长 prompt 场景，收益大） |
| 结果缓存 | ❌ 无 | 缺失 |
| 评测基准 | ❌ 无标注集 | 69 个单测 ≠ 效果评测 |

**最大发现**：我们的差距不在模型能力，而在**证据没进 prompt**。这是唯一"零新概念、只改组装逻辑"就能验证的改进。

---

## 8. 结论与建议

### 8.1 排序（按「收益 / 成本」）

| # | 动作 | 对标 | 预期 |
|---|---|---|---|
| 1 | **上下文包进 prompt**：top-20 异常行 + 技能命中计数 + 3 条引用 + 只读工具清单 | JWX 工具清单 + Chroma 抗 context rot | 质量立即可见，成本近零 |
| 2 | **因果边表**（不是图数据库）：从日志连接串与仓库配置抽取 `depends_on` | Causely | 同类数据 −63% TTD |
| 3 | **思考预算分级 + 模型路由**：triage 用最小档，根因用中档，疑难升级 | Google 分级路由 | 省 token / 延迟 |
| 4 | **并行取证**：`tokio::join!` 同时算 skill、检索、历史事件 | LLMCompiler / Resolve | 减少往返轮次 |
| 5 | **缓存**：prompt 前缀缓存 + 结论语义缓存 | Claude caching / LLM-Cache | 重复告警 20s → 200ms |
| 6 | **评测集**：100–200 条人工标注 + AIOpsLab | AIOpsLab | 没有它，上述全部无法验证 |

### 8.2 明确不做

| 不做 | 原因 |
|---|---|
| 微调模型灌知识 | 新事实准确率 37%，且增加幻觉 |
| 一上来建向量库 | 先量出词法检索的召回上限；JWX 连索引都不建 |
| 上手图数据库 | 几千节点 SQLite 递归 CTE 足够 |
| 无脑加大上下文 | context rot：越长越不可靠 |
| 只做「让模型想得少」 | 收益（−28%）远小于补先验（−63%） |

### 8.3 与既有路线图的关系

本文是 [`roadmap.md`](roadmap-legacy.md) 的**外部依据**：

- roadmap §2「三档触发」→ 本文 §3.1、§3.2（预算分级 + 路由）
- roadmap §4「上下文包」→ 本文 §4.1、§5（上下文工程 + 抗腐烂）
- roadmap §4「Incident 对象」→ 本文 §3.3、§4.3（并行假设 + 因果接地）
- roadmap §6「知识图谱」→ 本文 §4.3（先表后图）

两份文档不冲突，roadmap 给实施顺序，本文给"为什么这么排"。

---

## 9. 参考来源

### 官方文档 / 工程博客

- Google：用便宜分类器路由模型与思考档 — https://developers.googleblog.com/cost-per-task-using-cheap-classifiers-to-route-across-gemini-models-and-thinking-levels/
- Anthropic：上下文工程 — https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Anthropic：Agent Skills — https://claude.com/resources/articles/building-agents-with-skills-equipping-agents-for-specialized-work
- Claude 官方：成本/智能优化（含缓存数据）— https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence
- Datadog：Bits Investigation 新 harness — https://www.datadoghq.com/blog/bits-ai-sre-deeper-reasoning/
- Datadog：监控 prompt 缓存 — https://www.datadoghq.com/blog/monitor-prompt-caching-optimize-token-usage/
- JWX：We Never Trained DJ — https://jwx.com/blog/we-never-trained-dj
- Resolve AI：架构失败与 2× 准确率 — https://resolve.ai/blog/Failures-That-Led-to-2x-Agent-Accuracy-Improvement
- Resolve AI：DoorDash 案例 — https://resolve.ai/customers/doordash

### 论文 / benchmark

- Chroma：Context Rot — https://research.trychroma.com/context-rot
- Chroma：Context-1（自编辑上下文）— https://www.trychroma.com/research/context-1
- Causely：因果接地的 SRE benchmark — https://browse-export.arxiv.org/abs/2605.18327
- SpecHop（NeurIPS 2026）— https://neurips.cc/virtual/2026/loc/atlanta/poster/150381
- TrimR（ICLR 2026）— https://proceedings.iclr.cc/paper_files/paper/2026/hash/1eeacdf8770e6dd5164cdeec8bcfa8cc-Abstract-Conference.html
- RCLAgent（IEEE）— https://ieeexplore.ieee.org/abstract/document/11575089
- DynRCA（IEEE）— https://ieeexplore.ieee.org/document/11728860
- LLMCompiler（Berkeley TR）— http://www2.eecs.berkeley.edu/Pubs/TechRpts/2024/Archive/EECS-2024-210.pdf
- LLM-Cache（ICDCSW 2026）— https://www.computer.org/csdl/proceedings-article/icdcsw/2026/364700a119/2iG09heuFOM
- AIOpsLab（ACM）— https://dl.acm.org/doi/pdf/10.1145/3696630.3728619
- 微调与幻觉 — https://arxiv.org/abs/2405.05904
- 微调 API 新事实准确率 — https://arxiv.org/abs/2411.05059
- 路由与级联综述 — https://zenodo.org/records/18916800/preview/20260309-article.md
- 知识图谱微服务根因（中文）— https://cnki.sris.com.tw/kcms/detail/detailall.aspx?filename=zdhj202506016&dbcode=CJFD&dbname=CJFD2025

### 市场全景

- Bronto：64 个 AI SRE 工具评测 — https://bronto.io/blog/ai-sre-landscape-2026-66-tools-evaluated

---

## 10. 可信度分级

引用本文数字前请对照本表。

| 等级 | 含义 | 本文中属于此类的 |
|---|---|---|
| **A：受控实验** | 有明确环境、注入故障、可复现 | Causely 的 63% / 75→100%（受控 benchmark） |
| **B：同行评审论文** | 有审稿，但场景特定，不可直接外推 | SpecHop −40%、RCLAgent 1.49–2.11×、DynRCA −28.5%、TrimR、LLM-Cache 2.79× |
| **C：厂商官方文档** | 技术机制可信，效果数字是自测 | Claude 缓存 89–93%、Google 分级路由、Datadog "twice as fast" |
| **D：厂商客户案例** | 单一客户、无对照、可能含营销口径 | Resolve AI 的 87%、DoorDash 15 分钟案例 |
| **E：工程博客自述** | 无量化，但架构思路有参考价值 | JWX DJ 的"不训练、不建索引" |

### 使用建议

- **A/B 类**可作为方案依据
- **C 类**用于理解机制，不要引用其效果数字做承诺
- **D 类**只能作为"业界有人这么做"的存在性证明
- **没有任何一类**能证明"这套方案在**我们**的环境里有效"——那只能靠自己建评测集（§8.1 第 6 项）

---

## 11. 一句话总结

**慢的根因不是模型想得太多，而是它手上没有证据。**
先修证据（上下文包、因果边），再修思考预算（分级、路由、并行），最后才谈微调与图数据库——后者在当前数据量下都是负收益。
