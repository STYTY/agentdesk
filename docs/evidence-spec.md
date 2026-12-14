# 报告与引用 v1

GET /api/jobs/{id} 中 job.report 包含 version、profile、status、evidence、links、truncated、unreadable。完成后可含 skill、findings、history、agent 和 summary。简单无日志咨询以 job.verdict 为准。启用快照时在工作区 snapshots 内保留任务记录。日志和快照可能带原始数据，只在现场保存。

evidence 的每项含 file、line、source、text（前 320 字符）、ts、device、request、process、abnormal。E1 对应数组下标 0。links[0] 存放与 E1 关联的其他一基编号。筛选来源不重新编号。新报告使用从 1 开始的原文件行号。largeLogs 含 file、lines、selected、clipped。旧报告若 truncated 非空仍为尾段相对行号。关联要求同一非空设备、时间均已解析且差值不超过窗口；两个请求均有值时必须相同，否则要求相同非空进程。缺字段行可以保留供阅读，不能当成强关联。

验收输入为启动停滞 device=A17 和七个样例。检查 DEBUG 两条、文件系统拒绝行、文件名和设备。改为其他设备，确认 A17 明确标注的行不再进入该设备的证据。查看首个异常前后操作，记录反证。证据摘要有数量上限，缺失项须回看原件。规则和模型输出都需要人工判因。
