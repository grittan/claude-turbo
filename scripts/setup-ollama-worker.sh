#!/usr/bin/env bash
set -euo pipefail

MODEL="${1:-qwen2.5-coder:14b}"

echo ""
echo "====================================================================="
echo "  Claude Turbo — 1-Click Ollama Worker Setup (macOS / Linux)"
echo "  Target Model : ${MODEL}"
echo "====================================================================="
echo ""

OS="$(uname -s)"
if ! command -v ollama >/dev/null 2>&1; then
  echo "[1/4] Installing Ollama..."
  if [ "$OS" = "Darwin" ]; then
    if command -v brew >/dev/null 2>&1; then
      brew install --cask ollama || brew install ollama
    else
      echo "Download Ollama for macOS from https://ollama.com/download/mac and re-run this script."
      exit 1
    fi
  else
    curl -fsSL https://ollama.com/install.sh | sh
  fi
else
  echo "[1/4] Found Ollama: $(command -v ollama)"
fi

echo "[2/4] Enabling LAN access (OLLAMA_HOST=0.0.0.0 on port 11434)..."
if [ "$OS" = "Darwin" ]; then
  launchctl setenv OLLAMA_HOST "0.0.0.0"
  pkill -x Ollama 2>/dev/null || true
  sleep 1
  open -a Ollama 2>/dev/null || (OLLAMA_HOST=0.0.0.0 nohup ollama serve >/tmp/ollama-worker.log 2>&1 &)
else
  if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q ollama.service; then
    sudo mkdir -p /etc/systemd/system/ollama.service.d
    printf '[Service]\nEnvironment="OLLAMA_HOST=0.0.0.0"\n' | sudo tee /etc/systemd/system/ollama.service.d/override.conf >/dev/null
    sudo systemctl daemon-reload && sudo systemctl restart ollama
  else
    pkill -x ollama 2>/dev/null || true
    OLLAMA_HOST=0.0.0.0 nohup ollama serve >/tmp/ollama-worker.log 2>&1 &
  fi
  if command -v ufw >/dev/null 2>&1 && sudo ufw status | grep -q "Status: active"; then
    sudo ufw allow from 192.168.0.0/16 to any port 11434 proto tcp || true
    sudo ufw allow from 10.0.0.0/8 to any port 11434 proto tcp || true
  fi
fi

echo "[3/4] Waiting for Ollama server..."
sleep 2
echo "[4/4] Pulling coding model (${MODEL})..."
ollama pull "${MODEL}"

HOST_NAME="$(hostname)"
echo ""
echo "====================================================================="
echo "  READY! Your Ollama Worker is live for Claude Turbo!"
echo "  URL   : http://${HOST_NAME}:11434"
echo "  Model : ${MODEL}"
echo "====================================================================="
echo ""
