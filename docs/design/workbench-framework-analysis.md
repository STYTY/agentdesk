# 一键工作台：框架调研、功能细化与界面选型

**评审稿 · 2026-12-16**　基线：`e95971d`　状态：设计阶段，未实现
配套原型：[workbench-options.html](workbench-options.html)（A/B/C/D 四套工作台 + 六模块选型板）
配套截图：`screenshots/wb-A-inbox.png`、`wb-B-command.png`、`wb-C-answer.png`、`wb-D-split.png`、`wb-M-modules.png`

本文不重复 [设计方案评审稿](README.md) 的立场，而是回答三个问题：

1. 六项能力在业界有哪些现成框架/产品可以借鉴（以及哪些**不该**直接引入）；
2. 每项能力要细化到哪些功能；
3. 每种界面有哪些选型，AgentDesk 推荐哪一个。

---

## 0. 结论先行

| 能力 | 现成参考 | 可直接借鉴 | 是否引入依赖 |
|---|---|---|---|
| 工作台壳 | Raycast、PowerToys Command Palette、Linear、Zendesk Workspace | 六宫格 + 命令面板 + 上下文栏 | 不引入；`cmdk` 可选 |
| 聊天诊断 | Slack Bolt、Teams SDK、Errbot/Hubot、Mattermost Playbooks、StackStorm ChatOps | 适配器接口、线程去重、合并/新建判断 | 不引入；保留 `/api/chat/send` 适配层 |
| 主动诊断 | Alertmanager、Alerta、Keep、Grafana OnCall、HolmesGPT、StackStorm、Temporal | 分组/抑制/静默、候选化队列、事件规则 | 不引入；借鉴 Alertmanager 模型 |
| 知识管理 | Outline、BookStack、Wiki.js、Guru、Zendesk Guide、GitHub PR 审阅 | 审核队列、版本/回滚、验证周期与过期 | 不引入；自研评审台更贴业务 |
| 问题查询 | incident.io、Rootly、FireHydrant、Jira SM、ServiceNow、Backstage、Linear | 列表 + 筛选 + 时间线 + 保存视图 | 不引入；SQLite FTS5 起步 |
| 知识查询 | RAGFlow、Onyx、Open WebUI、AnythingLLM、LlamaIndex/Haystack | 混合检索、引用面板、未引用来源展示 | 先自研词法检索；语义召回后评估 |
| 机制问询 | DeepWiki/OpenDeepWiki、Sourcegraph Cody、Repomix、Structurizr/ADR | 代码/文档索引、结构化解释、出处引用 | 先自研；tree-sitter 可选 |
| 评测 | Ragas、Promptfoo、DeepEval | 检索/引用/无依据回答指标 | 先复用现有 evaluation；Promptfoo 可选 |

**判断标准**：AgentDesk 是本地优先的 Windows 桌面程序（Rust 引擎 + Tauri + React，离线可用、证据可追溯、发布可回退）。上面多数是 SaaS 或需要常驻服务，因此 **只借鉴交互与机制，不把外部平台接进来**。

---

## 1. 工作台壳与通用 UI

### 1.1 现成参考

- **命令面板**：Raycast、PowerToys Command Palette、VS Code Command Palette、Linear 的 `Ctrl+K` 菜单。React 侧常用 `cmdk` / shadcn Command（当前 shadcn 文档中 Command 以 Base UI 为默认、cmdk 的键盘交互模型保留）。
- **任务处理工作区**：Zendesk Agent Workspace、Linear、incident.io：列表 + 详情 + 侧栏上下文，键盘优先。
- **引用与来源**：Glean、Perplexity、NotebookLM 的“答案 + 来源栏”模式。
- **表格/虚拟滚动**：TanStack Table / TanStack Virtual；React 侧也有 Virtuoso 系列。数据量大时再评估。
- **分栏**：`react-resizable-panels` 等可拖拽分栏适合三栏工作区。
- **编辑/差异**：GitHub PR 式的 diff 审阅；编辑器可选 Tiptap/Lexical，但 AgentDesk 目前以 Markdown 为主，先不必引入。

