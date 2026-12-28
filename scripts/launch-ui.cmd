@echo off
title Claude Turbo Dashboard
node "%~dp0..\cli\turbo.mjs" ui --open
if errorlevel 1 (
  echo.
  pause
)
