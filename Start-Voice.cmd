@echo off
setlocal EnableExtensions
cd /d "%~dp0"
if not exist "%~dp0runtime\electron\electron.exe" (
  call "%~dp0start.cmd" app -Voice assistant %*
  exit /b
)
set "ELECTRON_RUN_AS_NODE="
start "" "%~dp0runtime\electron\electron.exe" . --no-sandbox --voice-assistant %*