### 1.2 功能细化

- 固定六个入口（聊天诊断、主动诊断、问题查询、知识查询、知识管理、机制问询），一次点击到达；
- 首页显示“今日待办”（待确认候选、待审知识、进行中任务、待补证问题）；
- 最近处理的问题与个人常用（可固定）；
- 全局 `Ctrl+K` 命令面板（输入任务/问题，显示导航与动作），数字键 1–6 直达；
- 右侧上下文栏：当前问题、来源、已选资料；切换工具保留草稿；
- 每个按钮文案说明点击结果（“补充到 AD-2418”而不是“提交”）。

### 1.3 界面选型

| 方案 | 参考 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| 六宫格首页 | 快捷指令/产品首页 | 新人友好、入口稳定 | 跨工具切换需回首页 | 默认 |
| 命令中心 | Raycast/PowerToys | 键盘高效、一个输入框 | 需要学习命令/快捷键 | 熟练用户 |
| 常驻侧栏 | 运维控制台 | 反复切换不离开上下文 | 占横向空间 | 值班/宽屏 |

**推荐**：默认六宫格 + 详情页常驻工具侧栏；`Ctrl+K` 作为增强。本文原型给出四种完整布局供对比（见 §8）。

---

## 2. 聊天诊断

### 2.1 现成框架

- **ChatOps 机器人**：Errbot、Hubot、Slack Bolt、Teams SDK、Mattermost/Matrix 适配器、StackStorm ChatOps（StackStorm 的 chat 支持目前偏 Slack）。
- **事件/工单型产品**：incident.io、Rootly、PagerDuty AIOps 的“消息→已有事件或新建事件”流程；Mattermost Playbooks 的结构化事故流程。
- **AgentDesk 现状**：已有 `/api/chat/send`、触发规则、合并去重和 81 条场景验收表。缺的是聊天收件箱与关联决策界面，不是机器人框架。

### 2.2 功能细化

- 授权频道列表、消息时间线、附件包识别；
- 关联判定：已关联 / 弱匹配候选 / 新建 / 忽略；
- 一键：打开已有问题、补充证据、开始定位；弱匹配必须由用户选择；
- 附件完整性检查（缺来源、缺时间、缺设备/请求号）；
- 回复草稿（默认不发送）与回写审计；
- 离线/Agent 不可用时的本地规则路径；
- 并发防重：消息标识 + 附件摘要 + 服务端幂等。

### 2.3 界面选型

| 方案 | 形态 | 取舍 | 推荐度 |
|---|---|---|---|
| **A. 三栏收件箱** | 频道/会话 ｜ 消息流 ｜ 问题上下文 | 像 Slack/Intercom，信息完整；窄屏折叠 | ★ 推荐 |
| B. 列表 + 详情抽屉 | 消息表格，点开右侧详情 | 实现快；聊天上下文弱 | 备选 |
| C. 单一聊天流 | 输入框 + 消息 + 诊断按钮 | 简单；不适合多条并行 | 仅轻量场景 |

**线框**（截图 `wb-D-split.png` 的左侧 + `wb-M-modules.png` 第 1 格）：
消息卡展示发送人、时间、文本、附件；AgentDesk 的回复卡显示“已关联 AD-2418 / 补充了 1 个附件”，并提供“打开 / 补充 / 合并”动作。

---

## 3. 主动诊断

### 3.1 现成框架

- **告警降噪**：Prometheus Alertmanager（分组、抑制、静默）、Alerta、Keep、Grafana OnCall/Grafana IRM。
- **AI 调查**：HolmesGPT、K8sGPT 等开源 AI SRE 工具（告警触发多步调查）。
- **流程编排**：StackStorm 的规则/动作/工作流；Temporal 的持久化工作流（长耗时任务）。
- **AgentDesk 现状**：有规则、候选队列（`/api/candidates`）、故障归并；智能调度器仍在实验台（`docs/integration/diagnosis-scheduler.md`），应先做巡检计划与候选化。

