@echo off
setlocal EnableExtensions DisableDelayedExpansion
title bot - local panel builder
echo Builds a local, unofficial custom frontend for T3 Code.
echo A new build needs Git, Node.js, pnpm, PowerShell 7 and internet access.
echo The current desktop frontend stays unchanged.
where.exe pwsh.exe >nul 2>&1
if errorlevel 1 (
  echo PowerShell 7 is missing. Install it, reopen this window and try again.
  pause
  exit /b 1
)
pwsh.exe -NoLogo -NoProfile -File "%~dp0Build-Frontend.ps1" -Check -Reuse
if errorlevel 1 (
  echo Build did not finish. See t3\README.md for a separate build directory.
  pause
  exit /b 1
)
echo In T3 Code use Alt, View, Use Custom Frontend and select the dist folder above.
pause
exit /b 0
