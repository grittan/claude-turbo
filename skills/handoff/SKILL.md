---
name: handoff
description: Automatically invoke when context usage approaches 60%, at a major milestone, or before switching tasks. Writes a compact .claude-turbo-handoff.md checkpoint and ALWAYS asks the user for permission before /clear.
---
# Zero-Loss Session Handoff (Always Ask Before /clear)

Generate a compact, factual checkpoint file so the user can choose when to run `/clear` without losing progress.

## Steps
1. Check current git status (`git status --short` and `git diff --stat`) so the handoff matches disk ground truth.
2. Write `.claude-turbo-handoff.md` in the project root (strictly <= 60 lines) with these exact sections:
   - **Objective**: 1-2 sentences.
   - **Completed**: Concrete changes already on disk (`file:symbol`).
   - **Key Decisions & Dead-Ends**: Choices made and approaches already tried & rejected (prevents rework).
   - **Remaining Steps**: Ordered, concrete checklist with exact target files.
   - **Verification State**: Last test/build command run and its result.
3. **Mandatory confirmation rule**:
   - NEVER assume `/clear` has been approved and NEVER trigger a context reset without explicit user permission.
   - Confirm that `.claude-turbo-handoff.md` was saved, briefly list what is preserved, and explicitly ask:
     > "Checkpoint saved to `.claude-turbo-handoff.md`. Would you like to run `/clear` now to start a fresh session? If so, after `/clear` just send: `Read .claude-turbo-handoff.md and continue from the first unchecked item.`"
