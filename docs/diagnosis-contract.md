# SKILL、慢 Agent 与 MCP

**SKILL 与 ACP**　先看[四种接入方式分析](integration/skill-acp-integration.md)和[异地 Agent 操作单](integration/skill-acp-handoff.md)。关闭应用后在根目录执行 `node examples/skill-acp/run.mjs all`，按[Demo 说明](../examples/skill-acp/README.md)区分离线验证与真实模型验证。

1. 在「诊断技能」新建稳定 ID，填适用范围、匹配关键词和提示词。每个步骤定义 ID、标题、正则、级别、命中消息。分别贴一段目标日志和一段正常日志试跑，正例有命中且反例无命中再「保存并应用」。试跑仅测试规则，另建实际任务验证路由。关闭技能后再次诊断验证降级。工作区覆盖项保存在 SQLite，优先于随包技能。
2. 本地先并行提取多源候选，选用 SKILL 做确定性检查；未命中仍展示通用证据。慢模型场景可启用 fastPath，在 ACP 完成前看初判。一次复核请求包含 DEBUG 主链、关联编号及可用上下文。文件扫描可并行，模型复核按任务调用，避免每类文件重复呼叫模型。
3. 最后一行要求 JSON，例如 {"hypothesis":"首先核对配置文件的访问结果","evidence":[1,2]}。引用 1 至 8 项，编号必须存在。假设非空且最多 1800 字节。无有效引用、超时或离线时保留本地结果。校验只保证编号有效，因果关系仍待人工核实。
4. 「Agent 与 MCP」选 ACP 后服务列表随会话传给运行时。仅在授权环境使用可信的只读服务。示例用 PowerShell 生成可贴入页面的 JSON，替换整段列表前保存旧值。

~~~powershell
ConvertTo-Json -InputObject @(@{name='cases';command=(Get-Command node).Source;args=@((Resolve-Path scripts/site-mcp.mjs).Path,(Resolve-Path eval/data/site/history.jsonl).Path);env=@()}) -Depth 5
~~~

lookup_cases 输入 keyword 至少两个字符，最多返回 5 个候选。用 EACCES 查询应返回 H01。工具参考不能代替日志行。检查任务会话中的调用与返回，配置保存成功并不能证明模型已经使用工具。验收脚本通过模拟 ACP 调用真实本机示例 MCP 服务。真实 CLI、工具权限、模型遵循程度均需在现场复跑。
