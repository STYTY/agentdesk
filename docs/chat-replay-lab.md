# 聊天消息感知与历史回放 · 设计与现场实施

基线为 AgentDesk `ef21b7f`，使用原[触发规则](chat-trigger-policy.md)与[81 条场景](chat-trigger-cases.csv)。本次实现位于 [examples/diagnosis-lab](../examples/diagnosis-lab/README.md)，与已有 SKILL 示例并存。先用独立实验台对照历史，再决定是否移入真实聊天入口。

## 1. 一次可以复现的实验

双击 [index.html](../examples/diagnosis-lab/index.html)，选「消息回放」。打开时显示完整结果。“从头”定位第一批输入，“单步”跳到下一个有事件的时刻。选择 1×、10× 或 100× 控制播放，也可直接拖动时间。点击表格中的行查看原因、消息 ID、会话与关联故障。下面的同集对比始终按完整回放计算，顶部统计跟随时间轴。

1. 在多群协作样例上固定基线。16 条输入得到 6 个新故障，另有 1 个增量版本。
2. 关闭「专用群自动接单」，点击「应用并重放」。新故障从 6 降到 5，诊断版本从 7 变成 6。`m8` 的 D22 异常包由自动受理变成候选。
3. 打开「查看调度」。模拟模型调用仍为 5 次，D22 原来就能由本地规则完成。只看模型次数会漏掉这次接单策略变化。
4. 导出报告。固定基线仅保存在当前页面，刷新前先导出。页面导入消息用 [messages.jsonl](../examples/diagnosis-lab/messages.jsonl)，不要将整份结果报告当作输入。
5. 真实材料先在批准目录脱敏并标注。将普通群、专用群、私聊分别试验，先选一天典型消息，再扩大到断网、跨日和交接班。

页面展示最近 300 条决策。回放先完整计算，再逐时显示轨迹，拖动进度不会重新调用模型或修改历史。离线导入只在本地处理，导出含消息全文和人员标识，按内部资料保管。

## 2. 当前程序与 Demo 的边界

| 环节 | 当前桌面程序 | 实验台与后续接入 |
|---|---|---|
| 来源 | [source.rs](../src-tauri/src/engine/source.rs) 读取目录消息，[http.rs](../src-tauri/src/engine/http.rs) 周期轮询 | 导入结构化历史，模拟同批分页、编辑、撤回；真实水位、身份和分页由现场桥负责 |
| 去重 | [mod.rs](../src-tauri/src/engine/mod.rs) 的 `ingest` 与 [db.rs](../src-tauri/src/engine/db.rs) 按频道和消息 ID 占键 | [replay.js](../examples/diagnosis-lab/replay.js) 分辨版本、冲突与撤回，内存去重。现场要做持久事务 |
| 聚合 | [conversation.rs](../src-tauri/src/engine/conversation.rs) 按频道和作者。默认轮询 3 秒、静默 4 秒、末条文件 0.8 秒、最长 10 秒 | Demo 采用可调等待、回复关系、人员与设备。参数只影响本次回放 |
| 触发 | [trigger.rs](../src-tauri/src/engine/trigger.rs) 提及或关键词后进入分级，默认分级和归并关闭 | 采用真实提及 ID 对应的脱敏字段。纯文件、补证、进度、取消走不同分支 |
| 执行 | 已有任务与工具调用 | 网页和 CLI 只产出计划。[联调脚本](../examples/diagnosis-lab/engine.mjs)单独向隔离引擎提交固定样例，不接收导入数据 |

不要同时让实验入口和原触发器创建任务。原有 triage 的 shadow 分支仍可能继续执行。生产观察应让新函数只返回建议动作，禁止触发执行器和回传。

## 3. 数据契约

每行一个事件，UTF-8 JSONL；界面与 CLI 也接受 JSON 数组。时钟为非负整数秒，可用相对时间或 Unix 秒，不要混合毫秒。对外平台 ID 应先稳定映射为不超过 96 个字符的字母、数字、点、下划线或短横线组合。实验台内 `room` 已代表平台、租户、环境和可见会话的组合别名，真实部署必须先完成无碰撞映射。

