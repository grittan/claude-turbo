---
name: smart-debug
description: Automatically invoke whenever diagnosing a bug, error, crash, stack trace, failing test, or after 2 consecutive failed fix attempts. Runs a scientific root-cause debugging loop instead of trial-and-error edits.
---
# Smart-Debug Protocol (Auto-Triggered on Bugs & Failure Loops)

Never guess-and-patch blindly. Follow this tight scientific loop:

1. **Reproduce minimally**: Run the single narrowest failing test or command (delegate noisy suites to the `verifier` subagent). Capture the exact error, exit code, and `file:line`.
2. **Inspect surgically**: Use `code-lens` (`file_outline` -> `read_symbol`) or `Read(offset, limit)` on the failing symbol and its immediate caller/callee. Do NOT read entire unrelated modules.
3. **State the root cause before editing**: Write 2 sentences explaining:
   - *Why* the bug happens (exact mechanism/state)
   - *Why* the proposed fix addresses the root cause instead of masking a symptom
4. **Apply the minimal fix**: Edit only what is required. Fix all coupled errors in one pass before re-running.
5. **Verify & lock in**: Re-run the failing reproduction plus a regression test covering the fixed edge case. If 2 consecutive hypotheses fail, pause and re-check assumptions with fresh evidence rather than looping.
