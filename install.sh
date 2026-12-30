#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_DIR="${HOME}/.local/share/claude-turbo"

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

echo "[1/3] Where would you like to install Claude Turbo?"
echo "  Default : ${DEFAULT_DIR}"
echo "  - Press Enter to use the default folder (recommended)"
echo "  - Type . to install in-place here (${SCRIPT_DIR})"
echo "  - Or type any custom folder path (e.g. ~/Tools/claude-turbo)"
echo ""
read -r -p "Install folder [${DEFAULT_DIR}]: " USER_CHOICE

if [ -z "${USER_CHOICE}" ]; then
  INSTALL_DIR="${DEFAULT_DIR}"
elif [ "${USER_CHOICE}" = "." ]; then
  INSTALL_DIR="${SCRIPT_DIR}"
else
  # Expand leading ~ safely
  INSTALL_DIR="${USER_CHOICE/#\~/$HOME}"
fi

echo ""
echo "[2/3] Installing claude-turbo to: ${INSTALL_DIR}"
node "${SCRIPT_DIR}/cli/turbo.mjs" install --global --install-dir "${INSTALL_DIR}"

echo ""
echo "[3/3] Running health check (doctor)..."
node "${INSTALL_DIR}/cli/turbo.mjs" doctor

echo ""
echo "Setup complete!"
echo "  - Installed to : ${INSTALL_DIR}"
echo "  - Restart Claude Desktop or open a new Claude Code session to activate."
echo "  - Ask Claude 'Show my token dashboard' or run /turbo-stats."
echo "  - Launch dashboard anytime: node \"${INSTALL_DIR}/cli/turbo.mjs\" ui --open"
echo "  - Uninstall anytime       : \"${INSTALL_DIR}/uninstall.sh\""
echo ""
