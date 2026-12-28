# ⚡ claude-turbo

> **Cut Claude Code token usage by up to 80–99%, automate smart engineering workflows, and monitor your live remaining quota directly inside Claude Desktop and your browser — with zero external dependencies.**

![Claude Turbo Dashboard](assets/claude-turbo-dashboard.png)

Pure Node.js (`>=18`) — works natively on **Windows, macOS, and Linux** with no Python, `jq`, or `npm install` required. See [CHANGELOG.md](CHANGELOG.md) for full release history.

---

## ✨ Everything `claude-turbo` Does (v1.2)

### 1. Live Token Usage, Efficiency Score & Remaining-Quota UI (In-Claude MCP App + Browser + Terminal HUD)
- **1-Click Launch Inside Claude Desktop's `+` Menu**: Exposes native MCP Prompts (`⚡ Open Claude Turbo Dashboard`, `📊 Quick Token Stats & Quota Left`, `🤖 Run Smart Workflow`, `🔍 Trace Refactor Impact Map`) right inside Claude Desktop's `+` button next to the composer (and as `/mcp__code-lens__...` commands in Claude Code).
- **Embedded Interactive MCP App (`ui://claude-turbo/dashboard`)**: Renders directly inside Claude Desktop with **Mini HUD** (single-row compact strip), **Picture-in-Picture (`PiP`)**, **Fullscreen**, and **Light / Dark theme** auto-synced with Claude Desktop.
- **Efficiency Score (`A+ · 96/100`), Burn-Rate Forecast & Savings-by-Shield Breakdown**: Grades your cache reuse, Haiku offload ratio, active shields, and context hygiene live, predicts time remaining in your 5-hour window, and includes a **1-click in-UI Health Check (`Health`)** modal.
- **Real-Time SSE Web Dashboard (`http://127.0.0.1:4319`)**: Streams live updates over Server-Sent Events (`/api/stream`) with `mtime`-cached JSONL transcript parsing (10–50× faster, near-0% idle CPU) and O(1) `<0.5 ms` `totals.json` telemetry.
- **Top Token-Hog Projects, Session Search & Ergonomics**: Inspect 30-day spend per repo, filter sessions live, export a sanitized markdown report (`Copy Report`), and navigate via keyboard shortcuts (`R`, `D`, `M`, `T`, `L`, `1–5`, `Esc`).
- **In-Terminal Live Status Bar (`statusLine`)**: Displays model, context bar + tokens left, 5h/7d quota left + reset countdown, O(1) lifetime tokens saved, and session cost right inside Claude Code.

### 2. Local Code-Intelligence MCP Server (`code-lens`)
7 fast, cached, token-budgeted tools (plus 5 hidden app-only UI tools adding 0 LLM startup tokens):
- `repo_map` — Gitignore-aware repo structure with cached line counts & top-level symbols in one call.
- `file_outline` — Multi-language structural skeleton (with decorators & multi-line signatures) plus smart data previews for CSV/TSV, JSON schemas, and `.log` error tails.
- `read_symbol` — Reads **only** the target function, class, method, or line slice.
- `read_batch` — Reads up to **8 symbols across multiple files in ONE turn**, slashing repeated-context token burn by up to 75%.
- `smart_search` — Gitignore-aware search that skips binaries/minified lines and ranks source code above tests and docs.
- `impact_map` — Traces direct importers, symbol callers, and related test files before refactoring.
- `git_brief` — One-call lockfile-free git working tree summary (branch, commits, changed files, filtered hunks).

### 3. Automatic Token-Saving & Safety Hooks
- **Large-File & Duplicate-Read Guard (`PreToolUse` on `Read`)**: Blocks lockfiles, minified bundles, and build artifacts; auto-outlines >400-line files (and previews CSV/JSON/Log files); prevents duplicate unchanged re-reads in the same session.
- **Unbounded `Grep` Guard (`PreToolUse` on `Grep`)**: Automatically caps unbounded `Grep` calls at `head_limit=50`.
- **Smart `Bash` Compression & Safety Guard (`PreToolUse` on `Bash`)**: Compresses tests, diffs, linters, package installs, Docker builds, `cd <dir> && <cmd>`, and `2>&1`; blocks raw standalone `cat` dumps of huge/noisy files and catastrophic `rm -rf /`; asks confirmation before `git push --force main` or `git reset --hard`.
- **Self-Learning Per-Project Memory & Session Lifecycle (`SessionStart`, `PostToolUse`, `PreCompact`)**: Auto-learns verified working `test`/`lint`/`build` commands per repo and injects them in ~15 tokens at startup, detects fresh vs >48h stale handoffs, prunes old session files, and preserves git ground truth across `/compact`.

### 4. Automatic Smart Workflows (Granular Controls + Always Asks Before `/clear`)
Toggle each workflow individually and tune thresholds live from the UI:
- **Auto `/plan-first`**: Plans non-trivial features and multi-file (>2) refactors with `code-lens` / `impact_map` before editing.
- **Auto `/smart-debug`**: Enforces root-cause debugging on bug prompts or **2 consecutive failing commands**.
- **Auto `/audit-diff`**: Runs an isolated forked diff review once **N edited files** (default `3`) are modified.
- **Auto `/handoff` (Always Asks Before `/clear`)**: Saves `.claude-turbo-handoff.md` at configurable context `%` (default `60%`) or on task switches, and **always asks your permission before `/clear`**.

