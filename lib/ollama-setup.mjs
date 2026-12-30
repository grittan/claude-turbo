// 1-Click Ollama Worker Setup Engine (v1.7.1) — Pure Node.js, zero dependencies.
// Powers:
// 1) Downloadable 1-click setup scripts (.bat for Windows, .sh for macOS/Linux) to turn
//    a second LAN computer into a 0-Claude-token Ollama worker (installs Ollama, sets
//    OLLAMA_HOST=0.0.0.0, opens LocalSubnet-only firewall port 11434, pulls coding model).
// 2) Safe 1-click "Install & Configure Ollama on THIS PC" job with live progress polling.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateLocalLlmAction } from "./dashboard-actions.mjs";
import { probeLocalLlm } from "./local-llm.mjs";

export const RECOMMENDED_OLLAMA_MODELS = [
  { id: "qwen2.5-coder:7b", label: "Qwen 2.5 Coder 7B (~4.7 GB · 8 GB VRAM — Fastest)", vramGb: 8, diskGb: 4.7 },
  { id: "qwen2.5-coder:14b", label: "Qwen 2.5 Coder 14B (~9.0 GB · 12–16 GB VRAM — Best Balance)", vramGb: 12, diskGb: 9.0 },
  { id: "qwen2.5-coder:32b", label: "Qwen 2.5 Coder 32B (~19 GB · 24+ GB VRAM — Max Quality)", vramGb: 24, diskGb: 19.0 },
  { id: "qwen3:8b", label: "Qwen 3 8B (~5.2 GB · 8 GB VRAM — General + Reasoning)", vramGb: 8, diskGb: 5.2 },
  { id: "qwen3-coder:30b-a3b", label: "Qwen 3 Coder 30B MoE (~18 GB · 24 GB VRAM — Fast & Smart)", vramGb: 24, diskGb: 18.0 },
];

const SAFE_MODEL_RX = /^[a-z0-9][a-z0-9._-]{0,60}(?::[a-z0-9][a-z0-9._-]{0,40})?$/i;

export function sanitizeOllamaModel(model) {
  const m = String(model || "qwen2.5-coder:14b").trim();
  if (!SAFE_MODEL_RX.test(m)) {
    throw new Error(`Invalid Ollama model tag "${m}". Use format like "qwen2.5-coder:14b".`);
  }
  return m;
}

