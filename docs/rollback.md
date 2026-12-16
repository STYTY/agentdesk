# 回退演练

从「诊断进化」发布的候选在原记录中勾选确认并点击「撤回发布」，核对下一次诊断或搜索。操作不会恢复其他配置或清除历史报告。见[操作单](evolution-handoff.md)。

变更前等待任务完成，停止新输入。记录运行目录、historyMode、模型、MCP 列表和仓库配置。整库备份应退出含托盘的进程后复制整个工作区，保留 SQLite 相关文件。单文件安装会在 site-backups 下创建独立目录，记录旧文件是否存在。

~~~powershell
$ws=(Invoke-RestMethod http://127.0.0.1:8021/api/config).workspace
Get-ChildItem "$ws/site-backups"
# 把下行替换为安装时打印的具体目录
$backup=Join-Path "$ws/site-backups" '20261215-120000-000000'
python scripts/prepare_site.py rollback "$ws" "$backup"
python scripts/prepare_site.py rollback "$ws" "$backup" --apply
~~~

先预演再写入，核对目标引擎。按改动逆序处理。原来没有基础知识文件时会移除新文件并关闭历史模式，按需恢复之前的模式。重新核对索引数量、配置名和一条已知故障。单文件回退不包含审核状态、模型与仓库设置。SKILL 可撤回最近一次保存，知识增量可逐条撤下，其他设置恢复记录值。整库恢复时退出程序，用备份副本作为新的 AGENTDESK_WORKSPACE 启动，保留故障副本供分析。
