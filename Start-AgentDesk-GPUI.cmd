@echo off
pwsh.exe -NoProfile -File "%~dp0apps\desktop-gpui\start.ps1"
if errorlevel 1 pause