### 3.2 功能细化

- 巡检计划（Routine）：范围（设备/服务/日志源/知识范围）、触发（定时/事件/阈值）、检测器（规则/技能/已知模式）、模板；
- 护栏：频控、静默时段、重复抑制、合并、升级路径；
- 候选队列：确认成单 / 忽略 / 合并；支持批量操作与撤销；
- 试跑（dry-run）、上次运行结果、失败原因；
- 运行记录与日历；
- 候选只进入“待你处理”，不直接产出结论。

### 3.3 界面选型

| 方案 | 形态 | 取舍 | 推荐度 |
|---|---|---|---|
| **A. 候选表格 + 详情抽屉** | 一行一个候选，多选/批量忽略/确认 | 最适合值班分诊，接近 Alertmanager 告警表 | ★ 推荐 |
| B. 候选卡片流 | 每个候选一张卡 | 视觉友好；批量处理弱 | 备选 |
| C. 日历/时间线 | 按小时看巡检结果 | 看趋势好；处理弱 | 辅助视图 |

**线框**（`wb-A-inbox.png` 中的“主动巡检”行、`wb-M-modules.png` 第 2 格）：候选行包含设备、现象、命中次数、静默状态；详情里展示依据、期间、建议下一步，按钮为“确认成单 / 忽略”。

---

## 4. 知识管理

### 4.1 现成框架

- **自托管知识库**：Outline（权限/协作/审计）、BookStack（简单清晰）、Wiki.js（灵活、多认证）。
- **验证/过期机制**：Guru 为每张卡片设置验证人和周期（如 30/90 天），并有到期验证/取消验证流程；这对运维知识防过期很有参考价值。
- **发布/审阅**：Zendesk Guide、ServiceNow Knowledge 的审核发布流程；GitHub PR 的“差异 + 通过/驳回 + 版本历史”；Argilla/Label Studio 的审核队列模式可参考。
- **AgentDesk 现状**：已有 `/api/studio`（catalog/validate/test/save/undo/search/submit/approve/reject）与 `/api/evolution`、版本门禁。应在此之上做界面，而不是替换成外部知识库。

### 4.2 功能细化

- 草稿箱：来自问题详情“提炼知识”、手工创建、批量导入；
- 审核队列：待审 / 通过 / 驳回 / 需修改；
- 校验：重复与冲突、缺依据、缺适用版本；
- 版本、差异对比、发布前预览；
- 发布到正式索引、撤下、回滚；
- 验证人与复审周期、过期提醒；
- 覆盖缺口：高频未命中查询 → 建议新建条目；
- 批量导入预览（约一万条）：原始/跳过/有效条数核对一致；
- 权限与审计：提交人与审核人分离。

### 4.3 界面选型

| 方案 | 形态 | 取舍 | 推荐度 |
|---|---|---|---|
| **A. 队列 + 编辑抽屉** | 左侧待审列表，右侧 Markdown 编辑 + 元数据 + 差异 | 审核吞吐高，接近 PR review | ★ 推荐 |
| B. 列表 + 独立编辑页 | 点进全页编辑 | 编辑体验好；审核效率低 | 备选 |
| C. 看板（草稿/待审/已发布） | 按状态分列 | 状态直观；长列表不适用 | 辅助 |

**线框**（`wb-M-modules.png` 第 5 格）：左侧待审队列，中间“编辑 / 差异”，右侧固定元数据（依据、版本、冲突、验证周期）；“发布到正式索引”是显式动作。

---

## 5. 问题查询

### 5.1 现成框架

- **事件管理**：incident.io、Rootly、FireHydrant、PagerDuty；
- **ITSM**：Jira Service Management、ServiceNow、Zendesk；
- **服务目录/归属**：Backstage（服务目录、TechDocs）；
- **快速筛选与键盘体验**：Linear；
- **检索底座**：SQLite FTS5（本地起步）、Meilisearch/Typesense（即时前缀/容错）、Elasticsearch/OpenSearch（大规模、聚合）。

