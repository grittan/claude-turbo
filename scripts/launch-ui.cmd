@echo off
title Claude Turbo Dashboard
where node >nul 2>&1 || (
  if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
  if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"
)
node "%~dp0..\cli\turbo.mjs" ui --open
if errorlevel 1 (
  echo.
  pause
)
