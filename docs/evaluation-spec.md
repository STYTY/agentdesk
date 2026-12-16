# 综合评测操作单

在新交付版上先跑未适配的 V0。旧版缺少评测接口。保留原包，测试报告放在源码目录外。运行环境为 Windows x64、Python 3.10+、Node 20.19+。仅用隔离工作区与脱敏附件，退出其他实例，关闭聊天回传。每次只变一个因素。

## 关闭程序时测系统

~~~powershell
python scripts/eval-suite.py --out ../system-v0.json
# 完成一项适配并重新构建后，在相同机器、相同负载下重复
python scripts/eval-suite.py --baseline ../system-v0.json --out ../system-v1.json
~~~

依次执行 doctor、27 项回放（含聊天、手动、权限、慢模型、MCP、评测门禁和诊断进化）、万任务分页 100 轮和一次搜索。可在两条命令同时追加 --gib 测 1 GiB 日志、--minutes 60 延长分页测试、--ui 运行浏览器与 32 组布局检查（先按[界面验收](ui-audit.md)配置依赖）。各阶段使用临时目录。ZIP 优先使用 bin/AgentDesk.exe，源码适配后须用干净 Git 副本构建并核对报告 executable 摘要，避免测到旧 bin。

报告禁止覆盖。任务数、轮数、时长、选项应一致。退出码 0 通过、2 阻断、3 需复核，命令或输入错误另见终端。回放失败、覆盖减少或几何检查失败阻断。系统环境变化、分页 P95 或单次搜索耗时增长超过 15% 提示复测。单次搜索易受调度影响，至少交替跑三组，按中位数复核。

## 启动隔离实例后测诊断

1. 先设本地规则、关闭知识。观测 → 评测中心 → 冻结内置样例。先用启动故障、文件访问、正常设备三例验证链路。知识关闭时内置检索项会提示复核。
2. 按故障分组切分训练与保留集，同一故障的改写不得混入训练。将脱敏产物放到工作区 logs。导入 UTF-8 JSON 数组或每行一个对象的 JSONL。下面为单行示例。

~~~json
{"id":"F1","category":"权限","critical":true,"question":"配置读取失败 device=A17","files":["fs.log"],"expected":{"acceptableCauses":["EACCES","文件访问受限"],"requiredEvidence":["EACCES"],"sources":["filesystem"],"forbiddenDevice":"B03","forbiddenBrief":["A17",".log"],"knowledge":["配置访问被拒"]}}
~~~

3. 正例按 verdict 中任一原因子串匹配。负例 expected 使用 {"negative":true}，需任务完成、无发现、无异常证据、无模型报告且简报未确认。证据文本、来源逐项检查。knowledge 是可接受的知识结论，按前十检索计排名。禁止项按所列字符串或设备检查，不能替代人工保密审核。最多 2000 例，每例 16 个附件，解析清单关联文件一起计算 SHA256。冻结只保存用例与摘要，原件须另存。输入变化需重新冻结，不能与原集直接比较。
4. 标记 V0，固定并发 1–8、重复 1–20、总数不超过 5000。保持窗口可见。保存工作区 evaluation 下 datasets、runs、comparisons 以及原工作区快照。每次评测会创建手动任务。用同一隔离实例测试 V1，或在副本保留相同路径结构、附件与报告。设置相同预热条件。模型模式需要明确许可，检查工具与数据边界。先测知识观察，再测启用，最后单独测模型。
5. 选择版本对比，查看退化用例并点进原任务。在用例明细标注正确、错因或误报，生成新报告，保留原版。两版复核相同样本。未达标按[优化步骤](optimization-playbook.md)定位，必要时按[回退](rollback.md)恢复原包和工作区。报告含内部标识，仅供内部使用。

## 如何判读

- 先看阻断项。任务未完成、核心用例失败或退化、禁止设备关联或简报违规均阻断。再看误报、证据、来源、Top1/3/5、MRR、重复结论一致率与人工判定。子串匹配不代表根因正确。缺失指标不按零算。
- 对比排队、首条信息、完成、扫描、解析、模型、检索的 P50/P95/P99。检查引擎工作集、CPU、进程 I/O、工具调用、Token 和费用。默认完成及首条信息 P95 容许增长 15%，内存和 Token 20%，原因匹配率不容许下降。缓存命中率相差超过 20 个百分点需复测。样本少时 P99 近似最慢一例。
- 进程采样不含外部模型和 WebView。页面滚动采样使用固定列表，需另测真实桌面交互、长时间运行、现场解析器及模型。仅用模拟 ACP 无法衡量真实模型成本和质量。

## 自动化诊断

运行中执行 python scripts/evaluation.py request.json，每个请求一个 JSON 文件。按顺序替换上次返回的 ID。CLI 不采集浏览器帧率。

~~~jsonl
{"op":"freeze","demo":true}
{"op":"start","dataset":"替换数据集ID","label":"V0","workers":2,"repeats":3}
{"op":"catalog"}
{"op":"report","id":"替换运行ID"}
{"op":"compare","before":"替换V0运行ID","after":"替换V1运行ID"}
~~~

## 单独验证知识召回

程序退出后 node scripts/site.mjs verify 会自行启动临时实例，打印工作区和通过项数。单独评分则需要运行中的本地引擎，知识已加载。先用样例 history.jsonl 配合 [三条问题](../eval/data/site/expected.jsonl)，再换成现场冻结集。

~~~powershell
$ws=(Invoke-RestMethod http://127.0.0.1:8021/api/config).workspace
node scripts/site.mjs score eval/data/site/expected.jsonl "$ws/before.json"
# 调整一项参数，重新加载相同案例
node scripts/site.mjs score eval/data/site/expected.jsonl "$ws/after.json"
node scripts/site.mjs compare "$ws/before.json" "$ws/after.json"
~~~

每行 JSON 的 id 唯一，question 只写现象，acceptable 为可接受原因字符串数组。按原因全文相等计分。rank 为首个命中名次，0 表示前十无匹配。Top1 和 Top3 输出命中条数，除以 count 得比例。p95 是本机 HTTP 检索毫秒数。对比要求相同 ID 顺序，任一命中数下降返回非零，耗时需另判。保持问题和标准答案内容不变。样例仅验证流程。

现场按故障、时间和设备族分组隔离相似工单，测试问法不能直接回填检索库。留出负例和信息不足的工单，单独人工检查误确认率。分别测关闭、观察、启用对实际诊断结论的影响。记录清洗数、每个错因、证据引用准确性、跨设备误连、初判延迟、模型总耗时、降级率和人为纠正率。score 只测召回，不代表端到端诊断准确率。
