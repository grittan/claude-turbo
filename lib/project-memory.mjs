// Self-learning per-project memory: remembers verified working test/lint/build commands
// for each workspace so SessionStart injects them (~15 tokens) and Claude stops wasting
// turns guessing which test runner or build command a repo uses.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, getStateDir } from "./config.mjs";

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
  // Unwrap cmd-wrap if wrapped
  const unwrapped = s.includes("cmd-wrap.mjs") && s.includes(" -- ")
    ? s.slice(s.indexOf(" -- ") + 4).trim()
    : s;

  if (/^(?:(?:npx|npm|pnpm|yarn|bun)\s+(?:run\s+)?test|(?:npx\s+)?(?:vitest|jest|mocha|pytest|py\.test)|node\s+--test|(?:cargo|go|dotnet)\s+test)\b/i.test(unwrapped)) {
    return { slot: "testCmd", cmd: unwrapped };
  }
  if (/^(?:(?:npx\s+)?(?:tsc|eslint|biome|ruff|mypy|pyright|flake8)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:lint|typecheck|check)|cargo\s+(?:check|clippy)|go\s+vet)\b/i.test(unwrapped)) {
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

export function formatProjectMemoryLine(memory) {
  if (!memory || !memory.commands) return "";
  const parts = [];
  if (memory.commands.testCmd) parts.push(`test="${memory.commands.testCmd}"`);
  if (memory.commands.lintCmd) parts.push(`lint="${memory.commands.lintCmd}"`);
  if (memory.commands.buildCmd) parts.push(`build="${memory.commands.buildCmd}"`);
  return parts.length > 0 ? `Verified cmds: ${parts.join(" | ")}` : "";
}
