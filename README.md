# ⚡ claude-turbo

> **Cut Claude Code token usage by up to 80–99%, automate high-IQ engineering workflows, and monitor your live remaining quota in both Claude Desktop and your browser — with zero external dependencies.**

![Claude Turbo Dashboard](assets/claude-turbo-dashboard.png)

Pure Node.js (`>=18`) — works natively on **Windows, macOS, and Linux** with no Python, `jq`, or `npm install` required.

---

## ✨ Everything `claude-turbo` Does

### 1. Live Token Usage & Remaining-Quota Cockpit (In-Claude MCP App + Browser UI + Terminal HUD)
- **Embedded inside Claude Desktop (MCP App)**: Registers `ui://claude-turbo/dashboard` via `show_dashboard` so the interactive dashboard renders directly inside the Claude app.
- **Standalone Local Web Dashboard** (`http://127.0.0.1:4319`): Runs locally with zero telemetry leaving your machine.
- **Live "What You Have Left" Gauges**:
  - **Active Context Window Left**: Exact free tokens & `%` remaining + `/compact` health status.
  - **5-Hour Rolling Quota Left**: Live remaining `%`, estimated tokens left, and ticking reset countdown timer.
  - **7-Day Quota & Monthly Budget Left**: Track Claude Pro, Max 5x, Max 20x, API Pay-As-You-Go, or custom token/USD limits.
- **Real Transcript Analytics**: Parses local `~/.claude/projects/**/*.jsonl` logs with streaming `requestId` deduplication for Input, Output, Cache Read, Cache Write, Cache Hit Rate %, 14-day stacked chart, model breakdown (Opus / Sonnet / Haiku), and recent sessions.
- **Interactive Controls & Instant Hover Tooltips**: Every button, tab, and optimizer switch includes an instant description tooltip on hover, plus a 1-click **Claude Commands** copy bar (`/clear`, `/compact`, `/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`, `/turbo-stats`).
- **In-Terminal Live Status Bar** (`hooks/statusline.mjs`): Shows active model, context bar + tokens left, 5h/7d quota left + reset countdown, tokens saved, and session cost right at the bottom of Claude Code.

### 2. Local Code-Intelligence MCP Server (`code-lens`)
Stops Claude from blindly reading 500+ line files into context by giving it 4 ultra-lean tools:
- `repo_map` — Gitignore-aware repo structure with line counts and top-level symbols in one call.
- `file_outline` — Multi-language structural skeleton (JS/TS, Python, Go, Rust, Java, C#, C/C++, Markdown, JSON/YAML, Shell/PowerShell) with exact `Lstart-Lend` line ranges.
- `read_symbol` — Reads **only** the requested function, class, method, or line slice.
- `smart_search` — Gitignore-aware search that skips binaries/minified mega-lines and ranks source files above tests and docs.

### 3. Automatic Token-Saving Hooks
- **Large-File Read Guard (`PreToolUse` on `Read`)**:
  - Blocks accidental unbounded reads of lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, etc.), minified bundles, source maps, `node_modules/`, and `dist/`/`build/`.
  - Automatically caps unbounded reads of large source files (>400 lines / >28 KB) to a compact header slice **and** injects the full structural symbol outline so Claude jumps straight to the needed function with zero wasted turns.
- **Smart Terminal Output Compression (`PreToolUse` on `Bash`)**:
  - Transparently compresses noisy test runners (`vitest`, `jest`, `pytest`, `node --test`, `cargo test`, `go test`), `git diff` (collapsing lockfile diffs), `git status`, linters (`tsc`, `eslint`, `ruff`), and progress/ANSI spam while preserving exact exit codes, real failure traces, and saving full raw logs to temp if truncated.
- **Session Auto-Orientation (`SessionStart`)**: Injects a cache-friendly ~100-token snapshot of git branch, dirty count, tech stack, and scripts on startup so Claude skips repetitive discovery calls.
- **Smart Compaction Preservation (`PreCompact`)**: Injects live git ground truth and retention directives before `/compact` so Claude stops forgetting decisions, rejected approaches, and modified files.

