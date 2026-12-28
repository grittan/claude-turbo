#!/usr/bin/env node
// PreCompact hook: prints PLAIN TEXT directly to stdout (per Claude Code PreCompact schema—
// hookSpecificOutput.additionalContext is invalid on PreCompact).
// Injects live git ground-truth + high-IQ retention instructions so post-compact Claude
// keeps decisions, rejected dead-ends, modified files, and next actions crisp.

import { execSync } from "node:child_process";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function safeExec(cmd, cwd) {
  try {
    return execSync(cmd, { cwd, encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

async function main() {
  try {
    const raw = await readStdin();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const cwd = payload.cwd || process.cwd();

    const branch = safeExec("git rev-parse --abbrev-ref HEAD", cwd);
    const status = safeExec("git status --short", cwd);
    const diffStat = safeExec("git diff --stat", cwd);

    const out = [
      "[claude-turbo compaction directive]",
      "Preserve with high precision:",
      "1. Active goal, constraints, and remaining acceptance criteria.",
      "2. Decisions made AND approaches already tried/rejected (do not repeat failed fixes).",
      "3. Exact file paths, symbol names, and line ranges modified or still needing edits.",
      "4. Latest test/build pass-fail state and the immediate next concrete step.",
      "Drop aggressively: raw command logs, superseded file reads, exploratory dead-ends, and conversational filler.",
    ];

    if (branch) out.push(`\nLive Git Ground Truth (branch: ${branch}):`);
    if (status) {
      const statusLines = status.split(/\r?\n/).slice(0, 20);
      out.push("Modified/untracked:\n" + statusLines.join("\n"));
    }
    if (diffStat) {
      const statLines = diffStat.split(/\r?\n/).slice(0, 15);
      out.push("Diff stat:\n" + statLines.join("\n"));
    }

    process.stdout.write(out.join("\n") + "\n");
  } catch {
    // Fail open cleanly.
  }
}

main();
