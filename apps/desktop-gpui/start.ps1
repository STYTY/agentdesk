param([switch]$CheckEngineOnly)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/../..").Path
$engine = Join-Path $root 'src-tauri/target/release/agentdesk.exe'
$client = Join-Path $root 'dist/gpui/agentdesk-gpui.exe'
if (!(Test-Path -LiteralPath $client)) { throw '请先运行 apps/desktop-gpui/build.ps1' }
if (!$env:AGENTDESK_VELOTYPE) {
    $local = "$HOME/Downloads/velotype-v0.7.8-windows-x86_64/velotype.exe"
    if (Test-Path -LiteralPath $local) { $env:AGENTDESK_VELOTYPE = $local }
}
$ws = Join-Path $env:LOCALAPPDATA 'AgentDesk-GPUI/workspace'
$env:AGENTDESK_WORKSPACE = $ws
$env:AGENTDESK_SKILLS_DIR = Join-Path $root 'skills'
if (!(Test-Path -LiteralPath $ws)) {New-Item -ItemType Directory -Path $ws | Out-Null}
if (!(Test-Path -LiteralPath "$ws/profile.json")) { Copy-Item "$root/profiles/default/profile.json" $ws }
$api = 'http://127.0.0.1:8021/api/config'
$cfg = $null
try {$cfg = Invoke-RestMethod $api -TimeoutSec 2 -NoProxy} catch {}
if (!$cfg) {
    $proc = Start-Process -FilePath $engine -ArgumentList '--headless' -WindowStyle Hidden -WorkingDirectory $root -PassThru
    for($i=0;$i -lt 60;$i++){
        Start-Sleep -Milliseconds 200
        if($proc.HasExited){throw '本地引擎未能启动，请检查 8021 端口'}
        try {$cfg = Invoke-RestMethod $api -TimeoutSec 2 -NoProxy; break} catch {}
    }
}
if (!$cfg -or $cfg.workspace -ne $ws) {throw '当前 8021 引擎不属于 GPUI 独立工作区。请确认原客户端的任务完成并退出后再启动。'}
Write-Host "独立工作区 $ws。关闭窗口后引擎继续运行，可运行 stop.ps1 安全检查并停止。"
if ($proc) {Set-Content "$ws/native-engine.pid" $proc.Id}
if (!$CheckEngineOnly) { Start-Process -FilePath $client -WorkingDirectory $root -WindowStyle Normal }