### 5.2 功能细化

- 筛选：编号、设备、服务、现象、状态、来源、时间、结论、置信度、负责人；
- 相似问题：按证据重叠、设备、请求号、错误码推荐；
- 时间线：受理、证据、假设、结论、人工确认、回写；
- 保存视图/最近查询；
- 再次诊断：明确“新建”或“重跑”，需确认；
- 只读边界：查询、搜索不创建任务。

### 5.3 界面选型

| 方案 | 形态 | 取舍 | 推荐度 |
|---|---|---|---|
| **A. 列表 + 详情抽屉** | 左侧结果表格，右侧抽屉显示时间线/结论 | 不丢筛选上下文 | ★ 推荐 |
| B. 独立详情页 | 列表点进全页 | 信息展示完整；返回需保留筛选状态 | 备选 |
| C. 搜索框主导 | 大搜索框 + 结果卡 | 像搜索引擎；处理态弱 | 辅助 |

**线框**（`wb-A-inbox.png` 统计与列表、`wb-M-modules.png` 第 3 格）。顶部固定搜索与筛选；结果行用状态色 + 文字；行展开看时间线与结论。

---

## 6. 知识查询

### 6.1 现成框架

- **RAG 引擎**：RAGFlow（文档理解/引用）、Onyx（原 Danswer，知识助手）、Open WebUI、AnythingLLM、Dify；
- **开发框架**：LlamaIndex、LangChain、Haystack；
- **检索底座**：Meilisearch/OpenSearch、Qdrant/Weaviate/Milvus/pgvector；混合检索再评估；
- **引用 UI**：Glean/Perplexity/NotebookLM 的答案 + 来源栏；来源卡片区分“已引用 / 检索到未引用”（Source Cards 组件即按此设计）；
- **评测**：Ragas（faithfulness、context precision/recall）、Promptfoo、DeepEval。

### 6.2 功能细化

- 问题输入 + 来源筛选（案例、手册、代码、运维记录）；
- 答案摘要 + 编号引用 + 更新时间；
- 来源面板：已引用 / 检索到但未引用分开列出；
- 原文预览：`path:line`、snippet、可复制；
- “引用到当前问题”（只带入资料，不确认根因）；
- 草稿/未发布条目不进正式结果；
- 无命中时给“转诊断 / 转机制问询”建议；
- 反馈（有用/无用）用于后续校准；
- 检索先词法 + 结构化过滤；语义召回作为后续可选增强，并先过冻结评测集。

### 6.3 界面选型

| 方案 | 形态 | 取舍 | 推荐度 |
|---|---|---|---|
| **A. 答案 + 右侧来源栏** | 左答案，右来源卡片列表 | 引用一眼可核验；宽屏体验好 | ★ 推荐 |
| B. 传统结果列表 | 多条知识卡片 | 简单；答案组织弱 | 备选 |
| C. 全屏对话 | 纯聊天式问答 | 轻；证据展示不足 | 辅助 |

**线框**（`wb-C-answer.png`）：答案卡 + 右侧来源栏；底部可切换“已引用 3 / 检索到未引用 2”；引用以编号形式回链到来源。

---

## 7. 机制问询

### 7.1 现成框架

- **代码/仓库问答**：DeepWiki（托管）、OpenDeepWiki（自托管）、Sourcegraph Cody、Repomix（仓库上下文打包）；
- **代码检索**：Zoekt、ripgrep；分块可用 tree-sitter；
- **文档侧**：Docusaurus/Pagefind（静态文档搜索）、Structurizr/C4、ADR（架构决策记录）、Mermaid 时序图；
- **评测**：有依据率、引用正确率、无依据回答率、过期文档命中率（可参考 Ragas 的 groundedness 思路）。

### 7.2 功能细化

