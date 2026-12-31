// Scans Claude Code local session transcripts (~/.claude/projects/**/*.jsonl) with
// an in-memory mtime/size parse cache (10-50x faster polling), live statusLine telemetry,
// burn-rate forecasting, project token-hog breakdown, cache health diagnostics, and
// claude-turbo savings metrics.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TURBO_VERSION, atomicWriteFileSync, getStateDir, loadConfig, readMetrics, readTotals } from "./config.mjs";
import { OPERATING_MODES } from "./modes.mjs";

const MODEL_PRICING = [
  { match: /opus[-_ ]?(?:5|[6-9])/i, name: "Opus", input: 5.0, output: 25.0, cacheWrite: 6.25, cacheRead: 0.5, contextWindow: 1_000_000 },
  { match: /opus[-_ ]?4[._-][5-9]/i, name: "Opus", input: 5.0, output: 25.0, cacheWrite: 6.25, cacheRead: 0.5, contextWindow: 200_000 },
  { match: /opus/i, name: "Opus", input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5, contextWindow: 200_000 },
  { match: /sonnet[-_ ]?(?:5|[6-9])/i, name: "Sonnet", input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3, contextWindow: 1_000_000 },
  { match: /sonnet/i, name: "Sonnet", input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3, contextWindow: 200_000 },
  { match: /haiku[-_ ]?(?:5|[6-9])/i, name: "Haiku", input: 0.8, output: 4.0, cacheWrite: 1.0, cacheRead: 0.08, contextWindow: 1_000_000 },
  { match: /haiku/i, name: "Haiku", input: 0.8, output: 4.0, cacheWrite: 1.0, cacheRead: 0.08, contextWindow: 200_000 },
];

function toLocalDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function recordEffectiveTokens(r) {
  return (r.inputTokens || 0) + (r.outputTokens || 0) + (r.cacheWrite || 0) + Math.round((r.cacheRead || 0) * 0.1);
}

// Find Claude Desktop's local plan-usage-history.json (contains ONLY official fh/sd % samples, zero secrets)
export function findDesktopUsageHistoryPath() {
  const candidates = [];
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const claudeDataDir = path.join(localApp, "Claude-Data");
    if (fs.existsSync(claudeDataDir)) {
      try {
        for (const ent of fs.readdirSync(claudeDataDir, { withFileTypes: true })) {
          if (ent.isDirectory() && ent.name.toLowerCase().startsWith("claude")) {
            candidates.push(path.join(claudeDataDir, ent.name, "plan-usage-history.json"));
          }
        }
      } catch {
        // ignore
      }
    }
    const roaming = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    candidates.push(path.join(roaming, "Claude", "plan-usage-history.json"));
  } else if (process.platform === "darwin") {
    candidates.push(path.join(os.homedir(), "Library", "Application Support", "Claude", "plan-usage-history.json"));
  } else {
    candidates.push(path.join(os.homedir(), ".config", "Claude", "plan-usage-history.json"));
  }

  let best = null;
  let bestMtime = 0;
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const m = fs.statSync(p).mtimeMs;
      if (m > bestMtime) {
        bestMtime = m;
        best = p;
      }
    } catch {
      // ignore
    }
  }
  return best;
}

// Parse official 5-hour (fh) and 7-day (sd) usage percentages + exact window reset & pace
// from Claude Desktop's plan-usage-history.json.
export function readDesktopPlanUsage(nowMs = Date.now(), customPath = undefined) {
  const filePath = customPath !== undefined ? customPath : findDesktopUsageHistoryPath();
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const rawSamples = Array.isArray(parsed?.samples) ? parsed.samples : [];
    const samples = rawSamples
      .filter((s) => typeof s?.t === "number" && s?.u && typeof s.u.fh === "number")
      .sort((a, b) => a.t - b.t);
    if (samples.length === 0) return null;

    const latest = samples[samples.length - 1];
    const HOUR = 3600_000;
    const DAY = 24 * HOUR;
    // Discard entirely only if >7 days old; 5-hour (fh) requires <=6h freshness while 7-day (sd) stays valid up to 7 days
    if (nowMs - latest.t > 7 * DAY) return null;

    const fiveHourFresh = nowMs - latest.t <= 6 * HOUR;

    // Detect exact start of the current 5-hour window (where fh dropped / reset to 0)
    let windowStartMs = null;
    if (fiveHourFresh) {
      for (let i = samples.length - 1; i >= 0; i--) {
        const cur = samples[i];
        if (nowMs - cur.t > 6 * HOUR) break;
        const prev = i > 0 ? samples[i - 1] : null;
        if (cur.u.fh === 0 || (prev && prev.u.fh > cur.u.fh + 5)) {
          windowStartMs = cur.t;
          break;
        }
      }
    }

    // Detect exact start of the current 7-day weekly cycle (where sd dropped / reset to 0)
    let sevenDayWindowStartMs = null;
    for (let i = samples.length - 1; i >= 0; i--) {
      const cur = samples[i];
      if (nowMs - cur.t > 7 * DAY) break;
      if (typeof cur.u.sd !== "number") continue;
      const prev = i > 0 ? samples[i - 1] : null;
      if (cur.u.sd === 0 || (prev && typeof prev.u.sd === "number" && prev.u.sd > cur.u.sd + 5)) {
        sevenDayWindowStartMs = cur.t;
        break;
      }
    }

    // If the detected 5h window already expired (>5h ago), clear resetsAtMs
    let resetsAtMs = windowStartMs ? windowStartMs + 5 * HOUR : null;
    if (resetsAtMs && resetsAtMs <= nowMs) {
      resetsAtMs = null;
    }

    let sevenDayResetsAtMs = sevenDayWindowStartMs ? sevenDayWindowStartMs + 7 * DAY : null;
    if (sevenDayResetsAtMs && sevenDayResetsAtMs <= nowMs) {
      sevenDayResetsAtMs = null;
    }

    // If the 7-day weekly cycle has already rolled past its reset time and no newer sample arrived, don't return stale sd
    const sdValid =
      typeof latest.u.sd === "number" && (!sevenDayWindowStartMs || nowMs - sevenDayWindowStartMs < 7 * DAY);
    if (!fiveHourFresh && !sdValid) return null;

    // Compute official % per hour burn pace across samples in the current 5-hour window
    const winSamples = !fiveHourFresh
      ? []
      : windowStartMs
        ? samples.filter((s) => s.t >= windowStartMs)
        : samples.filter((s) => nowMs - s.t <= 5 * HOUR);
    let pctPerHour = null;
    if (winSamples.length >= 2) {
      const first = winSamples[0];
      const spanHrs = (latest.t - first.t) / HOUR;
      if (spanHrs >= 0.2 && latest.u.fh >= first.u.fh) {
        pctPerHour = Math.round(((latest.u.fh - first.u.fh) / spanHrs) * 10) / 10;
      }
    }

    return {
      updatedAtMs: latest.t,
      fiveHourUsedPct: fiveHourFresh ? Math.min(100, Math.max(0, Number(latest.u.fh))) : null,
      sevenDayUsedPct: sdValid ? Math.min(100, Math.max(0, Number(latest.u.sd))) : null,
      windowStartMs,
      resetsAtMs,
      sevenDayWindowStartMs,
      sevenDayResetsAtMs,
      pctPerHour,
      sampleCount: winSamples.length,
    };
  } catch {
    return null;
  }
}

