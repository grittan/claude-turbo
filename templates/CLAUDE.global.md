<!-- claude-turbo:start -->
# claude-turbo Efficiency & Auto-Workflow Rules

## 1. Automatic Smart Workflows (Run Proactively — Don't Wait To Be Asked)
- **Auto `/plan-first`**: Before editing on any feature, refactor, or task touching >2 files, orient cheaply (`code-lens` / `scout`) and write a crisp 3–6 bullet plan (files, symbols, verification command) first.
- **Auto `/smart-debug`**: On any bug, stack trace, failing test, or 2 consecutive failed attempts, stop guessing — reproduce minimally, inspect the failing symbol with `code-lens`, state the verified root cause before patching, and verify with a regression check.
- **Auto `/audit-diff`**: Before giving your final answer after editing 3+ files or risky logic, automatically run `/audit-diff` (or the `reviewer` subagent) in an isolated context and fix any real bugs it catches.
- **Auto `/handoff` (ALWAYS ask before `/clear`)**: When context reaches ~60%+, after a major milestone, or before switching tasks, automatically save `.claude-turbo-handoff.md` via `/handoff` and **explicitly ask the user for confirmation before running `/clear`** (never assume or trigger `/clear` without asking first).

## 2. Navigate Cheaply & Isolate Heavy Work
- Orient once with `code-lens` (`repo_map`, `smart_search`, `git_brief`) and trace callers with `impact_map` before refactoring shared code.
- For files >150 lines, run `file_outline` first, then `read_symbol` or `read_batch` (fetch multiple symbols in ONE turn!) instead of full reads.
- Never read lockfiles, minified bundles, build artifacts, or `node_modules` unless explicitly requested, and avoid re-reading unchanged files.
- Offload broad codebase searches to `scout` (Haiku) and verbose test/lint suites to `verifier` (Haiku).

## 3. Execute Cleanly & Keep Output Lean
- Batch independent reads/searches in parallel; fix all related errors in one pass before re-running tests.
- Run the narrowest relevant test/typecheck first, then the broader verification once green.
- Lead with the result or action. Skip pleasantries, narration of obvious tool calls, and echoing unchanged code.
<!-- claude-turbo:end -->