~~~jsonl
{"id":"m1","at":0,"room":"work","user":"u1","mentions":["desk"],"device":"A17","request":"R1","text":"启动失败稍后发包","work":{"priority":2,"agentSec":35}}
{"id":"f1","at":12,"room":"work","user":"u2","ref":"m1","authorized":true,"files":[{"hash":"debug-a","device":"A17","state":"pending"}]}
{"id":"f2","at":25,"room":"work","user":"u2","ref":"m1","authorized":true,"files":[{"hash":"debug-a","device":"A17","state":"ready","abnormal":true,"window":"w1"}]}
~~~

以上样例在第 35 秒启动一次。甲为发起人，乙为已获授权的贡献者。若两条状态通知的逻辑材料 ID 不一致，旧 pending 项仍会阻止启动。

| 字段 | 规范与责任 |
|---|---|
| `at / sent` | at 是入批可见时间。同一秒的记录视作同一批，先按 sent 排序，默认取 at。sent 是消息发生时间，弱关联回看用它。故障时间另由 window 指定 |
| `room / user / id / rev` | 群、用户、消息 ID 与修订号。默认 rev=1。默认 work、other 仅提及，ops 允许文件，dm 为私聊。只允许 u1 和 u2。未知群拒绝，缺 ID 保留候选 |
| `kind` | 默认 message，另有 delete、other、note、recover。recover 只是已持久化记录待核对的模拟信号 |
| `text / mentions / bot / forwarded` | 本次原创文本、平台提及 ID 数组、机器人与转发标记。测试机器人 ID 为 desk。手输 @ 不等于原生提及 |
| `ref / thread` | 引用原消息 ID 与线程。不能用另一会话的引用来拉取证据 |
| `device / request / topic / window` | 预提取的设备、请求、标准化症状和故障时段 ID。现场先从可信来源做别名映射和校时。本例没有从任意自然语言自动提取这些实体 |
| `files[]` | 每项有 hash、device、state、abnormal、window、relevant。hash 是规范化材料 ID，示例用短别名；现场保留原件 SHA256 及按故障过滤的产物摘要。state 为 pending、ready 或 failed，省略视作 ready。relevant=false 不追加增量 |
| `partial / complete` | 已确认允许使用部分材料、明确发完。已经知道还有 pending 时仍需等待 |
| `authorized / operator / privateApproved / denied` | 分别表示跨人员协作、案件操作、专用私信已核权、拒绝。它们是模拟输入，只能由可信桥填充。禁止照抄聊天正文或用户上传文件中的权限声明 |
| `bootstrap / stale / paused / clockSkew / correction` | 首启历史、超龄、暂停、时钟异常、修正目标。现场由采集和治理逻辑生成 |
| `work` | 调度测试参数，由首个受理事件携带，详见[调度文档](diagnosis-scheduler.md)。生产要从实际证据、策略和授权计算，不接受用户自报优先级或工具权限 |

界面单次最多 4 MiB、5,000 条消息，联动最多 1,000 个任务。长历史建议按完整故障切分，保留跨切片的引用与时间窗，不能简单按零点截断。CLI 配置 `chat.rooms` 覆盖整张群映射，支持 mention、auto、private、observe、off；users 和 staff 也是整组替换。

## 4. 时序、角色和去重的执行规则

~~~mermaid
flowchart TD
 A[按接收批次推进虚拟时钟] --> B[核验人群与版本]
 B --> C[还原当前有效输入]
 C --> D{命令、进度或取消}
 D -->|是| E[单独处理，不产生新诊断]
 D -->|否| F[按回复、线程、设备、请求关联]
 F --> G{有效求助或授权文件}
 G -->|否| H[忽略、候选或询问]
 G -->|是| I[等待材料或静默结束]
 I --> J[创建或更新故障版本]
 J --> K[传递给智能调度器]
~~~

**先处理当秒事件，再处理恰好到期的定时器。** 更早的超时先结算。等待 300 秒时，第 300 秒送达的有效材料仍有效；第 301 秒无引用文件不能自动唤醒已休眠任务。单独到达的文件回看默认 120 秒，含边界，明确引用可以超窗但必须重新核权。

