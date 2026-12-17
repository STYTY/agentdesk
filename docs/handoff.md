# 跨环境适配指南

**本轮交接优先阅读 [现场适配任务书](site-adaptation.md)。** 包含解析产物、内部私信、外发边界、性能回放及回退步骤。


新增[诊断进化与异地 Agent 操作单](evolution-handoff.md)，本轮基线 63c159c。ZIP 内 BUILD.txt 记录交付提交。原始差距清单留在 [实施前记录](archive/handoff-baseline.md)，其中对旧版能力、命令和验收状态的判断不用于当前版本。

## 开始与停止条件

先按 [快速开始](../START-HERE.md) 跑合成验收。现场可由开发 Agent 按 [操作单](../AGENTS.md) 逐项执行。运行时 Agent 只负责复核证据和调用已配置工具。现场管理员负责授权、提供脱敏样本和确认真实原因。任何阶段发生错设备关联、回退失败、观察模式改变结论或无引用结论被采信时，暂停发布并保留失败样本。

| 顺序 | 操作说明 | 现场通过条件 |
|---|---|---|
| 1 | [配置](profile-spec.md) 和 [解析](parser-spec.md) | 七类文件正确分组，时钟偏移有测量依据 |
| 2 | [证据](evidence-spec.md) 和 [诊断](diagnosis-contract.md) | 日志、引用和报告对应，超时仍可读到本地证据 |
| 3 | [知识导入](knowledge-spec.md) | 原始、跳过、有效条数核对一致，审核后可检索 |
| 4 | [评测](evaluation-spec.md) 与 [迭代](optimization-playbook.md) | 对照同一批工单，抽查误诊和低置信结果 |
| 5 | [回退](rollback.md) | 可恢复改动前配置并复跑失败输入 |

## 代码仓和文档目录

「接入设置」先添加一个小目录，指定名称、来源类型、路径与可选分支，保存并重建检索，输入该目录内独有的符号试搜，核对文件引用。新增未保存的行不会参与查询。将大单体仓库按模块拆分，从故障模块、接口约定、错误码表和运维手册开始。检查可访问状态、文件限制和索引数量。远程仓库依赖现场 Git 和访问权限，交付验收用本地目录。二进制、构建输出和过长文件先整理为可检索文档。评估时记录实际代码版本，避免用新版本的行为解释旧日志。

## 复现接口

本机 HTTP 根地址为 http://127.0.0.1:8021/api/ 。先用 GET config 核对 workspace。POST manual/file?name=debug.log 发送原始字节，取返回 name，再 POST manual，JSON 为 {"text":"启动停滞 device=A17","files":["返回的名称"]}。POST chat/send 可带 text、channel、authorId 和 files，样例见 scripts/site.mjs。GET jobs 查看状态，GET jobs/{id} 读取完整报告和事件。POST studio 的 op 支持 catalog、validate、test、save、undo、search、submit、approve、reject。不要把本机接口暴露到网络。现场开发时优先使用现有脚本和界面。
