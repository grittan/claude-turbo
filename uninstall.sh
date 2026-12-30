#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo ""
echo "Uninstall claude-turbo from Claude Code and Claude Desktop?"
echo "Your own settings, rules, and other MCP servers stay untouched."
read -r -p "Proceed with uninstall? (y/N): " CONFIRM
if [[ ! "$CONFIRM" =~ ^[Yy]$ ]]; then
  echo "Cancelled."
  exit 0
fi

node "${SCRIPT_DIR}/cli/turbo.mjs" uninstall --global
echo ""
echo "Note: You can also delete ${SCRIPT_DIR} if you no longer need the program files."
