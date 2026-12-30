@echo off
setlocal enabledelayedexpansion
title Claude Turbo - 1-Click Ollama Worker Setup
set "MODEL=%~1"
if "%MODEL%"=="" set "MODEL=qwen2.5-coder:14b"

echo.
echo =====================================================================
echo   Claude Turbo - 1-Click Ollama Worker Setup (Windows)
echo   Target Model : %MODEL%
echo   LAN Sharing  : Enabled (LocalSubnet port 11434)
echo =====================================================================
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo Requesting Administrator permission to configure LAN sharing and LocalSubnet firewall...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -ArgumentList '%MODEL%' -Verb RunAs"
  exit /b 0
)

echo [1/4] Checking for Ollama...
set "OLLAMA_EXE="
where ollama >nul 2>&1 && for /f "delims=" %%I in ('where ollama') do set "OLLAMA_EXE=%%I"
if not defined OLLAMA_EXE if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" set "OLLAMA_EXE=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
if not defined OLLAMA_EXE (
  echo Ollama not found. Installing Ollama via winget...
  winget install --id Ollama.Ollama --exact --accept-source-agreements --accept-package-agreements
  if exist "%LOCALAPPDATA%\Programs\Ollama\ollama.exe" set "OLLAMA_EXE=%LOCALAPPDATA%\Programs\Ollama\ollama.exe"
  if not defined OLLAMA_EXE (
    echo [ERROR] Could not locate ollama.exe after install. Install manually from https://ollama.com/download/windows and re-run.
    pause
    exit /b 1
  )
) else (
  echo   Found Ollama: !OLLAMA_EXE!
)

echo.
echo [Optional] Where should Ollama store downloaded LLM models?
echo   Press Enter for default (%USERPROFILE%\.ollama\models), or enter a path (e.g. D:\OllamaModels):
set "MODELS_DIR="
set /p "MODELS_DIR=Models folder [default]: "
if not defined MODELS_DIR goto SKIP_MODELS_DIR
set "MODELS_DIR=!MODELS_DIR:"=!"
if "!MODELS_DIR!"=="" goto SKIP_MODELS_DIR
powershell -NoProfile -Command "[System.Environment]::SetEnvironmentVariable('OLLAMA_MODELS', '!MODELS_DIR!', 'Machine'); [System.Environment]::SetEnvironmentVariable('OLLAMA_MODELS', '!MODELS_DIR!', 'User')"
set "OLLAMA_MODELS=!MODELS_DIR!"
echo   Models will be saved to: !MODELS_DIR!
:SKIP_MODELS_DIR

echo.
echo [2/4] Enabling LAN access (OLLAMA_HOST=0.0.0.0:11434) and LocalSubnet-only Firewall (TCP 11434)...
powershell -NoProfile -Command "[System.Environment]::SetEnvironmentVariable('OLLAMA_HOST', '0.0.0.0:11434', 'Machine'); [System.Environment]::SetEnvironmentVariable('OLLAMA_HOST', '0.0.0.0:11434', 'User'); [System.Environment]::SetEnvironmentVariable('OLLAMA_KEEP_ALIVE', '10m', 'Machine'); [System.Environment]::SetEnvironmentVariable('OLLAMA_KEEP_ALIVE', '10m', 'User')"
set "OLLAMA_HOST=0.0.0.0:11434"
set "OLLAMA_KEEP_ALIVE=10m"
powershell -NoProfile -Command "Get-NetFirewallRule -DisplayName 'Claude Turbo Ollama LAN' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'Claude Turbo Ollama LAN' -Direction Inbound -Protocol TCP -LocalPort 11434 -RemoteAddress LocalSubnet -Profile Any -Action Allow | Out-Null"
echo   Firewall rule active for LocalSubnet only (works on Private or Public Wi-Fi; blocked from internet).

echo.
echo [3/4] Restarting Ollama service with updated network binding...
taskkill /IM "ollama app.exe" /F >nul 2>&1
taskkill /IM "ollama.exe" /F >nul 2>&1
timeout /t 2 /nobreak >nul
if exist "%LOCALAPPDATA%\Programs\Ollama\ollama app.exe" (
  start "" "%LOCALAPPDATA%\Programs\Ollama\ollama app.exe"
) else (
  start "" /B "!OLLAMA_EXE!" serve
)
timeout /t 3 /nobreak >nul

echo.
echo [4/4] Pulling coding model (%MODEL%) - first download may take a few minutes...
"!OLLAMA_EXE!" pull %MODEL%
if errorlevel 1 (
  echo [ERROR] Model pull failed. Check internet connection and try again.
  pause
  exit /b 1
)

echo.
echo =====================================================================
echo   READY! Your Ollama Worker is live for Claude Turbo!
echo =====================================================================
powershell -NoProfile -Command "$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' -and $_.InterfaceAlias -notmatch 'VMware|VMnet|VirtualBox|vEthernet|Hyper-V|WSL|Docker|Bluetooth|Loopback' } | Select-Object -First 1 -ExpandProperty IPAddress); Write-Host ('  Hostname URL : http://' + $env:COMPUTERNAME + ':11434'); if ($ip) { Write-Host ('  LAN IP URL   : http://' + $ip + ':11434'); try { $t = Invoke-RestMethod ('http://' + $ip + ':11434/api/tags') -TimeoutSec 5; Write-Host ('  LAN Self-Test: PASSED (' + $t.models.Count + ' model(s) ready for other PCs!)') } catch { Write-Host '  LAN Self-Test: Check Ollama tray app is running.' } }"
echo   Model        : %MODEL%
echo.
echo Next: On your Claude PC, open Claude Turbo Dashboard -^> 'Local LLM' -^> 'Test & Fetch Models' -^> 'Save Worker'.
echo.
pause
