# ⚡ claude-turbo

> **Cut everyday Claude Code session token usage by ~35%–75% (and up to 98%–99% on heavy file reads, tests, builds, and lockfile diffs), automate smart workflows, and monitor your live remaining quota directly inside Claude Desktop and your browser — with zero external dependencies.**

![Claude Turbo Dashboard](assets/claude-turbo-dashboard.png)

Pure Node.js (`>=18`) — works natively on **Windows, macOS, and Linux** with no Python, `jq`, or `npm install` required. See [CHANGELOG.md](CHANGELOG.md) for full release history.

---

## ✨ Everything `claude-turbo` Does (v1.10)

### 1. User-Friendly Live Cockpit, 1-Click Offload Workbench, Built-In Browser & Bloat Auditor
- **🚀 1-Click Offload Workbench, 🤖 Auto-Offload & `Tokens Saved with Local LLM` KPI (`🚀 Offload` / Shortcut `F`, `🖥️ Local LLM` / Shortcut `O`, `node cli/turbo.mjs llm`)**: Click **`🚀 Offload`** right on the Dashboard toolbar to summarize bulky files, diagnose saved command logs, draft code/tests, or ask coding questions directly on your Local/LAN Ollama (`:11434`) or LM Studio (`:1234`) GPU for **0 Claude tokens** — then copy or send the compact brief straight into Claude. Enable **`🤖 Auto-Offload`** to automatically route multi-file summaries, saved command logs, and boilerplate drafts to your LAN GPU, and track exact savings live in the dedicated **`Tokens Saved with Local LLM`** KPI card and Mini-HUD counter (SSRF-safe LAN-only blocking cloud metadata `169.254.x.x` + unconditional Secret Guard across all prompts, files & logs). Includes **1-click setup buttons** right inside `🖥️ Local LLM`: **`⚡ Auto-Install on This PC`**, **`⬇ 2nd-PC Setup (.bat)`**, **`⬇ Mac/Linux (.sh)`**, **`🛡 LAN Firewall (.bat)`**, and **`📋 Copy Cmd`** with a curated VRAM-labeled coding model picker (`3B` for 4–6 GB VRAM up to `32B` for 24 GB VRAM).
- **Startup Context & Unused MCP Bloat Auditor (`🧹 Audit` / Shortcut `A` / `node cli/turbo.mjs audit`)**: Audits exact fixed tokens eaten on every turn by `CLAUDE.md`, skills, agents, commands, and MCP servers, tallies 30-day MCP calls from local logs to flag `[Unused 30d]` servers, gives ranked non-destructive cleanup recommendations, and copies a tailored `/compact focus` command — 100% offline across Windows, macOS, and Linux.
- **Live Prompt-Cache TTL Countdown, Cold-Break Cost & Thinking Tokens**: Tracks real `5m` / `1h` ephemeral cache TTLs with a live ticking **`🔥 Cache Warm · 3m 45s left`** countdown in the Dashboard, Mini-HUD, and terminal `statusLine`, tracks 30-day cold-break rewrite costs, and breaks out `thinking_tokens` across windows and expandable session details.
- **1-Click Push Commands to the Claude App**: Click any command chip (`/clear`, `/compact`, `/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`, `/turbo-stats`) to bring Claude Desktop to the front and paste it directly into your prompt box (or send via SEP-1865 `ui/message` inside the embedded MCP App), with rich hover descriptions, `Paste Only` / `Auto-Send ↵` toggle, strict 7-command allowlist, and mandatory confirmation before `/clear`.
- **Single-Row Cockpit, Live Claude Desktop Quota Sync & `~N Turns Left`**: Automatically syncs your real **5-hour & 7-day remaining quotas** directly from Claude Desktop (`plan-usage-history.json`) or Claude Code's `statusLine`, detects **1M extended-context models**, shows **30-Day Subscription Value** (`$X API-equiv · N× plan`) for Pro/Max vs USD caps for API, aligns daily charts to your **local timezone**, and includes **✨ Local Prompt Optimizer (`P`)**, **Quick Guide (`?`)**, and **1-Click Health Check (`Health`)**.
- **1-Click Operating Modes (`🛡 Balanced` | `⚡ Max Savings` | `🪶 Gentle`)**: Tune all thresholds and guardrails together in one click from the UI, CLI (`node cli/turbo.mjs mode <name>`), or Claude Desktop's **`+`** menu.
- **Auto-Loads Inside Claude's Built-In Browser on Every Launch**: Whenever Claude Desktop or Claude Code opens, `claude-turbo` silently starts `http://127.0.0.1:4319` in the background, registers `.claude/launch.json` for Claude's built-in Preview pane (`preview_start "claude-turbo"`), and opens inside Claude's built-in Browser automatically (`🌐 Auto-Open in Claude` toggle in Controls, `/turbo-browser`, or `Ctrl+Shift+B` / `Cmd+Shift+B`).
- **1-Click Launch Inside Claude Desktop's `+` Menu**: Exposes **9 native MCP Prompts** (`🌐 Open Claude Turbo in Claude's Built-in Browser`, `⚡ Open Claude Turbo Dashboard`, `🖥️ Offload Heavy Read/Draft to Local/LAN LLM`, `🧹 Audit Startup Context & Unused MCP Bloat`, `⚡ Find & Read Symbol (1-Turn)`, `📊 Quick Token Stats & Quota Left`, `🤖 Run Smart Workflow`, `🔍 Trace Refactor Impact Map`, `🎛️ Switch Mode`) right inside Claude Desktop's `+` button.
- **Embedded Interactive MCP App (`ui://claude-turbo/dashboard`)**: Renders directly inside Claude Desktop with **Mini HUD** (mode + cache TTL + turns left), **Picture-in-Picture (`PiP`)**, **Fullscreen**, **Clickable Session Row Inspector**, **Models / Projects / Savings ROI tabs**, and **Obsidian Dark / Daylight Light themes** auto-synced with Claude Desktop.
- **Real-Time SSE Web Dashboard (`http://127.0.0.1:4319`)**: Streams live updates over Server-Sent Events (`/api/stream`) with `mtime`-cached JSONL transcript parsing (10–50× faster, near-0% idle CPU), O(1) `<0.5 ms` `totals.json` telemetry, **Efficiency Score (`A+ · 96/100`)**, **Copy Report**, and keyboard shortcuts (`P`, `A`, `R`, `D`, `M`, `T`, `L`, `1–5`, `?`, `Esc`).
- **In-Terminal Live Status Bar (`statusLine`)**: Displays active mode icon (`🛡`/`⚡`/`🪶`), model, context bar + tokens left, proactive `⚠ /handoff` alert, 5h/7d quota + reset countdown, live **`🔥` prompt-cache TTL**, lifetime tokens saved, and session cost.