- 范围选择：AgentDesk 产品 / 被诊断系统、指定版本与模块；
- 固定回答结构：**原理 → 触发条件 → 例外 → 依据 → 未知**；
- 引用必须能打开（文档路径、代码行、版本）；
- 无依据明确说未知，不编造；
- “带入诊断”只预填表单，不创建问题单；
- 过期文档标记与版本差异；
- 追问保持版本上下文；
- 机制索引按版本构建；与知识查询共用“答案 + 来源栏”组件，但来源类型不同。

### 7.3 界面选型

| 方案 | 形态 | 取舍 | 推荐度 |
|---|---|---|---|
| **A. 对话答案 + 出处侧栏** | 左侧分段答案，右侧文档/代码预览 | 与知识查询一致，学习成本低 | ★ 推荐 |
| B. Wiki 页面式 | 预生成模块机制页 | 适合高频问题；不覆盖临时提问 | 备选 |
| C. 纯代码搜索 | 文件/片段列表 | 准确但门槛高 | 辅助 |

**线框**（`wb-C-answer.png`、`wb-M-modules.png` 第 6 格）：答案卡包含原理/触发条件/例外/依据，右侧代码行与文档出处，底部“带入诊断（只预填）”。

---

## 8. 多方案原型与截图

原型文件：[workbench-options.html](workbench-options.html) —— 打开后顶部切换五个视图；截图见 `docs/design/screenshots/`。

| 方案 | 截图 | 参考来源 | 适用 |
|---|---|---|---|
| **A 任务收件箱** | `wb-A-inbox.png` | incident.io + Zendesk + Linear | **默认推荐**：先看今天要处理什么 |
| **B 命令中心** | `wb-B-command.png` | Raycast + PowerToys Command Palette | 高频键盘用户、小窗口 |
| **C 问答台** | `wb-C-answer.png` | Glean + Perplexity + NotebookLM | 知识查询、机制问询 |
| **D 分屏排障** | `wb-D-split.png` | Slack + 事故控制台 + VS Code 分栏 | 处理单个故障时 |
| **M 模块选型板** | `wb-M-modules.png` | 上面六节的结论文本 | 评审六项任务的布局选择 |

**组合推荐**：默认用 A；进入问题详情自动切 D（聊天/证据/知识三栏）；`Ctrl+K` 随时唤起 B 的命令输入；C 作为所有“问答”结果的统一界面。这四者不是互斥替代，而是**同一产品的不同工作模式**。

> 截图为静态设计稿，数据为虚构样例，不连接真实聊天、解析器、模型或索引。

---

## 9. 对象模型与接口落点（概要）

| 对象 | 关键字段 | 生命周期 |
|---|---|---|
| Case（AD-xxxx） | 来源、范围、证据、假设、结论、置信度、时间线、关联知识 | 受理 → 运行 → 待补证/待确认 → 完成/受阻 → 已确认 |
| Evidence | 类型、路径/行号、摘要、解析器版本、脱敏标记 | 引用后不可变；可追加 |
| KnowledgeEntry | 现象、原因、适用版本、依据、起源 Case、验证人/周期 | 草稿 → 待审 → 已发布 → 观察 → 过期/撤下/回滚 |
| MechanismDoc | 来源（文档/代码/配置）、版本、切片、锚点 | 按版本构建/重建 |
| Routine | 范围、触发、检测器、护栏、启用状态 | 草稿 → 启用/暂停 |
| Intent | 动作类型、参数、目标 Case、确认信息 | 只决定路由与预填 |

**复用**：`/api/jobs`、`/api/manual`、`/api/chat/send`、`/api/knowledge/search`、`/api/studio`、`/api/evolution`、`/api/evaluation`、`/api/rules`、`/api/candidates`、`/api/incidents`。

**新增（建议）**：
- `GET /api/workbench/today`：待办汇总；
- `POST /api/workbench/dispatch`：显式意图 → 返回计划/预填，不产生副作用；
- `GET /api/search?types=job,knowledge,mechanism&q=`：统一检索；
- `POST /api/mechanism/ask`：只读机制问答（版本 + 引用）；
- Routine 的 CRUD/试跑/运行记录。

