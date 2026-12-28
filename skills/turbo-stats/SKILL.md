---
name: turbo-stats
description: Open the interactive Claude Turbo Token Usage & Remaining-Quota Dashboard directly inside Claude (or display a crisp usage and savings summary in terminal sessions).
allowed-tools:
  - mcp__code-lens__show_dashboard
  - Bash(node *)
---
# claude-turbo Usage & Dashboard

1. Call `mcp__code-lens__show_dashboard` (which opens the live interactive Token Usage, Remaining Quota & Optimizer Controls dashboard directly inside Claude Desktop, and returns a crisp text breakdown in CLI hosts).
2. If `mcp__code-lens__show_dashboard` is unavailable, fall back to running `node "${CLAUDE_PLUGIN_ROOT:-.}/cli/turbo.mjs" stats` via Bash.
3. Keep your reply concise—highlight only active context left, 5h/7d remaining quota, and total tokens saved.