- 文本静默 5 秒，文件静默 10 秒。纯文本持续补充说明时以 30 秒为上限。已承诺发包或有 pending 产物时，优先等材料。解析失败提示重传。
- 同一条消息重复接收不创建新任务。同版本内容矛盾时暂停核对。重发相同证据走 REUSE；仅进度咨询走 STATUS。设备或请求变化优先拆开，归属不唯一先 ASK。
- 运行中补充有效证据先合入待复核集合，默认最后一次增量后 30 秒生成 UPDATE 计划。调度器确保同一故障版本间串行。已取消故障的迟到引用不会复活任务。
- 时间轴里的 WAIT 表示定时器或材料等待，HOLD 为内部候选，ASK 为拟询问，DENY 为拒绝，RUN 为新受理，UPDATE 为已有故障的新版本。SPLIT 是验收场景中出现多次 RUN 的汇总标签。
- 示例默认以同一权限域、同一线程下唯一匹配对象进行弱关联。真实环境建议增加故障发生范围和业务系统约束。只有账号相同、文字相似或距离相近时不能跨设备合并。

## 5. 如何验证规则

从根目录执行。使用未占用的报告文件名，CLI 不会覆盖已有报告。

~~~powershell
$d = "examples/diagnosis-lab"
node "$d/test.mjs"
node "$d/run.mjs" chat "$d/messages.jsonl" - "../chat-v0.json"
node "$d/run.mjs" chat "$d/messages.jsonl" "$d/trial.json" "../chat-v1.json" "../chat-v0.json"
~~~

`-` 使用默认输入或默认参数。两次比较必须是相同模式、相同解析后输入摘要。报告 `comparison.diff` 展示指标变化，`comparison.changes` 按会话与消息 ID 给出前后时间、动作、原因。比较过程不自动判定哪一版更好。`chat.trace` 是完整决策，`chat.cases` 是材料和参与人，`chat.tasks` 是发出的执行请求，`execution` 是虚拟调度结果。页面与 CLI 报告结构不同，请用 CLI 生成 CLI 基线。

[scenarios.mjs](../examples/diagnosis-lab/scenarios.mjs)独立编写输入，[test.mjs](../examples/diagnosis-lab/test.mjs)读取原 CSV 的动作、新增故障数和新增诊断次数作为预期。A 组 12 条意图，B 组 14 条附件，C 组 11 条协作，D 组 14 条复用，E 组 18 条轮询，F 组 12 条边界。重复跑同一输入比较输出一致性，并附加材料集合、人员、到期秒数等断言。

**测试覆盖边界**。81 项检查对应决策层。B12 的跨设备过滤在输入中已完成。D 组部分测试预置排队、运行或已完成状态。E02、E11 使用重复事件模拟竞争和重读；E12、E13 使用已存在记录模拟恢复。没有真正制造数据库并发提交、进程崩溃、平台发信超时或离群事件。没有实现自动聊天回复、持久化游标、完整撤回后的证据重算和双向调度状态同步。现场必须补以下验收。

## 6. 异地 Agent 实施顺序

1. 保存基线，按 [现场操作单](../AGENTS.md) 验收。确认平台能提供的 ID、线程、回执、编辑撤回、附件 ready 与可信成员关系。先在隔离目录生成可复现的输入，不启用发信。
2. 将平台事件转换为本文契约。分页追齐后再决定是否触发。SQLite 将连续已落库水位与收件箱一起提交，独立记录待处理状态。在落库、建任务、投递三个位置分别中断并重启，核对无遗漏和无重复。版本冲突转人工。
3. 在 Rust 端抽出无副作用的决策函数。先与 JS 样例逐项对照，再加入同一故障下多附件晚到、无设备、日志时间错误与其他群复用工单场景。为撤回、编辑补充版本回滚。把调度器返回的 queued、running、done、canceled 回写故障，避免把已完成任务永久显示运行中。
4. 从历史工单按故障实例留出标注集。记录应受理时刻、目标设备、发起人、期望附件、允许调用次数和允许收件人。分别核算自动接单精确率、召回率、多余执行率、误合并和误拆分次数，分母为零标未测。对照旧规则逐条复核差异，不能由新规则自己生成真值。
5. 先开放一个测试群的真提及，再验证专用群只发包。跨设备、越权、重复调用或错误简报一旦出现即停止自动路径。回退到原入口时停新队列、保留游标和待投递记录，逐项核对在途任务后恢复。具体见[回退](rollback.md)。
