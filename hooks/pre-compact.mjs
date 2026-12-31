#!/usr/bin/env node
// PreCompact hook: prints PLAIN TEXT directly to stdout (per Claude Code PreCompact schema—
// hookSpecificOutput.additionalContext is invalid on PreCompact).
// Injects live git ground-truth + high-IQ retention instructions so post-compact Claude
// keeps decisions, rejected dead-ends, modified files, and next actions crisp.

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getStateDir } from "../lib/config.mjs";

function clearReadHistoryOnCompaction(sessionId) {
  try {
    const dir = path.join(getStateDir(), "sessions");
    if (!fs.existsSync(dir)) return;
    if (sessionId) {
      const safeId = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
      const target = path.join(dir, `${safeId}-reads.json`);
      if (fs.existsSync(target)) fs.unlinkSync(target);
      return;
    }
    // If session_id wasn't provided, clear all *-reads.json so post-compact Claude is never blocked from re-reading
    for (const ent of fs.readdirSync(dir)) {
      if (ent.endsWith("-reads.json")) {
        try { fs.unlinkSync(path.join(dir, ent)); } catch {}
      }
    }
  } catch {
    // never disrupt compaction
  }
}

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

    // Clear per-session Read history on compaction so post-compact Claude can re-read files cleanly
    clearReadHistoryOnCompaction(payload.session_id);

    const porcelain = safeExec("git status -b --porcelain=v1", cwd);
    const diffStat = safeExec("git diff --stat", cwd);
    let branch = "";
    let statusLines = [];
    if (porcelain) {
      const pLines = porcelain.split(/\r?\n/).filter(Boolean);
      const bm = (pLines[0] || "").match(/^##\s+([^\s.]+)/);
      branch = bm ? bm[1] : "";
      statusLines = pLines.slice(1, 21);
    }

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
    if (statusLines.length > 0) {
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