### 2. Fast Local Code-Intelligence, Saved-Log & Local-LLM MCP Server (`code-lens`)
10 ultra-lean, cached, token-budgeted tools (+ 11 hidden app-only UI tools adding 0 LLM startup tokens). `find_and_read` and `read_batch` carry `_meta: { "anthropic/alwaysLoad": true }` (~335 tokens total with server `instructions`) so Claude uses them immediately without `ToolSearch`, while all other tools stay deferred:
- `local_offload` — **0-Claude-token LAN/Local GPU worker**: sends up to 8 bulky files, truncated logs, or boilerplate drafting requests to your local/LAN Ollama or LM Studio machine and returns a tiny brief to Claude (Secret Guard enforced).
- `find_and_read` — **1-turn compound speed tool**: searches for a symbol/pattern and returns exact matching symbol bodies in **ONE call** instead of 3 turns (`smart_search` → `file_outline` → `read_symbol`).
- `query_log` — **Searchable compressed-log archive**: surgically queries saved truncated command logs in `~/.claude-turbo/logs/` by deduplicated error summary (`ERROR (×42)`), regex/text search, or tail — keeping raw logs out of context.
- `read_batch` — Reads up to **8 symbols across multiple files in ONE turn**, slashing repeated-context token burn by up to 75%.
- `repo_map` — Gitignore-aware repo structure with cached line counts, top symbols, scripts, and learned verified commands.
- `file_outline` — Multi-language structural skeleton (with decorators & multi-line signatures) plus smart data previews for CSV/TSV, JSON schemas, and `.log` error tails.
- `read_symbol` — Reads **only** the target function, class, method, or line slice.
- `smart_search` — Gitignore-aware search that skips binaries/minified lines and boosts symbol **definitions (`[def]`)** ahead of call sites.
- `impact_map` — Traces direct importers, symbol callers, and related test files before refactoring.
- `git_brief` — One-call lockfile-free git working tree summary + learned verification commands.

