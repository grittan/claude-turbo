// Shared context-scoped state store keyed strictly by (session_id + agent_id).
// Isolates main-chat state from every subagent so a subagent is never told a file
// was "already read" because the main chat read it, and PreCompact clears ONLY the
// compacted context's state.
// Concurrency: atomic per-context directory lock (`mkdirSync`, same pattern as withTotalsLock)
// with short timeout & stale-lock recovery so parallel hooks never lose state.
// Security: stores SHA-256 hashes and compact metadata only — never raw command output text.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, getStateDir } from "./config.mjs";

const MAX_SHELL_OUTPUT_ENTRIES = 200;
const MAX_PENDING_RERUN_ENTRIES = 60;
const MAX_READ_ENTRIES = 250;
const DEFAULT_LOCK_TIMEOUT_MS = 1800;
const DEFAULT_STALE_LOCK_MS = 5000;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback */ }
  }
}

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function sanitizeId(raw, fallback) {
  const s = String(raw || "").trim();
  if (!s) return fallback;
  return s.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || fallback;
}

export function makeContextKey(sessionId, agentId = null) {
  const sess = sanitizeId(sessionId, "default");
  const agent = agentId ? sanitizeId(agentId, "") : "";
  return agent ? `${sess}__agent_${agent}` : `${sess}__main`;
}

export function getContextStateFile(sessionId, agentId = null) {
  const dir = path.join(getStateDir(), "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${makeContextKey(sessionId, agentId)}.ctx.json`);
}

export function getContextLockPath(sessionId, agentId = null) {
  const dir = path.join(getStateDir(), "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${makeContextKey(sessionId, agentId)}.ctx.lock`);
}

function removeStaleContextLock(lockPath, staleMs = DEFAULT_STALE_LOCK_MS) {
  try {
    const st = fs.statSync(lockPath);
    if (Date.now() - st.mtimeMs > staleMs) {
      if (st.isDirectory()) fs.rmdirSync(lockPath);
      else fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    // lock vanished between checks
  }
  return false;
}

// Acquire an atomic per-context directory lock (`mkdirSync` avoids Windows NTFS/Defender
// delete-pending EPERM races). Hold ONLY around fast state work — never around file/transcript reads!
// Returns `{ locked: true, value }` on success, or `{ locked: false, value: null }` on timeout
// so callers can fail open cleanly (e.g. return tool output UNTRIMMED).
export function withContextLock(sessionId, agentId, fn, options = {}) {
  const envTimeout = Number(process.env.CLAUDE_TURBO_CTX_LOCK_TIMEOUT_MS);
  const timeoutMs =
    options.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_LOCK_TIMEOUT_MS);
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;

  const lockPath = getContextLockPath(sessionId, agentId);
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockPath);
      acquired = true;
      break;
    } catch (err) {
      const code = err?.code;
      if (code === "ENOENT") {
        try { fs.mkdirSync(path.dirname(lockPath), { recursive: true }); } catch {}
        continue;
      }
      if (code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY") {
        if (removeStaleContextLock(lockPath, staleMs)) continue;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        sleepSync(Math.min(remaining, 2 + Math.floor(Math.random() * 7)));
        continue;
      }
      break;
    }
  }

  if (!acquired) {
    return { locked: false, value: null };
  }

  try {
    const value = fn();
    return { locked: true, value };
  } finally {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.rmdirSync(lockPath);
        break;
      } catch (err) {
        if (err?.code === "ENOENT") break;
        sleepSync(4 * (attempt + 1));
      }
    }
  }
}

export function createEmptyContextState() {
  return {
    version: 2,
    reads: {},
    shellOutputs: {},
    pendingRerun: {},
    totalToolTokens: 0,
    warnedThresholds: [],
    warnedContextPcts: [],
    warnedContextLevels: [],
    lastKnownContextTokens: 0,
    lastCompactBoundaryTs: null,
    consecutiveFailures: 0,
    debugNudgedAtFailureCount: 0,
    editedFiles: [],
    auditNudgedAtFileCount: 0,
    largeOutputWarned: false,
    imageCount: 0,
    lastImageNudgeAt: 0,
    compactionCount: 0,
    updatedAt: null,
  };
}

