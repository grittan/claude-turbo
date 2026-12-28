#!/usr/bin/env node
// SessionStart hook: injects a compact, cache-friendly ~100-token project snapshot
// and detects fresh vs stale .claude-turbo-handoff.md files.

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, pruneStaleSessions } from "../lib/config.mjs";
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
    const lines = [`[claude-turbo v1.2 orientation | dir: ${path.basename(cwd)}]`];

    const branch = safeExec("git rev-parse --abbrev-ref HEAD", cwd);
    if (branch) {
      const status = safeExec("git status --porcelain", cwd);
      const dirtyCount = status ? status.split(/\r?\n/).filter(Boolean).length : 0;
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
      "Efficiency: Use code-lens (repo_map/file_outline/read_batch/smart_search/impact_map/git_brief) before full Read; delegate broad searches to `scout` (Haiku)."
    );

    process.stdout.write(lines.join("\n") + "\n");
  } catch {
    // Fail silently on SessionStart errors.
  }
}

main();
