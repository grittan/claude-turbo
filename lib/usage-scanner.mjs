// Scans Claude Code local session transcripts (~/.claude/projects/**/*.jsonl) with
// an in-memory mtime/size parse cache (10-50x faster polling), live statusLine telemetry,
// burn-rate forecasting, project token-hog breakdown, cache health diagnostics, and
// claude-turbo savings metrics.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getStateDir, loadConfig, readMetrics, readTotals } from "./config.mjs";
import { OPERATING_MODES } from "./modes.mjs";

const MODEL_PRICING = [
  { match: /opus[-_ ]?(?:4[._-][5-9]|[5-9])/i, name: "Opus", input: 5.0, output: 25.0, cacheWrite: 6.25, cacheRead: 0.5, contextWindow: 200000 },
  { match: /opus/i, name: "Opus", input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5, contextWindow: 200000 },
  { match: /sonnet/i, name: "Sonnet", input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3, contextWindow: 200000 },
  { match: /haiku/i, name: "Haiku", input: 0.8, output: 4.0, cacheWrite: 1.0, cacheRead: 0.08, contextWindow: 200000 },
];

function recordEffectiveTokens(r) {
  return (r.inputTokens || 0) + (r.outputTokens || 0) + (r.cacheWrite || 0) + Math.round((r.cacheRead || 0) * 0.1);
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
    const dir = getStateDir();
    fs.mkdirSync(dir, { recursive: true });
    const record = {
      updatedAt: new Date().toISOString(),
      ...payload,
    };
    fs.writeFileSync(getLiveStatePath(), JSON.stringify(record, null, 2), "utf8");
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
    const total = inputTokens + outputTokens + cacheWrite + cacheRead;
    if (total <= 0) continue;

    const model = msg?.model || obj.model || "unknown";
    const sessionId = obj.sessionId || obj.session_id || fallbackSessionId;
    const tsStr = obj.timestamp || new Date(f.mtimeMs).toISOString();
    const tsMs = Date.parse(tsStr) || f.mtimeMs;
    const dedupeKey = obj.requestId || msg?.id || `${sessionId}:${tsMs}:${total}`;

    const entry = {
      key: dedupeKey,
      sessionId,
      project,
      model,
      tsMs,
      ts: new Date(tsMs).toISOString(),
      inputTokens,
      outputTokens,
      cacheWrite,
      cacheRead,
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
        cacheWrite: 0,
        cacheRead: 0,
        totalTokens: 0,
        lastContextTokens: 0,
        costUsd: 0,
      };
      sessionsMap.set(rec.sessionId, sess);
    }
    sess.turns += 1;
    sess.inputTokens += rec.inputTokens;
    sess.outputTokens += rec.outputTokens;
    sess.cacheWrite += rec.cacheWrite;
    sess.cacheRead += rec.cacheRead;
    sess.totalTokens += rec.totalTokens;
    sess.costUsd += rec.costUsd;
    if (rec.tsMs >= sess.lastActivityAt) {
      sess.lastActivityAt = rec.tsMs;
      sess.lastContextTokens = rec.contextTokens;
      sess.model = rec.model;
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
    acc.cacheWrite += r.cacheWrite;
    acc.cacheRead += r.cacheRead;
    acc.totalTokens += r.totalTokens;
    acc.billedEquivalentTokens += r.inputTokens + r.outputTokens + r.cacheWrite + Math.round(r.cacheRead * 0.1);
    acc.costUsd += r.costUsd;
  }
  const cacheBase = acc.inputTokens + acc.cacheWrite + acc.cacheRead;
  acc.cacheHitRate = cacheBase > 0 ? Math.round((acc.cacheRead / cacheBase) * 1000) / 10 : 0;
  acc.costUsd = Math.round(acc.costUsd * 10000) / 10000;
  return acc;
}

