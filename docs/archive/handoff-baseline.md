# 历史记录 · a0549f7 实施前的评估与测试草案

> **历史资料** · 本文按原版本保留。当前操作见[现场任务书](../site-adaptation.md)，后续计划见[演进路线](../roadmap.md)。

以下为历史版本，命令和缺口不适用于本交付版。请使用 [当前接入指南](../handoff.md)。

# AgentDesk 框架交付与现场接入指南

适用基线为 `a0549f7`。换版本后先记录实际提交号并复核接口。目标是让现场 Agent 按固定步骤接入数据、调整参数、验收和撤回改动。**当前仓库可用于开发和样本评估，尚未达到只换配置即可交付的标准。**

## 1. 两端的职责

| 这里先交付 | 现场环境完成 | 完成的判据 |
|---|---|---|
| 统一证据、候选原因、报告格式和版本 | 提供脱敏样本、字段释义、已知故障的实际原因 | 从任一报告能定位原文件和行号，复制与回传结论相同 |
| 七类来源的解析接口、时间合并、DEBUG 关联与补读 | 映射文件名、时间格式、设备、线程、错误码和版本 | 正常、异常、缺文件与截断场景都有预期输出 |
| 历史库导入、隔离观察、检索与评测 | 清洗双列知识、确认同义词和可接受原因 | 未启用知识时正式结果不变，启用后能比较增益 |
| Agent 超时降级、证据校验和延迟回放 | 选择本地可用模型，测排队与响应时延，调整预算 | 模型离线或慢响应时仍有本地线索，迟到结果不覆盖人工确认 |
| 配置校验、版本记录、发布和回退工具 | 在副本上试配，人工核准后切换 | 可以用同一输入重现改动前后的差异并恢复旧版本 |

接手角色分清两类。**开发 Agent** 负责执行本指南、改配置或写适配器。**运行时 Agent** 接收证据做分析。ACP 探测只说明后者的部分能力。它不能证明开发 Agent 能独立设计框架。

### 现状与边界

- 已有 [Rust 引擎](../../src-tauri/src/engine/mod.rs)、[日志合并](../../src-tauri/src/engine/logpack/mod.rs)、[专业技能](../../skills)、[JSONL 历史库](../../src-tauri/src/engine/history.rs)、[快照断言](../../eval/run.mjs)和[能力探测](../../eval/probe.mjs)。
- 可配置的现有能力见 [config.rs](../../src-tauri/src/engine/config.rs)。修改前核对字段是否被 `apply_patch` 读取，保存后再读回。配置声明存在并不保证执行路径已使用它。
- 现场目前只能通过代码扩展部分日志解析。独立文件系统与运行日志适配、七路有界并行、结构化报告合并、双列知识的根因评测、向量检索、审核闭环和配置一键回滚均不能视为已交付。
- [交互原型](agentdesk-prototype.html)使用模拟数据，刷新重置。原型中的线程数、双路推理和审核按钮不能作为实际 API 或配置字段使用。

## 2. 在新环境建立基线

以下命令适用于 Windows PowerShell，均从仓库根目录执行。先用仓库自带样例。真实日志、原始知识、运行配置和模型凭据留在现场仓库之外。不要把本机运行产生的能力画像当成对端实测数据。

### A. 检查工具和离线样例

```powershell
git rev-parse HEAD
git status --short
node --version
rustc --version
npm ci
if ($LASTEXITCODE) { throw '依赖安装失败' }
npm run check
if ($LASTEXITCODE) { throw '基线检查失败，先记录首个失败项' }
npm run probe:selftest
if ($LASTEXITCODE) { throw '探测脚本自检失败' }
npm run history -- --file eval/data/history-sample.jsonl
if ($LASTEXITCODE) { throw '历史检索样例运行失败' }
```

请在新检出的副本安装依赖，`npm ci` 会重建依赖目录。以 [.nvmrc](../../.nvmrc) 和 [rust-toolchain.toml](../../rust-toolchain.toml) 为准。该基线的历史样例共有 300 条，270 条索引、30 条测试，按类别计算 Recall@3 为 60%。这只能核对脚本是否跑通。旧手册的 69% 来自另一套合成数据。

### B. 启动仅供样例使用的实例

关闭或避开已有 8021 实例，不能对正在使用的桌面程序执行以下配置写入。终端 A 执行以下命令，记下输出的完整目录。

```powershell
$env:AGENTDESK_WORKSPACE = Join-Path $env:TEMP ("agentdesk-check-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $env:AGENTDESK_WORKSPACE | Select-Object -ExpandProperty FullName
npm run engine
```

终端 B 在同一个仓库根目录执行以下命令。在提示处粘贴终端 A 输出的完整目录。只有目录一致才继续。

