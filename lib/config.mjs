import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");

let pkgVersion = "1.9.0";
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
  if (pkg?.version) pkgVersion = String(pkg.version);
} catch {
  // fallback
}
export const TURBO_VERSION = pkgVersion;

const MAX_METRICS_LINES = 2000;
const KEEP_METRICS_LINES = 500;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback */ }
  }
}

// Atomic write (temp file + rename with brief Windows EPERM retry) prevents JSON
// truncation/corruption when parallel Claude Code hooks write state files simultaneously.
export function atomicWriteFileSync(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: options.mode });
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        if ((err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EBUSY") && attempt < 4) {
          sleepSync(6 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (!renamed) fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    fs.writeFileSync(filePath, content, { encoding: "utf8", mode: options.mode });
  }
}

function removeStaleLock(lockPath) {
  try {
    const st = fs.statSync(lockPath);
    if (Date.now() - st.mtimeMs > 10_000) {
      if (st.isDirectory()) fs.rmdirSync(lockPath);
      else fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    // lock vanished between checks
  }
  return false;
}

// Atomic cross-platform directory lock (`mkdirSync` avoids Windows NTFS/Defender
// delete-pending EPERM races that happen when rapidly creating/unlinking lock files).
function withTotalsLock(fn) {
  const lockPath = path.join(getStateDir(), "totals.lock");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 8000;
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
        if (removeStaleLock(lockPath)) continue;
        sleepSync(5 + Math.floor(Math.random() * 14));
        continue;
      }
      break;
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.rmdirSync(lockPath);
          break;
        } catch (err) {
          if (err?.code === "ENOENT") break;
          sleepSync(5 * (attempt + 1));
        }
      }
    }
  }
}

function deepMerge(base, override) {
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return base;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (UNSAFE_KEYS.has(k)) continue;
    if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      base[k] &&
      typeof base[k] === "object" &&
      !Array.isArray(base[k])
    ) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function getStateDir() {
  return process.env.CLAUDE_TURBO_STATE_DIR || path.join(os.homedir(), ".claude-turbo");
}

let cachedDefaultCfg = null;
let cachedUserCfg = { path: null, exists: false, mtimeMs: -1, size: -1, merged: null };

export function loadConfig() {
  if (!cachedDefaultCfg) {
    const defaultPath = path.join(PLUGIN_ROOT, "config.default.json");
    try {
      cachedDefaultCfg = JSON.parse(fs.readFileSync(defaultPath, "utf8"));
    } catch {
      cachedDefaultCfg = {};
    }
  }

  const userConfigPath =
    process.env.CLAUDE_TURBO_CONFIG || path.join(getStateDir(), "config.json");

  let exists = false;
  let mtimeMs = -1;
  let size = -1;
  try {
    const st = fs.statSync(userConfigPath);
    exists = st.isFile();
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    exists = false;
  }

  if (
    cachedUserCfg.merged &&
    cachedUserCfg.path === userConfigPath &&
    cachedUserCfg.exists === exists &&
    cachedUserCfg.mtimeMs === mtimeMs &&
    cachedUserCfg.size === size
  ) {
    return cachedUserCfg.merged;
  }

  let cfg = cachedDefaultCfg;
  if (exists) {
    try {
      const userCfg = JSON.parse(fs.readFileSync(userConfigPath, "utf8"));
      cfg = deepMerge(cachedDefaultCfg, userCfg);
    } catch {
      // Ignore malformed user config and fall back to defaults.
    }
  }

  cachedUserCfg = { path: userConfigPath, exists, mtimeMs, size, merged: cfg };
  return cfg;
}

export function estimateTokens(textOrChars) {
  const chars = typeof textOrChars === "number" ? textOrChars : String(textOrChars || "").length;
  return Math.max(0, Math.round(chars / 4));
}

export function getMetricsPath() {
  return path.join(getStateDir(), "metrics.jsonl");
}

