# ⚡ claude-turbo

> **Cut everyday Claude Code session token usage by ~35%–75% (and up to 98%–99% on heavy file reads, tests, builds, and lockfile diffs), automate smart workflows, and monitor your live remaining quota directly inside Claude Desktop and your browser — with zero external dependencies.**

![Claude Turbo Dashboard](assets/claude-turbo-dashboard.png)

Pure Node.js (`>=18`) — works natively on **Windows, macOS, and Linux** with no Python, `jq`, or `npm install` required. See [CHANGELOG.md](CHANGELOG.md) for full release history.

---

## ✨ Everything `claude-turbo` Does (v1.5)

### 1. User-Friendly Live Cockpit, 1-Click Push to Claude App & Modes
- **1-Click Push Commands to the Claude App**: Click any command chip (`/clear`, `/compact`, `/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`, `/turbo-stats`) to bring Claude Desktop to the front and paste it directly into your prompt box (or send via SEP-1865 `ui/message` inside the embedded MCP App), with a `Paste Only` / `Auto-Send ↵` toggle, strict 7-command allowlist, and mandatory confirmation before `/clear`.
- **Single-Row Cockpit, Live Claude Desktop Quota Sync & `~N Turns Left`**: Automatically syncs your real **5-hour & 7-day remaining quotas** directly from Claude Desktop (`plan-usage-history.json`) or Claude Code's `statusLine`, detects **1M extended-context models**, shows **30-Day Subscription Value** (`$X API-equiv · N× plan`) for Pro/Max vs USD caps for API, aligns daily charts to your **local timezone**, and includes **✨ Local Prompt Optimizer (`P`)**, **Quick Guide (`?`)**, and **1-Click Health Check (`Health`)**.
- **1-Click Operating Modes (`🛡 Balanced` | `⚡ Max Savings` | `🪶 Gentle`)**: Tune all thresholds and guardrails together in one click from the UI, CLI (`node cli/turbo.mjs mode <name>`), or Claude Desktop's **`+`** menu.
- **1-Click Launch Inside Claude Desktop's `+` Menu**: Exposes **6 native MCP Prompts** (`⚡ Open Claude Turbo Dashboard`, `⚡ Find & Read Symbol (1-Turn)`, `📊 Quick Token Stats & Quota Left`, `🤖 Run Smart Workflow`, `🔍 Trace Refactor Impact Map`, `🎛️ Switch Mode`) right inside Claude Desktop's `+` button.
- **Embedded Interactive MCP App (`ui://claude-turbo/dashboard`)**: Renders directly inside Claude Desktop with **Mini HUD** (mode + turns left), **Picture-in-Picture (`PiP`)**, **Fullscreen**, **Clickable Session Row Inspector**, **Models / Projects / Savings ROI tabs**, and **Obsidian Dark / Daylight Light themes** auto-synced with Claude Desktop.
- **Real-Time SSE Web Dashboard (`http://127.0.0.1:4319`)**: Streams live updates over Server-Sent Events (`/api/stream`) with `mtime`-cached JSONL transcript parsing (10–50× faster, near-0% idle CPU), O(1) `<0.5 ms` `totals.json` telemetry, **Efficiency Score (`A+ · 96/100`)**, **Copy Report**, and keyboard shortcuts (`P`, `R`, `D`, `M`, `T`, `L`, `1–5`, `?`, `Esc`).
- **In-Terminal Live Status Bar (`statusLine`)**: Displays active mode icon (`🛡`/`⚡`/`🪶`), model, context bar + tokens left, proactive `⚠ /handoff` alert, 5h/7d quota + reset countdown, lifetime tokens saved, and session cost.

### 2. Fast Local Code-Intelligence MCP Server (`code-lens`)
8 ultra-lean, cached, token-budgeted tools (with ~40% leaner per-turn schemas + 7 hidden app-only UI tools adding 0 LLM startup tokens):
- `find_and_read` — **1-turn compound speed tool**: searches for a symbol/pattern and returns exact matching symbol bodies in **ONE call** instead of 3 turns (`smart_search` → `file_outline` → `read_symbol`).
- `read_batch` — Reads up to **8 symbols across multiple files in ONE turn**, slashing repeated-context token burn by up to 75%.
- `repo_map` — Gitignore-aware repo structure with cached line counts, top symbols, scripts, and learned verified commands.
- `file_outline` — Multi-language structural skeleton (with decorators & multi-line signatures) plus smart data previews for CSV/TSV, JSON schemas, and `.log` error tails.
- `read_symbol` — Reads **only** the target function, class, method, or line slice.
- `smart_search` — Gitignore-aware search that skips binaries/minified lines and boosts symbol **definitions (`[def]`)** ahead of call sites.
- `impact_map` — Traces direct importers, symbol callers, and related test files before refactoring.
- `git_brief` — One-call lockfile-free git working tree summary + learned verification commands.

