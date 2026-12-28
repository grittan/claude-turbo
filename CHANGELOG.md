# Changelog

All notable changes to **claude-turbo** are documented in this file.

## [1.2.0] — 2026-12-27

### Added
- **Batched Multi-Symbol Reads (`read_batch` MCP tool)**: Fetch up to 8 symbols or line ranges across multiple files in a **single** tool call instead of N sequential round-trips, slashing repeated-context token burn by up to 75%.
- **One-Call Lockfile-Free Git Diff Brief (`git_brief` MCP tool)**: Summarizes current branch, recent commits, changed files, and filtered hunk headers in one tiny call while omitting lockfile/generated noise.
- **Self-Learning Per-Project Memory (`lib/project-memory.mjs`)**: Automatically learns verified working `test`, `lint`, and `build` commands whenever Bash commands succeed, and injects them in ~15 tokens on `SessionStart` so Claude stops guessing commands.
- **Smart Data Previews for Non-Code Files**: `file_outline` and `pre-tool-guard` now generate structured previews for CSV/TSV (columns + sample rows), JSON (key/array schema shape), and `.log`/`.txt` files (error/warning counts + last 10 tail lines) instead of empty symbol lists.
- **O(1) Lifetime Totals (`totals.json`), Log Rotation & Stale Session Pruning**:
  - `statusline.mjs` reads a tiny 200-byte `totals.json` in <0.5 ms instead of re-parsing the entire `metrics.jsonl` on every terminal redraw.
  - Automatically rotates `metrics.jsonl` beyond 2,000 events while preserving lifetime totals, prunes session state files older than 7 days on `SessionStart`, and adds `node cli/turbo.mjs clean`.
- **Standalone `cat`-Dump Guard & Destructive Bash Safety Guard**: Blocks accidental raw `cat`/`type` dumps of lockfiles or huge files (>35 KB) while never breaking pipes/redirects; blocks catastrophic `rm -rf /` deletes and asks confirmation before `git push --force main` or `git reset --hard`.
- **Dashboard UI v1.2 Upgrades**:
  - **Efficiency Score (0–100 / A+ grade)** badge with hover breakdown (Prompt Cache, Haiku Routing, Active Shields, Context Hygiene).
  - **Savings Breakdown by Shield** chips (`Read Outline`, `Test Compress`, `Blocked Junk`, `Dup Read`, `Grep Cap`, `MCP Batch`, etc.) right above the live event feed.
  - **1-Click In-UI Health Check (`Health` modal)** powered by `/api/doctor` (and `turbo_run_doctor` inside Claude Desktop).
  - **Obsidian Dark & Daylight Light Themes** (`☀/☾`, shortcut `T`) that automatically sync with Claude Desktop's active host theme inside the embedded MCP App.

### Fixed
- **macOS / BSD Pipe Stdout Truncation Fix**: Removed eager `process.exit(0)` after large `stdout.write` calls in `mcp/code-lens.mjs` and `hooks/cmd-wrap.mjs` so 40 KB+ MCP App HTML responses drain completely before exit on macOS and Linux pipes.
- **Cross-Platform CI Stability**: Switched `npm test` to bare `node --test` (compatible across Node 18/20/22/24/26 on Windows, macOS, and Linux) and added `concurrency: cancel-in-progress: true` to `.github/workflows/ci.yml`.

---

## [1.1.0] — 2026-12-27

### Added
- **Unbounded `Grep` Guard (`PreToolUse` on `Grep`)**: Automatically injects `head_limit=50` on unbounded `Grep` calls lacking a limit so 500+ line regex dumps never flood your context window.
- **Duplicate Unchanged-File `Read` Guard**: Tracks `{ filePath -> mtimeMs, size }` per session; if Claude attempts an unbounded re-read of an unchanged file (>80 lines), replaces the duplicate dump with a compact preview + structural outline and logs the saved tokens.
- **`impact_map` MCP Tool (`code-lens`)**: Traces direct importers, symbol callers, and related test files across the repository in a single call before refactors, reporting Low/Medium/High blast radius and exact tests to run first.
- **Incremental Persistent Outline Cache (`lib/file-cache.mjs`)**: Caches file line counts and top-level symbols by `mtime`/`size` in `~/.claude-turbo/cache/outline-cache.json` for faster repeat `repo_map` and `code-lens` queries on large repos.
- **Richer Multi-Line & Decorator Outlines**: Captures leading decorators/attributes (`@app.get`, `#[test]`, `@Injectable`) and stitches multi-line TypeScript, Python, Go, Rust, Java, and C# function signatures.
- **Expanded `Bash` Output Compression**:
  - Safely supports leading `cd <dir> && <cmd>` (via `--cwd` in `cmd-wrap.mjs`) and trailing `2>&1`.
  - Adds dedicated compressors for package installs (`npm`/`pnpm`/`yarn`/`bun`/`pip`/`uv pip install`), `docker build`, and `gh pr diff`.