export function generateWindowsWorkerBat(options = {}) {
  const model = sanitizeOllamaModel(options.model || "qwen2.5-coder:14b");
  const lanAccess = options.lanAccess !== false;
  return [
    "@echo off",
    "setlocal enabledelayedexpansion",
    "title Claude Turbo - 1-Click Ollama Worker Setup",
    "echo.",
    "echo =====================================================================",
    "echo   Claude Turbo - 1-Click Ollama Worker Setup (Windows)",
    `echo   Target Model : ${model}`,
    `echo   LAN Sharing  : ${lanAccess ? "Enabled (LocalSubnet port 11434)" : "Localhost only"}`,
    "echo =====================================================================",
    "echo.",
    "",
    lanAccess
      ? [
          ":: Request Administrator elevation once so we can set OLLAMA_HOST and open LocalSubnet firewall port 11434",
          "net session >nul 2>&1",
          "if errorlevel 1 (",
          "  echo Requesting Administrator permission to configure LAN sharing and LocalSubnet firewall...",
          "  powershell -NoProfile -Command \"Start-Process -FilePath '%~f0' -Verb RunAs\"",
          "  exit /b 0",
          ")",
        ].join("\r\n")
      : "",
    "",
    "echo [1/4] Checking for Ollama...",
    "set \"OLLAMA_EXE=\"",
    "where ollama >nul 2>&1 && for /f \"delims=\" %%I in ('where ollama') do set \"OLLAMA_EXE=%%I\"",
    "if not defined OLLAMA_EXE if exist \"%LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe\" set \"OLLAMA_EXE=%LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe\"",
    "if not defined OLLAMA_EXE (",
    "  echo Ollama not found. Installing Ollama via winget...",
    "  winget install --id Ollama.Ollama --exact --accept-source-agreements --accept-package-agreements",
    "  if exist \"%LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe\" set \"OLLAMA_EXE=%LOCALAPPDATA%\\Programs\\Ollama\\ollama.exe\"",
    "  if not defined OLLAMA_EXE (",
    "    echo [ERROR] Could not locate ollama.exe after install. Install manually from https://ollama.com/download/windows and re-run.",
    "    pause",
    "    exit /b 1",
    "  )",
    ") else (",
    "  echo   Found Ollama: !OLLAMA_EXE!",
    ")",
    "",
    lanAccess
      ? [
          "echo.",
          "echo [2/4] Enabling LAN access (OLLAMA_HOST=0.0.0.0) and LocalSubnet-only Firewall (TCP 11434)...",
          "powershell -NoProfile -Command \"[System.Environment]::SetEnvironmentVariable('OLLAMA_HOST', '0.0.0.0', 'Machine'); [System.Environment]::SetEnvironmentVariable('OLLAMA_HOST', '0.0.0.0', 'User')\"",
          "set \"OLLAMA_HOST=0.0.0.0\"",
          "powershell -NoProfile -Command \"if (-not (Get-NetFirewallRule -DisplayName 'Claude Turbo Ollama LAN' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName 'Claude Turbo Ollama LAN' -Direction Inbound -Protocol TCP -LocalPort 11434 -RemoteAddress LocalSubnet -Action Allow | Out-Null }\"",
          "echo   Firewall rule active for LocalSubnet only (not exposed to the public internet).",
        ].join("\r\n")
      : [
          "echo.",
          "echo [2/4] Keeping Ollama bound to localhost (127.0.0.1:11434)...",
        ].join("\r\n"),
    "",
    "echo.",
    "echo [3/4] Restarting Ollama service with updated network binding...",
    "taskkill /IM \"ollama app.exe\" /F >nul 2>&1",
    "taskkill /IM \"ollama.exe\" /F >nul 2>&1",
    "timeout /t 2 /nobreak >nul",
    "if exist \"%LOCALAPPDATA%\\Programs\\Ollama\\ollama app.exe\" (",
    "  start \"\" \"%LOCALAPPDATA%\\Programs\\Ollama\\ollama app.exe\"",
    ") else (",
    "  start \"\" /B \"!OLLAMA_EXE!\" serve",
    ")",
    "timeout /t 3 /nobreak >nul",
    "",
    "echo.",
    `echo [4/4] Pulling coding model (${model}) — this may take a few minutes the first time...`,
    `"!OLLAMA_EXE!" pull ${model}`,
    "if errorlevel 1 (",
    "  echo [ERROR] Model pull failed. Check internet connection and try again.",
    "  pause",
    "  exit /b 1",
    ")",
    "",
    "echo.",
    "echo =====================================================================",
    "echo   READY! Your Ollama Worker is live for Claude Turbo!",
    "echo =====================================================================",
    "powershell -NoProfile -Command \"$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } | Select-Object -First 1 -ExpandProperty IPAddress); Write-Host ('  Hostname URL : http://' + $env:COMPUTERNAME + ':11434'); if ($ip) { Write-Host ('  LAN IP URL   : http://' + $ip + ':11434') }\"",
    `echo   Model        : ${model}`,
    "echo.",
    "echo Next: In Claude Turbo Dashboard, click 'Local LLM' -> 'Test & Fetch Models' -> 'Save Worker'.",
    "echo.",
    "pause",
    "",
  ]
    .filter((s) => s !== "")
    .join("\r\n");
}

