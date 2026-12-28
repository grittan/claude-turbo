---
name: smart-debug
description: Diagnose bugs, stack traces, or 2+ failed runs via minimal reproduction and verified root cause before patching.
---
# Smart-Debug Protocol (Auto-Triggered on Bugs & Failure Loops)

Never guess-and-patch blindly. Follow this tight scientific loop:

1. **Reproduce minimally**: Run the single narrowest failing test or command (delegate noisy suites to the `verifier` subagent). Capture the exact error, exit code, and `file:line`.
2. **Inspect surgically**: Use `code-lens` (`find_and_read`, `query_log` for truncated logs, `file_outline` -> `read_symbol`) or `Read(offset, limit)` on the failing symbol and its immediate caller/callee. Do NOT read entire unrelated modules.
3. **State the root cause before editing**: Write 2 sentences explaining:
   - *Why* the bug happens (exact mechanism/state)
   - *Why* the proposed fix addresses the root cause instead of masking a symptom
4. **Apply the minimal fix**: Edit only what is required. Fix all coupled errors in one pass before re-running.
5. **Verify & lock in**: Re-run the failing reproduction plus a regression test covering the fixed edge case. If 2 consecutive hypotheses fail, pause and re-check assumptions with fresh evidence rather than looping.
