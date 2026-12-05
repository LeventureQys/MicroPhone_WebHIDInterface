@echo off
setlocal EnableExtensions DisableDelayedExpansion
call "%~dp0..\..\publish.cmd" %*
exit /b %ERRORLEVEL%
