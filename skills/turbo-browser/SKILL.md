---
name: turbo-browser
description: Open the live Claude Turbo dashboard (http://127.0.0.1:4319) directly inside Claude Desktop's built-in Browser / Preview pane (never an external browser).
allowed-tools:
  - mcp__code-lens__show_dashboard
  - Bash(node *)
---
# Open Claude Turbo Inside Claude's Built-In Browser

Open the live interactive Claude Turbo cockpit **inside Claude itself** (do NOT open an external Chrome/Edge/Safari window):

1. Ensure the local dashboard server is running cleanly in the background (idempotent, takes <200ms if already running):
   ```bash
   node "${CLAUDE_PLUGIN_ROOT:-.}/cli/turbo.mjs" ui --ensure
   ```
2. Open **`http://127.0.0.1:4319`** inside **Claude's own built-in browser / Preview pane**:
   - If Claude's **Preview** tool (`preview_start`) is available, start the `"claude-turbo"` launch configuration (port `4319`) so the live dashboard docks right alongside your chat.
   - If Claude's **built-in browser** tool (Cowork / Claude Desktop browser pane) is available, navigate it directly to `http://127.0.0.1:4319` (or `http://127.0.0.1:4319/?mini=1` if the user asks for compact Mini-HUD mode).
   - If neither browser/preview pane is available in the current tab (e.g. standard Chat tab), call `mcp__code-lens__show_dashboard` to render the interactive MCP App inline inside this conversation.
3. Confirm briefly that Claude Turbo is open inside Claude (and mention `Ctrl+Shift+B` / `Cmd+Shift+B` toggles Claude's built-in Browser pane anytime).
