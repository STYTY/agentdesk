$ErrorActionPreference='Stop'
Push-Location $PSScriptRoot
try {
    if (!(Get-Command cmake -ErrorAction SilentlyContinue)){
        $env:PATH="${env:ProgramFiles(x86)}\Microsoft Visual Studio\2022\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin;$env:PATH"
    }
    cargo build --locked --release
    if($LASTEXITCODE){throw 'GPUI build failed'}
    $dir=(cargo metadata --format-version 1 --no-deps|ConvertFrom-Json).target_directory
    New-Item -ItemType Directory -Force -Path ../../dist/gpui|Out-Null
    Copy-Item "$dir/release/agentdesk-gpui.exe" ../../dist/gpui
} finally {Pop-Location}