export function generateUnixWorkerSh(options = {}) {
  const model = sanitizeOllamaModel(options.model || "qwen2.5-coder:14b");
  const lanAccess = options.lanAccess !== false;
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "",
    `MODEL="${model}"`,
    `LAN_ACCESS="${lanAccess ? "1" : "0"}"`,
    "",
    'echo ""',
    'echo "====================================================================="',
    'echo "  Claude Turbo — 1-Click Ollama Worker Setup (macOS / Linux)"',
    'echo "  Target Model : ${MODEL}"',
    'echo "====================================================================="',
    'echo ""',
    "",
    'OS="$(uname -s)"',
    'if ! command -v ollama >/dev/null 2>&1; then',
    '  echo "[1/4] Installing Ollama..."',
    '  if [ "$OS" = "Darwin" ]; then',
    '    if command -v brew >/dev/null 2>&1; then',
    '      brew install --cask ollama || brew install ollama',
    '    else',
    '      echo "Download Ollama for macOS from https://ollama.com/download/mac and re-run this script."',
    '      exit 1',
    '    fi',
    '  else',
    '    curl -fsSL https://ollama.com/install.sh | sh',
    '  fi',
    'else',
    '  echo "[1/4] Found Ollama: $(command -v ollama)"',
    'fi',
    "",
    'if [ "$LAN_ACCESS" = "1" ]; then',
    '  echo "[2/4] Enabling LAN access (OLLAMA_HOST=0.0.0.0 on port 11434)..."',
    '  if [ "$OS" = "Darwin" ]; then',
    '    launchctl setenv OLLAMA_HOST "0.0.0.0"',
    '    pkill -x Ollama 2>/dev/null || true',
    '    sleep 1',
    '    open -a Ollama 2>/dev/null || (OLLAMA_HOST=0.0.0.0 nohup ollama serve >/tmp/ollama-worker.log 2>&1 &)',
    '  else',
    '    if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q ollama.service; then',
    '      sudo mkdir -p /etc/systemd/system/ollama.service.d',
    '      printf "[Service]\\nEnvironment=\\"OLLAMA_HOST=0.0.0.0\\"\\n" | sudo tee /etc/systemd/system/ollama.service.d/override.conf >/dev/null',
    '      sudo systemctl daemon-reload && sudo systemctl restart ollama',
    '    else',
    '      pkill -x ollama 2>/dev/null || true',
    '      OLLAMA_HOST=0.0.0.0 nohup ollama serve >/tmp/ollama-worker.log 2>&1 &',
    '    fi',
    '    if command -v ufw >/dev/null 2>&1 && sudo ufw status | grep -q "Status: active"; then',
    '      sudo ufw allow from 192.168.0.0/16 to any port 11434 proto tcp || true',
    '      sudo ufw allow from 10.0.0.0/8 to any port 11434 proto tcp || true',
    '    fi',
    '  fi',
    'else',
    '  echo "[2/4] Starting Ollama on localhost..."',
    '  pgrep -x ollama >/dev/null 2>&1 || (nohup ollama serve >/tmp/ollama-worker.log 2>&1 &)',
    'fi',
    "",
    'echo "[3/4] Waiting for Ollama server..."',
    'sleep 2',
    'echo "[4/4] Pulling coding model (${MODEL})..."',
    'ollama pull "${MODEL}"',
    "",
    'HOST_NAME="$(hostname)"',
    'echo ""',
    'echo "====================================================================="',
    'echo "  READY! Your Ollama Worker is live for Claude Turbo!"',
    'echo "  URL   : http://${HOST_NAME}:11434"',
    'echo "  Model : ${MODEL}"',
    'echo "====================================================================="',
    "",
  ].join("\n");
}

export function getCopyableOneLiner(platform = "windows", model = "qwen2.5-coder:14b") {
  const m = sanitizeOllamaModel(model);
  if (platform === "macos") {
    return `brew install --cask ollama; launchctl setenv OLLAMA_HOST "0.0.0.0"; open -a Ollama; sleep 3; ollama pull ${m}`;
  }
  if (platform === "linux") {
    return `curl -fsSL https://ollama.com/install.sh | sh && sudo mkdir -p /etc/systemd/system/ollama.service.d && printf '[Service]\\nEnvironment="OLLAMA_HOST=0.0.0.0"\\n' | sudo tee /etc/systemd/system/ollama.service.d/override.conf && sudo systemctl daemon-reload && sudo systemctl restart ollama && ollama pull ${m}`;
  }
  return `winget install Ollama.Ollama; [Environment]::SetEnvironmentVariable("OLLAMA_HOST","0.0.0.0","Machine"); New-NetFirewallRule -DisplayName "Claude Turbo Ollama LAN" -Direction Inbound -Protocol TCP -LocalPort 11434 -RemoteAddress LocalSubnet -Action Allow; ollama pull ${m}`;
}

// Live background installer state for 1-click "Install Ollama on THIS PC" button
let localInstallJob = {
  state: "idle", // "idle" | "running" | "done" | "error"
  step: "",
  model: null,
  startedAt: null,
  finishedAt: null,
  logs: [],
  error: null,
};

export function getLocalOllamaInstallStatus() {
  return { ...localInstallJob, logs: localInstallJob.logs.slice(-20) };
}

function appendJobLog(line) {
  const clean = String(line || "").replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "").trim();
  if (!clean) return;
  localInstallJob.logs.push(clean.slice(0, 200));
  if (localInstallJob.logs.length > 50) localInstallJob.logs = localInstallJob.logs.slice(-50);
}

function findLocalOllamaBinary() {
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const candidate = path.join(localApp, "Programs", "Ollama", "ollama.exe");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "ollama";
}

