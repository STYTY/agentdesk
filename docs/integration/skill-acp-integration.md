# AgentDesk 如何通过 ACP 让 Agent 使用 SKILL

适用基线为 [ef21b7f](https://github.com/STYTY/agentdesk/tree/ef21b7f)。文档和示例在此基线上新增。本文面向诊断平台开发者与现场维护者，另有[异地开发 Agent 操作单](skill-acp-handoff.md)和[四个可运行 Demo](../../examples/skill-acp/README.md)。

## 1. 先决定由谁执行哪一步

**首选方案是本地编排必做检查，用一次 ACP 提示提交推理任务。** 对端只需能理解文本并返回带引用的判断。能发现原生技能时可以按需加载长手册；要集中维护技能和权限时再接入 MCP。没有必要在同一任务里用三种方式重复发送一份手册。

| 要解决的问题 | 谁负责 | 哪种证据能说明完成了 |
|---|---|---|
| 这次问题应该用哪份排查方法 | AgentDesk 路由层 | 技能 ID、候选分数、选择理由和版本摘要 |
| 哪些步骤必须做，缺材料怎么办 | AgentDesk 本地执行器 | 每个步骤的状态、耗时、输入摘要和产物 |
| 如何把要求送到运行时 Agent | ACP 客户端 | 发出的 `session/prompt`、会话 ID、对应响应 |
| 谁提供详细手册 | Prompt 正文、原生技能目录或只读 MCP 服务，按任务选一个主来源 | 注入文字摘要、原生加载记录或服务端返回记录 |
| 需要哪些外部证据 | 经批准的只读工具、知识库和代码仓 | 已授权的具体查询、来源版本与结果摘要 |
| 证据能支持哪个判断 | 运行时 Agent 提出假设，程序验引用，人员复核因果 | 原日志行、反证、缺失材料和最终确认 |

**选择示例**。现场只提供基础 ACP 接口，先跑 01。OpenCode 已经由现场统一维护项目技能，验证 02。多个客户端需要一致的技能正文和可追溯的访问记录，验证 03。模型慢、成本敏感或某些步骤绝不能漏，优先做 04。04 可以选择 01、02、03 任一方式完成最后的复核。

## 2. 协议边界

按当前仓库实现的 ACP v1，标准会话没有通用的 `executeSkill` 或 `loadSkill` 请求。不要向每个 Agent 发送自造方法，也不要假设把文件放在任意目录就会被发现。

~~~mermaid
sequenceDiagram
    participant D as AgentDesk
    participant A as ACP Agent
    participant M as 可选 MCP 服务
    D->>D: 选技能，执行本地规则，冻结证据
    D->>A: initialize
    A-->>D: 协议版本与能力
    D->>A: session/new，传 cwd 和 mcpServers
    A-->>D: sessionId
    D->>A: session/prompt，传任务、技能指导和证据
    opt 运行时选择工具
      A-->>D: session/update，报告工具调用
      A->>M: tools/call
      M-->>A: 已批准的技能或证据
      A-->>D: session/update，报告工具结果
    end
    A-->>D: session/update，分块返回助手正文
    A-->>D: 原 prompt 请求结束，返回 stopReason
    D->>D: 校验引用，生成待复核结论
~~~

- [ACP 会话建立](https://agentclientprotocol.com/protocol/v1/session-setup)定义工作目录和 MCP 服务参数。客户端传递 MCP 配置，由运行时连接服务。若由宿主直接请求 MCP，还需宿主自己的 MCP 客户端。
- [ACP 对话回合](https://agentclientprotocol.com/protocol/v1/prompt-turn)区分正文更新和结束原因。应按会话及本轮边界拼接文本，不能只读最终的 JSON-RPC 响应。取消后应忽略已失效回合的迟到结论。
- [ACP 工具调用](https://agentclientprotocol.com/protocol/v1/tool-calls)使用 `toolCallId` 关联增量更新。部分字段可缺失。只有启动事件、没有成功结果时，标为“未确认”。
- [OpenCode 原生技能](https://opencode.ai/docs/skills/)由其运行时发现和加载。当前文档的内置 `skill` 工具输入用 `id`。现场要记录实际版本并核对工具声明。
- [MCP 工具规范](https://modelcontextprotocol.io/specification/latest/server/tools)提供工具枚举与调用。`get_skill` 是本示例注册的业务工具名，其他 MCP 服务不一定提供。

### 三种容易混淆的标识

| 标识 | 本例取值 | 含义 |
|---|---|---|
| AgentDesk 技能 ID | `startup-access` | 本地规则、关键词、提示词的稳定标识 |
| 运行时技能 ID | `ad-startup-access` | OpenCode 原生目录名，Demo 03 也用它查询技能 |
| 工具名 | `skill` 或 `get_skill` | 前者属于 OpenCode，后者属于示例 MCP 服务 |

同一份业务技能可以有多种导出格式。建议发布时记录映射、规范化正文摘要、版本、适用环境、授权范围。以经过审核的一份定义作为源，生成其他格式，避免在三个地方分别调整导致内容不一致。

## 3. 当前 AgentDesk 到底做了什么

以下路径针对有有效附件的诊断。没有可读文件时，当前引擎进入知识咨询分支；只在聊天框输一句话无法证明技能随 ACP 发送。

| 顺序 | 源码入口 | 当前行为与现场检查 |
|---|---|---|
| 1 | [skills.rs](../../src-tauri/src/engine/skills.rs) 的 `resolve_skills_dir / parse_skill` | 优先检查 `AGENTDESK_SKILLS_DIR` 和程序附近的技能目录。按子目录 ID 读 `SKILL.md`。只有自由文本、没有可解析的 `steps` 会返回空 |
| 2 | [site.rs](../../src-tauri/src/engine/site.rs) 的 `studio / validate_skill` | 界面经 `POST /api/studio` 试跑与保存。工作区覆盖项优先。正则不得匹配空文本，步骤 ID 不重复。`test` 只证明规则能命中 |
| 3 | [mod.rs](../../src-tauri/src/engine/mod.rs) 的 `rank_skills` 调用处 | 关键词、规则命中和可用历史先验一起排序。当前保留最多三个候选，主技能一个，无匹配走通用取证。歧义要看路由快照，不能认为三个候选都执行了 |
| 4 | `skills::analyze` 与 [context.rs](../../src-tauri/src/engine/context.rs) | Rust 先跑正则并产出 findings；`context::render` 组装模型提示。v1 与 v2/v3 模板有区别，不能假定整个 SKILL 文件逐字传入 |
| 5 | `site::prompt` | 基础文本超过 12,000 字符时保留前 9,000 和后 3,000，再追加证据表。表本身另计。长提示须验证关键约束仍在最终请求中 |
| 6 | `run_acp`、[acp.rs](../../src-tauri/src/engine/acp.rs) 与 [桥接脚本](../../scripts/acp-bridge.mjs) | 仅 ACP 模式调用。默认任务目录是工作区下 `sandbox/<jobId>`，里面有筛选后的日志副本。启动命令会附加 `--cwd`，替换 CLI 时核对是否支持。当前初始化和创建会话分别有独立的 20 秒及 25 秒等待，模型回合还受 profile 的 `timeoutSeconds` 控制 |
| 7 | `on_acp_update / site::suggestion` 和 [snapshot.rs](../../src-tauri/src/engine/snapshot.rs) | 收集正文与工具事件，验证引用后追加待核实假设。模型不可用时保留本地结果。启用快照后仅限内部检查 `derived.skillId`、`derived.skillRouting`、`derived.toolCalls`、`prompt.text` 和 `report.agent` |

**三个实用排查点**

1. `agentMode=skill` 会运行本地技能，ACP 提示为空属于预期。`agentMode=opencode` 才会发起本例的 ACP 请求。配置页面的技能试跑不会创建 ACP 会话。
2. 任务目录和应用的 `skills/` 是两个不同的发现范围。更换本地技能目录不等于向 OpenCode 注册技能。工作目录只限制默认相对路径，不能代替操作系统和工具自身的访问控制。
3. 当前快照可以证明平台生成了什么；要证明对端收到正文，应检查受控测试对端的断言。仅有 `report.agent` 也不能证明执行了技能的所有步骤。

## 4. 四个 Demo 共享一个故障

使用仓库自带的合成样本 [debug.log](../../eval/data/site/debug.log)、[fs.log](../../eval/data/site/fs.log)，问题为 `启动停滞 device=A17 request_id=R1`。其他设备 B03 是专门放入的干扰项。

| 原始出处 | 已知事实 | 不应推出的结论 |
|---|---|---|
| debug.log 第 1 行 | A17/R1 尝试打开配置文件 | 打开已成功 |
| fs.log 第 1 行 | A17 对同一路径出现 EACCES，时间落在打开与失败之间 | 一定由升级或某次用户操作导致 |
| debug.log 第 2 行 | 该请求出现 open failed rc=13 | 全部同类设备都存在同一故障 |
| debug.log 第 3 行 | B03/R9 的记录 | 可以作为 A17 成功的反证 |

本机实测该样本的 E1、E2、E3 分别对应上表前三行。真实任务必须按当次证据表取号。离线模拟器按行内容查找引用，避免把顺序写死。

~~~json
{"hypothesis":"A17 的配置打开失败与同路径访问被拒相符。先核对运行身份和文件访问权限，现有材料无法确定权限变化原因。","evidence":[1,2,3]}
~~~

当前契约要求结尾单行 JSON。解析函数从末尾反向寻找可解析的 JSON 行，`hypothesis` 去空白后非空且最长 1,800 个 UTF-8 字节，`evidence` 为 1 至 8 个有效正整数引用。证据不足返回空数组表示弃答，该条假设不会采纳。即使编号有效也要检查它是否真正支持文字。知识命中 ID 和工具调用 ID 不能代替 E 表编号。

## 5. 方式一，直接注入 Prompt

运行 `node examples/skill-acp/run.mjs 01`。读[本地技能文件](../../examples/skill-acp/01-prompt/startup-access/SKILL.md)。

~~~markdown
---
name: 启动配置读取检查
description: 诊断启动阶段的文件访问异常
matches: 启动停滞, EACCES, open failed
---

## steps

- permission | 配置访问被拒 | high | 文件系统记录访问被拒 | EACCES
- open-error | 打开失败 | medium | DEBUG 记录打开失败 | open failed rc=13

## prompt

核对同一设备的 DEBUG 和文件系统记录。先查打开失败与 EACCES 是否指向同一路径，再列出反证。不要仅凭错误码认定升级导致权限变化。
~~~

- `matches` 提供路由线索；`steps` 每行依次是 ID、标题、严重度、发现描述和正则，交给 Rust 执行。`prompt` 提供语义判断要求。不要将“必须核验某一行”仅写在自然语言中。
- 示例使用独立技能目录。模拟 ACP 接收真实 `session/prompt`，查找技能中的特定约束和三条证据，再返回 `PROMPT-A17`。没有原生工具调用也可以通过这一条。
- 在现场界面录入时，先用 `EACCES` 正例和 `open ok` 负例试跑，再保存并创建有附件的手动任务。检查路由结果和脱敏提示，最后才启用授权模型。
- 对慢模型，把最重要的任务目标、禁止项、证据要求放进简短指导。提示组装后做长度检查，必要时缩减历史和重复日志，保留证据编号映射。

缩略的 ACP 请求结构如下。实际证据表由 AgentDesk 追加。

~~~json
{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"demo","prompt":[{"type":"text","text":"复核 A17 启动异常。区分访问被拒与权限变动原因。只引用本次 E 表。"}]}}
~~~

## 6. 方式二，OpenCode 原生技能

运行 `node examples/skill-acp/run.mjs 02`。读[原生 SKILL.md](../../examples/skill-acp/02-native/.opencode/skills/ad-startup-access/SKILL.md)。

1. 保留 AgentDesk 本地正则。运行器只替换本次技能的提示段，要求调用 `skill` 加载指定 ID。原生正文没有直接放进提示。
2. 在临时工作区创建 `.opencode/skills/ad-startup-access/SKILL.md`。会话从更深的任务目录启动。当前 OpenCode 文档说明会搜索祖先的项目技能。若特定运行时只检查当前目录，现场在创建会话前将批准版本投放到任务目录，不要关闭任务隔离来迁就发现机制。
3. 原生加载时的工具参数示例为 `{"id":"ad-startup-access"}`。这是工具参数，不是 ACP 方法。配置显式技能、项目技能与全局技能可能同名，实测生效路径与版本。避免把真实客户日志、命令或密钥拼进技能正文。
4. 离线对端自行读取该文件并模拟工具事件。真实验收要看到正确 ID 的调用、同一调用的成功结果、原生正文专属标记 `NATIVE-A17` 和有效 E 引用。没有工具记录时，查看实际运行时日志，标记为未确认，不能只看模型说“已使用”。
5. 拒绝加载或文件缺失时，按策略保留本地诊断。若需回退到 01，必须在计划中明确是否允许第二次调用、剩余预算和失效原因。本 Demo 为暴露适配问题，验证失败直接退出，不静默改成 01。

## 7. 方式三，使用 MCP 按需取技能

运行 `node examples/skill-acp/run.mjs 03`。读[只读 MCP 示例](../../examples/skill-acp/03-mcp/server.mjs)。

AgentDesk 把工具服务的启动参数传给 ACP Agent。Demo 03 不在项目中安装原生技能。示例服务读取包内的同一份指导，将实验标记改为 `MCP-A17`，供运行时按固定 ID 请求。调用者不能指定文件路径。下列路径仅为说明，运行器按当前解压位置生成绝对路径。

~~~json
{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"D:\\Demo\\sandbox\\J1","mcpServers":[{"name":"ad-skills","command":"node","args":["D:\\Demo\\examples\\skill-acp\\03-mcp\\server.mjs"],"env":[]}]}}
~~~

服务走标准输入输出。初始化、初始化完成通知和工具枚举后，运行时向 MCP 发送：

~~~json
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_skill","arguments":{"id":"ad-startup-access"}}}
~~~

- 离线模式下，模拟 Agent 校验 ACP 传来的程序及参数，启动实际 Node 子进程，校验未知 ID 被拒和允许的技能返回成功，再通过 ACP 工具事件报告结果。
- `get_skill` 只取方法。当前仓库的 [lookup_cases](../../scripts/site-mcp.mjs) 提供案例。两者都不能替代实际故障证据。把这些工具拆开后可以分权、独立缓存和测量。
- 现场若有很多技能，先由本地路由选出主 ID，按需增加 `search_skills`。考虑按授权范围、技能版本和内容摘要缓存。默认只发布审核版本，技能服务不给模型任意文件读写和任意命令能力。
- 示例是最小 stdio 服务，使用固定数据、有限方法和协议版本，未实现生产级身份、审计存储和多租户。实际启用前按组织权限隔离。服务诊断日志写 stderr，stdout 只发协议消息。

## 8. 方式四，本地编排与一次模型复核

运行 `node examples/skill-acp/run.mjs 04`。读[计划](../../examples/skill-acp/04-plan/plan.json)和[执行器](../../examples/skill-acp/04-plan/execute.mjs)。

~~~mermaid
flowchart LR
    D[DEBUG 提取] --> C[设备和路径对照]
    F[文件系统提取] --> C
    H[历史样例关键词匹配] --> R[一次 ACP 复核]
    C --> R
    R --> V[原引擎校验 E 引用]
~~~

本例是一个独立的宿主侧执行器。配置文件声明依赖，代码只允许五个预登记步骤。先验证 ID 唯一、依赖存在、没有环、必需依赖齐全，再分层执行。同层异步步骤并行，下一层等待本层结果。

1. 本地读取 DEBUG、文件系统和 [history.jsonl](../../eval/data/site/history.jsonl)，分别筛选 A17/R1、A17 拒绝记录和带 EACCES 的案例 ID。这里是本地关键词示范，没有调用向量检索。
2. 必须找到同一设备上的打开操作、失败码和同路径拒绝记录，才可进入复核。本例针对固定样本，不处理任意多次请求和跨时区问题。现场要使用解析器规范化事件、请求链、时间窗和文件原始行号。
3. 复核步骤通过临时技能提示向当前引擎提供摘要和案例 ID，引擎仍按正常链路生成自己的证据表。只提交一个手动诊断。运行器断言正常路径调用一次复核回调，循环依赖和仅有 B03 拒绝记录的两条路径均为零次。
4. Demo 在外部运行编排，不修改产品调度器。迁入应用时在已有任务内执行，复用已过滤的日志和缓存。**不可在 `run_acp` 内再次调用 `/api/manual`**，否则会建第二个任务。禁止通过全局改写共享技能文件传递某个用户的上下文。

### 迁入现场后的执行策略

| 步骤类型 | 示例 | 缺失或超时 | 记录 |
|---|---|---|---|
| 必需本地检查 | 设备归属、DEBUG 首错、关键路径 | 等待材料或终止本轮复核 | 缺失字段与建议追问 |
| 可选本地检查 | 操作、告警、故障、运行、黑匣子 | 保留部分结果，明确缺失 | 已覆盖区间、来源及失败原因 |
| 知识检索 | 同现象与相近版本的候选 | 无结果继续，从证据独立判断 | 案例 ID、排序、知识版本 |
| 外部工具 | 经批准的版本查询 | 超时降级，不能写成已验证 | 工具名、状态、耗时、结果摘要 |
| 模型复核 | 一次综合多个假设 | 取消、无效引用、超时保留本地结果 | 回合、结束原因、引用校验与用量 |
| 结果发布 | 内部报告与受控简报 | 未授权不发送，投递失败不重诊 | 结果版本、可见范围和投递状态 |

先用每轮一次模型复核、可选工具预算两次作为试点建议。根据真实 P95、任务排队和失败率再调整。原有 `fastPath` 能先给本地初判，不能替代必需步骤的执行检查。控制文件级并行与模型级并发，不为七类日志各启一个 Agent。

## 9. 产品化建议

### 9.1 配置与版本

下列是**建议新增的契约草案**，不要粘贴到现有 `profile.json` 或现有 SKILL 解析器。保留原技能定义，将扩展配置放在独立、带版本的结构中。没有新配置时沿用已有链路。

~~~json
{
  "schemaVersion": 1,
  "skillId": "startup-access",
  "revision": 3,
  "guidanceMode": "prompt",
  "nativeId": "ad-startup-access",
  "mcpTool": "get_skill",
  "planId": "startup-check-v1",
  "requiredSources": ["debug", "filesystem"],
  "allowedTools": [],
  "maxReviewTurns": 1,
  "onMissingRequired": "ask",
  "onReviewFailure": "keep_local"
}
~~~

`guidanceMode` 用 `prompt / native / mcp` 单选，`planId` 可以独立启用。示例选择 prompt，工具授权为空。切换 MCP 时明确授权指定服务器上的 `get_skill`，原生模式另核对运行时 skill 权限。预算由实际执行端落实，AgentDesk 只能观测的操作不可表示成已强制限制。记录技能与计划摘要，运行中的任务不跟随新版本热切换。

### 9.2 建议修改位置

| 范围 | 现有落点 | 新增工作 |
|---|---|---|
| 技能定义与发布 | [model.rs](../../src-tauri/src/engine/model.rs)、[site.rs](../../src-tauri/src/engine/site.rs)、[skills.rs](../../src-tauri/src/engine/skills.rs) | 兼容旧定义、校验计划、冻结已审核版本。当前 `studio.previous` 仅保留上一次技能集合，长期历史需单独实现 |
| 执行与取消 | [mod.rs](../../src-tauri/src/engine/mod.rs)、[acp.rs](../../src-tauri/src/engine/acp.rs) | 在选定技能、规范化证据后执行计划；按任务传递上下文，取消要贯穿取证、工具和模型。一个版本只能由一处发起复核 |
| 提示和证据 | [context.rs](../../src-tauri/src/engine/context.rs)、`site::prompt / suggestion` | 保留引用契约。稳定插入 ID、版本、已做检查与待验证问题。明确分隔可信指令与日志、历史案例、工具返回 |
| 技能管理 | [Studio.tsx](../../apps/ui/src/features/studio/Studio.tsx) | 执行计划开关、指导来源、适用条件、必需输入、工具许可、超时、试跑、差异预览与回退。区分规则试跑与完整会话试跑 |
| 诊断详情 | [DiagnosisFlow.tsx](../../apps/ui/src/features/job-detail/DiagnosisFlow.tsx)、`snapshot.rs` | 独立显示已选择、已传递、已加载、执行成功、已采纳、人工确认。无证据显示未知。默认只展示脱敏摘要 |
| 评测 | [evaluation.py](../../scripts/evaluation.py)、[EvaluationPage.tsx](../../apps/ui/src/features/EvaluationPage.tsx) | 增加技能命中、加载、必做步骤完成、引用有效、降级原因、版本对比。现有工具计数没有细分成功加载 |

### 9.3 避免重复和误采信

- 一次复核以故障 ID、有效输入摘要、技能版本、计划版本和授权重算序号标识。运行中补充材料先聚合，只有新增有效证据才考虑后继版本。新技能发布不自动重算旧案。参考[聊天时序和去重](chat-trigger-policy.md)。
- 主技能有歧义时展示候选差异，证据冲突应等待确认。未命中专业技能继续通用取证，不能显示专业技能执行成功。
- 同一个工具调用的开始、增量、结束只统计一次。不同会话的相同调用 ID 分开。取消后返回的旧结果不得改变新结论。
- 任务快照、工具参数和完整输出可能有敏感内容。仅在受控环境查看；对外只使用现有受控简报。内部详情遵循[现场权限要求](../site-adaptation.md)。不向群聊用户开放本机 HTTP 接口。

## 10. 如何判断哪种方式更好

先冻结同一批脱敏样本，按故障分组留出测试集。至少含已知原因、未知原因、正常、错设备、缺材料、引用错误、长日志和工具失败。按[评测操作单](../evaluation-spec.md)使用相同并发、模型版本、缓存条件和重复次数。运行器的临时目录彼此隔离，正式对比需另用受控评测工作区保存报告。

| 实验 | 仅改变的变量 | 应回答的问题 |
|---|---|---|
| V0 仅本地 | 关闭模型和知识 | 本地规则的准确率、误报和耗时是多少 |
| V1 Prompt | 基于 V0 打开单次 ACP | 模型复核是否改善原因判断 |
| V2 原生 | 相对 V1 把同一份指导换成原生加载 | 加载成功率和输入 Token 是否改善 |
| V3 MCP | 相对 V1 改由工具取同版本正文 | 工具时延和失败率是否可接受 |
| V4 编排 | 相对 V1 启用本地计划，固定指导方式及知识条件 | 必做步骤遗漏和无效调用是否减少 |

演示版 04 另有关键词查询，02 与 03 含实验标记。正式比较时移除标记并统一知识条件、正文和模型参数。演示运行时间包含引擎冷启动，不能当成真实模型性能数据。

建议分别记录路由正确率、原生或 MCP 加载成功率、必需步骤完成率、有效引用率、人工确认准确率、降级率、每故障模型调用次数、首个本地结果与最终结果 P50/P95、Token 与成本。分母只含适用任务，缺测填未知。人工复核要看引用是否支持结论，不能只比关键词。跨设备混入、未授权外发、无效引用被采纳、同一输入重复执行都应阻止放量。

**最后交付**。异地开发者提交版本摘要、选择的接入模式、脱敏验收记录、相对 V0 的结果、未验证依赖、回退演练记录和失败案例。实际执行步骤和最小验收矩阵见[操作单](skill-acp-handoff.md)。