### 3. Automatic Token-Saving, Secret & Safety Hooks (Always Fail-Open)
- **🔒 Secret & Safety Guard (`PreToolUse` on `Read|Bash|PowerShell|Grep|Edit|Write`, `code-lens` & Local LLM)**: Politely asks confirmation before reading/grepping/modifying `.env`, private keys, `.claude/.credentials.json`, `.docker/config.json`, `.config/gh/hosts.yml`, `.git-credentials`, or system `~/.ssh`/`~/.aws` directories across `Read`, `Grep`, `Edit`, `Write`, `Bash`, and `PowerShell` (including piped commands like `cat .env | head`, `Get-Content .env`, and `curl -d@.env`, while allowing `.env.example`), catches hardcoded live API keys (`AWS`, `Anthropic`, `OpenAI`, `GitHub`, `Stripe`, `Slack`, `Google AIza`, `PEM`) on `Edit`/`Write` and across ALL Local/LAN LLM offload payloads, blocks catastrophic `rm -rf /` / `rm --recursive --force /`, and asks confirmation on `rm -rf ~/Documents`, `git push -f` / `--force` (allowing `--force-with-lease`), `git reset --hard`, `git clean -fd`, `curl | sh`, and `DROP TABLE`.
- **Permission-Safe Large-File, Subagent-Isolated Duplicate-Read & Read-Only Shell Context Guards**: Blocks lockfiles, minified bundles, and project-relative `build`/`dist`/`target` artifacts while **always allowing images and `.pdf` files**; keys all read/output history by `(session_id + agent_id)` with atomic per-context directory locks (`mkdirSync`) so parallel hooks never lose state and subagents never inherit main-chat "already read" state; deduplicates exact repeated read-only shell outputs (`sed -n`, `cat`, `head`, `tail`, `cut`, `grep`, `rg`, `Get-Content`, `Select-String`), groups oversized multi-file searches by file, and marks oversized shell reads explicitly **INCOMPLETE** (default `16k` chars + `2.5k` min-savings floor, citing real file paths/line numbers for single-file `cat`/`head`/`sed -n A,Bp` and `"output lines"` for piped/multi-file/multi-range commands) with a 1-rerun full-output escape hatch that refunds saved-token metrics and skips outputs Claude Code already persisted (`>30k` `<persisted-output>`).
- **Tail-Only Real Context Handoff, Non-Blocking Image Build-Up Guard & Low-Noise Hooks**: Reads only the tail of `transcript_path` (`< 1 ms` even on 500 MB+ transcripts) for accurate `/handoff` advice firing at whichever comes first — token thresholds (`[250k, 320k]` default for 1M-window models) or context `%` (`60%`/`80%` for 200k-window models) — re-arming after compaction and never applying main context size to subagents; counts images across `Read`, browser, and computer-use tools (one short tip at 10 images, then every 15, without blocking or altering images), suppresses `auto-router` hints on subagent/system envelopes, and fires `"Large output"` at most once per context.
- **Permission-Safe Unbounded `Grep` Guard & Expanded `Bash`/`PowerShell` Compression**: Auto-caps unbounded `Grep` at `head_limit=50` without auto-approving or inflating savings counts, compresses tests (`vitest`/`jest`/`pytest`/`playwright`/`cargo`/`go`/`flutter`/`swift`), `git diff`/`git show`/`git log`, `gh pr/issue/run`, `ls`/`dir`/`tree`, `docker`/`kubectl` logs & tables, read-only `curl` GET JSON payloads, linters, package installs, and safe builds in `PostToolUse` (`updatedToolOutput`) — zero `PreToolUse` command rewriting so Claude Code's permission rules always match verbatim.
- **Cross-Session Project Memory, Prompt Optimizer & Repo Generator**: Auto-learns verified working `test`/`lint`/`build` commands, frequently edited **Hot Files**, and custom architectural notes (`node cli/turbo.mjs remember "<note>"`), optimizes & secret-scans draft prompts locally (`node cli/turbo.mjs optimize "<prompt>"`), and generates lean per-repo `CLAUDE.md` files (`node cli/turbo.mjs init-project`).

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

