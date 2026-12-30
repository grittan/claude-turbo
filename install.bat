@echo off
setlocal enabledelayedexpansion
title Install Claude Turbo

echo.
echo ==========================================================
echo   Claude Turbo Installer (Claude Code + Claude Desktop)
echo ==========================================================
echo.

where node >nul 2>&1
if not errorlevel 1 goto CHECK_NODE_VER

if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"

where node >nul 2>&1
if not errorlevel 1 goto CHECK_NODE_VER

echo Node.js ^(v18+^) was not found on this PC.
echo.
where winget >nul 2>&1
if errorlevel 1 goto NO_NODE

set "INSTALL_NODE="
set /p INSTALL_NODE="Auto-install Node.js LTS now via winget? (Y/N) [Y]: "
if "!INSTALL_NODE!"=="" set "INSTALL_NODE=Y"
if /I not "!INSTALL_NODE!"=="Y" goto NO_NODE

echo Installing Node.js LTS...
winget install --id OpenJS.NodeJS.LTS --exact --accept-source-agreements --accept-package-agreements
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"

where node >nul 2>&1
if not errorlevel 1 goto CHECK_NODE_VER

:NO_NODE
echo.
echo [ERROR] Node.js ^(v18+^) is required but could not be found in PATH.
echo Download Node.js from https://nodejs.org/ then double-click install.bat again.
echo.
pause
exit /b 1

:CHECK_NODE_VER
for /f "tokens=1 delims=v." %%a in ('node -v') do set "NODE_MAJOR=%%a"
if !NODE_MAJOR! LSS 18 (
  echo [ERROR] Node.js v18+ is required. Found:
  node -v
  echo Please update Node.js from https://nodejs.org/ and run again.
  echo.
  pause
  exit /b 1
)

set "SRC_DIR=%~dp0"
if "!SRC_DIR:~-1!"=="\" set "SRC_DIR=!SRC_DIR:~0,-1!"
set "DEFAULT_DIR=%LOCALAPPDATA%\claude-turbo"

:CHOOSE_DIR
echo [1/4] Where would you like to install Claude Turbo?
echo.
echo   Default : !DEFAULT_DIR!
echo   Options :
echo     - Press Enter to use the default folder above ^(recommended^)
echo     - Type B to open a folder picker window
echo     - Type . to keep it right here ^(!SRC_DIR!^)
echo     - Or paste/type any custom folder path ^(e.g. D:\Apps\claude-turbo^)
echo.
set "USER_CHOICE="
set /p "USER_CHOICE=Install folder [!DEFAULT_DIR!]: "

if not defined USER_CHOICE goto USE_DEFAULT
if "!USER_CHOICE!"=="" goto USE_DEFAULT
if /I "!USER_CHOICE!"=="B" goto BROWSE_DIR
if "!USER_CHOICE!"=="." goto USE_SRC

set "INSTALL_DIR=!USER_CHOICE!"
set "INSTALL_DIR=!INSTALL_DIR:"=!"
goto CLEAN_DIR

:USE_DEFAULT
set "INSTALL_DIR=!DEFAULT_DIR!"
goto CLEAN_DIR

:USE_SRC
set "INSTALL_DIR=!SRC_DIR!"
goto CLEAN_DIR

:BROWSE_DIR
set "PICKED_DIR="
for /f "usebackq delims=" %%I in (`powershell -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Choose where to install Claude Turbo'; $f.ShowNewFolderButton = $true; if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }"`) do set "PICKED_DIR=%%I"
if not defined PICKED_DIR (
  echo   Folder picker cancelled.
  echo.
  goto CHOOSE_DIR
)
for %%F in ("!PICKED_DIR!") do set "PICKED_LEAF=%%~nxF"
if /I "!PICKED_LEAF!"=="claude-turbo" (
  set "INSTALL_DIR=!PICKED_DIR!"
) else (
  set "INSTALL_DIR=!PICKED_DIR!\claude-turbo"
)

:CLEAN_DIR
if not defined INSTALL_DIR set "INSTALL_DIR=!DEFAULT_DIR!"
if "!INSTALL_DIR:~-1!"=="\" if not "!INSTALL_DIR:~3!"=="" set "INSTALL_DIR=!INSTALL_DIR:~0,-1!"

echo.
echo [2/4] Installing Claude Turbo to: !INSTALL_DIR!
node "!SRC_DIR!\cli\turbo.mjs" install --global --install-dir "!INSTALL_DIR!"
if errorlevel 1 (
  echo.
  echo [ERROR] Installation failed. See message above.
  pause
  exit /b 1
)

echo.
echo [3/4] Running health check ^(doctor^)...
node "!INSTALL_DIR!\cli\turbo.mjs" doctor
if errorlevel 1 (
  echo.
  echo [WARNING] Some health checks reported issues. See output above.
)

echo.
set "MAKE_SHORTCUTS="
set /p MAKE_SHORTCUTS="Create 'Claude Turbo' and 'uninstall' shortcuts on your Desktop? (Y/N) [Y]: "
if "!MAKE_SHORTCUTS!"=="" set "MAKE_SHORTCUTS=Y"
if /I "!MAKE_SHORTCUTS!"=="Y" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "!INSTALL_DIR!\scripts\create-desktop-shortcuts.ps1"
)

echo.
echo [4/4] Setup complete!
echo   - Installed to: !INSTALL_DIR!
echo   - You can safely delete the downloaded zip/extract folder if installed elsewhere.
echo   - Restart Claude Desktop / open a new Claude Code session to activate hooks ^& MCP App.
echo   - Ask Claude "Show my token dashboard" or run /turbo-stats anytime.
echo.
set "OPEN_UI="
set /p OPEN_UI="Launch the live Token Usage Dashboard UI now? (Y/N) [Y]: "
if "!OPEN_UI!"=="" set "OPEN_UI=Y"
if /I "!OPEN_UI!"=="Y" (
  start "Claude Turbo Dashboard" cmd /k node "!INSTALL_DIR!\cli\turbo.mjs" ui --open
)

echo.
echo Done! You can close this window.
pause
