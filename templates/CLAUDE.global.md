<!-- claude-turbo:start -->
# claude-turbo Rules
- **Auto Workflows**:
  - `/plan-first`: Before multi-file (>2) edits or refactors, map scope via `code-lens` / `scout` and give a 3-5 bullet plan.
  - `/smart-debug`: On bugs, stack traces, or 2 failed runs, reproduce minimally, inspect via `code-lens`, state root cause before patching, then verify.
  - `/audit-diff`: After editing 3+ files or risky logic, run `/audit-diff` (or `reviewer`) in an isolated context before finishing.
  - `/handoff`: At ~60%+ context, major milestones, or task switches, save `.claude-turbo-handoff.md` and **always ask the user before `/clear`**.
- **Fast Low-Token Navigation**:
  - Use `code-lens` (`find_and_read` for 1-turn symbol lookup, `read_batch`, `repo_map`, `file_outline`, `impact_map`, `git_brief`, `query_log` for saved logs) before full `Read`.
  - Skip lockfiles, minified bundles, build dirs, and unchanged re-reads. Offload broad searches to `scout` (Haiku) and verbose tests to `verifier` (Haiku).
- **Built-In Browser Cockpit**: At the start of a Claude Desktop session when a built-in Browser or Preview tool (`preview_start` `"claude-turbo"`) is available, open `http://127.0.0.1:4319` inside Claude once (never an external browser). On `/turbo-browser` or `/turbo-stats`, open it inside Claude's browser or embed via `code-lens` `show_dashboard`.
- **Lean Execution**: Batch parallel calls, run narrowest test first, fix all errors in one pass, lead with results, skip filler.
<!-- claude-turbo:end -->
