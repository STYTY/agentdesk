# SKILL × ACP 四个可运行 Demo

在完整 AgentDesk 交付目录运行。Windows x64，Node 20.19+，交付包内含 `bin/AgentDesk.exe`，源码副本需先构建。使用 Node 内置模块，无需为 Demo 单独安装 npm 依赖。运行前退出桌面程序和托盘实例，确保本机 8021 端口空闲。下列命令均以仓库或解压根目录为当前目录。

## 离线执行

~~~powershell
node examples/skill-acp/run.mjs all
~~~

也可以分别运行。四项均使用真实 AgentDesk 引擎、本地合成日志、模拟 ACP 对端。不会调用真实模型。所有脚本成功退出码为 0，断言失败为非零。

| 命令 | 看哪个文件 | 预期输出与验证内容 |
|---|---|---|
| `node examples/skill-acp/run.mjs 01` | [本地技能](01-prompt/startup-access/SKILL.md) | `PASS 01 PROMPT-A17`。对端收到特定指导及 E 表 |
| `node examples/skill-acp/run.mjs 02` | [原生技能](02-native/.opencode/skills/ad-startup-access/SKILL.md) | `PASS 02 NATIVE-A17`。模拟原生工具从项目文件加载正文并产生事件 |
| `node examples/skill-acp/run.mjs 03` | [只读服务](03-mcp/server.mjs) | `PASS 03 MCP-A17`。真实 Node MCP 子进程先拒绝错误 ID，再返回指定技能 |
| `node examples/skill-acp/run.mjs 04` | [依赖计划](04-plan/plan.json)、[执行器](04-plan/execute.mjs) | `PASS 04 PLAN-A17`。两条反例先中止，正例并发准备材料后只复核一次 |

04 的 `debug + filesystem + history` 和 `compare` 会显示两次。第一轮模拟错设备，第二轮使用正确材料。只有正例进入 `review`。循环依赖在执行之前被拒绝。示例只做关键词案例匹配。

[运行器](run.mjs)按顺序启动独立临时引擎，检查当前工作区和回传配置，复制 `eval/data/site` 中指定的脱敏样例。每次启动前独立准备技能，关闭历史知识自动注入。结束后清理本轮创建的离线临时目录。[模拟 ACP 对端](fixture-acp.mjs)主动断言提示内容并从 E 表解析行号，返回固定假设。它不评估模型的理解能力。

## 真实 OpenCode 验证，须在授权环境逐项运行

先确认组织允许使用指定运行时、模型和服务，检查本机已有全局技能和工具配置。示例只选用合成输入。`--live` 使用仓库现有的 [ACP 桥](../../scripts/acp-bridge.mjs) 启动 OpenCode，可能调用已配置的外部模型并产生费用。不要对未经批准的服务运行。先确认 CLI 可用及版本，记录模型和授权范围。

~~~powershell
opencode --version
node examples/skill-acp/run.mjs 01 --live
node examples/skill-acp/run.mjs 02 --live
node examples/skill-acp/run.mjs 03 --live
node examples/skill-acp/run.mjs 04 --live
~~~

每条命令分别执行，通过后再进行下一项。禁止使用 `all --live`。完成后引擎退出，控制台给出本次临时工作区，供授权人员在本地检查快照与事件。核对完成后按现场策略清理。不能把完整目录提交到代码仓。

- 01 现场运行检查本地规则和有效引用；还要核对快照 `prompt.text` 是否含本技能指导，并人工判断模型是否遵循。
- 02 和 03 要求正确工具事件、参数中的技能 ID、匹配的成功结果以及只出现在正文中的专属标记。运行时若使用其他事件名称或不暴露参数，测试会保守失败。须核查原始授权记录后适配事件映射，禁止删除断言。
- 04 先跑两条本地反例，只有正例发起一次复核。现场需核对是否回传 PLAN-A17 及正确证据。
- 运行器固定使用本例的两类合成日志，工具服务只支持一个技能。不要把测试目录作为面向真实客户的通用服务。

## 排错

| 现象 | 先查 |
|---|---|
| 无法启动或 EADDRINUSE | 8021 是否有现存实例、当前目录及 exe 是否正确。不要结束未知进程 |
| 文件缺失 | 保留 `.opencode` 目录。03 复用 02 的说明正文，不能只复制单个子目录 |
| 路由没有命中 | 本地 `## steps`、目录 ID、配置覆盖项、任务是否有可读附件 |
| 原生加载失败 | 实际 cwd、祖先目录搜索、同名技能、运行时版本和技能权限 |
| MCP 调用缺失 | `session/new` 传入的服务、Node 路径、运行时支持和工具授权 |
| `accepted false` | ACP 是否启动、超时、输出末行 JSON、证据编号范围、是否缺失必需材料 |

详见[设计分析](../../docs/integration/skill-acp-integration.md)与[现场操作单](../../docs/integration/skill-acp-handoff.md)。
