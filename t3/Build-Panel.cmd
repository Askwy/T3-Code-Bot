@echo off
setlocal EnableExtensions DisableDelayedExpansion
title bot - local panel builder
echo Builds a local, unofficial custom frontend for T3 Code.
echo Requires Git, Node.js, pnpm, PowerShell 7 and internet access.
echo The current desktop frontend stays unchanged.
pwsh.exe -NoLogo -NoProfile -File "%~dp0Build-Frontend.ps1" -BuildDirectory "%USERPROFILE%\T3-Code-Bot-build" -Check
if errorlevel 1 (
  echo Build did not finish. See t3\README.md for a separate build directory.
  pause
  exit /b 1
)
echo In T3 Code use Alt, View, Use Custom Frontend and select the dist folder above.
pause
exit /b 0