export function computeBurnRateForecast(rec5h, fiveHourQuota, nowMs, activeBlock = null) {
  if (!rec5h || rec5h.length === 0) {
    return {
      status: "idle",
      tokensPerHour: 0,
      rawTokensPerHour: 0,
      usdPerHour: 0,
      projectedMinutesLeft: null,
      message: "Idle — no active 5-hour session block",
    };
  }

  const HOUR = 3600_000;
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
  const tokensPerHour = Math.round(sampleEffTokens / spanHours);
  const rawTokensPerHour = Math.round(sampleRawTokens / spanHours);
  const usdPerHour = Math.round((sampleUsd / spanHours) * 100) / 100;

  const remaining = Math.max(0, Number(fiveHourQuota.remainingTokensEst || 0));
  if (fiveHourQuota.usedPercent >= 100 || remaining <= 0) {
    return {
      status: "critical",
      tokensPerHour,
      rawTokensPerHour,
      usdPerHour,
      projectedMinutesLeft: 0,
      message: "5h estimate reached — wait for reset, switch to Haiku, or adjust Plan/Limits",
    };
  }
  if (tokensPerHour <= 0) {
    return { status: "safe", tokensPerHour: 0, rawTokensPerHour: 0, usdPerHour: 0, projectedMinutesLeft: null, message: "Minimal burn rate" };
  }

  let projectedMinutesLeft;
  if (fiveHourQuota.source === "claude-live" && activeBlock?.startMs && fiveHourQuota.usedPercent > 0) {
    const elapsedHours = Math.max(0.25, (nowMs - activeBlock.startMs) / HOUR);
    const pctPerHour = fiveHourQuota.usedPercent / elapsedHours;
    projectedMinutesLeft = pctPerHour > 0 ? Math.round((fiveHourQuota.remainingPercent / pctPerHour) * 60) : null;
  } else {
    projectedMinutesLeft = Math.round((remaining / tokensPerHour) * 60);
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
    usdPerHour,
    projectedMinutesLeft,
    message,
  };
}

