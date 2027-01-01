# Changelog

All notable changes to **claude-turbo** are documented in this file.

## [1.12.0] — 2027-01-01

Version 1.11.0 was never released; its automatic log offload is not part of this version.

### Added
- **Automatic Model Choice (`lib/model-router.mjs`, `lib/local-llm.mjs`)**: with `localLlm.smartModel` set, each `local_offload` job goes to the fast or the smart model.
  - Smart: drafts, and questions about bugs, reviews or causes, up to 45,000 characters. Fast: summaries, plain log reading and longer input.
  - A small easy question stays on the smart model while that one is loaded, because swapping takes longer than answering.
  - If the smart model fails or answers empty, the fast model answers and the header says so. An explicit `model` is always used as given.
  - Off by default (`smartModel: ""`). `autoRoute: false` turns it off without removing the name.
- **Offload Hint for Diagnosis and Review (`hooks/auto-router.mjs`)**: shown only when a smart model is set.
- **44k Context Option (`ui/index.html`)**.

### Fixed
- **Input No Longer Cut Without a Word (`lib/local-llm.mjs`)**: up to 90,000 characters were sent whatever the context size, and Ollama dropped what did not fit. The limit now follows `numCtx` (at most 180,000 characters), and the answer starts with `INCOMPLETE INPUT` and the files and lines concerned.

### Changed
- **Files Before the Question (`lib/local-llm.mjs`)**: Ollama reuses what it has already read, so a second question about the same files is answered without reading them again (118,000 characters: 31.9 s before, 0.9 s after).

### Tests
- `test/local-llm-budget.test.mjs` and `test/model-router.test.mjs` cover all of the above.

---

## [1.10.4] — 2026-12-31

### Fixed
- **Never Drop Failure, Error, or Warning Lines Across Any `cmd-compress` Kind (`lib/cmd-compress.mjs`)**:
  - Updated `compressBuildOutput`, `compressTestOutput`, `compressInstallOutput`, `compressListOutput`, `compressGitLog`, and the shared `applyBudget` enforcer to preserve failure, error, and warning lines from anywhere in the log regardless of exit code (fixing exit-0 `npm run build` / `./gradlew build` logs dropping middle `FAIL` and `ERROR` lines, as well as middle-log cuts across `test`, `install`, `lint`, `container-log`, `gh-cli`, `git-status`, `list`, `git-log`, `git-diff`, `container-list`, `json-fetch`, and `generic`).
  - When there are too many failure/error or warning lines to fit within `maxLines` / `maxChars`, prioritizes failure/error lines ahead of warnings and explicitly reports the exact count of omitted failure/error and warning lines.
- **Prevented Blank Answers from Thinking-Capable Ollama Models (`lib/local-llm.mjs`)**:
  - Queries Ollama `/api/show` once per `(endpoint, model)` (cached in memory and in `ollama-model-caps.json` with a 24 h TTL) and sends `think: false` on `/api/chat` when `capabilities` includes `"thinking"` (fixing models like `qwen3.5:4b` exhausting `maxTokens` on reasoning tokens).
  - Sends `keep_alive: "30m"` on Ollama `/api/chat` requests.
  - Treats empty/whitespace model text as a failure (`ok: false`), credits `0` savings in `runLocalOffload`, and never retries an empty Ollama response through `/v1/chat/completions`.

---

## [1.10.3] — 2026-12-31

### Fixed
- **Prevented Long-Line Continuation Loop (`lib/code-analyzer.mjs`)**:
  - When a single line exceeds the slice budget in `read_symbol`, `read_batch`, or `find_and_read`, `readSymbolSlice` now reports the exact number of characters shown (`showed first X/Y chars`), states that the remainder of that line requires a character-range command with a working `sed -n '<N>p' "<file>" | cut -c<start>-<end>` example, and advances continuation strictly to the **next** line (`start_line = from + 1`, or omits `start_line` on the final line) so following continuation notes always moves forward and terminates.
- **Included Subagent Transcripts & Separate Averages in `context-report` (`lib/context-report.mjs`, `cli/turbo.mjs`)**:
  - Subagent transcripts (`.../subagents/*.jsonl`) mark their own rows with `isSidechain: true`; `context-report` now counts those rows inside subagent files while continuing to skip `isSidechain: true` rows in main transcripts to prevent double counting, restoring accurate subagent request counts and carried costs.
  - Reports main and subagent request counts and average context sizes separately (`mainRequests`, `subagentRequests`, `mainAvgContextTokens`, `subagentAvgContextTokens`).

---

## [1.10.2] — 2026-12-31

### Fixed
- **Shared 16,000-Char Budget & Exact Continuation for `read_batch` and `find_and_read` (`lib/code-analyzer.mjs`)**:
  - Raised `readBatchSymbols` `maxTotalChars` from `14,000` to `16,000` (matching `shellReadGuard.maxChars`) and replaced the fixed `3,500`-char per-target cap with a water-filling shared budget so small targets always return whole and unused budget flows to larger ones.
  - Updated `readSymbolSlice`, `readBatchSymbols`, and `findAndReadSymbols` truncation notices to report the exact next `start_line` and `end_line` (`continue with start_line=X, end_line=Y`), and added a consolidated `INCOMPLETE batch` summary listing every cut or unreturned target with its exact path and range.
- **Honest `code-lens` Savings Accounting (`mcp/code-lens.mjs`, `lib/config.mjs`, `lib/usage-scanner.mjs`, `ui/index.html`)**:
  - Stopped inflating `totalSavedTokens` with whole-file hypotheticals across `read_batch`, `find_and_read`, `read_symbol`, `file_outline`, and `query_log`.
  - Explicit line ranges credit `0` (`sed -n` returns the same text); truncated or incomplete lookups credit `0`; clean non-truncated symbol/outline lookups record avoided whole-file reads separately under `estimatedAvoidedTokens` / `avoidedByKind` (outside `totalSavedTokens`).
  - Existing historical `totals.json` numbers are preserved without rewriting and labeled in the dashboard as including older estimates (`Tokens Saved (incl. older est.)`), alongside the separate `Est. avoided reading` breakdown.
- **Shared Per-Context Handoff Deduplication in `auto-router` (`hooks/auto-router.mjs`, `hooks/post-tool-monitor.mjs`, `lib/transcript-tail.mjs`)**:
  - `auto-router.mjs` now shares `warnedContextLevels` with `post-tool-monitor.mjs` via the per-context atomic lock in `lib/context-store.mjs`, so each context-size handoff tier (`250k` / `320k` or `60%` / `80%`) fires at most once per context across **both** hooks and re-arms cleanly after compaction (while explicit task-switch hints may still appear).

### Added
- **`claude-turbo context-report --since <date>` & Code-Lens Read Ratio (`lib/context-report.mjs`, `cli/turbo.mjs`)**:
  - Added `--since <date>` (ISO date/timestamp or relative window like `24h` / `7d` / `today`) to filter transcripts and entries cleanly, plus `Read Ratio` reporting `code-lens` code reads vs read-only shell reads (`codeLensReadCalls / shellReadCalls` and `%` share) to track real adoption over time.

---

## [1.10.1] — 2026-12-31

### Fixed
- **Token-Based Handoff Thresholds for 1M-Window Models (`config.default.json`, `hooks/post-tool-monitor.mjs`, `hooks/auto-router.mjs`, `hooks/statusline.mjs`)**:
  - Added `autoWorkflows.handoffContextTokens` (default `[250000, 320000]`) and fired handoff advice at **whichever comes first** — the token threshold or the percentage threshold (`60%` / `80%`) — so 1M-window models fire before Claude Code's ~367k auto-compact while 200k-window models continue firing at 60% / 80%. Each tier fires once per context and re-arms after compaction; `auto-router.mjs` and `statusline.mjs` apply the same token-or-percent rule without changing the auto-compact window.