### 3. Automatic Token-Saving, Secret & Safety Hooks (Always Fail-Open)
- **🔒 Secret & Credential Leak Guard (`PreToolUse` on `Read|Edit|Write|Bash`)**: Politely asks confirmation before reading/modifying `.env`, private keys, or credentials (while allowing `.env.example`), catches hardcoded live API keys (`AWS`, `Anthropic`, `OpenAI`, `GitHub`, `Stripe`, `Slack`, `PEM`) on `Edit`/`Write`, blocks catastrophic `rm -rf /`, and asks confirmation on `git push --force main`, `git reset --hard`, `git clean -fd`, `curl | sh`, and `DROP TABLE`.
- **Fast-Path Large-File & Duplicate-Read Guard**: Blocks lockfiles, minified bundles, and build artifacts; auto-outlines >400-line files (capped at 80-line preview + full outline); short-circuits unchanged duplicate re-reads via `statSync` + cached outlines without re-reading disk.
- **Unbounded `Grep` Guard & Smart `Bash` Compression**: Auto-caps unbounded `Grep` at `head_limit=50`, blocks standalone `cat` dumps of huge/noisy files, and compresses tests (`vitest`/`jest`/`pytest`/`playwright`/`cargo`/`go`/`flutter`/`swift`), `git diff`/`git show`/`git log`, linters, package installs, builds (`vite`/`next`/`webpack`/`cargo`/`make`/`gradle`/`docker`), `cd <dir> && <cmd>`, and `2>&1`.
- **Self-Learning Per-Project Memory, Prompt Optimizer & Repo Generator**: Auto-learns verified working `test`/`lint`/`build` commands per repo, optimizes & secret-scans draft prompts locally (`node cli/turbo.mjs optimize "<prompt>"`), and generates lean per-repo `CLAUDE.md` files (`node cli/turbo.mjs init-project`).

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

### Local Prompt Optimizer & Pre-Send Secret Scanner (`✨ Optimize` / Shortcut `P`)
Paste any draft prompt before sending to Claude to estimate tokens, pick the cheapest smart model (`Haiku`/`Sonnet`/`Opus`), detect accidental API keys locally (0 API calls), and generate a leaner `code-lens`-guided prompt.
![Local Prompt Optimizer & Secret Check](assets/feature-prompt-optimizer.png)

### Live Remaining-Quota Gauges, Burn-Rate Forecast, Efficiency Insights & Hover Tooltips
Hover any button, insight chip, or command chip to see its description, collapse into **Mini HUD** (`M`), or click any command chip to copy it straight into Claude Code.
![Claude Commands & Hover Tooltips](assets/feature-hover-tooltips.png)

### Interactive 14-Day Stacked Usage Chart, Cache Hit Rate & Top Token-Hog Projects
Inspect daily Cache Read, Cache Write, Fresh Input, Output, model mix, and per-project token spend.
![14-Day Analytics Chart & Top Projects](assets/feature-analytics-chart.png)

### Granular Optimizer Shields, Secret & Safety Guard, Auto Workflows & Live Savings Feed
Toggle every shield (`Read Guard`, `Duplicate Guard`, `Grep Guard`, `Bash Compress`, `Context Monitor`, `Auto-Orient`, `Secret & Safety Guard`) and individual auto-workflows live, switch 1-click Operating Modes, tune thresholds, and search recent sessions.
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

## 📊 Measured Token Reduction Benchmark (v1.4.0)

Run `node cli/turbo.mjs benchmark` on any repo to measure your own savings:

| Scenario | Raw Tokens | With `claude-turbo` | Savings |
| :--- | ---: | ---: | ---: |
| **Codebase Navigation** (24 source files via `code-lens`) | ~70.9k | ~1.6k | **98% saved** |
| **1-Turn `find_and_read`** (locate & read symbol in 1 call vs 3 turns) | ~7.4k | ~733 | **90% saved** |
| **Passing Test Suite Output** (180 tests + ANSI) | ~2.9k | ~30 | **99% saved** |
| **`git diff` with Lockfile Noise** | ~4.9k | ~71 | **99% saved** |
| **Verbose Build Output** (120 compile steps + warning) | ~1.8k | ~35 | **98% saved** |
| **Verbose `git log`** (40 full commits) | ~1.8k | ~671 | **62% saved** |