### 1-Click Local / LAN LLM Offload Workbench (`🚀 Offload` / Shortcut `F`)
Summarize up to 8 bulky files, diagnose saved command logs, draft code/tests, or ask coding questions directly on your Local/LAN GPU for **0 Claude tokens** (Secret Guard blocks `.env` and API keys automatically), then copy the crisp brief into Claude.
![1-Click Local / LAN LLM Offload Workbench](assets/feature-offload-workbench.png)

### 1-Click Local / LAN LLM Offload Worker Setup (`🖥️ Local LLM` / Shortcut `O`)
Turn this PC or a second GPU computer on your LAN into a **0-Claude-token** Ollama or LM Studio offload worker with 1-click setup buttons (**`⚡ Auto-Install on This PC`**, downloadable **`⬇ 2nd-PC Setup (.bat)`** / **`⬇ Mac/Linux (.sh)`**, and **`📋 Copy Cmd`**), curated VRAM-labeled coding models, live connection testing, and strict LAN-only + Secret Guard protection.
![Local / LAN LLM Offload Worker Setup](assets/feature-local-llm.png)

**Two models, picked automatically:** set a second, stronger model in `~/.claude-turbo/config.json` and bugs, reviews and drafts go to it, while summaries, logs and long input stay on the fast one. If it fails, the fast one answers.

```json
"localLlm": { "model": "qwen3.5:4b", "smartModel": "gemma4:26b-a4b-it-qat", "numCtx": 45056, "timeoutMs": 180000, "keepAlive": "24h" }
```

Use the same `numCtx` everywhere: Ollama reloads a model each time the size changes. A mixture-of-experts model can run partly on the CPU; allow a long `timeoutMs`, as loading one can take over a minute.

### Startup Context & Unused MCP Bloat Auditor (`🧹 Audit` / Shortcut `A`)
Measure exact fixed tokens loaded on every turn across `CLAUDE.md`, skills, agents, and MCP servers, spot `[Unused 30d]` MCP servers from real local transcript calls, and copy a tailored `/compact focus` command — 100% read-only.
![Startup Context & Unused MCP Auditor](assets/feature-bloat-auditor.png)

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

## 📊 Measured Token Reduction Benchmark (v1.10)

Run `node cli/turbo.mjs benchmark` on any repo to measure your own savings across all 8 built-in scenarios:

| Scenario | Raw Tokens | With `claude-turbo` | Savings |
| :--- | ---: | ---: | ---: |
| **Codebase Navigation** (27 source files via `code-lens`) | ~98.3k | ~1.2k | **99% saved** |
| **1-Turn `find_and_read`** (locate & read symbol in 1 call vs 3 turns) | ~10.0k | ~338 | **97% saved** |
| **Passing Test Suite Output** (180 tests + ANSI) | ~2.9k | ~30 | **99% saved** |
| **`git diff` with Lockfile Noise** | ~4.9k | ~71 | **99% saved** |
| **Verbose Build Output** (120 compile steps + warning) | ~1.8k | ~35 | **98% saved** |
| **Verbose `git log`** (40 full commits) | ~1.8k | ~671 | **62% saved** |
| **Repeated Timestamped Server/Container Logs** (151 lines) | ~2.3k | ~62 | **97% saved** |
| **Large JSON API Payload** (120 records via `curl` GET) | ~6.7k | ~65 | **99% saved** |

