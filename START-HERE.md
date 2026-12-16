# AgentDesk · Windows x64 交付版

**诊断进化**　[异地 Agent 操作单与样例](docs/evolution-handoff.md) · 任务详情填写实际原因 → 生成复盘草稿 → 隔离对照 → 人工发布或撤回。默认本地生成，单独授权后可使用 ACP 复盘。

**消息回放与智能调度**　解压后直接打开[离线实验台](examples/diagnosis-lab/index.html)。阅读[回放设计](docs/chat-replay-lab.md)、[调度设计](docs/diagnosis-scheduler.md)和[运行说明](examples/diagnosis-lab/README.md)。

**SKILL 与 ACP**　先看[四种接入方式分析](docs/skill-acp-integration.md)和[异地 Agent 操作单](docs/skill-acp-handoff.md)。关闭应用后在根目录执行 `node examples/skill-acp/run.mjs all`，按[Demo 说明](examples/skill-acp/README.md)区分离线验证与真实模型验证。

**本轮交接优先阅读 [现场适配任务书](docs/site-adaptation.md)。** 包含解析产物、内部私信、外发边界、性能回放及回退步骤。


用于把聊天求助或手工提交的日志整理成可追溯的诊断线索。桌面端为 Tauri + React，引擎用 Rust 和 SQLite。首次打开默认浅色。先看 [界面验收](docs/ui-audit.md)、[实现与测试记录](docs/acceptance.md)，交给其他 Agent 时连同整个 ZIP 和 [任务说明](AGENTS.md) 一起给。

**适配前先留 V0。** 评测中心和完整验收还需要 PATH 中的 Python 3.10+（命令 python）。关闭应用后执行 python scripts/eval-suite.py --out ../system-v0.json。启动隔离实例后进入「观测 → 评测中心」，按[综合评测操作单](docs/evaluation-spec.md)冻结测试集，保留报告，再开始调整。

接入聊天平台前，先读[消息轮询、触发与去重规则](docs/chat-trigger-policy.md)，再按[81 条场景验收表](docs/chat-trigger-cases.csv)编写回放测试。表中列出每个场景的预期动作、新增故障数和新增诊断次数。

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

## 大日志

超过 8 MiB 自动分块扫描。单文件上传上限 1 GiB，更大文件可放进工作区 logs 目录后填写相对文件名。详见 [使用与限制](docs/large-logs.md)。

## 源码和设计稿

源码开发按根 README 的环境要求安装 Node、Rust 和 Windows C++ 工具。执行 npm ci、npm run check、npm run desktop:build -- --no-bundle。Git 工作副本中可用 python scripts/package-site.py 重打包，先核对待打包文件，勿将现场资料放入源码。包中 SHA256SUMS.txt 列出文件校验值，ZIP 自身的校验值在包外。

[可交互多页原型](docs/agentdesk-prototype.html) 和 [诊断预览](docs/agentdesk-diagnosis-preview.html) 可直接用浏览器打开。原型使用模拟数据。以桌面程序、测试和[当前指南](docs/handoff.md)为准。
