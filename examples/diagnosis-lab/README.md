# AgentDesk 离线实验台

**直接打开 [index.html](index.html)**。默认浅色，支持消息回放和智能调度两个页面。纯 HTML 与 JavaScript，无需启动服务，不调用外部模型，也不会向 IM 发送消息。请完整解压，不要只复制 HTML 文件。配套[消息回放设计](../../docs/integration/chat-replay-lab.md)和[调度器设计](../../docs/integration/diagnosis-scheduler.md)。

## 先做两个对照

1. 消息回放页选择「从头 → 单步」或倍速播放，点一条事件查看解释。点击「固定当前基线」，关闭「专用群自动接单」，应用。样例应从 7 个执行请求变为 6 个。调参只改变本页实验，不能修改桌面程序配置。
2. 点击「查看调度」，数据默认来自上一步的完整回放。切换到「混合负载样例」，固定基线。将并发从 2 调为 1 再应用，查看队列和超时降级。导出报告保存当前实验；刷新会重置页面。
3. 用 [messages.jsonl](messages.jsonl) 和 [load.jsonl](load.jsonl) 分别练习导入。每行仅一个 JSON 对象。事件使用秒，文件和身份字段用脱敏 ID。导出含内部输入，只能留在授权目录。请勿直接导入生产聊天记录。

## 命令行

在根目录用 Node 20.19+ 运行。前四条不需要桌面进程。最后一条会启动临时引擎，需要完整 Windows 交付包或先构建，8021 端口必须空闲。

~~~powershell
node examples/diagnosis-lab/test.mjs
node examples/diagnosis-lab/run.mjs chat
node examples/diagnosis-lab/run.mjs schedule
node examples/diagnosis-lab/run.mjs chat examples/diagnosis-lab/messages.jsonl - ../lab-before.json
node examples/diagnosis-lab/engine.mjs
~~~

CLI 的位置参数依次是模式、输入、参数文件、输出、旧报告，缺省输入和参数可用短横线代替。输出文件必须为新路径。输入不同的基线会被拒绝。现场可以从 [trial.json](trial.json) 与 [single-slot.json](single-slot.json) 复制设置。CLI 只用于离线复现，不接 IM。

另有可选的 [界面测试](test-ui.mjs)，需要 Edge 和 playwright-core。将 PLAYWRIGHT_CORE 设为本机已安装模块的绝对路径，再执行 `node examples/diagnosis-lab/test-ui.mjs`。截图生成在系统临时目录。

## 测试范围

[81 条规则](../../docs/chat-trigger-cases.csv)有独立输入夹具和决策、计数断言，另外检查 22 项调度行为。模拟时钟、预置案件和布尔型授权用于验证策略。数据真实提取、现场权限、持久化与进程故障恢复仍需单独实现和验收。联调用合成样本走真实 AgentDesk 引擎及本机 MCP，模型端为测试替身。

如需单文件版，执行 `node examples/diagnosis-lab/build-html.mjs`，打开 `dist/AgentDesk-Diagnosis-Lab.html`。单文件包含网页和默认样例，命令行验收、源代码及文档请用完整交付包。