### Real-World End-to-End Session Reduction
- **Everyday coding (`🛡 Balanced` mode)**: **~35%–55% fewer total tokens** across a full session.
- **Large repos, debugging, or `⚡ Max Savings` mode** *(with `code-lens` + Haiku `scout`/`verifier` + `/handoff`)*: **~55%–75% fewer total tokens** *(and up to **80%+ cost/quota savings** when offloading exploration & tests from Opus/Sonnet to Haiku)*.
- **Light Q&A / tiny single-file edits**: **~10%–25% fewer tokens** *(from ~40% leaner startup schemas/rules and cache hygiene)*.

---

## 🚀 Quick Start

### Option 1 — One-Click Installer (Recommended)
Download **`claude-turbo-v1.5.0.zip`** from the [Releases page](https://github.com/grittan/claude-turbo/releases), extract it anywhere you'd like to keep it, and run:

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

### 🖥️ How to Open & Use Inside the Claude App (Step-by-Step)

Because **Claude Desktop** is a signed Electron app, no external tool can add permanent buttons to its outer window frame — instead, `claude-turbo` integrates natively through Claude's official **MCP App** and **`+` / `/` menus** (the installer automatically updates both modern Windows MSIX `%LOCALAPPDATA%\Claude-Data\claude_*\claude_desktop_config.json` and classic `%APPDATA%\Claude\claude_desktop_config.json`, plus macOS/Linux paths):

1. **Quit & Reopen Claude Desktop Completely Once**
   - On Windows, right-click the **Claude** icon in the system tray (bottom-right) → **Quit** (on macOS, `Cmd+Q`), then reopen Claude Desktop so it loads the `code-lens` MCP server.
2. **In Claude Desktop's Chat Tab (Clickable `+` Menu + Embedded Dashboard)**
   - Click the **`+`** button next to the message box → **`Add from code-lens`**.
   - Pick any of the 6 built-in shortcuts:
     - **`⚡ Open Claude Turbo Dashboard`** — embeds the full live interactive cockpit right inside your chat.
     - **`📊 Quick Token Stats & Quota Left`** — instant live remaining-quota summary.
     - **`🎛️ Switch Mode`** — switch between Balanced / Max Savings / Gentle in 1 click.
     - **`⚡ Find & Read Symbol (1-Turn)`** — locate & read a function/class in one call.
     - **`🤖 Run Smart Workflow`** / **`🔍 Trace Refactor Impact Map`**.
   - Inside the embedded dashboard, click **`Pin PiP`** to float a compact live quota strip over your chat while you work, **`Mini`** for a single-row HUD, or **`Fullscreen`** to expand all charts and controls.
3. **In Claude Desktop's Code Tab or Claude Code CLI (`/` Commands)**
   - Type **`/`** in the prompt box to access `/turbo-stats`, `/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`, and `/mcp__code-lens__claude-turbo-dashboard`.
4. **Optional: Always-Visible Floating Mini-HUD Bar Alongside Claude**
   - Open **`http://127.0.0.1:4319/?mini=1`** (or press **`M`** inside the browser dashboard) to keep a sleek single-row live bar (`Mode`, `Ctx`, `5h`, `7d`, `Saved`) right next to Claude Desktop.
   - Tip: If your plan preset in the top bar doesn't match your real tier (`Pro`, `Max 5x`, `Max 20x`, or `API`), select it from the dropdown — or click the auto-detected **`Match Claude Max ...?`** button in the top summary strip.

### Useful Commands
```bash
node cli/turbo.mjs ui --open          # Open live SSE web dashboard (http://127.0.0.1:4319)
node cli/turbo.mjs stats              # Print usage, burn forecast, remaining quota & tokens saved
node cli/turbo.mjs mode max-savings   # Switch mode preset (balanced | max-savings | gentle)
node cli/turbo.mjs optimize "<prompt>" # Trim a draft prompt locally & pre-scan for secrets
node cli/turbo.mjs init-project       # Generate a lean, cache-friendly CLAUDE.md for a repo
node cli/turbo.mjs doctor             # Verify manifests, MCP App handshake, prompts & statusLine
node cli/turbo.mjs clean              # Prune stale >7d sessions, compact logs & reset outline cache
node cli/turbo.mjs benchmark [dir]    # Benchmark 6 token-reduction scenarios on any codebase
node cli/turbo.mjs uninstall --global # Cleanly remove only claude-turbo entries
npm test                              # Run automated end-to-end test suite
```