### 4. Automatic Smart Workflows (Runs Proactively When Appropriate)
Powered by `hooks/auto-router.mjs` (`UserPromptSubmit`), `hooks/post-tool-monitor.mjs` (`PostToolUse`), progressive skills, and lean `CLAUDE.md` rules (toggleable live from the dashboard):
- **Auto `/plan-first`**: Automatically kicks in on non-trivial features or multi-file (>2 files) refactors so Claude plans impacted files and verification steps before editing.
- **Auto `/smart-debug`**: Automatically triggers on bugs, crashes, stack traces, or **2 consecutive failing commands** to enforce scientific root-cause debugging instead of trial-and-error loops.
- **Auto `/audit-diff`**: Automatically runs an isolated forked code review once **3+ files** have been edited to catch bugs, regressions, and missed callers without polluting the main chat.
- **Auto `/handoff` (Always Asks Before `/clear`)**: Automatically writes a compact `.claude-turbo-handoff.md` checkpoint when context hits **60%+** or when switching tasks, and **always asks for your permission before `/clear`**.

### 5. Cost-Aware Subagents & Progressive Skills
- **Subagents**:
  - `scout` (**Haiku**) — isolated codebase explorer that keeps raw file reads out of the main conversation.
  - `verifier` (**Haiku**) — isolated test/lint runner & failure distiller.
  - `reviewer` (**Sonnet**) — independent bug/regression diff auditor.
- **On-Demand Skills** (~30 tokens at startup): `/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`, `/turbo-stats`.

---

## 📸 Feature Gallery

### Live Remaining-Quota Gauges, Claude Commands & Instant Hover Tooltips
Hover any button or command chip to see what it does, or click a command chip to copy it straight into Claude Code.
![Claude Commands & Hover Tooltips](assets/feature-hover-tooltips.png)

### Interactive 14-Day Stacked Usage Chart, Cache Hit Rate & Model Mix
Inspect daily Cache Read, Cache Write, Fresh Input, Output, turns, and API-equivalent cost across Opus, Sonnet, and Haiku.
![14-Day Analytics Chart & Model Mix](assets/feature-analytics-chart.png)

### Live Optimizer Switches, Auto Smart Workflows & Token Savings Feed
Toggle every hook live (including **Auto Smart Workflows** with mandatory ask-before-`/clear`) and watch real token savings roll in.
![Live Optimizer Controls & Savings Feed](assets/feature-optimizers.png)

### Custom Quota Limits & Budget Calibration
Choose a Claude Pro / Max 5x / Max 20x / API preset or enter your own 5-hour, 7-day, monthly USD, and context window thresholds.
![Custom Token Limits Modal](assets/feature-custom-limits.png)

### In-Terminal Live Status Bar HUD & Real Benchmark
See remaining context, 5h/7d reset countdowns, and tokens saved right inside Claude Code's terminal status line.
![Terminal Live HUD & Benchmark](assets/feature-terminal-hud.svg)

---

## 📊 Measured Token Reduction Benchmark

Run `node cli/turbo.mjs benchmark` on any repo to measure your own savings. On this repository:

| Scenario | Raw Tokens | With `claude-turbo` | Savings |
| :--- | ---: | ---: | ---: |
| Codebase Navigation (15 source files) | ~35.6k | ~984 | **97% saved** |
| Passing Test Suite Output (180 tests + ANSI) | ~2.9k | ~30 | **99% saved** |
| `git diff` with Lockfile Noise | ~4.9k | ~71 | **99% saved** |

---

## 🚀 Quick Start

### Option 1 — One-Click Installer (Recommended)
Download the latest release `.zip` (or clone this repo), extract it anywhere you'd like to keep it, and run:

- **Windows**: Double-click **`install.bat`** *(checks Node.js 18+, installs globally for Claude Code + Claude Desktop, optionally adds Desktop shortcuts, and launches the live dashboard)*.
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

# Preview what the installer will touch (creates zero files)
node cli/turbo.mjs install --global --dry-run

# Install globally for Claude Code + Claude Desktop (auto-creates backups)
node cli/turbo.mjs install --global

# Launch the live Token Usage & Remaining-Quota Dashboard UI
node cli/turbo.mjs ui --open
```

Or try it for a single Claude Code session without changing global settings:
```bash
claude --plugin-dir ./claude-turbo
```

### Useful Commands
```bash
node cli/turbo.mjs ui --open          # Open live web dashboard (http://127.0.0.1:4319)
node cli/turbo.mjs stats              # Print usage, remaining quota, and tokens saved
node cli/turbo.mjs doctor             # Verify manifests, MCP App handshake, and statusLine
node cli/turbo.mjs benchmark [dir]    # Benchmark token reduction on any codebase
node cli/turbo.mjs uninstall --global # Cleanly remove only claude-turbo entries
npm test                              # Run automated end-to-end test suite
```
