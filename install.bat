@echo off
setlocal enabledelayedexpansion
title Install Claude Turbo

echo.
echo ==========================================================
echo   Claude Turbo Installer (Claude Code + Claude Desktop)
echo ==========================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js ^(v18+^) is required but was not found in PATH.
  echo Download Node.js from https://nodejs.org/ and run install.bat again.
  echo.
  pause
  exit /b 1
)

for /f "tokens=1 delims=v." %%a in ('node -v') do set NODE_MAJOR=%%a
if !NODE_MAJOR! LSS 18 (
  echo [ERROR] Node.js v18+ is required. Found:
  node -v
  echo Please update Node.js from https://nodejs.org/ and run again.
  echo.
  pause
  exit /b 1
)

echo [1/3] Running Claude Turbo global installation...
node "%~dp0cli\turbo.mjs" install --global
if errorlevel 1 (
  echo.
  echo [ERROR] Installation failed. See message above.
  pause
  exit /b 1
)

echo.
echo [2/3] Running health check ^(doctor^)...
node "%~dp0cli\turbo.mjs" doctor
if errorlevel 1 (
  echo.
  echo [WARNING] Some health checks reported issues. See output above.
)

echo.
set /p MAKE_SHORTCUTS="Create 'Claude Turbo' and 'uninstall' shortcuts on your Desktop? (Y/N) [Y]: "
if "%MAKE_SHORTCUTS%"=="" set MAKE_SHORTCUTS=Y
if /I "%MAKE_SHORTCUTS%"=="Y" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\create-desktop-shortcuts.ps1"
)

echo.
echo [3/3] Setup complete!
echo   - Restart Claude Desktop / open a new Claude Code session to activate hooks & MCP App.
echo   - Ask Claude "Show my token dashboard" or run /turbo-stats anytime.
echo.
set /p OPEN_UI="Launch the live Token Usage Dashboard UI now? (Y/N) [Y]: "
if "%OPEN_UI%"=="" set OPEN_UI=Y
if /I "%OPEN_UI%"=="Y" (
  start "Claude Turbo Dashboard" cmd /k node "%~dp0cli\turbo.mjs" ui --open
)

echo.
echo Done! You can close this window.
pause
