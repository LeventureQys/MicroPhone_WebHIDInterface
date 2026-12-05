@echo off
setlocal EnableExtensions DisableDelayedExpansion
call "%~dp0..\..\Start-Voice.cmd" %*
exit /b %ERRORLEVEL%
