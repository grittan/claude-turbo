---
name: plan-first
description: Automatically invoke BEFORE editing when a task spans more than 2 files, adds a non-trivial feature, or involves a refactor/architecture change. Produces a crisp, verified, minimal-diff implementation plan before writing code.
allowed-tools:
  - Read
  - Grep
  - Glob
  - mcp__code-lens__repo_map
  - mcp__code-lens__file_outline
  - mcp__code-lens__read_symbol
  - mcp__code-lens__smart_search
  - mcp__code-lens__impact_map
---
# Plan-First Protocol (Auto-Triggered for Multi-File / Non-Trivial Changes)

Stop before editing any files and execute this lean planning loop:

1. **Map scope cheaply**: Delegate broad codebase discovery to the `scout` subagent (Haiku) or use `code-lens` (`repo_map` -> `file_outline` -> `read_symbol`). Do not dump full unrelated files into context.
2. **Surface hidden coupling**: Run `mcp__code-lens__impact_map` (or `smart_search`) on target files/symbols to see every caller, importer, and related test file before modifying signatures.
3. **Output a concise plan** (keep under 25 lines):
   - **Goal & Acceptance Criteria**: 1-3 bullets.
   - **Files & Symbols to Change**: `path/to/file` -> exact symbols + what changes.
   - **Risks / Edge Cases**: Concrete pitfalls to guard against.
   - **Verification Command(s)**: Narrowest test/typecheck/lint commands to prove correctness.
4. **Clarify only real ambiguities**: If requirements have a genuine branching decision, ask 1 concise question before coding. Otherwise proceed straight into implementation once the plan is stated.