export function buildEfficiencyInsights({ activeContext, windows, modelBreakdown, savings, burnRate }) {
  const insights = [];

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
  const metrics = readMetrics();

  const HOUR = 3600_000;
  const DAY = 24 * HOUR;
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);

  const activeBlock = findActiveFiveHourBlock(scan.records, now);
  const rec5h = activeBlock.records;
  const recToday = scan.records.filter((r) => r.tsMs >= startOfToday.getTime());
  const rec7d = scan.records.filter((r) => now - r.tsMs <= 7 * DAY);
  const rec30d = scan.records.filter((r) => now - r.tsMs <= 30 * DAY);

  const windows = {
    fiveHour: sumRecords(rec5h),
    today: sumRecords(recToday),
    sevenDay: sumRecords(rec7d),
    thirtyDay: sumRecords(rec30d),
    allTime: sumRecords(scan.records),
  };

  // Daily buckets (last 14 days)
  const dailyMap = new Map();
  for (let d = 13; d >= 0; d--) {
    const dt = new Date(now - d * DAY);
    const key = dt.toISOString().slice(0, 10);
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
    const key = new Date(r.tsMs).toISOString().slice(0, 10);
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
      byModelMap.set(family, { model: family, totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, costUsd: 0, turns: 0 });
    }
    const m = byModelMap.get(family);
    m.totalTokens += r.totalTokens;
    m.inputTokens += r.inputTokens;
    m.outputTokens += r.outputTokens;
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
    let size = readConfiguredContextWindow(options.claudeDir, latestSession.model, budgetCfg.contextWindow || info.contextWindow || 200000);
    const rawCtx = latestSession.lastContextTokens || 0;
    if (rawCtx > size && rawCtx <= 1_000_000) size = 1_000_000;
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

  // Remaining Plan Quota — uses Anthropic 5-hour session blocks & cache-weighted effective tokens
  // (cache_read weighted 0.1x to reflect Anthropic's 90% prompt-cache discount).
  const est5hResetsAt = activeBlock.endMs;

  let fiveHourQuota;
  if (liveFresh && live.rate_limits?.five_hour) {
    const usedPct = Math.min(100, Math.max(0, Number(live.rate_limits.five_hour.used_percentage || 0)));
    const resetsRaw = live.rate_limits.five_hour.resets_at;
    const resetsAtMs = resetsRaw ? (resetsRaw < 1e12 ? resetsRaw * 1000 : resetsRaw) : est5hResetsAt;
    fiveHourQuota = {
      source: "claude-live",
      unit: "billed-equiv",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: windows.fiveHour.billedEquivalentTokens,
      rawTokens: windows.fiveHour.totalTokens,
      limitTokens: budgetCfg.fiveHourTokens,
      remainingTokensEst: Math.max(0, Math.round(((100 - usedPct) / 100) * budgetCfg.fiveHourTokens)),
      blockStartMs: activeBlock.startMs,
      resetsAtMs,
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
      blockStartMs: activeBlock.startMs,
      resetsAtMs: est5hResetsAt,
    };
  }

  let sevenDayQuota;
  if (liveFresh && live.rate_limits?.seven_day) {
    const usedPct = Math.min(100, Math.max(0, Number(live.rate_limits.seven_day.used_percentage || 0)));
    const resetsRaw = live.rate_limits.seven_day.resets_at;
    const resetsAtMs = resetsRaw ? (resetsRaw < 1e12 ? resetsRaw * 1000 : resetsRaw) : null;
    sevenDayQuota = {
      source: "claude-live",
      unit: "billed-equiv",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: windows.sevenDay.billedEquivalentTokens,
      rawTokens: windows.sevenDay.totalTokens,
      limitTokens: budgetCfg.sevenDayTokens,
      remainingTokensEst: Math.max(0, Math.round(((100 - usedPct) / 100) * budgetCfg.sevenDayTokens)),
      resetsAtMs,
    };
  } else {
    const limit = Math.max(1, Number(budgetCfg.sevenDayTokens || 25_000_000));
    const used = windows.sevenDay.billedEquivalentTokens;
    const usedPct = Math.min(100, (used / limit) * 100);
    sevenDayQuota = {
      source: "estimated-budget",
      unit: "billed-equiv",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: used,
      rawTokens: windows.sevenDay.totalTokens,
      limitTokens: limit,
      remainingTokensEst: Math.max(0, limit - used),
      resetsAtMs: null,
    };
  }

  const monthlyBudget = Math.max(0.01, Number(budgetCfg.monthlyUsdBudget || 20));
  const monthlyUsedUsd = windows.thirtyDay.costUsd;
  const monthlyRemainingUsd = Math.max(0, Math.round((monthlyBudget - monthlyUsedUsd) * 100) / 100);
  const monthlyUsedPct = Math.min(100, Math.round((monthlyUsedUsd / monthlyBudget) * 1000) / 10);

  const burnRate = computeBurnRateForecast(rec5h, fiveHourQuota, now, activeBlock);

  // Human-readable "Est. Turns Left" & Savings ROI metrics (consistent effective-token units)
  const refWin = windows.fiveHour.turns >= 3 ? windows.fiveHour : windows.sevenDay.turns > 0 ? windows.sevenDay : windows.allTime;
  const avgEffTokensPerTurn = refWin.turns > 0 ? Math.max(1500, Math.round(refWin.billedEquivalentTokens / refWin.turns)) : 18_000;
  const avgFreshPerTurn =
    refWin.turns > 0
      ? Math.max(1500, Math.round((refWin.inputTokens + refWin.outputTokens + refWin.cacheWrite) / refWin.turns))
      : 6_000;

  activeContext.estTurnsLeft = Math.max(0, Math.floor(activeContext.remainingTokens / avgFreshPerTurn));
  fiveHourQuota.estTurnsLeft = Math.max(0, Math.floor(fiveHourQuota.remainingTokensEst / avgEffTokensPerTurn));

  // claude-turbo savings telemetry (uses O(1) lifetime totals.json so rotation never loses history)
  const totals = readTotals();
  const totalSaved = totals.totalSavedTokens || 0;
  const allFresh = windows.allTime.inputTokens + windows.allTime.outputTokens + windows.allTime.cacheWrite;
  const reductionPercent =
    totalSaved > 0 && allFresh + totalSaved > 0 ? Math.round((totalSaved / (allFresh + totalSaved)) * 1000) / 10 : 0;
  const savings = {
    totalSavedTokens: totalSaved,
    estimatedUsdSaved: Math.round((totalSaved / 1_000_000) * 3.0 * 1000) / 1000,
    extraTurnsUnlocked: Math.max(0, Math.floor(totalSaved / avgFreshPerTurn)),
    reductionPercent,
    byKind: totals.byKind || {},
    recentEvents: metrics.slice(-25).reverse(),
  };

  const hasRealData = scan.records.length > 0 || Boolean(liveFresh) || metrics.length > 0 || savings.totalSavedTokens > 0;
  const insights = buildEfficiencyInsights({ activeContext, windows, modelBreakdown, savings, burnRate });
  const efficiencyScore = computeEfficiencyScore({ activeContext, windows, modelBreakdown, cfg });
  const plainSummary = buildPlainSummary({ activeContext, fiveHourQuota, burnRate, savings, hasRealData });

  return {
    version: "1.4.0",
    generatedAt: new Date(now).toISOString(),
    hasRealData,
    scannedFiles: scan.scannedFiles,
    config: cfg,
    mode: cfg.mode || "balanced",
    modes: OPERATING_MODES,
    budget: budgetCfg,
    presets: PLAN_PRESETS,
    plainSummary,
    activeContext,
    quotas: {
      fiveHour: fiveHourQuota,
      sevenDay: sevenDayQuota,
      monthlyBudget: {
        limitUsd: monthlyBudget,
        usedUsd: Math.round(monthlyUsedUsd * 100) / 100,
        remainingUsd: monthlyRemainingUsd,
        usedPercent: monthlyUsedPct,
        remainingPercent: Math.round((100 - monthlyUsedPct) * 10) / 10,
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
