// Self-learning cross-session per-project memory (v1.6.0):
// Remembers verified working test/lint/build commands, frequently edited key files,
// and user/project architectural notes so SessionStart injects a compact ~35-token brief
// and Claude stops wasting turns rediscovering repo hotspots and conventions.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, getStateDir } from "./config.mjs";
import { checkSensitiveFilePath } from "./secret-guard.mjs";

function repoKey(cwd) {
  const norm = path.resolve(cwd || process.cwd()).toLowerCase();
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

function getMemoryPath(cwd) {
  const dir = path.join(getStateDir(), "memory");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${repoKey(cwd)}.json`);
}

export function readProjectMemory(cwd) {
  try {
    const fp = getMemoryPath(cwd);
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {
    return null;
  }
}

function classifyVerifiedCommand(cmd) {
  const s = String(cmd || "").trim();
  if (!s || s.length > 140) return null;
  const unwrapped =
    s.includes("cmd-wrap.mjs") && s.includes(" -- ") ? s.slice(s.indexOf(" -- ") + 4).trim() : s;

  if (
    /^(?:(?:npx|npm|pnpm|yarn|bun)\s+(?:run\s+)?test|(?:npx\s+)?(?:vitest|jest|mocha|pytest|py\.test)|node\s+--test|(?:cargo|go|dotnet)\s+test)\b/i.test(
      unwrapped
    )
  ) {
    return { slot: "testCmd", cmd: unwrapped };
  }
  if (
    /^(?:(?:npx\s+)?(?:tsc|eslint|biome|ruff|mypy|pyright|flake8)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:lint|typecheck|check)|cargo\s+(?:check|clippy)|go\s+vet)\b/i.test(
      unwrapped
    )
  ) {
    return { slot: "lintCmd", cmd: unwrapped };
  }
  if (/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|(?:cargo|go)\s+build)\b/i.test(unwrapped)) {
    return { slot: "buildCmd", cmd: unwrapped };
  }
  return null;
}

export function recordVerifiedCommand(cwd, command) {
  try {
    if (!cwd || !command) return false;
    const cls = classifyVerifiedCommand(command);
    if (!cls) return false;

    const fp = getMemoryPath(cwd);
    const existing = readProjectMemory(cwd) || {
      project: path.basename(path.resolve(cwd)),
      commands: {},
      fileCounts: {},
      notes: [],
    };
    existing.commands = existing.commands || {};
    if (existing.commands[cls.slot] === cls.cmd) return false;

    existing.commands[cls.slot] = cls.cmd;
    existing.updatedAt = new Date().toISOString();
    atomicWriteFileSync(fp, JSON.stringify(existing, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
}

export function recordEditedFile(cwd, filePath) {
  try {
    if (!cwd || !filePath) return false;
    if (checkSensitiveFilePath(filePath).sensitive) return false;
    const root = path.resolve(cwd);
    const full = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(root, filePath);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
    if (rel === ".claude-turbo-handoff.md" || /(?:^|\/)(?:node_modules|\.git|dist|build)\//.test(rel)) return false;

    const fp = getMemoryPath(cwd);
    const existing = readProjectMemory(cwd) || {
      project: path.basename(root),
      commands: {},
      fileCounts: {},
      notes: [],
    };
    existing.fileCounts = existing.fileCounts || {};
    existing.fileCounts[rel] = (existing.fileCounts[rel] || 0) + 1;

    // Keep only top 20 tracked files to stay tiny
    const ranked = Object.entries(existing.fileCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20);
    existing.fileCounts = Object.fromEntries(ranked);
    existing.keyFiles = ranked.slice(0, 5).map(([f]) => f);
    existing.updatedAt = new Date().toISOString();
    atomicWriteFileSync(fp, JSON.stringify(existing, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
}

export function addProjectNote(cwd, noteText) {
  const clean = String(noteText || "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!clean) return { ok: false, error: "Note cannot be empty." };
  const root = path.resolve(cwd || process.cwd());
  const fp = getMemoryPath(root);
  const existing = readProjectMemory(root) || {
    project: path.basename(root),
    commands: {},
    fileCounts: {},
    keyFiles: [],
    notes: [],
  };
  existing.notes = Array.isArray(existing.notes) ? existing.notes : [];
  if (!existing.notes.includes(clean)) {
    existing.notes.push(clean);
    if (existing.notes.length > 6) existing.notes = existing.notes.slice(-6);
  }
  existing.updatedAt = new Date().toISOString();
  atomicWriteFileSync(fp, JSON.stringify(existing, null, 2) + "\n");
  return { ok: true, memory: existing };
}

export function formatProjectMemoryLine(memory) {
  if (!memory) return "";
  const lines = [];
  if (memory.commands) {
    const parts = [];
    if (memory.commands.testCmd) parts.push(`test="${memory.commands.testCmd}"`);
    if (memory.commands.lintCmd) parts.push(`lint="${memory.commands.lintCmd}"`);
    if (memory.commands.buildCmd) parts.push(`build="${memory.commands.buildCmd}"`);
    if (parts.length > 0) lines.push(`Verified cmds: ${parts.join(" | ")}`);
  }
  if (Array.isArray(memory.keyFiles) && memory.keyFiles.length > 0) {
    lines.push(`Hot files: ${memory.keyFiles.slice(0, 4).join(", ")}`);
  }
  if (Array.isArray(memory.notes) && memory.notes.length > 0) {
    lines.push(`Project memory: ${memory.notes.slice(-3).join(" ; ")}`);
  }
  return lines.join("\n");
}