export function loadContextState(sessionId, agentId = null) {
  const file = getContextStateFile(sessionId, agentId);
  const base = createEmptyContextState();
  if (!fs.existsSync(file)) return base;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return base;
    return {
      ...base,
      ...parsed,
      reads: parsed.reads && typeof parsed.reads === "object" ? parsed.reads : {},
      shellOutputs: parsed.shellOutputs && typeof parsed.shellOutputs === "object" ? parsed.shellOutputs : {},
      pendingRerun: parsed.pendingRerun && typeof parsed.pendingRerun === "object" ? parsed.pendingRerun : {},
      warnedThresholds: Array.isArray(parsed.warnedThresholds) ? parsed.warnedThresholds : [],
      warnedContextPcts: Array.isArray(parsed.warnedContextPcts) ? parsed.warnedContextPcts : [],
      warnedContextLevels: Array.isArray(parsed.warnedContextLevels) ? parsed.warnedContextLevels : [],
      editedFiles: Array.isArray(parsed.editedFiles) ? parsed.editedFiles : [],
    };
  } catch {
    return base;
  }
}

function pruneMapByTimestamp(mapObj, maxEntries) {
  const keys = Object.keys(mapObj);
  if (keys.length <= maxEntries) return mapObj;
  keys.sort((a, b) => (mapObj[b]?.ts || 0) - (mapObj[a]?.ts || 0));
  const kept = {};
  for (const k of keys.slice(0, maxEntries)) kept[k] = mapObj[k];
  return kept;
}

export function saveContextState(sessionId, agentId, state) {
  try {
    const file = getContextStateFile(sessionId, agentId);
    state.reads = pruneMapByTimestamp(state.reads || {}, MAX_READ_ENTRIES);
    state.shellOutputs = pruneMapByTimestamp(state.shellOutputs || {}, MAX_SHELL_OUTPUT_ENTRIES);
    state.pendingRerun = pruneMapByTimestamp(state.pendingRerun || {}, MAX_PENDING_RERUN_ENTRIES);
    state.updatedAt = new Date().toISOString();
    atomicWriteFileSync(file, JSON.stringify(state));
  } catch {
    // State persistence must never disrupt Claude Code hooks.
  }
}

// Atomic load -> mutate -> save under the per-context lock.
// If the lock cannot be taken within timeout, returns `{ locked: false, value: null }` without modifying disk.
export function updateContextState(sessionId, agentId, mutator, options = {}) {
  return withContextLock(
    sessionId,
    agentId,
    () => {
      const state = loadContextState(sessionId, agentId);
      const value = mutator(state);
      saveContextState(sessionId, agentId, state);
      return value;
    },
    options
  );
}

// Reset all in-context memory on compaction while keeping cross-compaction edit count if desired.
export function resetStateForCompaction(state) {
  state.reads = {};
  state.shellOutputs = {};
  state.pendingRerun = {};
  state.totalToolTokens = 0;
  state.warnedThresholds = [];
  state.warnedContextPcts = [];
  state.warnedContextLevels = [];
  state.lastKnownContextTokens = 0;
  state.largeOutputWarned = false;
  state.imageCount = 0;
  state.lastImageNudgeAt = 0;
  state.compactionCount = (state.compactionCount || 0) + 1;
  return state;
}

// Clears ONLY the compacted context's state under the per-context lock
// (never touching sibling subagents or main chat when a subagent compacts).
export function clearContextOnCompaction(sessionId, agentId = null) {
  try {
    const dir = path.join(getStateDir(), "sessions");
    if (!fs.existsSync(dir)) return;

    if (sessionId) {
      updateContextState(sessionId, agentId, (cur) => {
        resetStateForCompaction(cur);
      });
      // Also clean any legacy v1.9 `<session>-reads.json` for main context
      if (!agentId) {
        const safeId = sanitizeId(sessionId, "default");
        const legacy = path.join(dir, `${safeId}-reads.json`);
        if (fs.existsSync(legacy)) {
          try { fs.unlinkSync(legacy); } catch {}
        }
      }
      return;
    }

    // Fallback only if Claude Code sent no session_id at all: reset main contexts so Claude is never stuck
    for (const ent of fs.readdirSync(dir)) {
      if (ent.endsWith("-reads.json")) {
        try { fs.unlinkSync(path.join(dir, ent)); } catch {}
      } else if (ent.endsWith("__main.ctx.json")) {
        const inferredSession = ent.slice(0, -"__main.ctx.json".length);
        updateContextState(inferredSession, null, (cur) => {
          resetStateForCompaction(cur);
        });
      }
    }
  } catch {
    // never disrupt compaction
  }
}
