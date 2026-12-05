@echo off
setlocal EnableExtensions
title Xiaotang Offline Publisher
pushd "%~dp0" || exit /b 1
set "VOICE_PYTHON=tools\voice\.venv\Scripts\python.exe"
if not exist "%VOICE_PYTHON%" (
  echo [publish] Missing voice environment. Run voice.cmd venv first.
  set "RC=1"
  goto finish
)
"%VOICE_PYTHON%" -I -B -X utf8 scripts\publish-voice.py %*
set "RC=%ERRORLEVEL%"
:finish
popd
if not "%RC%"=="0" if not defined MICSTUDIO_NO_PAUSE pause
exit /b %RC%
