# 基线和评分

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
