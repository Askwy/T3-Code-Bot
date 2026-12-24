@echo off
setlocal EnableExtensions DisableDelayedExpansion
node "%~dp0src\bot.mjs" %*
exit /b %errorlevel%
