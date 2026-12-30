@echo off
title Uninstall Claude Turbo
echo.
echo ==================================================================
echo   Uninstall claude-turbo (Claude Code + Claude Desktop)
echo ==================================================================
echo.
echo This removes claude-turbo hooks, statusLine, code-lens MCP,
echo Claude Desktop MCP App entry, subagents, skills, and CLAUDE.md block.
echo Your own settings, rules, and other MCP servers stay untouched.
echo.
set /p CONFIRM="Proceed with uninstall? (Y/N): "
if /I not "%CONFIRM%"=="Y" (
  echo Cancelled.
  timeout /t 2 >nul
  exit /b 0
)
echo.
where node >nul 2>&1 || (
  if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
  if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"
)
node "%~dp0..\cli\turbo.mjs" uninstall --global
echo.
for %%I in ("%~dp0..") do set "TURBO_DIR=%%~fI"
echo Note: You can also delete "%TURBO_DIR%" if you no longer need the program files.
echo.
pause
