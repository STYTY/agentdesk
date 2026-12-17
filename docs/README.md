# AgentDesk 文档导航

**首次运行**请从[快速开始](../START-HERE.md)进入。**异地开发 Agent** 先读[现场操作单](../AGENTS.md)、[现场适配任务书](site-adaptation.md)和[交接指南](handoff.md)。**规划下一版**请看[诊断能力演进路线](roadmap.md)。

**从输入到反馈循环**　[交互诊断流程图](diagrams/diagnosis-cycle.html) · [完整矢量图与图例](diagrams/README.md)

**一键工作台 · 设计评审**　[六项任务与竞品参考](design/README.md) · [六宫格任务推演](design/scenarios.html) · [原始布局对比](design/workbench.html) · [框架调研与四套布局](design/workbench-options.html) · [B 模式交互原型](design/workbench-command-interactive.html) · [完整方案 v1.1（含性能优化）](design/workbench-solution.md) · [功能测试方案与用例](design/workbench-test-plan.md)

## 按任务找文档

| 我现在要做什么 | 先看 | 用什么核对 |
|---|---|---|
| 接入一键式日志解析器 | [七类日志与清单](parser-spec.md) · [字段及时间配置](profile-spec.md) | [大日志回溯](large-logs.md) · [证据与行号](evidence-spec.md) |
| 让 Agent 使用 SKILL、MCP | [四种接入方式](integration/skill-acp-integration.md) · [异地实施步骤](integration/skill-acp-handoff.md) | [诊断契约](diagnosis-contract.md) · [四个 Demo](../examples/skill-acp/README.md) |
| 接入聊天并避免重复诊断 | [轮询、触发与去重](integration/chat-trigger-policy.md) · [历史回放](integration/chat-replay-lab.md) | [81 条验收场景](chat-trigger-cases.csv) |
| 决定什么时候调用慢模型 | [智能调度器设计](integration/diagnosis-scheduler.md) | [离线实验台与联调步骤](../examples/diagnosis-lab/README.md) |
| 导入约一万条现象和原因 | [知识清洗与检索](knowledge-spec.md) | [同集对照及召回评测](evaluation-spec.md) |
| 评估一次诊断或比较两个版本 | [单次诊断与 Agent 贡献](roadmap.md#评测中心) | [评测中心操作单](evaluation-spec.md) · [逐步优化](optimization-playbook.md) |
| 将一次错判转成知识或技能 | [诊断进化操作单](evolution-handoff.md) | [隔离对照与发布](evolution-handoff.md#4-对照到底测了什么) · [回退演练](rollback.md) |
| 检查交付范围和界面 | [交付验收](acceptance.md) · [界面审查](ui-audit.md) | [逐元素检查表](ui-elements.csv) |
| 开发、构建、部署、排障 | [工程资料](engineering/README.md) | [测试说明](engineering/testing.md) · [版本及更新](updates.md) |

## 如何判断一项能力能否直接用

- **桌面程序**的使用步骤以现场操作单及[验收记录](acceptance.md)为准。运行时授权、真实模型和现场数据需要在当地复测。
- **示例与联调**见[接入与实验目录](integration/README.md)。四种 SKILL 方式有可运行示例，完整智能调度策略仍在实验台。
- **后续计划**统一写入[演进路线](roadmap.md)。旧设计、调研、试验和原型在[历史资料](archive/README.md)，不作为当前验收条件。

## 维护约定

现场操作与程序依赖的固定文件保留在本目录。接入设计归入 `integration/`，开发运维归入 `engineering/`，过期方案归入 `archive/`。新增内容优先更新对应主题，避免重复维护命令、指标和测试结论。移动文件时同步检查本页、仓库首页、示例说明和打包脚本。
