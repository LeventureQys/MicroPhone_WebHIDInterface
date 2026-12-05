@echo off
setlocal EnableExtensions DisableDelayedExpansion
call "%~dp0..\..\Start-Voice-Debug.cmd" %*
exit /b %ERRORLEVEL%