### Real-World End-to-End Session Reduction (Honest Breakdown)
- **Passive shell-read trimming alone** *(replayed across real multi-compaction sessions)*: cuts **~9.8% of raw Bash output** and **~7.3% of carried Bash cost**, which equals **~1.2%–1.6% of total cache-read tokens** (because most carried cache-read tokens come from conversation history, images, and non-read commands).
- **Combined workflow savings** *(using always-loaded `code-lens` `find_and_read` / `read_batch` instead of repeated shell dumps + Haiku `scout`/`verifier` + token-threshold `/handoff` at `250k`/`320k` + Local/LAN LLM offload)*: **~35%–55% fewer total tokens** in everyday coding (`🛡 Balanced`), and **~55%–75%** in heavy multi-file exploration/debugging (`⚡ Max Savings`).
- **Light Q&A / tiny single-file edits**: **~10%–25% fewer tokens** *(from leaner startup schemas/rules and cache hygiene)*.

---

## 🚀 Quick Start

### Option 1 — One-Click Installer (Recommended)
Download **`claude-turbo-v1.12.0.zip`** from the [Releases page](https://github.com/grittan/claude-turbo/releases), extract it anywhere, and run:

- **Windows**: Double-click **`install.bat`** *(auto-detects or offers 1-click `winget` install of Node.js 18+ LTS, **asks where you want to install** — defaults to `%LOCALAPPDATA%\claude-turbo` or press **`B`** to browse for any folder — copies the clean runtime there so you can delete the downloaded zip, installs globally for Claude Code + Claude Desktop, runs health check, optionally adds Desktop shortcuts, and launches the live dashboard)*.
- **macOS / Linux**:
  ```bash
  chmod +x install.sh uninstall.sh
  ./install.sh
  ```
  *(Asks where you want to install — defaults to `~/.local/share/claude-turbo`, or type `.` to keep in place or enter any custom folder.)*

To cleanly uninstall at any time: double-click **`uninstall.bat`** (Windows) or run **`./uninstall.sh`** (macOS/Linux).

### Option 2 — Manual CLI Install
```bash
git clone https://github.com/grittan/claude-turbo.git
cd claude-turbo

node cli/turbo.mjs install --global --dry-run                       # Preview changes
node cli/turbo.mjs install --global                                 # Install in-place for Claude Code + Claude Desktop
node cli/turbo.mjs install --global --install-dir ~/Apps/claude-turbo # Or install to a custom folder
node cli/turbo.mjs ui --open                                        # Open live web dashboard (http://127.0.0.1:4319)
```

### 🖥️ How to Open & Auto-Load Inside Claude's Built-In Browser (Step-by-Step)

`claude-turbo` automatically starts its local server (`http://127.0.0.1:4319`) every time Claude Desktop or Claude Code launches, installs `.claude/launch.json` for Claude Desktop's built-in Preview pane, and works natively across **every tab** inside Claude Desktop (installer updates modern Windows MSIX `%LOCALAPPDATA%\Claude-Data\claude_*\claude_desktop_config.json`, classic `%APPDATA%\Claude\claude_desktop_config.json`, `~/.claude/launch.json`, and macOS/Linux paths):

1. **Quit & Reopen Claude Desktop Completely Once**
   - On Windows, right-click the **Claude** icon in the system tray (bottom-right) → **Quit** (on macOS, `Cmd+Q`), then reopen Claude Desktop. From that point on, `code-lens` automatically starts `http://127.0.0.1:4319` silently every time Claude opens!
2. **In Claude Desktop's Code / Cowork Tab (Auto-Loads Inside Claude's Built-In Browser Pane)**
   - With **`🌐 Auto-Open in Claude`** enabled (default ON in Controls), new sessions automatically open **`http://127.0.0.1:4319`** inside Claude's built-in Browser / Preview pane (`preview_start "claude-turbo"`).
   - You can also open or refocus it anytime by typing **`/turbo-browser`**, pressing **`Ctrl+Shift+B`** (`Cmd+Shift+B` on macOS) and opening `http://127.0.0.1:4319` (or `http://127.0.0.1:4319/?mini=1`), or picking **`+`** → **`Add from code-lens`** → **`🌐 Open Claude Turbo in Claude's Built-in Browser`**.
