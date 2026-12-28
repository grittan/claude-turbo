#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo ""
echo "=========================================================="
echo "  Claude Turbo Installer (Claude Code + Claude Desktop)"
echo "=========================================================="
echo ""

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js (v18+) is required but was not found in PATH."
  echo "Install Node.js from https://nodejs.org/ and run ./install.sh again."
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "[ERROR] Node.js v18+ is required. Found: $(node -v)"
  exit 1
fi

echo "[1/2] Installing claude-turbo globally (backups created automatically)..."
node "${SCRIPT_DIR}/cli/turbo.mjs" install --global

echo ""
echo "[2/2] Running health check (doctor)..."
node "${SCRIPT_DIR}/cli/turbo.mjs" doctor

echo ""
echo "Setup complete!"
echo "  - Restart Claude Desktop or open a new Claude Code session to activate."
echo "  - Ask Claude 'Show my token dashboard' or run /turbo-stats."
echo "  - Launch the browser dashboard anytime: node \"${SCRIPT_DIR}/cli/turbo.mjs\" ui --open"
echo ""