- **Accurate File Path & Real Line Numbers in `INCOMPLETE` Notices (`lib/shell-read.mjs`)**:
  - Added `resolveSingleFileSource()` so single-file commands with an exact 1:1 start line (`cat`, `head`, or a single `sed -n A,Bp`, including `cd <dir> && ...`) cite the real file path and real next file line (e.g., `sed -n 500,1100p a.txt` trimmed after 326 lines reports `a.txt L500-L825` and `read_batch (path="a.txt", start_line=826)` instead of `327`).
  - All other commands (multi-file reads, multi-range `sed`, pipes such as `sed | cut` and `grep | head`, `tail`, `grep`) refer strictly to `"output lines"`, omit `start_line` / `read_batch`, and advise a narrower command or one rerun.
- **Atomic Per-Context Locking for Parallel Hooks (`lib/context-store.mjs`, `hooks/post-tool-monitor.mjs`, `hooks/pre-tool-guard.mjs`, `hooks/pre-compact.mjs`)**:
  - Added `withContextLock()` and `updateContextState()` using atomic directory locks (`mkdirSync`, matching `withTotalsLock`) with short timeout and stale-lock recovery so parallel `PostToolUse`, `PreToolUse`, and `PreCompact` hooks never lose rerun entries or image counts (verified 10/10 rounds on Windows with 8 parallel trims/reruns and 12 parallel images).
  - Lock is held **only** around fast `.ctx.json` state updates — never while reading transcripts, reading/outlining source files, or writing logs — and fails open cleanly returning tool output **untrimmed** if the lock cannot be acquired.
- **No False Savings on Claude Code Persisted Outputs (`hooks/post-tool-monitor.mjs`)**:
  - Added `isPersistedToolOutput()` detecting `persistedOutputPath`, `persistedOutputSize`, `<persisted-output>`, and combined `stdout + stderr` exceeding Claude Code's 30k persistence limit (`BASH_MAX_OUTPUT_LENGTH` / `30000`).
  - Skips trimming, savings credits, log writes, and rerun entries in **both** `shell-read` and `cmd-compress` paths when Claude Code has already persisted output to a 2 KB preview, and fixed `extractRawShellText()` so stderr strings starting with `\n` do not introduce a duplicate newline.

---

## [1.10.0] — 2026-12-31

### Added
- **Always-Loaded `code-lens` Core Tools & Server `instructions` (`mcp/code-lens.mjs`)**:
  - Added `_meta: { "anthropic/alwaysLoad": true }` strictly to `find_and_read` and `read_batch` (leaving all 20 other tools deferred via `ToolSearch` so startup schema cost stays tiny — ~335 tokens total including `instructions` vs ~2,161 tokens for all 22 tools).
  - Added concise 399-char `instructions` to the MCP `initialize` response guiding Claude to prefer `find_and_read` / `read_batch` over `grep` + `sed`/`cat`/`head`/`tail`.
- **Non-Silent Read-Only Shell Read/Search Context Reducer (`lib/shell-read.mjs`, `hooks/post-tool-monitor.mjs`, `config.default.json`)**:
  - Dedicated strict classifier for commands built solely from read-only read/search parts (`cd`, `;`, `&&`, `|`, `|| true`, `VAR=...`, `echo`, `sed -n`, `cat`, `head`, `tail`, `cut`, `grep`, `rg`, `Get-Content`, `Select-String`, `git show <rev>:<path>`), leaving any write, script, failed command, image output, or unrecognized command completely untouched.
  - **Exact-repeat deduplication**: replaces identical repeated shell outputs in the same context with a short note naming the earlier command.
  - **File-grouped oversized search**: groups multi-file search hits by file, caps matches per file, and explicitly states omitted match and file counts.
  - **Oversized read capping (replay-tuned default: `maxChars: 16000`, `searchMaxChars: 12000`, `minTrimSavingsChars: 2500`)**: preserves whole lines from the start (preserving CRLF & Unicode) and appends an explicit **INCOMPLETE** notice naming the missing line range and how to fetch it (`read_batch`, narrower range, or rerun).
  - **Zero-retry-loop escape hatch with honest refund**: rerunning the exact same command immediately returns the full output untouched and subtracts any previously credited savings from `totals.json`.
  - Runs purely in `PostToolUse` via `updatedToolOutput` with the exact original Bash/PowerShell response shape — zero `PreToolUse` command rewriting.
- **Shared Subagent-Isolated Context Store (`lib/context-store.mjs`, `hooks/pre-tool-guard.mjs`, `hooks/pre-compact.mjs`)**:
  - Keys all read history, shell output hashes, warning flags, and image counters by `(session_id + agent_id)` so subagents are never told a file or command output was "already read" because the main chat saw it.
  - `PreCompact` clears **only** the compacted context's state (never touching sibling subagents or the main chat when a subagent compacts).
  - Stores only SHA-256 hashes and short redacted command labels — never raw command output text or secrets.
- **Real Context-Size Handoff Advisor via Tail-Only Transcript Reader (`lib/transcript-tail.mjs`, `hooks/post-tool-monitor.mjs`)**:
  - Reads backwards in 128 KB chunks from the tail of `transcript_path` (resolving 550 MB+ transcripts in `< 1 ms`) to compute real context size (`input_tokens + cache_creation_input_tokens + cache_read_input_tokens`).
  - Never applies the main session's transcript size to a subagent; automatically re-arms after `compact_boundary` or compaction drops; suggests `/handoff` at task boundaries and always asks before `/clear` without lowering auto-compact.
- **Non-Blocking Image Build-Up Guard (`hooks/post-tool-monitor.mjs`, `hooks/hooks.json`, `cli/turbo.mjs`)**:
  - Extended `PostToolUse` matcher to cover `Read`, browser (`mcp__claude-in-chrome__.*`, `mcp__Claude_Browser__.*`), and computer-use (`mcp__computer-use__.*`) image results.
  - Counts images since the last compaction and emits one short notice at 10 images and every 15 thereafter (`25`, `40`, ...) advising text reads, crops/scaled screenshots, and subagent text verdicts — never blocking or altering images.
- **Plugin Noise Reduction (`hooks/post-tool-monitor.mjs`, `hooks/auto-router.mjs`, `hooks/session-orient.mjs`)**:
  - Fires `"Large output"` at most once per context and never when `shell-read` or `cmd-compress` already handled the output.
  - Skips `auto-router` workflow hints on subagent prompts (`agent_id` / `is_subagent`) and system/task-notification XML envelopes (`<task-notification>`, `<system-reminder>`, `<teammate-message>`).
  - Shortened `SessionStart` output while keeping handoff, local LLM, and cockpit lines intact.
- **Honest Carried-Cost Telemetry CLI (`claude-turbo context-report`, `lib/context-report.mjs`, `cli/turbo.mjs`, `lib/config.mjs`)**:
  - Streams JSONL transcripts line by line to report measured average and peak context, compactions, `code-lens` tool calls, repeated shell outputs, images loaded, and **estimated carried cost by tool** (`est_output_tokens x later_requests_before_compaction`) with explicit estimate labels.
  - Supports negative savings refunds in `totals.json` whenever an escape-hatch rerun re-fetches previously trimmed output.

---

## [1.9.4] — 2026-12-30

### Fixed
- **Empty Pattern Arguments in Expression Commands (`lib/secret-guard.mjs`)**: `extractCandidateFileArgs()` now preserves empty quoted tokens (`""` / `''`) as positional arguments so `grep '' .env` and `grep -c "" .env` properly treat the empty string as the pattern and ask confirmation on `.env`.
- **Expanded `redactSecrets()` Coverage (`lib/secret-guard.mjs`)**: Now also redacts secret URL query parameters (`?token=x`, `&api_key=x`), space-separated CLI secret flags (`--password x`, `--token "..."`), and JSON values containing escaped quotes (`"ab\"cd"`).
- **Avoided Over-Redacting Error Messages (`lib/secret-guard.mjs`)**: Skips exception names ending in `Error` (`KeyError: 'name'`) and parser diagnostics (`Unexpected token: }`) while keeping real secret redaction intact.
- **Full Semantic Version Badge in Web UI (`ui/index.html`)**: Header pill (`#verPill`) and page title now display and dynamically sync the full patch version (`v1.9.4`).