// Reconstruct Anthropic's real 5-hour session blocks (floored to the UTC hour)
// so already-reset blocks are never mixed into the active 5-hour quota window.
export function findActiveFiveHourBlock(records, nowMs) {
  const HOUR = 3600_000;
  const BLOCK_MS = 5 * HOUR;
  const recent = (records || []).filter((r) => nowMs - r.tsMs <= 48 * HOUR && r.tsMs <= nowMs + 60_000);
  if (recent.length === 0) {
    return { active: false, startMs: null, endMs: null, records: [] };
  }

  let cur = null;
  for (const r of recent) {
    if (!cur || r.tsMs >= cur.endMs) {
      const startMs = Math.floor(r.tsMs / HOUR) * HOUR;
      cur = { startMs, endMs: startMs + BLOCK_MS, records: [] };
    }
    cur.records.push(r);
  }

  if (cur && nowMs < cur.endMs) {
    return { active: true, startMs: cur.startMs, endMs: cur.endMs, records: cur.records };
  }
  return { active: false, startMs: null, endMs: null, records: [] };
}

function readConfiguredContextWindow(claudeDir, modelId, fallbackSize) {
  try {
    const settingsPath = path.join(claudeDir || getClaudeConfigDir(), "settings.json");
    if (!fs.existsSync(settingsPath)) return fallbackSize;
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    const win = settings?.modelSettings?.[modelId]?.autoCompactWindow;
    if (typeof win === "number" && win >= 32_000) return win;
  } catch {
    // ignore settings parse errors
  }
  return fallbackSize;
}

export const PLAN_PRESETS = {
  pro: {
    id: "pro",
    label: "Claude Pro ($20/mo)",
    fiveHourTokens: 2_500_000,
    sevenDayTokens: 25_000_000,
    monthlyUsdBudget: 20,
    contextWindow: 200_000,
  },
  max5x: {
    id: "max5x",
    label: "Claude Max 5x ($100/mo)",
    fiveHourTokens: 12_500_000,
    sevenDayTokens: 125_000_000,
    monthlyUsdBudget: 100,
    contextWindow: 200_000,
  },
  max20x: {
    id: "max20x",
    label: "Claude Max 20x ($200/mo)",
    fiveHourTokens: 50_000_000,
    sevenDayTokens: 500_000_000,
    monthlyUsdBudget: 200,
    contextWindow: 200_000,
  },
  api: {
    id: "api",
    label: "API Pay-As-You-Go",
    fiveHourTokens: 10_000_000,
    sevenDayTokens: 100_000_000,
    monthlyUsdBudget: 50,
    contextWindow: 200_000,
  },
};

// In-memory JSONL parse cache keyed by file path -> { mtimeMs, size, entries }
const transcriptFileCache = new Map();

export function clearTranscriptCache() {
  transcriptFileCache.clear();
}

export function getModelInfo(modelId = "") {
  const id = String(modelId || "");
  for (const p of MODEL_PRICING) {
    if (p.match.test(id)) return p;
  }
  return { name: id ? id.slice(0, 20) : "Unknown", input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3, contextWindow: 200000 };
}

export function estimateCostUsd(usage, modelId = "") {
  const p = getModelInfo(modelId);
  const inp = (usage.input_tokens || 0) * p.input;
  const out = (usage.output_tokens || 0) * p.output;
  const cw = (usage.cache_creation_input_tokens || 0) * p.cacheWrite;
  const cr = (usage.cache_read_input_tokens || 0) * p.cacheRead;
  return (inp + out + cw + cr) / 1_000_000;
}

export function getClaudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

export function getLiveStatePath() {
  return path.join(getStateDir(), "live-state.json");
}

