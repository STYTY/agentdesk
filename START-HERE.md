# AgentDesk · Windows x64 交付版

AgentDesk 用本地规则、证据和可选的 Agent 复核，分析聊天求助或手工提交的日志。首次打开默认浅色。

[按任务查文档](docs/README.md) · [现场适配任务书](docs/site-adaptation.md) · [交付验收](docs/acceptance.md) · [后续演进路线](docs/roadmap.md)

交给异地 Agent 时请提供完整 ZIP 和[操作单](AGENTS.md)。现场适配先保留 V0，按[评测中心操作单](docs/evaluation-spec.md)完成系统基线与冻结用例。评测需要 PATH 中的 Python 3.10+。

## 十分钟体验

1. 解压到可写目录。需要 Windows x64 和 WebView2。先退出已有 AgentDesk，包括托盘进程。端口 8021 被占用时不要结束未知程序。
2. 可选自动验收需要 Node 20.19 以上，建议使用仓库固定版本。打开解压根目录的 PowerShell，运行下列命令。验收会启动独立的临时工作区并在结束时停止自己的引擎。使用合成数据和模拟 ACP，无需模型密钥。

~~~powershell
node scripts/site.mjs doctor
node scripts/site.mjs verify
~~~

3. 双击 Start-AgentDesk.cmd。未设置 AGENTDESK_WORKSPACE 时工作区位于 %LOCALAPPDATA%\AgentDesk-Site\workspace。直接双击 bin 下的程序可能使用不同的工作区。打开「Agent 与 MCP」明确选「本地规则」，尤其在已经安装 OpenCode 的机器上。检查设置中回传地址、命令、代码仓路径，先仅用样例。
4. 选择「诊断任务 → 手动诊断」，输入「启动停滞 device=A17」，全选 eval/data/site 中七个 .log 文件。打开详情应看到七类来源，点 DEBUG 应只剩两行。也可点击「模拟消息」走聊天入口。实际聊天平台需另接消息适配器。
5. 在详情提交实际原因，在「案例知识库」审核，选「参与诊断」后用相似问题检索。切换到「仅观察」对照。现场接入从 [接入指南](docs/handoff.md) 继续。

## 体验后按需选择

- [SKILL 与 ACP](docs/integration/skill-acp-handoff.md)提供四种接入方式和[离线示例](examples/skill-acp/README.md)。
- [消息感知与智能调度](docs/integration/README.md)可在[离线实验台](examples/diagnosis-lab/index.html)中回放。接入实际聊天前核对[81 条场景](docs/chat-trigger-cases.csv)。
- [诊断进化](docs/evolution-handoff.md)从已完成任务的实际原因生成草稿，经过正反例对照后人工决定发布或撤回。

## 大日志

超过 8 MiB 自动分块扫描。单文件上传上限 1 GiB，更大文件可放进工作区 logs 目录后填写相对文件名。详见 [使用与限制](docs/large-logs.md)。

## 源码和设计稿

源码开发按根 README 的环境要求安装 Node、Rust 和 Windows C++ 工具。执行 npm ci、npm run check、npm run desktop:build -- --no-bundle。Git 工作副本中可用 python scripts/package-site.py 重打包，先核对待打包文件，勿将现场资料放入源码。包中 SHA256SUMS.txt 列出文件校验值，ZIP 自身的校验值在包外。

[可交互多页原型](docs/archive/agentdesk-prototype.html) 和 [诊断预览](docs/archive/agentdesk-diagnosis-preview.html) 可直接用浏览器打开。原型使用模拟数据。以桌面程序、测试和[当前指南](docs/handoff.md)为准。