3. **In Claude Desktop's Chat Tab (Clickable `+` Menu + Inline Embedded MCP App)**
   - Click the **`+`** button next to the message box → **`Add from code-lens`** and pick any of the **9 built-in shortcuts**:
     - **`🌐 Open Claude Turbo in Claude's Built-in Browser`** — opens `http://127.0.0.1:4319` inside Claude's browser/preview pane.
     - **`⚡ Open Claude Turbo Dashboard`** — embeds the full live interactive cockpit right inside your chat (click **`Pin PiP`** to float it over your chat, **`Mini`** for a single-row HUD, or **`Fullscreen`**).
     - **`🖥️ Offload Heavy Read/Draft to Local/LAN LLM`** — summarize bulky files, diagnose logs, or draft boilerplate via your local/LAN Ollama or LM Studio worker for 0 Claude tokens.
     - **`🧹 Audit Startup Context & Unused MCP Bloat`** — inspect fixed per-turn tokens & unused 30d MCP servers.
     - **`📊 Quick Token Stats & Quota Left`** / **`🎛️ Switch Mode`** / **`⚡ Find & Read Symbol (1-Turn)`** / **`🤖 Run Smart Workflow`** / **`🔍 Trace Refactor Impact Map`**.
4. **In Claude Code CLI (`/` Commands)**
   - Type **`/`** in the prompt box to access `/turbo-browser`, `/turbo-stats`, `/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`, and `/mcp__code-lens__claude-turbo-dashboard`.

### Useful Commands
```bash
node cli/turbo.mjs ui --open          # Open live SSE web dashboard (http://127.0.0.1:4319)
node cli/turbo.mjs llm setup          # Generate a 1-click 2nd-PC Ollama worker installer (.bat / .sh)
node cli/turbo.mjs llm share          # Show this PC's LAN URL & connect command for another computer
node cli/turbo.mjs llm status         # Check local/LAN Ollama or LM Studio worker & installed models
node cli/turbo.mjs llm config --url http://192.168.1.50:11434 --model qwen2.5-coder:14b --enable
node cli/turbo.mjs stats              # Print usage, Prompt-Cache TTL, burn forecast & tokens saved
node cli/turbo.mjs context-report [--since 2026-12-30] # Stream transcripts: context, repeats, read ratio & carried cost
node cli/turbo.mjs audit              # Audit fixed startup tokens & unused 30d MCP servers (read-only)
node cli/turbo.mjs remember "<note>"  # Save a persistent cross-session note for the current repo
node cli/turbo.mjs mode max-savings   # Switch mode preset (balanced | max-savings | gentle)
node cli/turbo.mjs optimize "<prompt>" # Trim a draft prompt locally & pre-scan for secrets
node cli/turbo.mjs init-project       # Generate a lean, cache-friendly CLAUDE.md for a repo
node cli/turbo.mjs doctor             # Verify manifests, MCP App handshake, prompts & statusLine
node cli/turbo.mjs clean              # Prune stale >7d sessions, compact logs & reset outline cache
node cli/turbo.mjs benchmark [dir]    # Benchmark 8 token-reduction scenarios on any codebase
node cli/turbo.mjs uninstall --global # Cleanly remove only claude-turbo entries
npm test                              # Run automated end-to-end test suite
```