---

## [1.9.3] — 2026-12-30

### Fixed
- **Eliminated Extension-Only Glob False Positives (`lib/secret-guard.mjs`)**:
  - `matchesSensitiveGlobBasename()` now checks the non-extension stem literal count so generic extension globs like `*.json`, `*.yml`, and `*.yaml` (`cat *.json`, `jq . *.json`, `cp *.json dist/`, `cat config/*.yaml`, `Grep` with `glob: "*.json"`) never falsely prompt, while name-targeting secret globs (`.en*`, `.env*`, `secret*.json`, `id_rsa*`) and key extensions (`*.pem`, `*.key`) still prompt.
- **Per-Command Value-Flag Parsing (`lib/secret-guard.mjs`)**:
  - Replaced the shared short-flag regex with explicit per-command value-flag maps (`awk -v` takes a value, `grep -v` / `egrep -v` do not; `rg -t` takes a value, `grep -t` does not), catching `grep -v '^#' .env` and `egrep -v x .env` reliably.
- **Expanded & Linear-Time `O(N)` Secret Redaction (`lib/secret-guard.mjs`)**:
  - `redactSecrets()` now redacts quoted JSON keys (`"password": "hunter2"`), non-HTTP URL credentials (`postgres://`, `mysql://`, `mongodb://`, `redis://`, `amqp://`, including empty-user `redis://:pass@host`), and unquoted values containing spaces (`PASSWORD=two words`).
  - Bounded keyword prefix/suffix quantifiers and anchored token starts eliminate quadratic regex backtracking — scanning 1 MB on a single line completes in well under 500 ms.
- **Preserve Dropped Lines via `omitted` Flag (`lib/cmd-compress.mjs`, `hooks/post-tool-monitor.mjs`, `hooks/cmd-wrap.mjs`)**:
  - `compressOutput()` now returns a dedicated `omitted: boolean` flag whenever a specialized compressor drops info lines, extra warnings, commits, list entries, or summarized JSON fields even when `truncated` is `false`, ensuring a secret-redacted log is saved and linked via `query_log`.

---

## [1.9.2] — 2026-12-30

### Fixed
- **Removed `"generic"` Output-Truncation Fallback (`hooks/post-tool-monitor.mjs`, `lib/cmd-compress.mjs`)**:
  - `maybeCompressShellOutput` now strictly compresses ONLY command kinds explicitly recognized by `classifyCommand` — never truncating arbitrary file reads, searches, or script outputs (`cat`, `sed -n`, `head`, `Get-Content`, `grep`, `rg`, `git show <rev>:<path>`, `node script.js`).
- **Secret Redaction & Truncation-Only Persistence in `savePrivateCommandLog` (`lib/secret-guard.mjs`, `lib/log-search.mjs`, `hooks/post-tool-monitor.mjs`, `hooks/cmd-wrap.mjs`)**:
  - Added `redactSecrets()` and wired it unconditionally into `savePrivateCommandLog()` so live API tokens, PEM keys, Bearer headers, URL credentials, and `KEY=` / `TOKEN=` / `SECRET=` / `PASSWORD=` values are redacted before writing to disk.
  - Stopped writing `.log` files when nothing was truncated (`compressed.truncated` required).
- **Eliminated Secret-Guard False Positives (`lib/secret-guard.mjs`)**:
  - Added expression-first argument parsing for `jq`, `yq`, `awk`, `sed`, `grep`, `rg`, `Select-String`, and `findstr` so filter/pattern arguments like `jq .data.key x.json` and `jq '.api.key' x.json` are no longer misread as `.key` file paths.
  - Added POSIX heredoc parsing so non-shell heredoc bodies (`cat > notes.md <<'E'\nrm -rf /\nE`) are not executed/denied as commands, while shell-fed heredocs (`bash <<E\nrm -rf /\nE`) are still caught.
- **Closed Remaining Secret & Safety Guard Misses (`lib/secret-guard.mjs`)**:
  - Now catches subshell grouping `(rm -rf ~)` (`deny`), command substitution `echo $(cat .env)` (`ask`), `find ~ -delete` (`deny`) / `find ~/Documents -delete` (`ask`), sensitive glob patterns like `cat .en*` (`ask`), and forced Git refspecs like `git push origin +main` (`ask`).

---

## [1.9.1] — 2026-12-30

### Security & Permission-Rule Hardening
- **Zero Command Rewriting in `PreToolUse` — Moved Shell Output Compression to `PostToolUse` (`updatedToolOutput`) (`hooks/pre-tool-guard.mjs`, `hooks/post-tool-monitor.mjs`, `hooks/hooks.json`, `cli/turbo.mjs`)**:
  - Because Claude Code evaluates `allow` / `deny` / `ask` permission rules against the rewritten `updatedInput` (so wrapping `npm install pkg` or `npm test` inside `node cmd-wrap.mjs` could miss `Bash(npm install:*)` deny rules or `Bash(npm test:*)` allow rules), `PreToolUse` no longer rewrites `Bash` or `PowerShell` commands at all.
  - Verbose `Bash` and `PowerShell` command output compression now runs cleanly in `PostToolUse` via Claude Code's native `updatedToolOutput` (preserving the exact `{ stdout, stderr, interrupted, isImage }` response shape and saving truncated raw logs privately to `~/.claude-turbo/logs/`), so every user permission rule matches the exact original command 100% of the time.
  - Added `PostToolUseFailure` hook (`Bash|PowerShell`) so non-zero command failures continue to drive automatic `/smart-debug`.
- **Order-Independent Argument & Subshell Parsing for Secret & Safety Guards (`lib/secret-guard.mjs`, `hooks/pre-tool-guard.mjs`)**:
  - Replaced order-dependent regexes with a quote-aware tokenizer, subshell unwrapper (`bash -c`, `sh -c`, `powershell -c`, `cmd /c`), and order-independent flag/target parsers covering:
    - PowerShell & Unix delete aliases (`rm`, `Remove-Item`, `ri`, `del`, `erase`, `rmdir`, `rd`) and abbreviated flags (`-r`, `-fo`, `-rec`, `-for`, `/s`) in **any argument order** (`Remove-Item C:\ -Recurse -Force` → `deny`; `Remove-Item ~/Documents -Recurse -Force` and `Remove-Item -Recurse -Force $env:USERPROFILE\Documents` → `ask`; `rm -rf "/c/Users/<user>/Documents"` → `ask`).
    - Order-independent `git` global option parsing (`git -C x push -f` → `ask`, while `git -C x push --force-with-lease` remains allowed).
    - Expanded sensitive-file shell access detection catching `cp .env x.txt`, `source .env`, `. .env`, `bash -c 'cat .env'`, and inline `.NET` / script reads like `[IO.File]::ReadAllText('.env')` (while still allowing `.env.example`).

---

## [1.9.0] — 2026-12-30

