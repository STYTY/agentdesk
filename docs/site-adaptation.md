# AgentDesk 现场适配任务书

复盘、留出验证、发布与撤回按[诊断进化操作单](evolution-handoff.md)执行。

## 基线和分工

以本次推送的 Git 提交或同版 evolution ZIP 为基线。先记录 git rev-parse HEAD 或 ZIP 的 SHA256，不要把旧版 dist 里的 exe 混进新包。只在隔离工作区执行。不改现场原始包，先禁用回传，使用本地规则和关闭历史库。现场已有解析器负责解包、解码和还原文件，AgentDesk 从完成的产物清单开始。现场 IM 适配器负责验证登录身份和真正投递私信。开发 Agent 负责接入和测试，运行时模型只提供待复核的假设。

接入聊天平台前，先读[消息轮询、触发与去重规则](integration/chat-trigger-policy.md)，再按[81 条场景验收表](chat-trigger-cases.csv)编写回放测试。表中列出每个场景的预期动作、新增故障数和新增诊断次数。

### 第一步 · 无现场数据验收

应用退出时从解压根目录执行，Node 20.19+、Python 3.10+。源码目录需先按 START-HERE.md 构建。防止误连已启动的 8021 实例。

~~~powershell
node scripts/site.mjs doctor
node scripts/site.mjs verify
python scripts/bench-site.py --jobs 10000 --rounds 100
~~~

更改前后各按[综合评测操作单](evaluation-spec.md)保留系统测试和诊断测试两份报告。常规回放预期 27 项。GiB 测试见 [大日志](large-logs.md)，启用后 28 项。压力测试在临时工作区插入含 4 KiB 合成报告的任务，检测分页、筛选和指标。长跑用 --minutes 60。务必另记系统资源和用户操作时延。脚本仅统计本机 HTTP 时间，不能当作前端帧率。

### 第二步 · 接已有解析器

1. 向现场取得解析器接口、版本、成功与部分成功样例、七类文件映射、时间基准、设备和请求字段。选 3 至 5 个已知原因的脱敏包做最小验证。先通 DEBUG 和文件系统的同请求、同设备关联。
2. 每次在工作区 logs 下新建独立子目录。解析器完成后才发布清单。使用现有 CLI、服务或文件夹均可，现场只需把输出转成下述约定。未提供实际解析器时可这样生成样例清单：

