# 接入与实验

[返回文档导航](../README.md) · [演进路线](../roadmap.md)

| 想验证的能力 | 设计与实施 | 可运行的材料 |
|---|---|---|
| 让 Agent 获取正确技能并执行必做检查 | [四种方式与选择依据](skill-acp-integration.md) · [开发 Agent 操作单](skill-acp-handoff.md) | [四种 SKILL 示例](../../examples/skill-acp/README.md) |
| 确定一组消息是否应触发新任务 | [触发、去重和补证策略](chat-trigger-policy.md) · [回放设计](chat-replay-lab.md) | [81 条场景](../chat-trigger-cases.csv) · [回放实验台](../../examples/diagnosis-lab/index.html) |
| 验证模型队列、权限、超时和降级 | [智能诊断调度器](diagnosis-scheduler.md) | [调度实验及引擎联调](../../examples/diagnosis-lab/README.md) |

先关闭桌面实例，按示例说明跑离线验证。实验台的虚拟时间用于比较策略，真实耗时要在[评测中心](../evaluation-spec.md)单独记录。接入真实模型或聊天网关前核对[现场授权和外发边界](../site-adaptation.md)。