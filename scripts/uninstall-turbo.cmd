@echo off
title Uninstall Claude Turbo
echo.
echo ========================================================
echo   Uninstall claude-turbo from Claude Code (Global)
echo ========================================================
echo.
echo This removes claude-turbo hooks, statusLine, code-lens MCP,
echo subagents, skills, and the claude-turbo block in CLAUDE.md.
echo Your own Claude Code settings and rules stay untouched.
echo.
set /p CONFIRM="Proceed with uninstall? (Y/N): "
if /I not "%CONFIRM%"=="Y" (
  echo Cancelled.
  timeout /t 2 >nul
  exit /b 0
)
echo.
node "%~dp0..\cli\turbo.mjs" uninstall --global
echo.
pause
