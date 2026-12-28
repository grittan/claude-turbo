# Changelog

All notable changes to **claude-turbo** are documented in this file.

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
