$ErrorActionPreference='Stop'
$ws = Join-Path $env:LOCALAPPDATA 'AgentDesk-GPUI/workspace'
$api = 'http://127.0.0.1:8021/api'
$engineId = [int](Get-Content "$ws/native-engine.pid")
$listener = Get-NetTCPConnection -LocalPort 8021 -State Listen -LocalAddress 127.0.0.1
if ($listener.OwningProcess -ne $engineId -or (Invoke-RestMethod "$api/config" -NoProxy).workspace -ne $ws) {throw '不是本启动器管理的引擎'}
if(Get-Process agentdesk-gpui -ErrorAction SilentlyContinue){throw '请先退出原生窗口'}
foreach ($state in 'received','matched','queued','running') {
    $jobs=Invoke-RestMethod "$api/jobs?limit=1&state=$state" -NoProxy
    if ($null -eq $jobs.total -or $jobs.total -gt 0) {throw '尚有活动任务，请先核对任务状态'}
}
Stop-Process -Id $engineId