- **Real-Time SSE Live Dashboard (`/api/stream`) & Cached Transcript Scanner**:
  - Caches parsed `~/.claude/projects/**/*.jsonl` files in memory by `mtime`/`size` (10–50× faster snapshot refresh).
  - Streams live updates from `~/.claude-turbo` via Server-Sent Events (`Live · SSE`) with near-0% idle CPU.
- **Burn-Rate Forecast & Smart Efficiency Insights**:
  - Predicts time remaining in the 5-hour rolling window at your live hourly token pace (`On track`, `Watch pace`, `High pace`).
  - Highlights prompt cache health, Haiku vs Sonnet/Opus routing ratio, and cumulative `claude-turbo` savings.
- **Top Token-Hog Projects & Session Search**: Inspect 30-day spend and cache hit rate per repository, and filter recent sessions live by project or model.
- **Granular UI Controls, Focus Views & Ergonomics**:
  - View focus tabs (`All`, `Analytics`, `Optimizers`, `Sessions`).
  - Individual toggles for all 6 optimizer shields plus per-workflow pills (`/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`) and live editable thresholds (`Handoff %`, `Audit after N files`).
  - 1-click **Copy Report** button (exports a sanitized markdown summary with zero personal paths) and keyboard shortcuts (`R`, `D`, `L`, `1–5`, `Esc`).
- **Stale Handoff Detection**: `session-orient.mjs` distinguishes fresh vs >48h stale `.claude-turbo-handoff.md` files and reminds Claude to clean up completed handoffs.
- **1-Click Launcher Buttons Inside Claude Desktop's `+` Menu (MCP Prompts)**: Exposed `claude-turbo-dashboard`, `claude-turbo-stats`, `claude-turbo-workflow`, and `claude-turbo-impact` via `prompts/list` & `prompts/get` so you can load the live dashboard or check stats straight from Claude Desktop's `+` button next to the composer (and via `/mcp__code-lens__...` in Claude Code).
- **Compact Mini-HUD, Picture-in-Picture (`pip`) & Fullscreen Display Modes**: Added a 1-click **Mini HUD** single-row bar (`M`) plus native MCP Apps `inline`/`fullscreen`/`pip` mode requests so you can float a tiny live remaining-quota strip or expand the full cockpit inside Claude Desktop.
- **GitHub Actions CI (`.github/workflows/ci.yml`)**: Automatically runs automated tests, `doctor`, and the privacy leak check on Ubuntu, macOS, and Windows across Node 20 and 22.

### Changed
- Updated `scout`, `reviewer`, `plan-first`, `audit-diff`, and `CLAUDE.global.md` to leverage `impact_map` before refactors.
- Upgraded `code-lens` MCP server to `v1.1.0` (10 tools total: 6 model tools + 4 hidden app-only UI tools).

---

## [1.0.0] — 2026-12-27

### Added
- Initial release of **claude-turbo** (zero-dependency pure Node.js).
- **Live Token Usage & Remaining-Quota Dashboard** (standalone web cockpit at `http://127.0.0.1:4319` + embedded Claude Desktop **MCP App** `ui://claude-turbo/dashboard` + in-terminal live `statusLine` HUD).
- **`code-lens` Local MCP Server**: `repo_map`, `file_outline`, `read_symbol`, `smart_search`, `show_dashboard`.
- **Lifecycle Hooks**: `pre-tool-guard.mjs` (large-file auto-outline + lockfile/build blocking + Bash test/diff/lint output compression), `auto-router.mjs` (automatic `/plan-first`, `/smart-debug`, `/audit-diff`, and `/handoff` with mandatory ask-before-`/clear`), `session-orient.mjs`, `pre-compact.mjs`, `post-tool-monitor.mjs`.
- **Subagents & Progressive Skills**: `scout` (Haiku), `verifier` (Haiku), `reviewer` (Sonnet); `/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`, `/turbo-stats`.
- **One-Click Installers & Packager**: `install.bat`, `install.sh`, `uninstall.bat`, `uninstall.sh`, `cli/turbo.mjs`, and privacy-verified release packager `scripts/package-release.mjs`.
