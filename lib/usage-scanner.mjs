// Scans Claude Code local session transcripts (~/.claude/projects/**/*.jsonl),
// live statusLine telemetry (~/.claude-turbo/live-state.json), and claude-turbo
// token-savings metrics (~/.claude-turbo/metrics.jsonl) to build a complete
// real-time usage & remaining-quota snapshot.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getStateDir, loadConfig, readMetrics } from "./config.mjs";

// Per-million-token API pricing estimates (USD) for API-equivalent cost calculation.
const MODEL_PRICING = [
  { match: /opus/i, name: "Opus", input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5, contextWindow: 200000 },
  { match: /sonnet/i, name: "Sonnet", input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3, contextWindow: 200000 },
  { match: /haiku/i, name: "Haiku", input: 0.8, output: 4.0, cacheWrite: 1.0, cacheRead: 0.08, contextWindow: 200000 },
];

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
  // Claude Code encodes directory paths like C--Users-name-proj or -Users-name-proj
  const parts = rel.split(/[\\/]/)[0].split(/-+/).filter(Boolean);
  return parts.length > 0 ? parts.slice(-2).join("/") : rel;
}

export function scanClaudeTranscripts(options = {}) {
  const claudeDir = options.claudeDir || getClaudeConfigDir();
  const projectsDir = path.join(claudeDir, "projects");
  const maxFiles = options.maxFiles || 250;
  const now = options.nowMs || Date.now();

  const files = walkJsonlFiles(projectsDir);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected = files.slice(0, maxFiles);

  // Deduplicate by message.id or requestId so streaming partial snapshots aren't double-counted.
  const seenKeys = new Map();
  const records = [];
  const sessionsMap = new Map();

  for (const f of selected) {
    let raw;
    try {
      raw = fs.readFileSync(f.path, "utf8");
    } catch {
      continue;
    }

    const project = decodeProjectName(projectsDir, f.path);
    const fallbackSessionId = path.basename(f.path, ".jsonl");
    const lines = raw.split(/\r?\n/);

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

      // Keep the latest (highest outputTokens) snapshot for the same message/request ID.
      const prev = seenKeys.get(dedupeKey);
      if (!prev || entry.outputTokens >= prev.outputTokens) {
        seenKeys.set(dedupeKey, entry);
      }
    }
  }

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
    // Weighted activity tokens: input + output + cacheWrite + 0.1*cacheRead
    acc.billedEquivalentTokens += r.inputTokens + r.outputTokens + r.cacheWrite + Math.round(r.cacheRead * 0.1);
    acc.costUsd += r.costUsd;
  }
  const cacheBase = acc.inputTokens + acc.cacheWrite + acc.cacheRead;
  acc.cacheHitRate = cacheBase > 0 ? Math.round((acc.cacheRead / cacheBase) * 1000) / 10 : 0;
  acc.costUsd = Math.round(acc.costUsd * 10000) / 10000;
  return acc;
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

  const rec5h = scan.records.filter((r) => now - r.tsMs <= 5 * HOUR);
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

  // Active Context Window ("what you have left" in the active conversation)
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
    const size = budgetCfg.contextWindow || info.contextWindow || 200000;
    const usedTokens = Math.min(size, latestSession.lastContextTokens || 0);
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

  // Remaining Plan Quota (5-hour rolling window, 7-day window, Monthly USD budget)
  const oldest5h = rec5h.length > 0 ? rec5h[0].tsMs : null;
  const est5hResetsAt = oldest5h ? oldest5h + 5 * HOUR : null;

  let fiveHourQuota;
  if (liveFresh && live.rate_limits?.five_hour) {
    const usedPct = Math.min(100, Math.max(0, Number(live.rate_limits.five_hour.used_percentage || 0)));
    const resetsRaw = live.rate_limits.five_hour.resets_at;
    const resetsAtMs = resetsRaw ? (resetsRaw < 1e12 ? resetsRaw * 1000 : resetsRaw) : est5hResetsAt;
    fiveHourQuota = {
      source: "claude-live",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: windows.fiveHour.totalTokens,
      limitTokens: budgetCfg.fiveHourTokens,
      remainingTokensEst: Math.max(0, Math.round(((100 - usedPct) / 100) * budgetCfg.fiveHourTokens)),
      resetsAtMs,
    };
  } else {
    const limit = Math.max(1, Number(budgetCfg.fiveHourTokens || 2_500_000));
    const used = windows.fiveHour.totalTokens;
    const usedPct = Math.min(100, (used / limit) * 100);
    fiveHourQuota = {
      source: "estimated-budget",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: used,
      limitTokens: limit,
      remainingTokensEst: Math.max(0, limit - used),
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
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: windows.sevenDay.totalTokens,
      limitTokens: budgetCfg.sevenDayTokens,
      remainingTokensEst: Math.max(0, Math.round(((100 - usedPct) / 100) * budgetCfg.sevenDayTokens)),
      resetsAtMs,
    };
  } else {
    const limit = Math.max(1, Number(budgetCfg.sevenDayTokens || 25_000_000));
    const used = windows.sevenDay.totalTokens;
    const usedPct = Math.min(100, (used / limit) * 100);
    sevenDayQuota = {
      source: "estimated-budget",
      usedPercent: Math.round(usedPct * 10) / 10,
      remainingPercent: Math.round((100 - usedPct) * 10) / 10,
      usedTokens: used,
      limitTokens: limit,
      remainingTokensEst: Math.max(0, limit - used),
      resetsAtMs: null,
    };
  }

  const monthlyBudget = Math.max(0.01, Number(budgetCfg.monthlyUsdBudget || 20));
  const monthlyUsedUsd = windows.thirtyDay.costUsd;
  const monthlyRemainingUsd = Math.max(0, Math.round((monthlyBudget - monthlyUsedUsd) * 100) / 100);
  const monthlyUsedPct = Math.min(100, Math.round((monthlyUsedUsd / monthlyBudget) * 1000) / 10);

  // claude-turbo savings telemetry
  const savings = {
    totalSavedTokens: 0,
    estimatedUsdSaved: 0,
    byKind: {},
    recentEvents: [],
  };
  for (const m of metrics) {
    const saved = Number(m.savedTokens || 0);
    if (saved > 0) {
      savings.totalSavedTokens += saved;
      const k = m.kind || "other";
      if (!savings.byKind[k]) savings.byKind[k] = { count: 0, savedTokens: 0 };
      savings.byKind[k].count += 1;
      savings.byKind[k].savedTokens += saved;
    }
  }
  // Conservative Sonnet input rate ($3 / 1M tokens) for savings estimate
  savings.estimatedUsdSaved = Math.round((savings.totalSavedTokens / 1_000_000) * 3.0 * 1000) / 1000;
  savings.recentEvents = metrics.slice(-20).reverse();

  return {
    generatedAt: new Date(now).toISOString(),
    hasRealData: scan.records.length > 0 || Boolean(liveFresh) || metrics.length > 0,
    scannedFiles: scan.scannedFiles,
    config: cfg,
    budget: budgetCfg,
    presets: PLAN_PRESETS,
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
    windows,
    dailySeries,
    modelBreakdown,
    recentSessions: scan.sessions.slice(0, 15).map((s) => ({
      ...s,
      modelFamily: getModelInfo(s.model).name,
      costUsd: Math.round(s.costUsd * 10000) / 10000,
      cacheHitRate:
        s.inputTokens + s.cacheWrite + s.cacheRead > 0
          ? Math.round((s.cacheRead / (s.inputTokens + s.cacheWrite + s.cacheRead)) * 1000) / 10
          : 0,
    })),
    savings,
  };
}