~~~powershell
$ws=Join-Path $env:LOCALAPPDATA 'AgentDesk-Site\workspace'
$dir=Join-Path $ws 'logs\demo-pack-01'
New-Item -ItemType Directory -Path $dir -ErrorAction Stop
Copy-Item eval/data/site/*.log $dir
python scripts/manifest.py $dir --package-id demo-pack-01 --parser-version sample-v1
python scripts/manifest.py $dir --package-id demo-pack-01 --parser-version sample-v1 --apply
~~~

工作区以实际配置为准。启动应用，在手动诊断的路径框填 demo-pack-01/index.agentdesk.json，问题填 device=A17 request_id=R1。也可通过聊天 files 数组传同一路径。请勿只上传清单而不复制其引用的文件。

~~~json
{"version":1,"packageId":"demo-pack-01","parserVersion":"sample-v1","status":"ready","files":[{"source":"debug","path":"debug.log"},{"source":"filesystem","path":"fs.log"}],"errors":[]}
~~~

3. 文件名必须以 .agentdesk.json 结尾。path 相对清单目录、用正斜杠。禁止绝对路径、跨目录引用和嵌套清单。status 只接受 ready 或 partial。部分解析时 errors 写脱敏原因。每个任务最多 1024 份产物，清单最多 1 MiB。失败的产物必须体现在 errors 中。超过上限时按设备或故障区间拆包。
4. 脚本通过 profile.sources 和文件名匹配 .log、.txt、.jsonl。使用 --profile 指定现场配置。正则要兼容 Python 和 Rust。无匹配或多匹配会列为 partial。其他扩展、私有目录层级和解析器自带的元数据优先由现场适配器显式生成 source。参考 src-tauri/src/engine/bundle.rs、site.rs 和 [字段规范](profile-spec.md)。解析器命令、服务地址与密钥不能放入清单。
5. 用重跑验证缓存，再更改一份样例和解析器版本分别复测。现有缓存保存进程内读取样本，键包含路径、大小、修改时间、配置、提问和包版本。它不负责缓存第三方解包过程。不要原地替换同大小同时间戳文件。现场按原包摘要、解析器版本和参数建立不可变产物目录，调整诊断规则时直接复用该目录。

### 第三步 · 权限和外发

对外文本由 sink.rs 的 brief 使用受控文案生成。只给任务编号、初步判断、下一步或缺失提示。手动任务不回传。私有及受限任务跳过通用 Webhook 与 CLI，现场必须按 outbox 的 visibility 校验实际接收者。普通命令回执也只进本机 outbox。除帮助外，聊天操作命令要求显式 adminUsers，禁止将普通消息的显示名当成权限。管理员权限不等于详情权限。

内部聊天输入 /detail JOB-2401，任务号换成真实值。实际 IM 尚需接桥。**不要将内置 HTTP 接口开放给聊天用户**，它和桌面、SQLite 属于可信本机操作面，能查看完整报告。使用独立服务账号及操作系统目录权限保护工作区，不要把 private 加入代码仓、知识索引、普通 inbox 或共享目录。私信接入流程如下。

1. 管理员单独创建工作区 private/access.json。默认缺失即关闭。示例仅允许 staff-17 在指定私信会话查指定来源频道，受限或私有任务还需显式 restricted 为 true。手动任务的来源是 local，另行授权。

~~~json
{"staff-17":{"directChannel":"dm-17","channels":["#ops-db"],"restricted":false}}
~~~

2. 只有受信 IM 桥可写 private/inbox。它先校验平台消息来源、身份、会话类型及成员关系，拒绝群聊和重放，用平台不可变账号和真实私信会话生成下列 JSON。禁止照抄用户输入的身份字段。使用唯一请求 ID 作为文件名，写临时文件后原子改名为 *.json。仅允许管理员写 access.json。

~~~json
{"userId":"staff-17","directChannel":"dm-17","text":"/detail JOB-2401"}
~~~

3. 轮询后从 private/replies 同名文件取结果。仅当 visibility 为 private、recipientId 和 directChannel 都与原请求及当前身份匹配时才能发私信。发送前再次校验权限；失败时不得降级到群或 Webhook。消费后按现场保留策略清理，失败残留的 processing 文件由管理员检查。未授权和无任务返回同一错误，缺授权文件时不会处理。内部回复最多 2400 字符，含脱敏结论、前六条证据出处及最多三条核查建议。自动脱敏不能保证识别所有业务敏感信息。
4. 模拟普通用户、冒名、跨频道、错私信、受限任务、已撤销授权和正常查询。验收以实际收件人及普通群无详情为准，样例脚本仅验证本地文件接口。平台认证、操作系统 ACL 与真实投递均由现场完成。

### 第四步 · 知识、技能和模型

用 [知识规范](knowledge-spec.md) 转换双列数据，按故障分组留出测试集，先观察再启用。按 [评测](evaluation-spec.md) 比较原因 Top1、Top3。以实际日志维护 SKILL 正反例，MCP 只开经批准的只读补证服务。模型慢时对比初判、最终响应和降级率。现场需提供真实工单、代码版本、错误码、受信适配器和模型授权，不得用样例分数代替真实结果。

### 第五步 · 性能和交接

任务列表使用 limit=50 和 offset，支持 state、q、incident。未传 limit 的旧客户端仍取全量。引擎每次文件读取最多四路，包扫描同时最多两组，每任务按 16 MiB 除以文件数分配原始读取阈值，单文件不超过 8 MiB，超出就分块选取。样本缓存最多 128 份及约 32 MiB 样本正文和行映射，另有引擎、解码、缓存键和模型开销，非进程总内存上限。大包更早进入采样，需核对丢失线索。指标看板看读取和排队数，任务详情看缓存命中、扫描和关联耗时。模型基础上下文超过 12000 字符时保留首尾，另附编号证据，重复内容引用原编号。

交付现场变更清单、样本版本、真值、失败记录、速度与误判率和回退方法。修改代码后重跑构建、回放、界面测试，再按 [回退方案](rollback.md) 做恢复演练。恢复旧版前关闭私信桥和外发，避免旧程序沿用旧版全文回传行为。
