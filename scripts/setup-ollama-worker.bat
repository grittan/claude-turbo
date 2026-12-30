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
echo [2/4] Enabling LAN access (OLLAMA_HOST=0.0.0.0) and LocalSubnet-only Firewall (TCP 11434)...
powershell -NoProfile -Command "[System.Environment]::SetEnvironmentVariable('OLLAMA_HOST', '0.0.0.0', 'Machine'); [System.Environment]::SetEnvironmentVariable('OLLAMA_HOST', '0.0.0.0', 'User')"
set "OLLAMA_HOST=0.0.0.0"
powershell -NoProfile -Command "if (-not (Get-NetFirewallRule -DisplayName 'Claude Turbo Ollama LAN' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName 'Claude Turbo Ollama LAN' -Direction Inbound -Protocol TCP -LocalPort 11434 -RemoteAddress LocalSubnet -Action Allow | Out-Null }"
echo   Firewall rule active for LocalSubnet only (not exposed to the public internet).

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
powershell -NoProfile -Command "$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } | Select-Object -First 1 -ExpandProperty IPAddress); Write-Host ('  Hostname URL : http://' + $env:COMPUTERNAME + ':11434'); if ($ip) { Write-Host ('  LAN IP URL   : http://' + $ip + ':11434') }"
echo   Model        : %MODEL%
echo.
echo Next: In Claude Turbo Dashboard, click 'Local LLM' -^> 'Test & Fetch Models' -^> 'Save Worker'.
echo.
pause
