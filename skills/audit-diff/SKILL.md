---
name: audit-diff
description: Review git diff in an isolated forked context after 3+ edited files or risky logic changes to catch bugs, edge cases, and missing tests cleanly.
context: fork
allowed-tools:
  - Read
  - Grep
  - Glob
  - Bash(git status *)
  - Bash(git diff *)
  - Bash(git log *)
  - mcp__code-lens__find_and_read
  - mcp__code-lens__file_outline
  - mcp__code-lens__read_symbol
  - mcp__code-lens__read_batch
  - mcp__code-lens__smart_search
  - mcp__code-lens__impact_map
  - mcp__code-lens__git_brief
---
# Isolated Diff Audit (Auto-Triggered Before Finishing Multi-File Changes)

You are running in a forked context. Perform a sharp, high-signal review of the current working tree changes:

1. Run `git status --short` and `git diff` (include staged changes with `git diff --cached`).
2. For each modified file/symbol, run `mcp__code-lens__impact_map` or `smart_search` to catch broken contracts, missed callers, or untested branches.
3. Hunt for:
   - Correctness bugs, null/boundary failures, async/error-handling gaps
   - Unintended side effects, breaking API changes, security flaws
   - Missing unit/integration tests for newly introduced branches
4. Return ONLY actionable findings ranked `[HIGH]`, `[MED]`, `[LOW]` with exact `file:line` and concise fix — or `LGTM` if clean. Do not pad with praise or formatting nitpicks.
