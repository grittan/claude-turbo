#!/usr/bin/env node
// SessionStart hook: injects a compact, cache-friendly ~100-token project snapshot
// and detects fresh vs stale .claude-turbo-handoff.md files.

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { TURBO_VERSION, loadConfig, pruneStaleSessions } from "../lib/config.mjs";
import { ensureDashboardRunning } from "../lib/ensure-dashboard.mjs";
import { formatProjectMemoryLine, readProjectMemory } from "../lib/project-memory.mjs";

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

function detectStack(cwd, maxScripts) {
  const stack = [];
  let scriptsLine = "";

  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      stack.push(pkg.type === "module" ? "Node (ESM)" : "Node");
      if (fs.existsSync(path.join(cwd, "tsconfig.json"))) stack.push("TypeScript");
      if (pkg.scripts && typeof pkg.scripts === "object") {
        const keys = Object.keys(pkg.scripts).slice(0, maxScripts);
        if (keys.length > 0) scriptsLine = `Scripts: ${keys.join(", ")}`;
      }
    } catch {
      stack.push("Node");
    }
  }
  if (fs.existsSync(path.join(cwd, "pyproject.toml")) || fs.existsSync(path.join(cwd, "requirements.txt"))) {
    stack.push("Python");
  }
  if (fs.existsSync(path.join(cwd, "Cargo.toml"))) stack.push("Rust");
  if (fs.existsSync(path.join(cwd, "go.mod"))) stack.push("Go");
  if (fs.existsSync(path.join(cwd, "pom.xml")) || fs.existsSync(path.join(cwd, "build.gradle"))) {
    stack.push("Java");
  }
  return { stack, scriptsLine };
}

async function main() {
  try {
    const raw = await readStdin();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const cfg = loadConfig();
    if (cfg.sessionOrient?.enabled === false) return;

    const cwd = payload.cwd || process.cwd();
    pruneStaleSessions(7);

    // Ensure local dashboard server is running in background every time Claude opens
    const uiPort = Number(cfg.ui?.port || process.env.PORT || 4319);
    if (cfg.ui?.autoStartServer !== false && process.env.CLAUDE_TURBO_NO_AUTOSTART !== "1") {
      await ensureDashboardRunning({ port: uiPort, waitMs: 1200 }).catch(() => {});
    }

    const lines = [`[claude-turbo v${TURBO_VERSION} | ${path.basename(cwd)}]`];

    // Single fast git call for both branch and dirty file count (2x faster SessionStart)
    const gitPorcelain = safeExec("git status -b --porcelain=v1", cwd);
    if (gitPorcelain) {
      const gLines = gitPorcelain.split(/\r?\n/).filter(Boolean);
      const branchMatch = (gLines[0] || "").match(/^##\s+([^\s.]+)/);
      const branch = branchMatch ? branchMatch[1] : "HEAD";
      const dirtyCount = Math.max(0, gLines.length - 1);
      lines.push(`Git: branch=${branch} | dirty_files=${dirtyCount}`);
    }

    const { stack, scriptsLine } = detectStack(cwd, cfg.sessionOrient?.maxScriptsShown ?? 8);
    if (stack.length > 0) lines.push(`Stack: ${stack.join(", ")}`);
    if (scriptsLine) lines.push(scriptsLine);

    const memLine = formatProjectMemoryLine(readProjectMemory(cwd));
    if (memLine) lines.push(memLine);

    const handoffPath = path.join(cwd, ".claude-turbo-handoff.md");
    if (fs.existsSync(handoffPath)) {
      try {
        const ageHours = (Date.now() - fs.statSync(handoffPath).mtimeMs) / 3600_000;
        if (ageHours > 48) {
          lines.push(
            `Stale handoff detected: .claude-turbo-handoff.md is ${Math.round(ageHours)}h old — ignore if starting fresh or offer to delete/archive it.`
          );
        } else {
          lines.push(
            "Handoff detected: .claude-turbo-handoff.md exists — read it first if continuing prior work, and archive/remove it once all items are completed."
          );
        }
      } catch {
        lines.push("Handoff detected: .claude-turbo-handoff.md exists — read it first if continuing prior work.");
      }
    }

    lines.push(
      "Tools: code-lens (find_and_read, read_batch, repo_map, file_outline, impact_map, git_brief, query_log) before full Read; delegate broad searches to `scout` (Haiku)."
    );
    if (cfg.localLlm?.enabled) {
      lines.push(
        `Local LLM worker ON (${cfg.localLlm.model} @ ${cfg.localLlm.endpoint}): use code-lens local_offload for bulky file/log summaries & boilerplate drafts (0 Claude tokens).`
      );
    }
    if (cfg.ui?.autoOpenInClaudeBrowser !== false) {
      lines.push(
        `Cockpit live: http://127.0.0.1:${uiPort} — if Claude's built-in Browser or Preview pane (preview_start "claude-turbo") is available and not open yet, open it inside Claude once automatically (never an external browser).`
      );
    }

    process.stdout.write(lines.join("\n") + "\n");
  } catch {
    // Fail silently on SessionStart errors.
  }
}

main();
