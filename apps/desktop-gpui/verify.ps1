param([switch]$CompareWeb,[switch]$Editor)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$root = (Resolve-Path ../..).Path
$exe = Join-Path $root 'src-tauri/target/release/agentdesk.exe'
$ws = Join-Path ([IO.Path]::GetTempPath()) ("ad-native-test-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $ws | Out-Null
Copy-Item "$root/profiles/default/profile.json" $ws
$env:AGENTDESK_WORKSPACE = $ws
$env:AGENTDESK_SKILLS_DIR = "$root/skills"
$env:AGENTDESK_ACP_CMD = ConvertTo-Json -InputObject @((Get-Command node).Source,"$root/eval/site-acp.mjs") -Compress
$proc = Start-Process -FilePath $exe -ArgumentList '--headless' -WindowStyle Hidden -PassThru -WorkingDirectory $root
try {
    $ready = $false
    for ($i=0; $i -lt 50; $i++){
        Start-Sleep -Milliseconds 200
        if ($proc.HasExited) {throw 'Engine failed to start'}
        try {$cfg = Invoke-RestMethod 'http://127.0.0.1:8021/api/config' -TimeoutSec 2} catch {continue}
        if ($cfg.workspace -ne $ws) {throw 'Refusing to test outside isolated workspace'}
        $ready = $true
        break
    }
    if (!$ready) { throw 'Test engine unavailable' }
    if ($CompareWeb) {
        # The original Web suite expects JOB-2401 and a fresh registry so it can seed its own fixtures.
        Invoke-RestMethod -Uri 'http://127.0.0.1:8021/api/manual' -NoProxy -Method Post -ContentType 'application/json; charset=utf-8' -Body '{"text":"订单库连接池打满 502"}' | Out-Null
    } else {
    cargo test --locked engine_roundtrip -- --ignored
    if ($LASTEXITCODE) {throw 'Integration test failed'}
    cargo build --locked
    if ($LASTEXITCODE) {throw 'Debug build failed'}
    $dir = (cargo metadata --format-version 1 --no-deps | ConvertFrom-Json).target_directory
    $stderr = Join-Path $ws 'native-ui.log'
    $ui = Start-Process -FilePath "$dir/debug/agentdesk-gpui.exe" -ArgumentList '--smoke-ui' -PassThru -WindowStyle Hidden -RedirectStandardError $stderr
    if (!$ui.WaitForExit(60000)) {Stop-Process -InputObject $ui; throw "UI timeout $stderr"}
    Get-Content $stderr -Tail 14
    if ($ui.ExitCode -or !(Select-String -Path $stderr -Pattern '^FLOW command-prefill-ask passed') -or !(Select-String -Path $stderr -Pattern '^FLOW compare-follow-close passed') -or @(Select-String -Path $stderr -Pattern '^SMOKE ').Count -ne 11) {throw 'Native UI verification failed'}
    if (!(Select-String -Path $stderr -Pattern '^FLOW thread-restore passed')) {throw 'Conversation selection failed'}
    $again=Join-Path $ws 'reopen.log'
    $ui=Start-Process -FilePath "$dir/debug/agentdesk-gpui.exe" -ArgumentList '--smoke-reopen' -PassThru -WindowStyle Hidden -RedirectStandardError $again
    if (!$ui.WaitForExit(30000)) {throw 'Reopen timeout'}
    Get-Content $again -Tail 10
    if ($ui.ExitCode -or !(Select-String -Path $again -Pattern '^FLOW reopen-progress-cancel passed')) {throw 'Reopen and cancel failed'}
    if ($Editor) {
        if (!$env:AGENTDESK_VELOTYPE) {$env:AGENTDESK_VELOTYPE="$HOME/Downloads/velotype-v0.7.8-windows-x86_64/velotype.exe"}
        if (!(Test-Path -LiteralPath $env:AGENTDESK_VELOTYPE)){throw 'Set AGENTDESK_VELOTYPE to a trusted Velotype executable'}
        $editorLog = Join-Path $ws 'editor-test.log'
        $before = Get-Date
        $ui = Start-Process -FilePath "$dir/debug/agentdesk-gpui.exe" -ArgumentList '--smoke-editor','--verify-import' -PassThru -WindowStyle Hidden -RedirectStandardError $editorLog
        if (!$ui.WaitForExit(30000)) {throw "Velotype test timeout $editorLog"}
        Get-Content $editorLog -Tail 10
        if ($ui.ExitCode -or @(Select-String -Path $editorLog -Pattern '^EMBED ').Count -ne 3) {throw 'Velotype embedding failed'}
        $draft = Get-ChildItem "$env:TEMP/agentdesk-drafts" -Filter "draft-$($ui.Id)-*.md" | Where-Object LastWriteTime -ge $before | Select-Object -First 1
        if (!$draft -or (Get-Content $draft.FullName -Raw) -notmatch '^# AgentDesk 中文测试') {throw 'Missing test draft'}
        if (!(Select-String -Path $editorLog -Pattern '^FLOW preview-abort-import passed')) {throw 'Missing import workflow'}
        $library = Invoke-RestMethod 'http://127.0.0.1:8021/api/workbench/knowledge' -NoProxy
        $copies = @($library.docs | Where-Object { $_.content -ceq (Get-Content $draft.FullName -Raw) })
        if ($copies.Count -ne 1) {throw 'Expected exactly one copy after cancel and confirmation'}
        Write-Output 'PASS Velotype hosted draft import'
    }
    }
    Write-Output "Isolated workspace: $ws"
    if ($CompareWeb) {
        $web = Start-Process -FilePath (Get-Command node).Source -ArgumentList @('../../node_modules/vite/bin/vite.js','preview','--port','5183','--strictPort') -WorkingDirectory "$root/apps/ui" -WindowStyle Hidden -PassThru
        try {
            Start-Sleep -Seconds 2
            if ($web.HasExited) {throw 'Vite preview failed'}
            $env:WORKBENCH_URL='http://127.0.0.1:5183/'
            if ((Invoke-RestMethod ($env:WORKBENCH_URL+'api/config') -NoProxy).workspace -ne $ws) {throw 'Wrong web workspace'}
            $env:WORKBENCH_SCREENSHOTS=$ws
            node "$root/scripts/workbench-e2e.mjs"
            if ($LASTEXITCODE) {throw 'Web regression failed'}
        } finally {
            if (!$web.HasExited) {Stop-Process -InputObject $web}
        }
    }
} finally {
    if (!$proc.HasExited) {Stop-Process -InputObject $proc}
}
