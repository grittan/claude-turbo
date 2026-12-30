---
name: turbo-stats
description: Open Claude Turbo inside Claude's built-in Browser / Preview pane or embedded MCP App dashboard with live quota & savings.
allowed-tools:
  - mcp__code-lens__show_dashboard
  - Bash(node *)
---
# claude-turbo Usage & Built-In Browser Dashboard

1. If Claude's built-in Browser or Preview pane (`preview_start` `"claude-turbo"`) is available, ensure the local cockpit is running (`node "${CLAUDE_PLUGIN_ROOT:-.}/cli/turbo.mjs" ui --ensure`) and open **`http://127.0.0.1:4319`** inside Claude's built-in browser (do NOT open an external system browser).
2. Otherwise call `mcp__code-lens__show_dashboard` to embed the interactive MCP App directly inside this chat (or fall back to `node "${CLAUDE_PLUGIN_ROOT:-.}/cli/turbo.mjs" stats` in terminal-only sessions).
3. Keep your reply concise—highlight only active context left, 5h/7d remaining quota, prompt-cache status, and total tokens saved.