### 5. Cost-Aware Subagents & On-Demand Skills
- **Subagents**: `scout` (**Haiku** codebase researcher), `verifier` (**Haiku** test/lint distiller), and `reviewer` (**Sonnet** independent diff auditor).
- **Skills** (~30 tokens at startup): `/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`, `/turbo-stats`.

---

## 📸 Feature Gallery

### Live Remaining-Quota Gauges, Burn-Rate Forecast, Efficiency Insights & Hover Tooltips
Hover any button, insight chip, or command chip to see its description, collapse into **Mini HUD** (`M`), or click any command chip to copy it straight into Claude Code.
![Claude Commands & Hover Tooltips](assets/feature-hover-tooltips.png)

### Interactive 14-Day Stacked Usage Chart, Cache Hit Rate & Top Token-Hog Projects
Inspect daily Cache Read, Cache Write, Fresh Input, Output, model mix, and per-project token spend.
![14-Day Analytics Chart & Top Projects](assets/feature-analytics-chart.png)

### Granular Optimizer Shields, Auto Smart Workflow Thresholds & Live Savings Feed
Toggle every shield (`Read Guard`, `Duplicate Guard`, `Grep Guard`, `Bash Compress`, `Context Monitor`, `Auto-Orient`) and individual auto-workflows live, tune thresholds, and search recent sessions.
![Live Optimizer Controls & Savings Feed](assets/feature-optimizers.png)

### Compact Mini-HUD / Picture-in-Picture Mode (Inside Claude Desktop & Browser)
Collapse the full cockpit into a sleek single-row live remaining-quota bar (`M`) or float it in Picture-in-Picture while chatting inside Claude Desktop.
![Compact Mini-HUD Bar](assets/feature-mini-hud.png)

### Custom Quota Limits & Budget Calibration
Choose a Claude Pro / Max 5x / Max 20x / API preset or configure your own 5-hour, 7-day, monthly USD, and context window thresholds.
![Custom Token Limits Modal](assets/feature-custom-limits.png)

### In-Terminal Live Status Bar HUD & Real Benchmark
See remaining context, 5h/7d reset countdowns, and tokens saved right inside Claude Code's terminal status line.
![Terminal Live HUD & Benchmark](assets/feature-terminal-hud.svg)

---

## 📊 Measured Token Reduction Benchmark

Run `node cli/turbo.mjs benchmark` on any repo to measure your own savings:

| Scenario | Raw Tokens | With `claude-turbo` | Savings |
| :--- | ---: | ---: | ---: |
| Codebase Navigation (15 source files) | ~35.6k | ~984 | **97% saved** |
| Passing Test Suite Output (180 tests + ANSI) | ~2.9k | ~30 | **99% saved** |
| `git diff` with Lockfile Noise | ~4.9k | ~71 | **99% saved** |

---

## 🚀 Quick Start

### Option 1 — One-Click Installer (Recommended)
Download **`claude-turbo-v1.2.0.zip`** from the [Releases page](https://github.com/grittan/claude-turbo/releases), extract it anywhere you'd like to keep it, and run:

- **Windows**: Double-click **`install.bat`** *(checks Node.js 18+, installs globally for Claude Code + Claude Desktop, runs health check, optionally adds Desktop shortcuts, and launches the live dashboard)*.
- **macOS / Linux**:
  ```bash
  chmod +x install.sh uninstall.sh
  ./install.sh
  ```

To cleanly uninstall at any time: double-click **`uninstall.bat`** (Windows) or run **`./uninstall.sh`** (macOS/Linux).

### Option 2 — Manual CLI Install
```bash
git clone https://github.com/grittan/claude-turbo.git
cd claude-turbo

node cli/turbo.mjs install --global --dry-run   # Preview changes
node cli/turbo.mjs install --global             # Install for Claude Code + Claude Desktop (auto-backups)
node cli/turbo.mjs ui --open                    # Open live web dashboard (http://127.0.0.1:4319)
```

### Opening Inside the Claude Desktop App
1. Restart **Claude Desktop** once after installing.
2. Click the **`+`** button next to the chat input → **`Add from code-lens`** → **`⚡ Open Claude Turbo Dashboard`** (or just ask Claude *"Show my token dashboard"* / type `/turbo-stats`).
3. Inside the embedded dashboard, click **Mini HUD** or **Pin PiP** to keep a compact live quota bar floating while you work, or **Fullscreen** to view all charts and controls.

### Useful Commands
```bash
node cli/turbo.mjs ui --open          # Open live SSE web dashboard (http://127.0.0.1:4319)
node cli/turbo.mjs stats              # Print usage, burn forecast, remaining quota & tokens saved
node cli/turbo.mjs doctor             # Verify manifests, MCP App handshake, prompts & statusLine
node cli/turbo.mjs clean              # Prune stale >7d sessions, compact logs & reset outline cache
node cli/turbo.mjs benchmark [dir]    # Benchmark token reduction on any codebase
node cli/turbo.mjs uninstall --global # Cleanly remove only claude-turbo entries
npm test                              # Run automated end-to-end test suite
```