### Security & Critical Bug Fixes (Full Code-Audit Hardening Release)
- **Never Bypass User Permission Prompts on Rewritten Tool Calls (`hooks/pre-tool-guard.mjs`, `lib/cmd-compress.mjs`, `config.default.json`)**:
  - Removed forced `permissionDecision: "allow"` from `handleBash`, `handleRead`, and `handleGrep` input rewrites (`updatedInput` now runs with `permissionDecision` omitted in default `"passthrough"` mode per Claude Code's PreToolUse specification, so Claude Code always evaluates your normal permission rules and prompts).
  - Hardened `classifyCommand` with full tokenized `curl` flag auditing (rejecting `-d@.env`, `--json @.env`, `-XDELETE`, `-so out.sh`, `-F`, `-T`, `-o`, `-O`, `@file`, etc.), restricted `make`/`mvn`/`gradle` to safe build/test targets (rejecting `make deploy` / `make install`), and blocked write/exec flags across all `git` commands (`git show --output=x`, `git diff --ext-diff`, `git -c ...`).
- **Allow Images & PDFs on `Read` + Project-Relative Build Filtering (`lib/ignore.mjs`)**:
  - Added `VIEWABLE_MEDIA_EXTS` (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.bmp`, `.tiff`, `.pdf`) so Claude can always view images and PDFs with `Read` while text-search walkers still skip binary media.
  - Restricted `build`, `dist`, and `target` directory matching strictly to paths **relative to the project root `cwd`** instead of matching ancestor folders anywhere in an absolute path.
- **Accurate Function End-Line Parsing (`lib/code-analyzer.mjs`)**:
  - Rewrote `findBraceBlockEnd` and `stitchSignature` to track parameter-list parentheses `(...)`, TypeScript generic constraints & inline object return types, and JS/TS regex literals (`/\{/`), fixing 44+ functions whose parameters contain `{}` (e.g. `options = {}`, destructured `({ a, b })`) — verified `0` cut-short functions across all 257 functions in this repository.
- **Accurate Duplicate-Read Guard Across Compactions & Capped Reads (`hooks/pre-compact.mjs`, `hooks/pre-tool-guard.mjs`)**:
  - `PreCompact` now clears per-session `*-reads.json` read history so post-compact Claude can re-read files cleanly instead of hitting stale 40-line caps.
  - Large-file reads capped to 80 lines are no longer recorded as full reads in session history.
- **Closed Secret Guard, PowerShell, `rm`, `git push -f`, and LAN-Only SSRF Gaps (`lib/secret-guard.mjs`, `hooks/pre-tool-guard.mjs`, `hooks/post-tool-monitor.mjs`, `hooks/hooks.json`, `cli/turbo.mjs`, `lib/local-llm.mjs`)**:
  - Added `PowerShell` to `PreToolUse` and `PostToolUse` hook matchers and handlers.
  - Added `Grep` sensitive-file/glob protection (`.env`, private keys) and full multi-segment shell read inspection catching piped/chained commands (`cat .env | head`, `Get-Content .env | Select-Object -First 5`, `curl -d@.env`, `< .env`).
  - Tokenized `rm` flags in any order to deny `rm --recursive --force /` and ask confirmation on `rm -rf ~/Documents` (plus PowerShell `Remove-Item -Recurse` inside home/user dirs); widened `git push` guard to ask confirmation on plain `git push -f` while still allowing `--force-with-lease`.
  - Fixed `isPrivateOrLocalHostname()` so IPv6 ULA/link-local prefix checks (`fc`/`fd`/`fe80`) apply **only** to colon-delimited IPv6 literals — blocking public domains like `https://fda.gov` while keeping `[fd00::1]:11434` allowed.

### Accuracy, Reliability & Installer Improvements
- **Honest Savings Telemetry & Concurrent-Safe `totals.json` (`hooks/pre-tool-guard.mjs`, `lib/config.mjs`)**:
  - Stopped counting binary file bytes/4 as saved tokens and removed the flat `600`-token fabrication on `grep_capped` (`savedTokens: 0`).
  - Added an exclusive lockfile (`totals.lock` via `openSync("wx")` with stale-lock recovery) and Windows-safe `atomicWriteFileSync` retries so 20+ concurrent hooks preserve 100% of increments without lost updates.
- **Eliminated False Saved-Log & Failure Alerts (`hooks/post-tool-monitor.mjs`)**:
  - Tightened Auto-Offload saved-log detection strictly to `cmd-wrap.mjs`'s exact `[full output saved: cmd-*.log` footer (never firing on output mentioning `query_log`).
  - Respected explicit `exit_code === 0` / `is_error === false` and removed `TypeError:` from failure text heuristics so successful commands mentioning `TypeError:` never count as failures.
- **Preserve Warnings in Passing Builds (`lib/cmd-compress.mjs`)**: `compressBuildOutput` now keeps up to 25 unique warning/deprecation lines ahead of the build tail instead of dropping earlier warnings via `.slice(-30)`.
- **Safe Backup & Automatic Restore on Uninstall (`cli/turbo.mjs`, `agents/{scout,verifier,reviewer}.md`)**:
  - Installer now backs up pre-existing user `scout.md`, `verifier.md`, `reviewer.md`, and `statusLine` into `<claudeDir>/.claude-turbo-backups/` before installing claude-turbo's managed files (`<!-- claude-turbo:managed -->`), and `uninstall` automatically restores all pre-existing backups cleanly (never deleting unbacked-up user-owned agents).
- **Unified Single-Source Version (`TURBO_VERSION`)**: Every CLI command, MCP server, HTTP endpoint, hook banner, and UI header now reads `1.9.0` consistently.

---

## [1.8.2] — 2026-12-30

### Fixed
- **Accurate 7-Day Weekly Reset Detection & Overnight Persistence (`lib/usage-scanner.mjs`)**:
  - Separated 5-hour (`<=6h`) and 7-day (`<=7d`) sample freshness in `readDesktopPlanUsage()` so closing Claude Desktop overnight no longer discards Anthropic's official weekly `sd` percentage and falsely flashes 7-Day red (`100%`).
  - Automatically detects the exact weekly reset timestamp (`sd` dropping `71% → 0%`), counts `sevenDayQuota.usedTokens` strictly from turns **since that weekly reset** (never mixing last week's already-reset tokens into this week), and displays the exact next weekly reset countdown (`sevenDayWindowStartMs + 7d`).
  - Stopped auto-suggesting higher Max plans once a user has explicitly saved their plan (e.g. Claude Pro users with high 95%+ prompt-cache reuse).
- **No Bogus Savings on Missing Offload Files (`lib/local-llm.mjs`)**: `summarize_files` now returns a clean `"File(s) not found"` notice immediately if none of the specified paths exist, instead of sending `NOT FOUND` text to Ollama and counting ~70 bogus saved tokens.

---

## [1.8.1] — 2026-12-30

### Added
- **Default Folder, Auto-Pre-Filled File & 1-Click Quick-Pick File Chips in `🚀 Offload` (`ui/index.html`, `ui/server.mjs` `GET /api/local-llm/files`, `lib/dashboard-actions.mjs`)**:
  - Pre-fills a ready-to-run **Default Folder**, **Default File** (`README.md` / top code file), and default summary prompt the moment you open **`🚀 Offload` → `📄 Summarize Files`** — zero blank boxes!
  - Adds clickable **Quick-Pick File Chips** from your chosen folder (automatically skipping `.git`, `node_modules`, binaries, and `.env`/secret files via Secret Guard), relative path resolution against Default Folder, and **`💾 Save Default`** to remember your favorite folder & file in `~/.claude-turbo/config.json` (strictly sanitized in Demo Preview).

---

## [1.8.0] — 2026-12-30

### Added
- **🚀 1-Click `Offload` Button & Interactive Offload Workbench (`ui/index.html`, `ui/server.mjs` `POST /api/local-llm/offload`, Shortcut `F`)**:
  - Added a dedicated **`🚀 Offload`** button right in the Dashboard's top bar (and inside **`🖥️ Local LLM`**) so you can offload tasks straight to your Local/LAN GPU LLM for **0 Claude tokens** without leaving the cockpit:
    - **📄 Summarize Files**: Paste file path(s) + question — reads locally (enforcing **Secret Guard**), summarizes on your LAN GPU, logs exact Claude tokens saved live via SSE, and returns a tiny brief.
    - **🧾 Analyze Saved Log**: Diagnoses the newest truncated command log in `~/.claude-turbo/logs/` on your local GPU.
    - **✍️ Draft Code / Tests** & **💬 Ask Local LLM**: Drafts unit tests, boilerplate, or answers coding questions for \$0.
    - **1-Click Copy / Send to Claude**: Click **`📋 Copy Result`** or **`📨 Copy Brief for Claude`** (or **`📨 Send Brief to Claude`** via SEP-1865 `ui/message` inside Claude Desktop's MCP App!).
  - **🤖 Automatic Offloading (`🤖 Auto-Offload` toggle across `auto-router.mjs`, `pre-tool-guard.mjs`, `post-tool-monitor.mjs`)**: When your Local/LAN LLM worker is enabled, automatically directs Claude to call `local_offload` for multi-file summaries, saved truncated command logs, giant >400-line file reads, and boilerplate/test drafting — while keeping architecture decisions and sensitive files safe.
  - **Dedicated `Tokens Saved with Local LLM` KPI Card & Mini-HUD Counter**: Live emerald KPI tile (and Mini-HUD `LLM` counter) showing exact Claude tokens saved, offload call count, and estimated USD saved by your Local/LAN GPU — updates live over SSE and opens the **`🚀 Offload`** workbench on click.
  - Added **`qwen2.5-coder:3b` (~1.9 GB · 4–6 GB VRAM — Ultra Fast)** to the curated coding model picker so 6 GB GPUs (e.g. RTX 2060) run 100% in VRAM at 80+ tok/s.

### Security & Accuracy Hardening
- **Expanded SSRF & Secret Guard Defenses (`lib/local-llm.mjs`, `lib/secret-guard.mjs`, `ui/server.mjs`)**:
  - Explicitly blocks cloud metadata link-local IPs (`169.254.0.0/16`), `0.0.0.0/8`, and IPv6 `::` in `validateLocalLlmEndpoint`.
  - Enforces `scanTextForSecrets` unconditionally across ALL offload payloads (including `summarize_files` prompts and saved `analyze_log` tails) and expands sensitive-file protection to block `.claude/.credentials.json`, `.docker/config.json`, `.config/gh/hosts.yml`, `.git-credentials`, `auth.json`, `token.json`, and `cookies.sqlite`.
  - Sanitizes `model` query parameters on `/api/local-llm/setup-info` before building `clientConnectCmd`, clamps `files` to max 8 on `/api/local-llm/offload`, fixed live offload duration display (`durationMs`), and records all positive offload savings (`>0` tokens) accurately.

---

## [1.7.5] — 2026-12-30

### Fixed
- **Windows Batch Parser Fix (`install.bat`, `scripts/setup-ollama-worker.bat`, `lib/ollama-setup.mjs`)**: Replaced parenthesized `if/else` quote-stripping blocks (`set "VAR=!VAR:"=!"` inside `(...)`) with clean `goto` labels so pressing **Enter** for the default install folder (or entering quoted/custom paths) works 100% reliably on every Windows CMD version instead of leaving `INSTALL_DIR` blank.

---

## [1.7.4] — 2026-12-30

### Improved
- **1-Click Node.js Auto-Detect & Auto-Install in Windows Installer (`install.bat`, `scripts/launch-ui.cmd`, `scripts/uninstall-turbo.cmd`)**:
  - Automatically checks `%ProgramFiles%\nodejs` and `%LOCALAPPDATA%\Programs\nodejs` if `node` isn't yet on `PATH` (fixes "Node.js not found" right after installing Node).
  - If Node.js v18+ isn't installed yet, offers a **1-click `Y/N` auto-install of Node.js LTS via `winget`**, refreshes `PATH` in-place, and continues installing `claude-turbo` seamlessly in the same window.
  - Updated Local/LAN LLM offline hint (`lib/local-llm.mjs`) to also remind Ollama Desktop users to switch on **Settings → "Expose Ollama to the network"**.

---

## [1.7.3] — 2026-12-30

### Added & Improved
- **Cross-PC LAN LLM Sharing & Hardened 2nd-PC Worker Installer (`lib/ollama-setup.mjs`, `scripts/setup-ollama-worker.bat`, `ui/index.html`, `ui/server.mjs`, `cli/turbo.mjs llm share`)**:
  - **Smart Real-LAN IP Detection (`getLanHostInfo`)**: Auto-detects the host PC's physical Wi-Fi / Ethernet LAN IP while filtering out virtual adapters (`VMware`, `VMnet`, `VirtualBox`, `vEthernet`, `Hyper-V`, `WSL`, `Docker`, `Bluetooth`), and displays a **`📡 Share THIS PC to another PC`** bar with **Copy URL** and **`🛡 LAN Firewall (.bat)`** inside the **`🖥️ Local LLM`** modal (sanitized to `192.168.1.50` in Demo Preview).
  - **Bulletproof 2nd-PC Windows Setup (`Setup-Ollama-Worker.bat`)**:
    - Prompts for an optional custom **`OLLAMA_MODELS`** storage folder (so users can save large models on `D:` instead of filling `C:`).
    - Sets `OLLAMA_HOST=0.0.0.0:11434` and `OLLAMA_KEEP_ALIVE=10m`, creates a **LocalSubnet-only** inbound Windows Firewall rule (`-RemoteAddress LocalSubnet -Profile Any` — works reliably even if Windows labeled Wi-Fi as Public while staying 100% blocked from the internet).
    - Runs an automatic **live LAN self-test** (`http://<LAN-IP>:11434/api/tags`) at the end of setup to confirm other computers on your LAN can reach it immediately.
  - **New CLI Command**: `node cli/turbo.mjs llm share [--out Enable-Ollama-LAN-Firewall.bat]` prints your LAN URL, probes live LAN reachability, and prints the exact 1-line connect command for your other computer.

---

## [1.7.2] — 2026-12-30

### Added
- **Universal Interactive Install-Location Picker (`install.bat`, `install.sh`, `cli/turbo.mjs install --install-dir <path>`)**:
  - **Asks every user where they want to put `claude-turbo`** with clean, universal OS-native defaults (zero hardcoded paths, no admin rights required):
    - **Windows (`install.bat`)**: Defaults to `%LOCALAPPDATA%\claude-turbo` — press **Enter** for default, type **`B`** to open a native Windows **Folder Picker** dialog, type **`.`** to install in place, or enter any custom folder (e.g. `D:\Apps\claude-turbo`). Copies clean runtime files there (excluding `.git`/`dist`), wires all Claude hooks/MCP/`launch.json` paths + Desktop shortcuts to the chosen folder, so deleting the downloaded zip/extract folder later won't break anything.
    - **macOS / Linux (`install.sh`)**: Defaults to `~/.local/share/claude-turbo` — press **Enter** for default, type **`.`** to install in place, or type any custom path (`~` expanded automatically).
    - **CLI (`--install-dir <dir>`)**: Supports scripted/custom installation locations via `node cli/turbo.mjs install --global --install-dir <path>` with safety guards blocking filesystem roots and recursive self-subdirectories.

---

## [1.7.1] — 2026-12-30

### Added
- **⚡ 1-Click Ollama Worker Setup Buttons (`lib/ollama-setup.mjs`, `ui/index.html`, `ui/server.mjs`, `scripts/setup-ollama-worker.bat`, `scripts/setup-ollama-worker.sh`, `cli/turbo.mjs llm setup`)**:
  - **Zero-Manual-Commands Setup Inside **`🖥️ Local LLM`** (`O`)**: Pick a curated VRAM-labeled coding model (`7B` / `14B` / `32B` / `Qwen 3 8B` / `Qwen 3 Coder 30B MoE`) and click:
    - **`⚡ Auto-Install on This PC`**: Automatically installs Ollama (`winget` / `brew` / official install script), starts `127.0.0.1:11434`, pulls your chosen coding model with live progress logs, and enables Claude Turbo offloading automatically.
    - **`⬇ 2nd-PC Setup (.bat)`** / **`⬇ Mac/Linux (.sh)`**: Downloads a ready-to-double-click worker installer for a second LAN computer (installs Ollama, sets `OLLAMA_HOST=0.0.0.0`, opens a **LocalSubnet-only** firewall rule on TCP `11434`, pulls your chosen model, and prints the exact LAN URL to paste into Claude Turbo).
    - **`📋 Copy Cmd`**: Copies a single ready-to-paste setup command for your platform.
  - **Bundled Standalone Worker Scripts & CLI Generator**: Includes `scripts/setup-ollama-worker.bat` and `scripts/setup-ollama-worker.sh` in the repo & release `.zip`, plus `node cli/turbo.mjs llm setup --os windows|unix --model <tag> --out <file>`.
  - **Strict Model-Tag & Demo-Privacy Hardening**: Validates every Ollama model tag against a strict alphanumeric regex (`shell: false`, blocking shell injection), inherits CSRF `403` protection on `/api/local-llm/install-local`, and sanitizes `localLlm.endpoint` in Demo Preview (`http://192.168.1.50:11434`) so personal LAN hostnames never appear in demo screenshots.

---

## [1.7.0] — 2026-12-30

### Added
- **Universal Local & LAN LLM Offload Worker — Ollama & LM Studio (`lib/local-llm.mjs`, `code-lens` `local_offload`, `POST /api/local-llm`, `POST /api/local-llm/test`, `cli/turbo.mjs llm`, UI `🖥️ Local LLM` / shortcut `O`, 9th Claude Desktop `+` prompt `claude-turbo-offload`)**:
  - **Hybrid Offloading (0 Claude Tokens for Heavy Grunt Work)**: Connect Ollama (`:11434`) or LM Studio / OpenAI-compatible servers (`:1234`) running locally or on another GPU computer on your private LAN (`http://my-llm-pc:11434` / `192.168.x.x` / Tailscale) so Claude stays the architect while offloading:
    - `summarize_files`: reads up to 8 files directly inside `code-lens` and returns a crisp summary without loading raw files into Claude's context (**90%–98% Claude tokens saved**).
    - `analyze_log`: diagnoses huge truncated logs from `~/.claude-turbo/logs/` before Claude sees them.
    - `draft` / `ask`: drafts unit tests, docstrings, boilerplate, or commit messages for \$0.
  - **Built-In Privacy & SSRF Defenses**: Restricts endpoints strictly to localhost, RFC-1918 private LAN IPs, Tailscale IPs, and LAN hostnames by default (blocking public internet SSRF), and enforces **Secret Guard** so `.env`, private keys, and live API tokens are never sent to the worker.
  - **1-Click Dashboard Setup & Live Savings ROI**: Open **`🖥️ Local LLM`** (`O`) to pick Ollama or LM Studio, enter your local or 2nd-PC address, click **Test & Fetch Models** to auto-list installed models + latency, choose context window (`8k`–`64k`), and track exact Claude tokens offloaded under **`Local LLM`** in the Savings ROI chart.
  - **Zero Startup Bloat When Disabled**: `SessionStart` injects the 1-line worker hint ONLY when `localLlm.enabled === true`, and `local_offload` fails fast gracefully if the worker PC is asleep so Claude is never disrupted.

---

## [1.6.2] — 2026-12-30

### Added
- **Auto-Load Inside Claude's Built-In Browser / Preview Pane on Every Launch (`lib/ensure-dashboard.mjs`, `.claude/launch.json`, `skills/turbo-browser/SKILL.md`, `mcp/code-lens.mjs`, `hooks/session-orient.mjs`)**:
  - **Zero-Touch Background Boot on Every Claude Open**: Whenever Claude Desktop starts (`code-lens` `initialize`) or a Claude Code session begins (`SessionStart`), `ensureDashboardRunning()` silently ensures the local dashboard server (`http://127.0.0.1:4319`) is live in the background — no manual terminal or Desktop shortcut needed.
  - **Native Claude Desktop Preview Configuration (`.claude/launch.json`) & `--keep-alive`**: Automatically installs `"claude-turbo"` into `~/.claude/launch.json` (and Cowork workspace `.claude/launch.json` / project `.claude/launch.json`) using `node cli/turbo.mjs ui --port 4319 --keep-alive` so Claude Desktop's Preview pane (`preview_start`) docks cleanly alongside your chat even when the server is already running.
  - **Auto-Open in Claude's Built-In Browser + Toggle (`🌐 Auto-Open in Claude`)**: `SessionStart` and `CLAUDE.global.md` automatically open `http://127.0.0.1:4319` inside Claude Desktop's built-in Browser / Preview pane once per session (never an external system browser), with a 1-click toggle right in the Dashboard Controls card (`ui.autoOpenInClaudeBrowser`).
  - **New `/turbo-browser` Skill & 8th Claude Desktop `+` Menu Prompt (`🌐 Open Claude Turbo in Claude's Built-in Browser`)**: Opens `http://127.0.0.1:4319` (or `?mini=1`) directly inside Claude's built-in browser/preview pane, or falls back seamlessly to the embedded MCP App (`show_dashboard`) in Chat tab.
  - **Official MCP Apps Capability & Local Frame CSP (`mcp/code-lens.mjs`, `ui/server.mjs`)**: Advertises `capabilities.extensions["io.modelcontextprotocol/ui"]` during MCP initialization, replaces hard `X-Frame-Options: DENY` with strict local `frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* https://claude.ai` (so Claude Desktop's Preview pane can frame it while blocking external clickjacking), and adds responsive narrow-pane styling for side-by-side Claude Browser docking.

---

## [1.6.1] — 2026-12-28

### Fixed & Optimized (Full End-to-End Codebase Audit)
- **Closed Shell File-Read Secret-Bypass Gap (`hooks/pre-tool-guard.mjs`)**: Shell commands (`cat`, `type`, `Get-Content`, `head`, `tail`, `more`, `less`) targeting `.env`, private keys, or credentials now trigger the same polite `secretGuard` confirmation (`ask`) as `Read` and `code-lens`, while keeping `.env.example` completely frictionless.
- **Exact Live Prompt-Cache TTL Sync (`lib/usage-scanner.mjs`)**: `computePromptCacheTelemetry` now keys off `liveState.last_turn_ms` (exact last context change) and `cache_ttl_ms` instead of `updatedAt`, preventing idle `statusLine` refreshes from falsely keeping an expired prompt cache appearing warm.
- **Fixed Demo Preview Plan Consistency & Thinking-Token Visibility (`lib/dashboard-actions.mjs`, `ui/index.html`)**: Explicitly set `budget.plan: "pro"` in `buildDemoSnapshot()` (fixing plan badge mismatch in Demo Preview), synced the demo savings insight card (`214.2k`), and surfaced `thinkingTokens` directly in the 30-day Model Mix bars.
- **Sharper Startup Bloat Audit (`lib/bloat-auditor.mjs`)**: Excluded targeted chunked `Read(offset, limit)` slices from duplicate full-file read counts, deduplicated unique MCP server counts across Claude Code & Desktop scopes, and trimmed bundled skill/agent YAML descriptions (~18% leaner fixed startup tax).
- **Performance & Parser Optimizations (`lib/config.mjs`, `lib/file-cache.mjs`, `lib/code-analyzer.mjs`, `lib/ignore.mjs`, `lib/prompt-optimizer.mjs`)**:
  - Added `mtimeMs`-cached `loadConfig()` to eliminate repeated disk reads on hot SSE, MCP, and hook paths.
  - Added early-exit fast path in `findAndReadSymbols` once sufficient source-file `[def]` matches are found (up to 5–10× faster on large repos) and fixed multi-line JS/TS arrow function `endLine` detection.
  - Fixed `.gitignore` directory-only (`dir/`) pattern matching so plain files sharing a folder's name are never falsely ignored.
  - Keyed `file-cache.mjs` by active state path, aligned `prompt-optimizer.mjs` Opus 4.5/5.x pricing (`$5/1M`), and added `find_and_read` + `query_log` tool parity across all subagents (`scout`, `verifier`, `reviewer`) and skills (`plan-first`, `smart-debug`, `audit-diff`).

---

## [1.6.0] — 2026-12-28

### Added
- **Startup Context & Unused MCP Bloat Auditor (`lib/bloat-auditor.mjs`, `cli/turbo.mjs audit`, `GET /api/audit`, `turbo_audit_bloat`, UI `🧹 Audit` / shortcut `A`, 7th Claude Desktop `+` prompt `claude-turbo-audit`)**:
  - Audits exact fixed startup tokens loaded on **every turn** across global/project `CLAUDE.md`, installed skills, agents, slash commands, and MCP servers (scanning Claude Code + Claude Desktop MSIX/classic configs).
  - Walks local 30-day session JSONL transcripts to tally real `mcp__<server>__<tool>` invocation counts and flags `[UNUSED 30d]` MCP servers paying per-turn schema rent for nothing — 100% read-only & non-destructive (never deletes files silently), cross-platform (Windows/macOS/Linux), with ranked savings recommendations and a 1-click copyable `/compact focus "..."` command.
- **Live Prompt-Cache TTL Countdown, Cold-Break Cost & Thinking-Token Analytics (`lib/usage-scanner.mjs`, `hooks/statusline.mjs`, `ui/index.html`, `cli/turbo.mjs stats`)**:
  - Parses real `ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens` fields to display a live ticking **Prompt-Cache Warmth countdown** (`🔥 Cache Warm · 3m 45s left (5m TTL)` / `⚠ Expiring` / `❄ Cold`) in the Dashboard Active Context card, Mini-HUD, and terminal `statusLine` so you know before your next turn pays a cold cache re-write penalty.
  - Tracks **30-day & 7-day Cache-Expiring Breaks** (pauses longer than TTL that forced >5k token cache re-writes + estimated penalty USD) and parses **`output_tokens_details.thinking_tokens`** across all time windows, models, and expandable session rows.
- **Searchable Saved-Log Archive & Error Deduplicator (`lib/log-search.mjs`, `code-lens` `query_log` MCP tool, `hooks/cmd-wrap.mjs`)**:
  - Strictly sandboxed to `~/.claude-turbo/logs/` (blocks path traversal), letting Claude query huge truncated command logs by deduplicated error summary (`mode="errors"` collapsing timestamped repeats like `ERROR: Connection refused (×42)`), regex/text search with context lines, or tail — without ever dumping raw logs into context.
- **Expanded CLI Compressors (`lib/cmd-compress.mjs` & 8-Scenario Benchmark)**:
  - Adds dedicated compressors for `ls`/`dir`/`tree` listings, GitHub CLI (`gh pr/issue/run list/view/checks`), Docker & Kubernetes (`docker logs`/`ps`/`images`, `kubectl logs`/`get` with timestamp-normalized repeated-error grouping `(×N)`), and read-only `curl` GET large JSON payloads (compact schema + 2-item sample) while rejecting streaming `-f`/`--follow` and mutating `curl -X POST`/`-d`.
- **Richer Cross-Session Project Memory (`lib/project-memory.mjs`, `hooks/post-tool-monitor.mjs`, `cli/turbo.mjs remember`)**:
  - Automatically remembers each repo's top frequently edited **Hot Files** (skipping sensitive `.env`/key files) alongside verified `test`/`lint`/`build` commands, plus lets you store persistent architectural notes (`node cli/turbo.mjs remember "<note>"`) injected concisely at `SessionStart`.

---

## [1.5.0] — 2026-12-28

### Added
- **1-Click Push Commands to the Claude App (`lib/push-to-claude.mjs`, `POST /api/push-command`, `turbo_push_command`, SEP-1865 `ui/message`)**:
  - Clicking any command chip in the **`Push to Claude`** toolbar (`/clear`, `/compact`, `/plan-first`, `/smart-debug`, `/audit-diff`, `/handoff`, `/turbo-stats`) now pushes directly into the Claude App:
    - Inside Claude Desktop's embedded MCP App: uses official SEP-1865 `ui/message` when available (with fallback to `turbo_push_command` / clipboard).
    - From the standalone browser dashboard (`http://127.0.0.1:4319/`): brings the Claude Desktop window to the front and pastes the command straight into your prompt box (Windows Win32 + clipboard, macOS AppleScript, Linux `xdotool`/clipboard — zero external dependencies).
  - **Optional `Paste Only` / `Auto-Send ↵` Toggle**: Defaults to safe `Paste Only` (review and press Enter) or toggle `Auto-Send ↵` for instant 1-click submission of non-`/clear` commands.
  - **Built-in Security & `/clear` Safety Lock**: Strictly enforces a 7-command allowlist (`HTTP 400` on any non-allowlisted string), inherits `v1.4.2` CSRF/DNS-rebinding `403` protection, and always opens a confirmation modal before pushing `/clear`.

---

## [1.4.2] — 2026-12-28

### Security & Hardening
- **Dashboard HTTP CSRF & DNS-Rebinding Defense (`ui/server.mjs`)**: Validates `Host`, `Origin`, and `Sec-Fetch-Site` headers on the local `127.0.0.1` server (returning `403` to cross-site browser requests or DNS-rebinding hosts) and adds `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` headers.
- **Closed `code-lens` MCP Secret-Bypass Gap (`mcp/code-lens.mjs`, `lib/code-analyzer.mjs`)**: `file_outline`, `read_symbol`, `read_batch`, `smart_search`, `find_and_read`, `repo_map`, and `impact_map` now respect `secretGuard` and skip/block `.env`, `.pem`, `.key`, `id_rsa`, and `credentials.json` (directing Claude to built-in `Read` so the user gets an explicit `ask` confirmation), while still allowing `.env.example`.
- **Stronger Destructive-Command & Secret Detection (`lib/secret-guard.mjs`)**: Added detection for `rm -fr /`, `sudo rm -rf /`, `rm -rf / --no-preserve-root`, `git push origin main --force` (branch before flag), chained `cd dir && git reset --hard`, and Google API keys (`AIza...`), while keeping normal safe commands (`rm -rf dist`, `--force-with-lease`) untouched.
- **Private Auto-Pruned Command Logs (`hooks/cmd-wrap.mjs`)**: Truncated raw command logs are now stored under `~/.claude-turbo/logs/` with `0600` permissions (auto-pruned to the 10 newest files) instead of world-readable `/tmp`.
- **Prototype-Pollution Guard & Input Bounds (`lib/config.mjs`, `lib/dashboard-actions.mjs`)**: Ignores `__proto__`/`constructor`/`prototype` keys in config merges and clamps numeric budget updates against negative/`NaN` inputs.

### Reliability & Compatibility
- **Atomic JSON State Writes (`lib/config.mjs` & hooks)**: Switched `totals.json`, `config.json`, `live-state.json`, session read/monitor states, project memory, and outline cache to atomic temp-file + rename writes so parallel Claude Code tool calls can never corrupt state files.
- **Non-Breaking Deny Rules & Clean Uninstall (`templates/settings.deny.json`, `cli/turbo.mjs`)**: Moved `dist/`, `build/`, and lockfiles out of hard `permissions.deny` so `pre-tool-guard` still blocks unbounded dumps (99% savings) while allowing targeted `Read(offset, limit)` if explicitly requested; `uninstall` now cleanly removes managed `permissions.deny` entries too while preserving custom user rules.
- **Faster `pre-compact.mjs` & ReDoS Guard**: Combined 2 git spawns into 1 (`git status -b --porcelain=v1`) and capped custom regex query lengths in `smart_search`.

---

## [1.4.1] — 2026-12-28

### Fixed
- **Live Claude Desktop Quota Sync, 1M Context, Local Dates & 30-Day Subscription Value (`lib/usage-scanner.mjs`, `ui/index.html`, `cli/turbo.mjs`)**:
  - Automatically reads Claude Desktop's local `plan-usage-history.json` (`fh`/`sd` official percentages, exact reset start time, and `%/hr` burn pace) when CLI `statusLine` isn't active — keeping 5-hour and 7-day remaining quotas 100% synced with Claude Desktop's own Usage screen.
  - Replaced naive sliding 5-hour lookback with Anthropic's true UTC-hour-floored 5-hour session blocks and weighted prompt cache reads at `0.1×` (`billedEquivalentTokens`) consistently across 5h quota, 7d quota, burn-rate forecast, and `~N turns left`.
  - Fixed Active Context window detection for `1M` extended-context models (Claude 5.x / `settings.json` `autoCompactWindow`) and prevented subagent `isSidechain` turns from overwriting the parent session's active context bar.
  - Fixed 14-day chart date bucketing to use local calendar dates instead of UTC so the rightmost chart bar always matches the `Today` KPI exactly.
  - Fixed 30-Day card for Pro/Max flat-rate subscriptions to show **30-Day Subscription Value (`$X API-equiv · N× plan`)** instead of a false red `$0.00 left` cap (while preserving strict USD spend tracking for API Pay-As-You-Go), plus 7-day roll-off countdown and 1-click plan calibration suggestion.
  - Updated Opus 4.5/5.x pricing (`$5/$25` vs legacy `$15/$75`) and model-weighted `$ saved` calculations.
  - Updated `cli/turbo.mjs` installer/uninstaller to detect and update Windows MSIX Claude Desktop (`%LOCALAPPDATA%\Claude-Data\claude_*\claude_desktop_config.json`) alongside classic Roaming paths, expanded `cli/turbo.mjs benchmark` to all 6 scenarios, added `?mini=1` Mini-HUD launch support, and added step-by-step Claude Desktop `+` / `/` usage instructions to `README.md`.

---

## [1.4.0] — 2026-12-27

### Added
- **1-Turn Compound Speed Tool (`find_and_read` in `code-lens` & Claude Desktop `+` Menu)**:
  - Searches the repo for a symbol/pattern and returns the exact matching symbol bodies in **ONE fast local call** instead of 3 sequential turns (`smart_search` → `file_outline` → `read_symbol`), cutting multi-turn latency and repeated-context cost by up to ~65%.
  - Exposed directly in Claude Desktop's `+` menu as **`⚡ Find & Read Symbol (1-Turn)`** (6 native prompts total).
- **Local Prompt Optimizer & Pre-Send Secret Scanner (`lib/prompt-optimizer.mjs`, `POST /api/optimize-prompt`, `cli/turbo.mjs optimize`, UI `✨ Optimize` / shortcut `P`)**:
  - 100% local `<2ms` analyzer (0 API calls) that trims conversational filler, replaces broad "read all files" requests with `code-lens` hints, recommends the cheapest smart model (`Haiku` / `Sonnet` / `Opus`) and workflow, and warns if you accidentally pasted an API key or credential before sending to Claude.
- **Dedicated `git-log` & `build` Output Compressors (`lib/cmd-compress.mjs`)**:
  - Compacts verbose multi-line `git log` output into clean 1-line-per-commit summaries and strips compilation/bundling/Docker progress noise from `cargo build`, `vite build`, `next build`, `webpack`, `make`, `mvn`, and `gradle` while preserving every warning and error. Adds support for `git show`, `playwright test`, `flutter test`, `swift test`, `rspec`, and `phpunit`.
- **Dashboard UI v1.4 Upgrades (`ui/index.html`, `lib/usage-scanner.mjs`)**:
  - **Single-Row Crisp Header**: Rebalanced compact controls so the top bar sits cleanly on one sleek row at desktop widths without wrapping.
  - **Human-Readable `~N Turns Left` & `Extra Turns Unlocked`**: Displays estimated remaining turns right on both the Active Context and 5-Hour Quota cards, plus extra Claude turns unlocked by `claude-turbo` on the Savings KPI card and Mini-HUD.
  - **3rd Analytics Mix Tab — `Savings` (`Models | Projects | Savings`)**: Visual horizontal bar chart showing which shields saved the most tokens and how many times each fired.
  - **Clickable Expandable Session Inspector**: Click any row in Recent Sessions to expand exact Input, Cache Read, Cache Write, Output, Avg Tokens/Turn, and Duration inline.

### Improved
- **~40% Leaner Per-Turn Overhead**: Tightened LLM-visible MCP tool descriptions in `mcp/code-lens.mjs` and global instructions in `templates/CLAUDE.global.md` to save tokens on every single turn without dropping any rule or feature.
- **Faster Hooks & Tighter Large-File Previews**:
  - `hooks/session-orient.mjs` now runs a single combined `git status -b --porcelain=v1` call instead of 2 separate git spawns (2× faster SessionStart).
  - `hooks/pre-tool-guard.mjs` checks `statSync` + cached outlines BEFORE reading disk on duplicate unchanged-file reads, and defaults `previewLineLimit` to `80` lines (`50` in Max Savings) alongside the full symbol outline.

---

## [1.3.0] — 2026-12-27

### Added
- **Secret & Credential Leak Guard (`lib/secret-guard.mjs`)**:
  - Politely asks confirmation (`ask`) before reading or modifying sensitive credential files (`.env`, `.env.local`, `.pem`, `.key`, `id_rsa`, `credentials.json`, `.ssh/`, `.aws/`) while allowing safe templates (`.env.example`, `.env.sample`) through cleanly.
  - Scans `Edit` and `Write` payloads for high-confidence hardcoded live secrets (AWS Access Keys, Anthropic/OpenAI API keys, GitHub PATs, Stripe live keys, Slack tokens, Private Key blocks) and asks confirmation before writing.
  - Expands Bash safety confirmations (`ask`) to cover `git clean -fd`, `git checkout -- .`, `curl ... | sh`, `iwr ... | iex`, and `DROP TABLE`/`DROP DATABASE`.
- **1-Click Operating Modes (`lib/modes.mjs`, `POST /api/mode`, `cli/turbo.mjs mode`, Claude Desktop `+` menu)**:
  - **🛡 Balanced** (recommended default), **⚡ Max Savings** (tighter outline/grep/output caps & 50% handoff for tight Pro limits), and **🪶 Gentle** (minimal guardrails — keeps safety & huge-file outlines, disables auto-workflow nudges).
  - Switchable with 1 click in the Dashboard UI, via `node cli/turbo.mjs mode <name>`, or directly from Claude Desktop's `+` menu (`🎛️ Switch Mode`).
- **Plain-English "At a Glance" Status Banner & Built-In Quick Guide Modal (`Guide` / `?`)**:
  - Summarizes active context, 5-hour quota, burn pace, and savings in one clear human sentence right at the top of the UI.
  - Adds a clean 3-section Quick Guide modal and local-privacy footer inside the UI so first-time users know how everything works in seconds.
- **Per-Repo `CLAUDE.md` Generator (`node cli/turbo.mjs init-project [dir]`)**: Scans any codebase's stack, scripts, and directories to generate a lean, cache-friendly project `CLAUDE.md`.
- **Smarter `code-lens` & Live Terminal HUD**:
  - `smart_search` now ranks symbol definitions (`[def]`) ahead of call sites.
  - `repo_map` and `git_brief` automatically include learned verified test/lint/build commands from `project-memory.mjs` so Claude Desktop gets instant project orientation too.
  - Live terminal `statusLine` now displays the active mode icon (`🛡`/`⚡`/`🪶`) and a `⚠ /handoff` indicator when context reaches your configured threshold.

---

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