export function readLiveState() {
  const file = getLiveStatePath();
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function writeLiveState(payload) {
  try {
    const record = {
      updatedAt: new Date().toISOString(),
      ...payload,
    };
    atomicWriteFileSync(getLiveStatePath(), JSON.stringify(record, null, 2));
  } catch {
    // Never break statusLine execution
  }
}

function walkJsonlFiles(dir, out = [], depth = 0) {
  if (depth > 4 || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkJsonlFiles(full, out, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      try {
        const stat = fs.statSync(full);
        out.push({ path: full, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // skip unreadable file
      }
    }
  }
  return out;
}

function decodeProjectName(projectsRoot, filePath) {
  const rel = path.relative(projectsRoot, path.dirname(filePath));
  if (!rel || rel === ".") return "default";
  const parts = rel.split(/[\\/]/)[0].split(/-+/).filter(Boolean);
  return parts.length > 0 ? parts.slice(-2).join("/") : rel;
}

function parseTranscriptFileCached(f, projectsDir) {
  const cached = transcriptFileCache.get(f.path);
  if (cached && cached.mtimeMs === f.mtimeMs && cached.size === f.size) {
    return cached.entries;
  }

  let raw;
  try {
    raw = fs.readFileSync(f.path, "utf8");
  } catch {
    return [];
  }

  const project = decodeProjectName(projectsDir, f.path);
  const fallbackSessionId = path.basename(f.path, ".jsonl");
  const lines = raw.split(/\r?\n/);
  const perFile = new Map();

  for (const line of lines) {
    if (!line || !line.includes("usage")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const msg = obj.message || obj;
    const usage = msg?.usage || obj.usage;
    if (!usage || typeof usage !== "object") continue;

    const inputTokens = Number(usage.input_tokens || 0);
    const outputTokens = Number(usage.output_tokens || 0);
    const cacheWrite = Number(usage.cache_creation_input_tokens || 0);
    const cacheRead = Number(usage.cache_read_input_tokens || 0);
    const thinkingTokens = Number(usage.output_tokens_details?.thinking_tokens || usage.thinking_tokens || 0);
    const ephemeral5m = Number(usage.cache_creation?.ephemeral_5m_input_tokens || 0);
    const ephemeral1h = Number(usage.cache_creation?.ephemeral_1h_input_tokens || 0);
    const cacheTtlMs = ephemeral1h > 0 ? 3_600_000 : cacheWrite > 0 || cacheRead > 0 ? 300_000 : 0;
    const total = inputTokens + outputTokens + cacheWrite + cacheRead;
    if (total <= 0) continue;

    const model = msg?.model || obj.model || "unknown";
    const sessionId = obj.sessionId || obj.session_id || fallbackSessionId;
    const tsStr = obj.timestamp || new Date(f.mtimeMs).toISOString();
    const tsMs = Date.parse(tsStr) || f.mtimeMs;
    const dedupeKey = obj.requestId || msg?.id || `${sessionId}:${tsMs}:${total}`;

    const isSidechain = Boolean(obj.isSidechain || f.path.includes(`${path.sep}subagents${path.sep}`) || f.path.includes("/subagents/"));
    const entry = {
      key: dedupeKey,
      sessionId,
      project,
      model,
      isSidechain,
      tsMs,
      ts: new Date(tsMs).toISOString(),
      inputTokens,
      outputTokens,
      thinkingTokens,
      cacheWrite,
      cacheRead,
      ephemeral5m,
      ephemeral1h,
      cacheTtlMs,
      totalTokens: total,
      contextTokens: inputTokens + cacheWrite + cacheRead,
      costUsd:
        typeof obj.costUSD === "number"
          ? obj.costUSD
          : estimateCostUsd(
              {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                cache_creation_input_tokens: cacheWrite,
                cache_read_input_tokens: cacheRead,
              },
              model
            ),
    };

    const prev = perFile.get(dedupeKey);
    if (!prev || entry.outputTokens >= prev.outputTokens) {
      perFile.set(dedupeKey, entry);
    }
  }

  const entries = Array.from(perFile.values());
  if (transcriptFileCache.size > 400) {
    const firstKey = transcriptFileCache.keys().next().value;
    if (firstKey) transcriptFileCache.delete(firstKey);
  }
  transcriptFileCache.set(f.path, { mtimeMs: f.mtimeMs, size: f.size, entries });
  return entries;
}

export function scanClaudeTranscripts(options = {}) {
  const claudeDir = options.claudeDir || getClaudeConfigDir();
  const projectsDir = path.join(claudeDir, "projects");
  const maxFiles = options.maxFiles || 250;
  const now = options.nowMs || Date.now();

  const files = walkJsonlFiles(projectsDir);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected = files.slice(0, maxFiles);

  const seenKeys = new Map();
  const sessionsMap = new Map();

  for (const f of selected) {
    const fileEntries = parseTranscriptFileCached(f, projectsDir);
    for (const entry of fileEntries) {
      const prev = seenKeys.get(entry.key);
      if (!prev || entry.outputTokens >= prev.outputTokens) {
        seenKeys.set(entry.key, entry);
      }
    }
  }

  const records = [];
  for (const rec of seenKeys.values()) {
    records.push(rec);
    let sess = sessionsMap.get(rec.sessionId);
    if (!sess) {
      sess = {
        sessionId: rec.sessionId,
        project: rec.project,
        model: rec.model,
        startedAt: rec.tsMs,
        lastActivityAt: rec.tsMs,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheWrite: 0,
        cacheRead: 0,
        totalTokens: 0,
        lastContextTokens: 0,
        maxContextTokens: 0,
        lastMainActivityAt: 0,
        lastCacheTtlMs: 300_000,
        costUsd: 0,
      };
      sessionsMap.set(rec.sessionId, sess);
    }
    sess.turns += 1;
    sess.inputTokens += rec.inputTokens;
    sess.outputTokens += rec.outputTokens;
    sess.thinkingTokens += rec.thinkingTokens || 0;
    sess.cacheWrite += rec.cacheWrite;
    sess.cacheRead += rec.cacheRead;
    sess.totalTokens += rec.totalTokens;
    sess.costUsd += rec.costUsd;
    if (rec.tsMs >= sess.lastActivityAt) {
      sess.lastActivityAt = rec.tsMs;
    }
    // Only main-thread turns define the session's active context window (subagents have separate contexts)
    if (!rec.isSidechain) {
      if (rec.contextTokens > sess.maxContextTokens) sess.maxContextTokens = rec.contextTokens;
      if (rec.tsMs >= sess.lastMainActivityAt) {
        sess.lastMainActivityAt = rec.tsMs;
        sess.lastContextTokens = rec.contextTokens;
        sess.model = rec.model;
        if (rec.cacheTtlMs > 0) sess.lastCacheTtlMs = rec.cacheTtlMs;
      }
    } else if (sess.lastMainActivityAt === 0 && rec.tsMs >= sess.lastActivityAt) {
      sess.lastContextTokens = rec.contextTokens;
      if (rec.contextTokens > sess.maxContextTokens) sess.maxContextTokens = rec.contextTokens;
    }
    if (rec.tsMs < sess.startedAt) sess.startedAt = rec.tsMs;
  }

  records.sort((a, b) => a.tsMs - b.tsMs);
  const sessions = Array.from(sessionsMap.values()).sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  return {
    scannedFiles: selected.length,
    totalFilesFound: files.length,
    now,
    records,
    sessions,
  };
}

function sumRecords(records) {
  const acc = {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheWrite: 0,
    cacheRead: 0,
    totalTokens: 0,
    billedEquivalentTokens: 0,
    costUsd: 0,
  };
  for (const r of records) {
    acc.turns += 1;
    acc.inputTokens += r.inputTokens;
    acc.outputTokens += r.outputTokens;
    acc.thinkingTokens += r.thinkingTokens || 0;
    acc.cacheWrite += r.cacheWrite;
    acc.cacheRead += r.cacheRead;
    acc.totalTokens += r.totalTokens;
    acc.billedEquivalentTokens += r.inputTokens + r.outputTokens + r.cacheWrite + Math.round(r.cacheRead * 0.1);
    acc.costUsd += r.costUsd;
  }
  const cacheBase = acc.inputTokens + acc.cacheWrite + acc.cacheRead;
  acc.cacheHitRate = cacheBase > 0 ? Math.round((acc.cacheRead / cacheBase) * 1000) / 10 : 0;
  acc.thinkingSharePct = acc.outputTokens > 0 ? Math.round((acc.thinkingTokens / acc.outputTokens) * 1000) / 10 : 0;
  acc.costUsd = Math.round(acc.costUsd * 10000) / 10000;
  return acc;
}

// Compute live Prompt-Cache Warmth/TTL countdown (5m vs 1h ephemeral cache) AND
// 7d/30d cold-break rewrite cost (inspired by claude-code-usage-bar & claude-lean).
export function computePromptCacheTelemetry(records, nowMs, liveState = null) {
  const DAY = 24 * 3600_000;
  const mainRecs = (records || []).filter((r) => !r.isSidechain);

  // 1. Live Prompt-Cache TTL status from the most recent main-thread turn (or statusLine last_turn_ms)
  const lastRec = mainRecs.length > 0 ? mainRecs[mainRecs.length - 1] : null;
  const liveTurnTs = Number(liveState?.last_turn_ms || 0) || (liveState?.updatedAt ? Date.parse(liveState.updatedAt) : 0);
  let lastTurnMs = lastRec ? lastRec.tsMs : 0;
  let ttlMs = lastRec && lastRec.cacheTtlMs > 0 ? lastRec.cacheTtlMs : Number(liveState?.cache_ttl_ms || 300_000);
  let cachedContextTokens = lastRec ? lastRec.contextTokens : 0;
  let modelId = lastRec ? lastRec.model : liveState?.model?.id || "sonnet";

  // Sync from statusLine only when its actual last_turn_ms is newer than the latest JSONL turn
  if (liveTurnTs > lastTurnMs && nowMs - liveTurnTs < 3_600_000 && liveState?.context_window) {
    lastTurnMs = liveTurnTs;
    if (Number(liveState.cache_ttl_ms) > 0 && !lastRec?.cacheTtlMs) {
      ttlMs = Number(liveState.cache_ttl_ms);
    }
    const sz = Number(liveState.context_window.context_window_size || 200_000);
    const pct = Number(liveState.context_window.used_percentage || 0);
    cachedContextTokens = Math.round((pct / 100) * sz);
  }

  let status = "idle";
  let expiresAtMs = null;
  let remainingMs = 0;
  if (lastTurnMs > 0 && cachedContextTokens > 0) {
    expiresAtMs = lastTurnMs + ttlMs;
    remainingMs = Math.max(0, expiresAtMs - nowMs);
    const warnBand = ttlMs >= 3_600_000 ? 5 * 60_000 : 90_000;
    if (remainingMs > warnBand) status = "warm";
    else if (remainingMs > 0) status = "expiring";
    else if (nowMs - lastTurnMs < 24 * 3600_000) status = "cold";
    else status = "idle";
  }

  const mInfo = getModelInfo(modelId);
  // Extra cost of rewriting cache vs hitting warm cache (cacheWrite - cacheRead per M tokens)
  const rewriteDeltaPerM = Math.max(0, mInfo.cacheWrite - mInfo.cacheRead);
  const estimatedRewriteUsd = Math.round(((cachedContextTokens / 1_000_000) * rewriteDeltaPerM) * 10000) / 10000;

  // 2. Historical cache-expiring break penalty across sessions (7d & 30d)
  const bySession = new Map();
  for (const r of mainRecs) {
    if (nowMs - r.tsMs > 30 * DAY) continue;
    if (!bySession.has(r.sessionId)) bySession.set(r.sessionId, []);
    bySession.get(r.sessionId).push(r);
  }

  let breaks7dCount = 0;
  let breaks7dCostUsd = 0;
  let breaks30dCount = 0;
  let breaks30dCostUsd = 0;
  let breaks30dTokens = 0;

  for (const turns of bySession.values()) {
    turns.sort((a, b) => a.tsMs - b.tsMs);
    for (let i = 1; i < turns.length; i++) {
      const prev = turns[i - 1];
      const cur = turns[i];
      const prevTtl = prev.cacheTtlMs > 0 ? prev.cacheTtlMs : 300_000;
      const gapMs = cur.tsMs - prev.tsMs;
      // Pause exceeded TTL and forced a substantial cold cache rewrite (>5k tokens)
      if (gapMs > prevTtl && cur.cacheWrite >= 5_000) {
        const info = getModelInfo(cur.model);
        const penaltyUsd = (cur.cacheWrite / 1_000_000) * Math.max(0, info.cacheWrite - info.cacheRead);
        breaks30dCount++;
        breaks30dCostUsd += penaltyUsd;
        breaks30dTokens += cur.cacheWrite;
        if (nowMs - cur.tsMs <= 7 * DAY) {
          breaks7dCount++;
          breaks7dCostUsd += penaltyUsd;
        }
      }
    }
  }

  return {
    status, // "warm" | "expiring" | "cold" | "idle"
    ttlMs,
    ttlLabel: ttlMs >= 3_600_000 ? "1h" : "5m",
    lastTurnMs: lastTurnMs || null,
    expiresAtMs,
    remainingMs,
    cachedContextTokens,
    estimatedRewriteUsd,
    breaks7dCount,
    breaks7dCostUsd: Math.round(breaks7dCostUsd * 100) / 100,
    breaks30dCount,
    breaks30dCostUsd: Math.round(breaks30dCostUsd * 100) / 100,
    breaks30dTokens,
  };
}

export function computeBurnRateForecast(rec5h, fiveHourQuota, nowMs, activeBlock = null, desktopUsage = null) {
  const hasLivePct = fiveHourQuota.source === "claude-live" || fiveHourQuota.source === "claude-desktop-live";
  if ((!rec5h || rec5h.length === 0) && (!hasLivePct || fiveHourQuota.usedPercent <= 0)) {
    return {
      status: "idle",
      tokensPerHour: 0,
      rawTokensPerHour: 0,
      pctPerHour: 0,
      usdPerHour: 0,
      projectedMinutesLeft: null,
      message: "Idle — no active 5-hour session block",
    };
  }

  const HOUR = 3600_000;
  let tokensPerHour = 0;
  let rawTokensPerHour = 0;
  let usdPerHour = 0;

  if (rec5h && rec5h.length > 0) {
    const recent1h = rec5h.filter((r) => nowMs - r.tsMs <= HOUR);
    const useRecent1h = recent1h.length >= 3 && nowMs - recent1h[0].tsMs >= 15 * 60_000;
    const sample = useRecent1h ? recent1h : rec5h;
    const blockAnchor = activeBlock?.startMs ? Math.max(activeBlock.startMs, sample[0].tsMs) : sample[0].tsMs;
    const spanHours = useRecent1h
      ? Math.max(0.25, (nowMs - sample[0].tsMs) / HOUR)
      : Math.max(0.25, (nowMs - blockAnchor) / HOUR);

    const sampleEffTokens = sample.reduce((s, r) => s + recordEffectiveTokens(r), 0);
    const sampleRawTokens = sample.reduce((s, r) => s + r.totalTokens, 0);
    const sampleUsd = sample.reduce((s, r) => s + r.costUsd, 0);
    tokensPerHour = Math.round(sampleEffTokens / spanHours);
    rawTokensPerHour = Math.round(sampleRawTokens / spanHours);
    usdPerHour = Math.round((sampleUsd / spanHours) * 100) / 100;
  }

  const remaining = Math.max(0, Number(fiveHourQuota.remainingTokensEst || 0));
  if (fiveHourQuota.usedPercent >= 100 || (remaining <= 0 && !hasLivePct)) {
    return {
      status: "critical",
      tokensPerHour,
      rawTokensPerHour,
      pctPerHour: desktopUsage?.pctPerHour ?? null,
      usdPerHour,
      projectedMinutesLeft: 0,
      message: hasLivePct
        ? "5h quota reached — wait for window reset"
        : "Exceeds current plan estimate — adjust Plan preset or wait for reset",
    };
  }

  let pctPerHour = desktopUsage?.pctPerHour ?? null;
  let projectedMinutesLeft = null;

  if (hasLivePct) {
    if (pctPerHour === null && fiveHourQuota.usedPercent > 0) {
      const startAnchor = desktopUsage?.windowStartMs || activeBlock?.startMs || (fiveHourQuota.resetsAtMs ? fiveHourQuota.resetsAtMs - 5 * HOUR : null);
      if (startAnchor) {
        const elapsedHours = Math.max(0.25, (nowMs - startAnchor) / HOUR);
        pctPerHour = Math.round((fiveHourQuota.usedPercent / elapsedHours) * 10) / 10;
      }
    }
    if (pctPerHour && pctPerHour > 0) {
      projectedMinutesLeft = Math.round((fiveHourQuota.remainingPercent / pctPerHour) * 60);
    }
  } else if (tokensPerHour > 0) {
    pctPerHour = fiveHourQuota.limitTokens > 0 ? Math.round((tokensPerHour / fiveHourQuota.limitTokens) * 1000) / 10 : null;
    projectedMinutesLeft = Math.round((remaining / tokensPerHour) * 60);
  }

  if (projectedMinutesLeft === null && tokensPerHour <= 0) {
    return { status: "safe", tokensPerHour: 0, rawTokensPerHour: 0, pctPerHour: 0, usdPerHour: 0, projectedMinutesLeft: null, message: "Minimal burn rate" };
  }

  const minsUntilReset = fiveHourQuota.resetsAtMs ? Math.max(0, Math.round((fiveHourQuota.resetsAtMs - nowMs) / 60_000)) : 300;

  let status = "safe";
  let message;
  if (projectedMinutesLeft !== null && projectedMinutesLeft < 45 && projectedMinutesLeft < minsUntilReset) {
    status = "critical";
    message = `High pace — ~${projectedMinutesLeft}m left before 5h cap (delegate to Haiku or /handoff)`;
  } else if (projectedMinutesLeft !== null && projectedMinutesLeft < minsUntilReset) {
    status = "caution";
    const h = Math.floor(projectedMinutesLeft / 60);
    const m = projectedMinutesLeft % 60;
    message = `Watch pace — ~${h > 0 ? `${h}h ${m}m` : `${m}m`} until 5h cap`;
  } else {
    message = "On track — safe through window reset";
  }

  return {
    status,
    tokensPerHour,
    rawTokensPerHour,
    pctPerHour,
    usdPerHour,
    projectedMinutesLeft,
    message,
  };
}

export function buildEfficiencyInsights({ activeContext, windows, modelBreakdown, savings, burnRate, promptCache }) {
  const insights = [];

  if (promptCache?.status === "expiring") {
    const secs = Math.max(1, Math.round((promptCache.remainingMs || 0) / 1000));
    insights.push({
      level: "warn",
      title: `Prompt Cache Expiring (${secs}s left)`,
      detail: `Send your follow-up now to reuse ${(promptCache.cachedContextTokens / 1000).toFixed(0)}k cached tokens instead of paying ~$${promptCache.estimatedRewriteUsd.toFixed(2)} to re-write cache.`,
    });
  } else if (promptCache?.breaks30dCount >= 3 && promptCache.breaks30dCostUsd >= 0.5) {
    insights.push({
      level: "info",
      title: `${promptCache.breaks30dCount} Cache-Expiring Breaks (~$${promptCache.breaks30dCostUsd.toFixed(2)} in 30d)`,
      detail: `Pausing longer than the ${promptCache.ttlLabel} prompt-cache TTL forced ${(promptCache.breaks30dTokens / 1000).toFixed(0)}k tokens of cold re-writes. Batch follow-ups or /handoff before long breaks.`,
    });
  }

  if (activeContext.usedPercent >= 70) {
    insights.push({
      level: "warn",
      title: "High Context Window",
      detail: `Active context is at ${Math.round(activeContext.usedPercent)}%. Run /handoff (asks before /clear) to keep reasoning sharp and cut per-turn costs.`,
    });
  }

  if (burnRate.status === "critical" || burnRate.status === "caution") {
    insights.push({
      level: burnRate.status === "critical" ? "danger" : "warn",
      title: "5-Hour Burn Rate Alert",
      detail: burnRate.message,
    });
  }

  if (windows.sevenDay.turns >= 5) {
    const chr = windows.sevenDay.cacheHitRate;
    if (chr < 55) {
      insights.push({
        level: "warn",
        title: `Low Cache Hit Rate (${chr}%)`,
        detail: "Frequent mid-session prompt mutations or long idle gaps lower cache reuse. Use /clear between unrelated tasks to keep cache prefixes hot.",
      });
    } else if (chr >= 75) {
      insights.push({
        level: "good",
        title: `Healthy Prompt Cache (${chr}%)`,
        detail: "Strong cache reuse is saving up to 90% on repeated context tokens.",
      });
    }
  }

  const totalModelTurns = modelBreakdown.reduce((s, m) => s + m.turns, 0);
  const haikuTurns = modelBreakdown.find((m) => m.model === "Haiku")?.turns || 0;
  if (totalModelTurns >= 10) {
    const haikuPct = Math.round((haikuTurns / totalModelTurns) * 100);
    if (haikuPct >= 15) {
      insights.push({
        level: "good",
        title: `Smart Model Routing (${haikuPct}% Haiku)`,
        detail: "Offloading exploration and test verification to Haiku subagents is preserving your Sonnet/Opus quota.",
      });
    } else {
      insights.push({
        level: "info",
        title: "Use Haiku Subagents More",
        detail: `Only ${haikuPct}% of turns used Haiku. Delegating codebase searches to 'scout' and tests to 'verifier' stretches your quota dramatically.`,
      });
    }
  }

  if (savings.totalSavedTokens > 0) {
    insights.push({
      level: "good",
      title: `${Math.round(savings.totalSavedTokens / 1000 * 10) / 10}k Tokens Saved`,
      detail: `claude-turbo prevented ~${savings.totalSavedTokens.toLocaleString()} wasted tokens (~$${savings.estimatedUsdSaved.toFixed(2)} saved).`,
    });
  }

  return insights.slice(0, 4);
}

export function computeEfficiencyScore({ activeContext, windows, modelBreakdown, cfg }) {
  // 1. Prompt Cache Efficiency (0-40 pts)
  const chr = windows.thirtyDay.turns > 0 ? windows.thirtyDay.cacheHitRate : 80;
  const cachePts = Math.round(Math.min(40, (chr / 85) * 40));

  // 2. Cost-Aware Model Routing (0-25 pts) — rewards offloading exploration/verification to Haiku
  const totalTurns = modelBreakdown.reduce((s, m) => s + m.turns, 0);
  const haikuTurns = modelBreakdown.find((m) => m.model === "Haiku")?.turns || 0;
  const routingPts = totalTurns > 0 ? Math.round(Math.min(25, ((haikuTurns / totalTurns) / 0.2) * 25)) : 20;

  // 3. Active claude-turbo Shields (0-20 pts)
  const shields = [
    cfg.readGuard?.enabled !== false,
    cfg.duplicateReadGuard?.enabled !== false,
    cfg.grepGuard?.enabled !== false,
    cfg.bashCompression?.enabled !== false,
    cfg.secretGuard?.enabled !== false,
    cfg.autoWorkflows?.enabled !== false,
  ];
  const shieldPts = Math.round((shields.filter(Boolean).length / shields.length) * 20);

  // 4. Context Hygiene (0-15 pts)
  const used = Number(activeContext.usedPercent || 0);
  const contextPts = used < 55 ? 15 : used < 75 ? 11 : used < 88 ? 6 : 2;

  const score = Math.min(100, Math.max(0, cachePts + routingPts + shieldPts + contextPts));
  const grade =
    score >= 93 ? "A+" : score >= 85 ? "A" : score >= 78 ? "B+" : score >= 70 ? "B" : score >= 60 ? "C" : "D";

  return {
    score,
    grade,
    breakdown: {
      cache: cachePts,
      routing: routingPts,
      shields: shieldPts,
      context: contextPts,
    },
  };
}

export function buildPlainSummary({ activeContext, fiveHourQuota, burnRate, savings, hasRealData }) {
  if (!hasRealData) {
    return {
      tone: "info",
      text: "Ready to save tokens — open a new Claude Code session (or click Demo Preview) and your live remaining quota and savings will stream in automatically.",
    };
  }
  const savedK = savings.totalSavedTokens >= 1000 ? `${(savings.totalSavedTokens / 1000).toFixed(1)}k` : String(savings.totalSavedTokens);
  const savedNote = savings.totalSavedTokens > 0 ? `, and Claude Turbo has saved you ${savedK} tokens ($${savings.estimatedUsdSaved.toFixed(2)})` : "";

  if (activeContext.usedPercent >= 75) {
    return {
      tone: "danger",
      text: `Heads up — your active context is ${Math.round(activeContext.usedPercent)}% full. Run /handoff now to save a checkpoint (Claude will ask before /clear)${savedNote}.`,
    };
  }
  if (burnRate.status === "critical") {
    return {
      tone: "danger",
      text: `Pace alert — only ${Math.round(fiveHourQuota.remainingPercent)}% of your 5-hour quota is left (${burnRate.message}). Switch to Max Savings mode or delegate to Haiku${savedNote}.`,
    };
  }
  if (activeContext.usedPercent >= 55 || burnRate.status === "caution") {
    return {
      tone: "warn",
      text: `Doing well — ${Math.round(activeContext.remainingPercent)}% of context and ${Math.round(fiveHourQuota.remainingPercent)}% of your 5-hour quota remain; consider /handoff at your next milestone${savedNote}.`,
    };
  }
  return {
    tone: "good",
    text: `You're in great shape — ${Math.round(activeContext.remainingPercent)}% of your active context and ${Math.round(fiveHourQuota.remainingPercent)}% of your 5-hour quota are free${savedNote}.`,
  };
}

export function buildDashboardSnapshot(options = {}) {
  const now = options.nowMs || Date.now();
  const cfg = loadConfig();
  const budgetCfg = {
    plan: "pro",
    fiveHourTokens: PLAN_PRESETS.pro.fiveHourTokens,
    sevenDayTokens: PLAN_PRESETS.pro.sevenDayTokens,
    monthlyUsdBudget: PLAN_PRESETS.pro.monthlyUsdBudget,
    contextWindow: PLAN_PRESETS.pro.contextWindow,
    ...(cfg.budget || {}),
  };

  const scan = scanClaudeTranscripts({ claudeDir: options.claudeDir, nowMs: now });
  const live = readLiveState();
  // Read Claude Desktop's official live fh/sd quota history when not in an isolated test claudeDir
  const desktopUsage =
    options.desktopUsagePath !== undefined
      ? readDesktopPlanUsage(now, options.desktopUsagePath)
      : options.claudeDir
        ? null
        : readDesktopPlanUsage(now);
  const metrics = readMetrics();

  const HOUR = 3600_000;
  const DAY = 24 * HOUR;
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);

  const activeBlock = findActiveFiveHourBlock(scan.records, now);
  // If Claude Desktop reports the exact window start (e.g. 9:20 PM reset), align 5h records to it!
  const effectiveWindowStart = desktopUsage?.windowStartMs || activeBlock.startMs;
  const rec5h = desktopUsage?.windowStartMs
    ? scan.records.filter((r) => r.tsMs >= desktopUsage.windowStartMs && r.tsMs <= now + 60_000)
    : activeBlock.records;
  const recToday = scan.records.filter((r) => r.tsMs >= startOfToday.getTime());
  const rec7d = scan.records.filter((r) => now - r.tsMs <= 7 * DAY);
  const rec7dCycle = desktopUsage?.sevenDayWindowStartMs
    ? scan.records.filter((r) => r.tsMs >= desktopUsage.sevenDayWindowStartMs && r.tsMs <= now + 60_000)
    : rec7d;
  const rec30d = scan.records.filter((r) => now - r.tsMs <= 30 * DAY);

  const windows = {
    fiveHour: sumRecords(rec5h),
    today: sumRecords(recToday),
    sevenDay: sumRecords(rec7d),
    thirtyDay: sumRecords(rec30d),
    allTime: sumRecords(scan.records),
  };
  const win7dCycle = desktopUsage?.sevenDayWindowStartMs ? sumRecords(rec7dCycle) : windows.sevenDay;

  // Daily buckets (last 14 LOCAL calendar days so the rightmost bar always matches Today KPI!)
  const dailyMap = new Map();
  for (let d = 13; d >= 0; d--) {
    const dt = new Date(startOfToday.getTime() - d * DAY);
    const key = toLocalDateKey(dt.getTime());
    dailyMap.set(key, {
      date: key,
      inputTokens: 0,
      outputTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      costUsd: 0,
      turns: 0,
    });
  }
  for (const r of scan.records) {
    const key = toLocalDateKey(r.tsMs);
    const bucket = dailyMap.get(key);
    if (bucket) {
      bucket.inputTokens += r.inputTokens;
      bucket.outputTokens += r.outputTokens;
      bucket.cacheRead += r.cacheRead;
      bucket.cacheWrite += r.cacheWrite;
      bucket.totalTokens += r.totalTokens;
      bucket.costUsd += r.costUsd;
      bucket.turns += 1;
    }
  }
  const dailySeries = Array.from(dailyMap.values()).map((b) => ({
    ...b,
    costUsd: Math.round(b.costUsd * 1000) / 1000,
  }));

  // Model breakdown (30d)
  const byModelMap = new Map();
  for (const r of rec30d) {
    const family = getModelInfo(r.model).name;
    if (!byModelMap.has(family)) {
      byModelMap.set(family, { model: family, totalTokens: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheRead: 0, costUsd: 0, turns: 0 });
    }
    const m = byModelMap.get(family);
    m.totalTokens += r.totalTokens;
    m.inputTokens += r.inputTokens;
    m.outputTokens += r.outputTokens;
    m.thinkingTokens += r.thinkingTokens || 0;
    m.cacheRead += r.cacheRead;
    m.costUsd += r.costUsd;
    m.turns += 1;
  }
  const modelBreakdown = Array.from(byModelMap.values())
    .map((m) => ({ ...m, costUsd: Math.round(m.costUsd * 1000) / 1000 }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  // Project token-hog breakdown (30d)
  const byProjectMap = new Map();
  for (const r of rec30d) {
    if (!byProjectMap.has(r.project)) {
      byProjectMap.set(r.project, {
        project: r.project,
        totalTokens: 0,
        inputTokens: 0,
        cacheWrite: 0,
        cacheRead: 0,
        costUsd: 0,
        turns: 0,
        sessionIds: new Set(),
      });
    }
    const p = byProjectMap.get(r.project);
    p.totalTokens += r.totalTokens;
    p.inputTokens += r.inputTokens;
    p.cacheWrite += r.cacheWrite;
    p.cacheRead += r.cacheRead;
    p.costUsd += r.costUsd;
    p.turns += 1;
    p.sessionIds.add(r.sessionId);
  }
  const topProjects = Array.from(byProjectMap.values())
    .map((p) => {
      const base = p.inputTokens + p.cacheWrite + p.cacheRead;
      return {
        project: p.project,
        totalTokens: p.totalTokens,
        costUsd: Math.round(p.costUsd * 1000) / 1000,
        turns: p.turns,
        sessions: p.sessionIds.size,
        cacheHitRate: base > 0 ? Math.round((p.cacheRead / base) * 1000) / 10 : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 8);

  // Active Context Window
  const liveFresh = live && live.updatedAt && now - Date.parse(live.updatedAt) < 12 * HOUR;
  const latestSession = scan.sessions[0] || null;
  let activeContext;

  if (liveFresh && live.context_window) {
    const size = Number(live.context_window.context_window_size || budgetCfg.contextWindow || 200000);
    const usedPct = Math.min(100, Math.max(0, Number(live.context_window.used_percentage || 0)));
    const usedTokens = Math.round((usedPct / 100) * size);
    const remainingTokens = Math.max(0, size - usedTokens);
    activeContext = {
      source: "statusLine-live",
      model: live.model?.display_name || live.model?.id || "Claude",
      workspace: live.workspace?.project_dir || live.workspace?.current_dir || "",
      windowSize: size,
      usedTokens,
      remainingTokens,
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      sessionCostUsd: Number(live.cost?.total_cost_usd || 0),
      updatedAt: live.updatedAt,
    };
  } else if (latestSession) {
    const info = getModelInfo(latestSession.model);
    const userCustomCtx = cfg.budget?.contextWindow && cfg.budget.contextWindow !== 200_000 ? cfg.budget.contextWindow : null;
    const defaultModelCtx = info.contextWindow || 200_000;
    let size = readConfiguredContextWindow(options.claudeDir, latestSession.model, userCustomCtx || defaultModelCtx);
    const rawCtx = latestSession.lastContextTokens || 0;
    const observedMax = Math.max(rawCtx, latestSession.maxContextTokens || 0);
    if (observedMax > size && observedMax <= 1_000_000) size = 1_000_000;
    const usedTokens = Math.min(size, rawCtx);
    const usedPct = size > 0 ? Math.min(100, (usedTokens / size) * 100) : 0;
    activeContext = {
      source: "transcript-latest",
      model: info.name,
      workspace: latestSession.project,
      windowSize: size,
      usedTokens,
      remainingTokens: Math.max(0, size - usedTokens),
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      sessionCostUsd: Math.round(latestSession.costUsd * 10000) / 10000,
      updatedAt: new Date(latestSession.lastActivityAt).toISOString(),
    };
  } else {
    const size = budgetCfg.contextWindow || 200000;
    activeContext = {
      source: "none",
      model: "No active session yet",
      workspace: "",
      windowSize: size,
      usedTokens: 0,
      remainingTokens: size,
      usedPercent: 0,
      remainingPercent: 100,
      sessionCostUsd: 0,
      updatedAt: null,
    };
  }

  // Remaining Plan Quota — Priority order:
  // 1) Live Claude Code statusLine rate_limits (claude-live)
  // 2) Live Claude Desktop plan-usage-history.json official fh/sd % (claude-desktop-live)
  // 3) Local 5-hour session block + cache-weighted effective tokens (estimated-budget)
  const est5hResetsAt = desktopUsage?.resetsAtMs || activeBlock.endMs;
  const oldest7d = rec7d.length > 0 ? rec7d[0].tsMs : null;
  const est7dRollOffMs = oldest7d ? oldest7d + 7 * DAY : null;

  let fiveHourQuota;
  if (liveFresh && live.rate_limits?.five_hour) {
    const usedPct = Math.min(100, Math.max(0, Number(live.rate_limits.five_hour.used_percentage || 0)));
    const resetsRaw = live.rate_limits.five_hour.resets_at;
    const resetsAtMs = resetsRaw ? (resetsRaw < 1e12 ? resetsRaw * 1000 : resetsRaw) : est5hResetsAt;
    const impliedLimit =
      usedPct >= 10 && windows.fiveHour.billedEquivalentTokens > 0
        ? Math.max(budgetCfg.fiveHourTokens, Math.round(windows.fiveHour.billedEquivalentTokens / (usedPct / 100)))
        : budgetCfg.fiveHourTokens;
    fiveHourQuota = {
      source: "claude-live",
      unit: "billed-equiv",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: windows.fiveHour.billedEquivalentTokens,
      rawTokens: windows.fiveHour.totalTokens,
      limitTokens: impliedLimit,
      remainingTokensEst: Math.max(0, Math.round(((100 - usedPct) / 100) * impliedLimit)),
      blockStartMs: effectiveWindowStart,
      resetsAtMs,
    };
  } else if (desktopUsage && typeof desktopUsage.fiveHourUsedPct === "number") {
    const usedPct = desktopUsage.fiveHourUsedPct;
    const impliedLimit =
      usedPct >= 8 && windows.fiveHour.billedEquivalentTokens > 0
        ? Math.round(windows.fiveHour.billedEquivalentTokens / (usedPct / 100))
        : budgetCfg.fiveHourTokens;
    fiveHourQuota = {
      source: "claude-desktop-live",
      unit: "billed-equiv",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: windows.fiveHour.billedEquivalentTokens,
      rawTokens: windows.fiveHour.totalTokens,
      limitTokens: impliedLimit,
      remainingTokensEst: Math.max(0, Math.round(((100 - usedPct) / 100) * impliedLimit)),
      blockStartMs: effectiveWindowStart,
      resetsAtMs: est5hResetsAt,
    };
  } else {
    const limit = Math.max(1, Number(budgetCfg.fiveHourTokens || 2_500_000));
    const used = windows.fiveHour.billedEquivalentTokens;
    const usedPct = Math.min(100, (used / limit) * 100);
    fiveHourQuota = {
      source: "estimated-budget",
      unit: "billed-equiv",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: used,
      rawTokens: windows.fiveHour.totalTokens,
      limitTokens: limit,
      remainingTokensEst: Math.max(0, limit - used),
      blockStartMs: effectiveWindowStart,
      resetsAtMs: est5hResetsAt,
    };
  }

  let sevenDayQuota;
  if (liveFresh && live.rate_limits?.seven_day) {
    const usedPct = Math.min(100, Math.max(0, Number(live.rate_limits.seven_day.used_percentage || 0)));
    const resetsRaw = live.rate_limits.seven_day.resets_at;
    const resetsAtMs = resetsRaw ? (resetsRaw < 1e12 ? resetsRaw * 1000 : resetsRaw) : est7dRollOffMs;
    const impliedLimit =
      usedPct >= 10 && windows.sevenDay.billedEquivalentTokens > 0
        ? Math.max(budgetCfg.sevenDayTokens, Math.round(windows.sevenDay.billedEquivalentTokens / (usedPct / 100)))
        : budgetCfg.sevenDayTokens;
    sevenDayQuota = {
      source: "claude-live",
      unit: "billed-equiv",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: windows.sevenDay.billedEquivalentTokens,
      rawTokens: windows.sevenDay.totalTokens,
      limitTokens: impliedLimit,
      remainingTokensEst: Math.max(0, Math.round(((100 - usedPct) / 100) * impliedLimit)),
      resetsAtMs,
    };
  } else if (desktopUsage && typeof desktopUsage.sevenDayUsedPct === "number") {
    const usedPct = desktopUsage.sevenDayUsedPct;
    const cycleUsed = win7dCycle.billedEquivalentTokens;
    const impliedLimit =
      usedPct >= 8 && cycleUsed > 0
        ? Math.round(cycleUsed / (usedPct / 100))
        : budgetCfg.sevenDayTokens;
    sevenDayQuota = {
      source: "claude-desktop-live",
      unit: "billed-equiv",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: cycleUsed,
      rawTokens: win7dCycle.totalTokens,
      limitTokens: impliedLimit,
      remainingTokensEst: Math.max(0, Math.round(((100 - usedPct) / 100) * impliedLimit)),
      resetsAtMs: desktopUsage.sevenDayResetsAtMs || est7dRollOffMs,
    };
  } else {
    const limit = Math.max(1, Number(budgetCfg.sevenDayTokens || 25_000_000));
    const used = win7dCycle.billedEquivalentTokens;
    const usedPct = Math.min(100, (used / limit) * 100);
    sevenDayQuota = {
      source: "estimated-budget",
      unit: "billed-equiv",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: used,
      rawTokens: win7dCycle.totalTokens,
      limitTokens: limit,
      remainingTokensEst: Math.max(0, limit - used),
      resetsAtMs: desktopUsage?.sevenDayResetsAtMs || est7dRollOffMs,
    };
  }

  // Only suggest plan calibration if user has NOT explicitly chosen a plan in ~/.claude-turbo/config.json
  // (avoids nagging Pro users who get huge value from high 95%+ prompt-cache hit rates!)
  let suggestedPlan = null;
  const userExplicitPlan = Boolean(cfg.budget?.plan);
  if (!userExplicitPlan) {
    const implied5h = fiveHourQuota.limitTokens || 0;
    if (implied5h >= 30_000_000) suggestedPlan = "max20x";
    else if (implied5h >= 10_000_000) suggestedPlan = "max5x";
  }

  const isSubscription = budgetCfg.plan !== "api";
  const monthlyBudget = Math.max(0.01, Number(budgetCfg.monthlyUsdBudget || 20));
  const monthlyUsedUsd = windows.thirtyDay.costUsd;
  const monthlyRemainingUsd = Math.max(0, Math.round((monthlyBudget - monthlyUsedUsd) * 100) / 100);
  const monthlyUsedPct = Math.min(100, Math.round((monthlyUsedUsd / monthlyBudget) * 1000) / 10);
  const valueMultiplier = Math.round((monthlyUsedUsd / monthlyBudget) * 10) / 10;

  const burnRate = computeBurnRateForecast(rec5h, fiveHourQuota, now, { ...activeBlock, startMs: effectiveWindowStart }, desktopUsage);

  // Human-readable "Est. Turns Left" & Savings ROI metrics (consistent effective-token units)
  const refWin = windows.fiveHour.turns >= 3 ? windows.fiveHour : windows.sevenDay.turns > 0 ? windows.sevenDay : windows.allTime;
  const avgEffTokensPerTurn = refWin.turns > 0 ? Math.max(1500, Math.round(refWin.billedEquivalentTokens / refWin.turns)) : 18_000;
  const avgFreshPerTurn =
    refWin.turns > 0
      ? Math.max(1500, Math.round((refWin.inputTokens + refWin.outputTokens + refWin.cacheWrite) / refWin.turns))
      : 6_000;

  activeContext.estTurnsLeft = Math.max(0, Math.floor(activeContext.remainingTokens / avgFreshPerTurn));
  fiveHourQuota.estTurnsLeft = Math.max(0, Math.floor(fiveHourQuota.remainingTokensEst / avgEffTokensPerTurn));

  // Model-weighted fresh-input rate for accurate $ saved estimation
  let weightedRatePerM = 3.0;
  if (rec30d.length > 0) {
    let rateSum = 0;
    for (const r of rec30d) rateSum += getModelInfo(r.model).input;
    weightedRatePerM = rateSum / rec30d.length;
  }

  // claude-turbo savings telemetry (uses O(1) lifetime totals.json so rotation never loses history)
  const totals = readTotals();
  const totalSaved = totals.totalSavedTokens || 0;
  const allFresh = windows.allTime.inputTokens + windows.allTime.outputTokens + windows.allTime.cacheWrite;
  const reductionPercent =
    totalSaved > 0 && allFresh + totalSaved > 0 ? Math.round((totalSaved / (allFresh + totalSaved)) * 1000) / 10 : 0;
  const savings = {
    totalSavedTokens: totalSaved,
    estimatedAvoidedTokens: totals.estimatedAvoidedTokens || 0,
    hasLegacyEstimates: Boolean(totals.hasLegacyEstimates),
    estimatedUsdSaved: Math.round((totalSaved / 1_000_000) * weightedRatePerM * 1000) / 1000,
    extraTurnsUnlocked: Math.max(0, Math.floor(totalSaved / avgFreshPerTurn)),
    reductionPercent,
    byKind: totals.byKind || {},
    avoidedByKind: totals.avoidedByKind || {},
    recentEvents: metrics.slice(-25).reverse(),
  };

  const hasRealData = scan.records.length > 0 || Boolean(liveFresh) || Boolean(desktopUsage) || metrics.length > 0 || savings.totalSavedTokens > 0;
  const promptCache = computePromptCacheTelemetry(scan.records, now, liveFresh ? live : null);
  const insights = buildEfficiencyInsights({ activeContext, windows, modelBreakdown, savings, burnRate, promptCache });
  const efficiencyScore = computeEfficiencyScore({ activeContext, windows, modelBreakdown, cfg });
  const plainSummary = buildPlainSummary({ activeContext, fiveHourQuota, burnRate, savings, hasRealData });

  return {
    version: TURBO_VERSION,
    generatedAt: new Date(now).toISOString(),
    hasRealData,
    scannedFiles: scan.scannedFiles,
    config: cfg,
    mode: cfg.mode || "balanced",
    modes: OPERATING_MODES,
    budget: budgetCfg,
    suggestedPlan,
    presets: PLAN_PRESETS,
    plainSummary,
    activeContext,
    promptCache,
    quotas: {
      fiveHour: fiveHourQuota,
      sevenDay: sevenDayQuota,
      monthlyBudget: {
        isSubscription,
        limitUsd: monthlyBudget,
        usedUsd: Math.round(monthlyUsedUsd * 100) / 100,
        remainingUsd: monthlyRemainingUsd,
        usedPercent: monthlyUsedPct,
        remainingPercent: Math.round((100 - monthlyUsedPct) * 10) / 10,
        valueMultiplier,
      },
    },
    burnRate,
    efficiencyScore,
    insights,
    windows,
    dailySeries,
    modelBreakdown,
    topProjects,
    recentSessions: scan.sessions.slice(0, 20).map((s) => ({
      ...s,
      modelFamily: getModelInfo(s.model).name,
      avgTokensPerTurn: s.turns > 0 ? Math.round(s.totalTokens / s.turns) : 0,
      costUsd: Math.round(s.costUsd * 10000) / 10000,
      cacheHitRate:
        s.inputTokens + s.cacheWrite + s.cacheRead > 0
          ? Math.round((s.cacheRead / (s.inputTokens + s.cacheWrite + s.cacheRead)) * 1000) / 10
          : 0,
    })),
    savings,
  };
}