```powershell
$ErrorActionPreference = 'Stop'
$ws = (Resolve-Path -LiteralPath (Read-Host '终端 A 的新工作区目录')).Path
$api = 'http://127.0.0.1:8021/api'
$info = Invoke-RestMethod "$api/config"
if (!$info.workspace -or (Resolve-Path -LiteralPath $info.workspace).Path -ne $ws) { throw '实例不匹配' }
if ($info.config.webhookUrl -or $info.config.replyCommand) { throw '检测到外部回传配置，请换空白工作区' }
function Set-DemoConfig($patch) {
    $body = $patch | ConvertTo-Json -Compress
    $null = Invoke-RestMethod "$api/config" -Method Post -ContentType 'application/json' -Body $body
    $readback = (Invoke-RestMethod "$api/config").config
    foreach ($key in $patch.Keys) {
        if ($readback.$key -ne $patch[$key]) { throw "配置未生效 $key" }
    }
}
Set-DemoConfig @{agentMode='skill'; historyMode='off'; snapshotEnabled=$true; triageMode='off'; incidentMerge='off'}
$snap = Join-Path $ws 'snapshots'
npm run eval -- --live http://127.0.0.1:8021 --from "$snap" --strict
if ($LASTEXITCODE) { throw '样例执行或断言失败' }
$count = @(Get-ChildItem -LiteralPath $snap -Filter '*.json' -File).Count
if ($count -lt 2) { throw "只有 $count 份快照，请检查两条样例是否实际完成" }
```

对照 [basic.jsonl](../../eval/cases/basic.jsonl) 逐条核对两条任务的提问与附件名称，检查快照和最新 `eval/runs/*.md`。若任务遗漏、退化为无附件咨询、断言未覆盖输入或仍在运行，记录失败，不能仅看退出码。当前 `--strict` 只对关键断言失败返回非零，空目录可能未触发关键断言。重试时新建工作区，避免旧快照被重复计算。

### C. 验证历史库加载和撤回

在终端 B 继续。只在上述样例实例运行，验证期间不投递新任务。当前 `shadow` 会将历史先验传入技能打分，不能用于不影响正式任务的线上实验。

```powershell
Copy-Item -LiteralPath eval/data/history-sample.jsonl -Destination (Join-Path $ws 'history.jsonl')
try {
    Set-DemoConfig @{historyMode='shadow'; historyFile='history.jsonl'}
    $null = Invoke-RestMethod "$api/history/reload" -Method Post
    $stats = Invoke-RestMethod "$api/history/stats"
    if ($stats.count -ne 300 -or $stats.mode -ne 'shadow') { throw '样例库加载数量或模式不符' }
} finally {
    Set-DemoConfig @{historyMode='off'}
    $null = Invoke-RestMethod "$api/history/reload" -Method Post
    if ((Invoke-RestMethod "$api/history/stats").count -ne 0) { throw '历史库未卸载' }
}
```