function runProcessAsync(bin, args, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { shell: false, windowsHide: true, env });
    child.stdout?.on("data", (buf) => {
      for (const l of buf.toString("utf8").split(/\r?\n/)) appendJobLog(l);
    });
    child.stderr?.on("data", (buf) => {
      for (const l of buf.toString("utf8").split(/\r?\n/)) appendJobLog(l);
    });
    child.on("error", (err) => resolve({ ok: false, code: -1, error: err.message }));
    child.on("close", (code) => resolve({ ok: code === 0, code }));
  });
}

// Safely install Ollama + pull allowlisted coding model on THIS PC in the background
export function startLocalOllamaInstall(options = {}) {
  if (localInstallJob.state === "running") {
    return { ok: true, alreadyRunning: true, job: getLocalOllamaInstallStatus() };
  }
  const model = sanitizeOllamaModel(options.model || "qwen2.5-coder:14b");
  const dryRun = Boolean(options.dryRun);

  localInstallJob = {
    state: "running",
    step: "Checking Ollama installation…",
    model,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    logs: [`Starting 1-click local Ollama worker setup for ${model}…`],
    error: null,
  };

  if (dryRun) {
    localInstallJob.state = "done";
    localInstallJob.step = "Dry-run complete";
    localInstallJob.finishedAt = new Date().toISOString();
    appendJobLog(`Dry-run: would install Ollama and pull ${model}`);
    return { ok: true, started: false, dryRun: true, job: getLocalOllamaInstallStatus() };
  }

  (async () => {
    try {
      let ollamaBin = findLocalOllamaBinary();
      const verCheck = await runProcessAsync(ollamaBin, ["--version"]);

      if (!verCheck.ok) {
        localInstallJob.step = "Installing Ollama…";
        appendJobLog("Ollama not detected — installing…");
        let inst;
        if (process.platform === "win32") {
          inst = await runProcessAsync("winget", [
            "install",
            "--id",
            "Ollama.Ollama",
            "--exact",
            "--accept-source-agreements",
            "--accept-package-agreements",
          ]);
        } else if (process.platform === "darwin") {
          inst = await runProcessAsync("brew", ["install", "--cask", "ollama"]);
        } else {
          inst = await runProcessAsync("sh", ["-c", "curl -fsSL https://ollama.com/install.sh | sh"]);
        }
        if (!inst.ok) {
          throw new Error("Ollama installation failed. Install manually from https://ollama.com/download and click Retry.");
        }
        ollamaBin = findLocalOllamaBinary();
      } else {
        appendJobLog("Ollama is already installed.");
      }

      // Ensure local Ollama server is listening on 127.0.0.1:11434
      localInstallJob.step = "Starting Ollama server…";
      let probe = await probeLocalLlm({ endpoint: "http://127.0.0.1:11434", provider: "ollama" });
      if (!probe.ok) {
        try {
          const srv = spawn(ollamaBin, ["serve"], { detached: true, windowsHide: true, stdio: "ignore" });
          srv.unref();
        } catch {
          // ignore
        }
        for (let i = 0; i < 12; i++) {
          await new Promise((r) => setTimeout(r, 500));
          probe = await probeLocalLlm({ endpoint: "http://127.0.0.1:11434", provider: "ollama" });
          if (probe.ok) break;
        }
      }

      localInstallJob.step = `Pulling ${model} (first download may take a few minutes)…`;
      appendJobLog(`Running: ollama pull ${model}`);
      const pull = await runProcessAsync(ollamaBin, ["pull", model]);
      if (!pull.ok) {
        throw new Error(`Failed to pull model ${model}. Check internet connection or free disk space.`);
      }

      // Auto-wire claude-turbo to use the newly ready local worker!
      updateLocalLlmAction({
        enabled: true,
        provider: "ollama",
        endpoint: "http://127.0.0.1:11434",
        model,
        numCtx: 16384,
      });

      localInstallJob.state = "done";
      localInstallJob.step = `Ready! Ollama is live with ${model}`;
      localInstallJob.finishedAt = new Date().toISOString();
      appendJobLog(`Claude Turbo Local LLM Worker configured and enabled with ${model}!`);
    } catch (err) {
      localInstallJob.state = "error";
      localInstallJob.error = err.message;
      localInstallJob.step = "Setup failed";
      localInstallJob.finishedAt = new Date().toISOString();
      appendJobLog(`Error: ${err.message}`);
    }
  })();

  return { ok: true, started: true, job: getLocalOllamaInstallStatus() };
}
