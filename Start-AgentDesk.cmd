@echo off
setlocal
cd /d "%~dp0"
if not defined AGENTDESK_WORKSPACE set "AGENTDESK_WORKSPACE=%LOCALAPPDATA%\AgentDesk-Site\workspace"
set "AGENTDESK_SKILLS_DIR=%~dp0skills"
start "" "%~dp0bin\AgentDesk.exe"