---

## 10. 演进顺序与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 工作台壳 | 六入口 + 今日待办 + 最近/常用 + 命令面板；复用现有接口 | 六项一次点击可达；查询/机制问询建单数 = 0 |
| P1 统一问题单 | 聊天/手工/主动共用 Case；来源、去重、幂等、显式确认；三栏聊天收件箱 | 重复受理率下降；并发不重复；零误建单 |
| P2 查询与知识评审 | 统一问题检索（FTS5）；答案 + 来源栏；知识审核队列/版本/发布/撤下/回滚 | 草稿不进正式检索；发布/撤下/回滚可验证；引用可打开 |
| P3 主动巡检 | Routine、试跑、候选表格、频控/静默/合并；先接调度实验台 | 81 条场景通过；候选误报/处理时长达标 |
| P4 机制问询 | 版本化文档/代码索引；出处侧栏；未知态；转诊断预填 | 引用正确率、无依据回答率、过期文档率 |
| P5 一键模板 | 一键巡检/复盘/沉淀/查相似 | 完成率、点击数、可回退 |

---

## 11. 风险与指标

| 风险 | 对策 |
|---|---|
| 入口多但不用 | 今日待办放首屏；入口位置稳定；常用可固定 |
| 查询/问询误建单 | 显式意图、服务端幂等、零副作用路径 |
| 主动诊断告警疲劳 | 候选化、频控、静默、合并/抑制 |
| 知识污染 | 草稿隔离、审核门禁、版本/回滚、冲突检测 |
| 机制回答编造 | 强制引用、版本锁定、允许“未知”、评测集 |
| 数据外泄 | 本地优先、回传默认关闭、公开简报与授权诊断分离 |

**指标**：入口一次点击到达率、首次有效结果时间、重复受理率、查询/问询引起的建单数、引用覆盖率与正确率、知识发布→索引时延、回滚时间、候选误报率、机制问询有依据率与未知识别率。

---

## 12. 参考

- [Open Source Alternatives for AI SRE（2026）](https://www.sherlocks.ai/open-source-ai-sre)
- [Open Source Incident Management Software Alternatives（2026）](https://ones.com/blog/9-open-source-incident-management-software-alternatives-compared/)
- [ChatOps 框架综述（2026）](https://www.thedataops.org/chatops-data-teams-faq-evidence/)
- [代码上下文层对比：DeepWiki / OpenDeepWiki / Sourcegraph / Repomix](https://github.com/medic/cht-agent/blob/main/designs/layer_recommendations/code-context-layer.md)
- [RAGFlow](https://github.com/infiniflow/ragflow)
- [LLM Evaluation Frameworks Compared（Ragas / Promptfoo / DeepEval）](https://machinelearningmastery.com/llm-evaluation-frameworks-compared-how-to-actually-measure-what-your-model-does/)
- [知识库系统选型对比（Outline / BookStack / Wiki.js）](https://worktile.com/solution-1/archives/234707)
- [自托管知识库与权限/审批条件讨论](https://explorer.obsurfable.com/prompts/i-m-building-a-private-knowledge-base-with-permissions-and-approvals-what-fits-fddff320)
- [AI citation and source UI patterns for 2026](https://www.aydesign.ai/blog/ai-citation-source-ui-patterns-2026)
- [Source Cards 组件说明（已引用 / 未引用）](https://super-ai-components.vercel.app/components/source-cards)
- [知识过期治理对比（Guru 验证周期）](https://www.sentra.app/articles/track-outdated-information-in-knowledge-bases)
- [Guru API：verificationReasons / nextVerificationDate](https://developer.getguru.com/reference/getv1chatgetasyncanswer.md)

> 说明：以上是外部公开资料（2026-12 检索），仅用于设计参考；实际引入任何组件/服务前需核对许可证、维护状态与离线可部署性。