依据为[配置保存](../../src-tauri/src/engine/mod.rs#L563)、[历史库重载](../../src-tauri/src/engine/mod.rs#L235)及[统计接口](../../src-tauri/src/engine/http.rs#L477)。只修改配置不会自动重建内存历史库。关闭历史库会卸载内存数据，原文件仍保留。结束测试后在终端 A 按 Ctrl+C 停止该测试实例。

需要测运行时模型时，另用已允许调用的模型及合成数据，按[手册](handbook.md)先跑 `npm run probe:acp -- --env-only`，再按需跑普通探测。后者会调用模型。检查 `git status --short`，`eval/runs/capabilities.json` 是被跟踪的文件，现场目录等信息不要直接提交。

## 3. 框架端待实施的最小任务包

以下是待开发的验收约定。测试名和未来字段均为建议，不能声称已存在。按 F1 到 F5 推进，每项先补失败测试，再做最小改动，最后跑 `npm run check`。每次交接记录通过的测试名、失败用例与当前提交号。

| 编号 | 改动入口 | 最小可重复验收 |
|---|---|---|
| F1 隔离历史库 | `engine/mod.rs` 的 `run_turn`、`skills.rs`、`src-tauri/tests/engine.rs` | 造一个只有历史先验才能改变排名的样例。off 与 shadow 的候选分数、选中技能、正式提示、最终结论相同。shadow 单独记录命中，on 可参与判断。另测空库和加载失败。 |
| F2 报告统一 | `model.rs`、`mod.rs`、`snapshot.rs`、`sink.rs` 和 `JobDetailPage.tsx` | 未命中技能仍能展示事实。伪造证据不能进入结论。复制、快照、回传使用同一报告版本。超时后返回的旧结果不能覆盖人工确认。 |
| F3 日志适配 | `attachment.rs`、`logpack/mod.rs`、`context.rs` | 先交付一个完整 DEBUG 样例和一个文件系统样例。加入同时间不同设备干扰行，应只关联正确请求。再覆盖七类、缺失、时间偏移、超过 8 MB、低并发与取消。 |
| F4 检索与真实评测 | `history.rs`、`eval/history.mjs`、`eval/run.mjs` | 线上与离线走同一 Rust 排序逻辑。支持无分类双列知识、无附件查询、按不同原因去重、留出事件评估。零有效样本或缺必需用例必须明确失败。 |
| F5 配置与交付 | `config.rs`、`http.rs`、设置页和脚本 | 提供带版本的样例配置、未知字段报错、试运行差异、导出与还原。对全新工作区完成一次导入、诊断、反馈、撤回、重放。 |

先交付一条完整纵向流程，再扩充向量召回、更多模型并发和界面。每个新增现场参数都要有默认值、适用范围、示例和错误用例。业务专有规则放在适配文件中，避免把设备名、路径或客户知识写死在通用引擎。

## 4. 现场交付物与最小样例

以下是建议的现场资料布局，当前引擎只直接读取其中的日志和历史 JSONL。其他文件用于交接、验证和后续开发，不能直接 POST 为配置。

```text
site-private/
  logs/                 脱敏日志副本，按事件分目录保存
  history.jsonl         清洗后的现象和原因
  sources.csv           来源映射和时间说明
  expected.jsonl        独立复核的原因和证据，仅供评分
  runs/                 各轮评测摘要、配置差异与回退记录
```

先选一个已确认故障、一个表现相近但原因不同的故障、一个正常对照。缺少真实标注时只验证读取和关联，禁止宣称准确率。每次向引擎投递时，把对应事件的附件副本放到独立工作区的 `logs/` 下，用相对文件名引用。

**来源映射示例**（现场填写，CSV）

```csv
event_id,file,source,encoding,timezone,time_field,entity_key,correlation_key
E01,debug.log,debug,UTF-8,Asia/Shanghai,ts,device,request_id
E01,fs.log,filesystem,UTF-8,Asia/Shanghai,ts,device,pid
```

**历史知识示例**（现有引擎格式，UTF-8 JSONL）

```jsonl
{"id":"K01","symptom":"切换配置后启动停滞","conclusion":"配置文件访问被拒"}
```

**留出事件示例**（拟议评分格式，不进模型上下文）

```jsonl
{"event_id":"E01","question":"切换配置后一直在加载","acceptable_causes":["配置文件访问被拒"],"required_evidence":["debug.log:2","fs.log:1"],"forbidden_claims":["设备已断电"],"split":"test"}
```

与上述事件配套的最小测试输入如下。第一段为 `debug.log`，第二段为 `fs.log`，用于验收 F3，不代表当前已经识别这些字段。

```text
2026-12-14 14:21:12.026 DEBUG device=A17 request_id=R1 pid=218 open /cfg/B.ini
2026-12-14 14:21:12.031 DEBUG device=A17 request_id=R1 pid=218 open failed rc=13
2026-12-14 14:21:12.032 DEBUG device=B03 request_id=R9 pid=218 open ok
```

```text
2026-12-14 14:21:12.029 WARN device=A17 pid=218 path=/cfg/B.ini EACCES
```

验收时应排除 B03 的成功记录。删除测试副本中的文件系统输入做缺失源测试时，不能继续引用该文件。为防止答案泄漏，实际留出事件的原工单及近重复记录不能进入检索库。这里的 K01 与 E01 只演示字段，不能用作有效召回测量。

## 5. 每轮现场优化的执行单

1. 建立独立目录，固定代码版本、配置副本、知识版本、样本清单与模型。核对可外发的数据范围，未确认时仅用本地规则和合成样例。
2. 记录失败属于读入、时间关联、检索、推理还是展示。每轮只改变一个因素，例如 DEBUG 时间格式。若框架没有对应适配接口，输出最小脱敏复现和缺失字段，将任务交回框架端，不猜配置名。
3. 先跑三个对照事件，再跑完整留出集。统计正确原因命中数与分母、错误确认数、未定位数、首条有效线索及完整报告 P50/P95。样本太少时逐例列出，不据此推断生产效果。
4. 出现跨设备误关联、无效引用、错误确认增加、旁路污染或用例缺失时暂停切换。恢复上一版配置和知识副本，重载历史库，重跑同一批样例。涉及数据库变更时使用停机前的一致性备份和匹配的旧程序做恢复演练，不在原库上试验。
5. 现场负责人依据预先约定的正确率与耗时预算决定是否切换。未给出预算时报告差异并保留现网版本。只带回脱敏结果、通用代码改动及最小合成测试。

### 复制给接手 Agent 的首条任务

> 阅读 docs/handoff.md 第 1、2 节。此次只做 A、B、C 三步的样例基线，不改业务源码，不接入真实数据，不调用外部模型。先报告提交号和工作区状态。每步记录执行命令、退出码、实际快照数和两条样例是否匹配。失败时给出首个报错和最小复现，标记后续依赖步骤未执行。样例库应能加载 300 条并撤回到 0 条。完成后报告哪些条件已经实测、哪些仍缺失，以及下一项独立任务。不要把原型、旧报告或未执行的步骤写成通过。

### 每次返回的交接记录

```text
提交号 / 环境编号 / 配置版本 / 知识版本 / 测试集版本
本轮唯一改动 / 上一可用版本 / 回退动作
命令及退出码 / 预期与实际样本数 / 跳过原因
正确原因命中数及分母 / 错误确认数 / 未定位数
首条有效线索与完整报告耗时 / 是否调用模型
失败样例编号 / 可复现步骤 / 是否已验证回退
结论（通过、失败、未验证） / 下一项任务
```