export function getTotalsPath() {
  return path.join(getStateDir(), "totals.json");
}

// Fast O(1) lifetime totals read (<0.5ms) — used by statusLine & dashboard.
export function readTotals() {
  const fp = getTotalsPath();
  if (fs.existsSync(fp)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (parsed && typeof parsed.totalSavedTokens === "number") {
        return {
          totalSavedTokens: parsed.totalSavedTokens || 0,
          eventCount: parsed.eventCount || 0,
          byKind: parsed.byKind || {},
          updatedAt: parsed.updatedAt || null,
        };
      }
    } catch {
      // rebuild from metrics.jsonl below
    }
  }

  // Bootstrap from existing metrics.jsonl if totals.json doesn't exist yet
  const events = readMetrics();
  const rebuilt = { totalSavedTokens: 0, eventCount: 0, byKind: {}, updatedAt: new Date().toISOString() };
  for (const ev of events) {
    const saved = Number(ev.savedTokens || 0);
    if (saved > 0) {
      rebuilt.totalSavedTokens += saved;
      rebuilt.eventCount += 1;
      const k = ev.kind || "other";
      if (!rebuilt.byKind[k]) rebuilt.byKind[k] = { count: 0, savedTokens: 0 };
      rebuilt.byKind[k].count += 1;
      rebuilt.byKind[k].savedTokens += saved;
    }
  }
  return rebuilt;
}

function writeTotals(totals) {
  try {
    atomicWriteFileSync(getTotalsPath(), JSON.stringify(totals));
  } catch {
    // ignore
  }
}

export function resetAllMetrics() {
  for (const fp of [getMetricsPath(), getTotalsPath()]) {
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // ignore
    }
  }
}

export function rotateMetricsIfNeeded() {
  const mp = getMetricsPath();
  if (!fs.existsSync(mp)) return false;
  try {
    const raw = fs.readFileSync(mp, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    if (lines.length <= MAX_METRICS_LINES) return false;
    const kept = lines.slice(-KEEP_METRICS_LINES);
    atomicWriteFileSync(mp, kept.join("\n") + "\n");
    return true;
  } catch {
    return false;
  }
}

export function pruneStaleSessions(maxAgeDays = 7) {
  const dir = path.join(getStateDir(), "sessions");
  if (!fs.existsSync(dir)) return 0;
  const cutoff = Date.now() - maxAgeDays * 24 * 3600_000;
  let removed = 0;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const full = path.join(dir, ent.name);
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoff) {
          fs.unlinkSync(full);
          removed++;
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return removed;
}

export function recordMetric(event) {
  try {
    const cfg = loadConfig();
    if (cfg.metrics && cfg.metrics.enabled === false) return;
    const stateDir = getStateDir();
    fs.mkdirSync(stateDir, { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      ...event,
    };
    const saved = Number(event.savedTokens || 0);

    withTotalsLock(() => {
      // Read/bootstrap totals BEFORE appending this entry so first-write races never double-count
      const totals = saved > 0 ? readTotals() : null;
      fs.appendFileSync(getMetricsPath(), JSON.stringify(entry) + "\n", "utf8");

      if (totals) {
        totals.totalSavedTokens += saved;
        totals.eventCount += 1;
        const k = event.kind || "other";
        if (!totals.byKind[k]) totals.byKind[k] = { count: 0, savedTokens: 0 };
        totals.byKind[k].count += 1;
        totals.byKind[k].savedTokens += saved;
        totals.updatedAt = entry.ts;
        writeTotals(totals);
        if (totals.eventCount % 250 === 0) {
          rotateMetricsIfNeeded();
        }
      }
    });
  } catch {
    // Metrics must never disrupt Claude Code hooks or tools.
  }
}

export function readMetrics() {
  const file = getMetricsPath();
  if (!fs.existsSync(file)) return [];
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    const entries = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line));
      } catch {
        // skip corrupted line
      }
    }
    return entries;
  } catch {
    return [];
  }
}
