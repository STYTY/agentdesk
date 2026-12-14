# 现场配置 v1

在工作区放置 profile.json。缺省值见 [完整样例](../profiles/default/profile.json)。未知顶层字段会报错，字段用 camelCase。复制后改 name 以便核对报告。UTF-8 JSON 中反斜杠需要转义。

| 字段 | 含义与约束 |
|---|---|
| version、name | 1、非空名称。每次发布改名称并另存老文件 |
| workers | 每个任务内同时扫描的文件数，1 到 8，默认 3。任务并发会叠加 |
| timeoutSeconds | 单次 ACP 等待预算，5 到 600 秒，默认 120。排队、解析另计 |
| windowMs、offsetMs | 时间窗口 1 至 86400000 毫秒，默认 60000。按来源加偏移，绝对值不超过一天，快 2 秒写 -2000 |
| sources | 来源到文件名正则，键按字典序优先，避免一名多配。沿用样例七个键 |
| device、request、process | 第一个捕获组为值，问题文本也可提供设备和请求以排除冲突行 |
| timestamp | 可选，仅一个捕获组，取已有解析器支持的时间或整数毫秒 |
| anomaly、synonyms | 异常行正则，检索扩展词表。别把通用词映射到具体根因 |

在已启动的隔离实例上操作。先复制默认文件，手动改一项，然后校验和预演，核对工作区再写入。错误用例为 workers=0、缺捕获组、未声明来源的 offsetMs。

~~~powershell
$ws=(Invoke-RestMethod http://127.0.0.1:8021/api/config).workspace
Copy-Item profiles/default/profile.json "$ws/candidate.json" -ErrorAction Stop
node scripts/site.mjs validate "$ws/candidate.json"
python scripts/prepare_site.py install "$ws" profile "$ws/candidate.json"
python scripts/prepare_site.py install "$ws" profile "$ws/candidate.json" --apply
~~~

新任务读取配置。重跑样例并检查 job.report.profile。变更期间暂停新输入。工具预演展示目标与字节数，字段差异可用 git diff --no-index 对照新旧文件。
