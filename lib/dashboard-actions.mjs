// Shared dashboard actions & demo snapshot used by both the HTTP UI server
// and the embedded Claude Desktop MCP App (code-lens).

import fs from "node:fs";
import path from "node:path";
import { TURBO_VERSION, atomicWriteFileSync, getStateDir, loadConfig, resetAllMetrics } from "./config.mjs";
import { validateLocalLlmEndpoint } from "./local-llm.mjs";
import { OPERATING_MODES, getModePreset } from "./modes.mjs";
import { PLAN_PRESETS, buildDashboardSnapshot } from "./usage-scanner.mjs";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function getUserConfigPath() {
  return process.env.CLAUDE_TURBO_CONFIG || path.join(getStateDir(), "config.json");
}

function clampPositiveNumber(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function saveUserConfigPatch(patch) {
  const cfgPath = getUserConfigPath();
  let existing = {};
  if (fs.existsSync(cfgPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch {
      existing = {};
    }
  }
  const merged = { ...existing };
  for (const [k, v] of Object.entries(patch || {})) {
    if (UNSAFE_KEYS.has(k)) continue;
    if (v && typeof v === "object" && !Array.isArray(v) && existing[k] && typeof existing[k] === "object") {
      const sub = { ...existing[k] };
      for (const [sk, sv] of Object.entries(v)) {
        if (!UNSAFE_KEYS.has(sk)) sub[sk] = sv;
      }
      merged[k] = sub;
    } else {
      merged[k] = v;
    }
  }
  atomicWriteFileSync(cfgPath, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
  return loadConfig();
}

export function updateBudgetAction(body = {}, options = {}) {
  const preset = body.plan && PLAN_PRESETS[body.plan] ? PLAN_PRESETS[body.plan] : null;
  const planId = preset ? preset.id : PLAN_PRESETS[body.plan] ? body.plan : "pro";
  const base = preset || PLAN_PRESETS.pro;
  const budget = {
    plan: planId,
    fiveHourTokens: clampPositiveNumber(body.fiveHourTokens, base.fiveHourTokens, 10_000, 1_000_000_000),
    sevenDayTokens: clampPositiveNumber(body.sevenDayTokens, base.sevenDayTokens, 50_000, 10_000_000_000),
    monthlyUsdBudget: clampPositiveNumber(body.monthlyUsdBudget, base.monthlyUsdBudget, 1, 100_000),
    contextWindow: clampPositiveNumber(body.contextWindow, base.contextWindow, 32_000, 4_000_000),
  };
  saveUserConfigPatch({ budget });
  return buildDashboardSnapshot(options);
}

export function applyModeAction(modeId, options = {}) {
  const preset = getModePreset(modeId);
  if (!preset) {
    throw new Error(`Unknown mode "${modeId}". Choose one of: balanced, max-savings, gentle.`);
  }
  saveUserConfigPatch(preset.patch);
  return buildDashboardSnapshot(options);
}

export function updateSettingsAction(body = {}, options = {}) {
  const patch = {};
  if (body.readGuard !== undefined) patch.readGuard = { enabled: Boolean(body.readGuard) };
  if (body.duplicateReadGuard !== undefined) patch.duplicateReadGuard = { enabled: Boolean(body.duplicateReadGuard) };
  if (body.grepGuard !== undefined) patch.grepGuard = { enabled: Boolean(body.grepGuard) };
  if (body.bashCompression !== undefined) patch.bashCompression = { enabled: Boolean(body.bashCompression) };
  if (body.shellReadGuard !== undefined) patch.shellReadGuard = { enabled: Boolean(body.shellReadGuard) };
  if (body.imageGuard !== undefined) patch.imageGuard = { enabled: Boolean(body.imageGuard) };
  if (body.secretGuard !== undefined) patch.secretGuard = { enabled: Boolean(body.secretGuard) };
  if (body.contextMonitor !== undefined) patch.contextMonitor = { enabled: Boolean(body.contextMonitor) };
  if (body.sessionOrient !== undefined) patch.sessionOrient = { enabled: Boolean(body.sessionOrient) };

  const autoPatch = {};
  if (body.autoWorkflows !== undefined) autoPatch.enabled = Boolean(body.autoWorkflows);
  if (body.autoPlanFirst !== undefined) autoPatch.autoPlanFirst = Boolean(body.autoPlanFirst);
  if (body.autoSmartDebug !== undefined) autoPatch.autoSmartDebug = Boolean(body.autoSmartDebug);
  if (body.autoAuditDiff !== undefined) autoPatch.autoAuditDiff = Boolean(body.autoAuditDiff);
  if (body.autoHandoff !== undefined) autoPatch.autoHandoff = Boolean(body.autoHandoff);
  if (body.handoffContextPercent !== undefined) {
    const pct = Math.min(90, Math.max(30, Number(body.handoffContextPercent) || 60));
    autoPatch.handoffContextPercent = pct;
  }
  if (body.auditAfterFiles !== undefined) {
    const n = Math.min(20, Math.max(1, Number(body.auditAfterFiles) || 3));
    autoPatch.auditAfterFiles = n;
  }
  if (Object.keys(autoPatch).length > 0) {
    patch.autoWorkflows = autoPatch;
  }

  const uiPatch = {};
  if (body.autoStartServer !== undefined) uiPatch.autoStartServer = Boolean(body.autoStartServer);
  if (body.autoOpenInClaudeBrowser !== undefined) uiPatch.autoOpenInClaudeBrowser = Boolean(body.autoOpenInClaudeBrowser);
  if (Object.keys(uiPatch).length > 0) {
    patch.ui = uiPatch;
  }

  if (body.autoOffload !== undefined) {
    patch.localLlm = { autoOffload: Boolean(body.autoOffload) };
  }

  saveUserConfigPatch(patch);
  return buildDashboardSnapshot(options);
}

export function updateLocalLlmAction(body = {}, options = {}) {
  const current = loadConfig().localLlm || {};
  const enabled = body.enabled !== undefined ? Boolean(body.enabled) : Boolean(current.enabled);
  const autoOffload = body.autoOffload !== undefined ? Boolean(body.autoOffload) : current.autoOffload !== false;
  const allowRemote = body.allowRemote !== undefined ? Boolean(body.allowRemote) : Boolean(current.allowRemote);
  const rawEndpoint = body.endpoint !== undefined ? String(body.endpoint).trim() : String(current.endpoint || "http://127.0.0.1:11434");

  const check = validateLocalLlmEndpoint(rawEndpoint, allowRemote);
  if (!check.ok) {
    throw new Error(check.error);
  }

  const allowedProviders = new Set(["auto", "ollama", "lmstudio", "openai-compat"]);
  const provider = allowedProviders.has(body.provider) ? body.provider : current.provider || "auto";
  const model =
    body.model !== undefined && String(body.model).trim()
      ? String(body.model).trim().slice(0, 120)
      : current.model || "qwen2.5-coder:14b";
  const numCtx = clampPositiveNumber(body.numCtx ?? current.numCtx, 16384, 2048, 131072);
  const timeoutMs = clampPositiveNumber(body.timeoutMs ?? current.timeoutMs, 45000, 5000, 180000);
  const defaultDir =
    body.defaultDir !== undefined
      ? String(body.defaultDir || "").replace(/[\r\n\0]/g, "").trim().slice(0, 300)
      : String(current.defaultDir || "");
  const defaultFiles =
    body.defaultFiles !== undefined
      ? String(body.defaultFiles || "").replace(/\0/g, "").trim().slice(0, 1000)
      : String(current.defaultFiles || "");

  saveUserConfigPatch({
    localLlm: {
      enabled,
      autoOffload,
      provider,
      endpoint: check.normalized,
      model,
      numCtx,
      timeoutMs,
      allowRemote,
      defaultDir,
      defaultFiles,
    },
  });
  return buildDashboardSnapshot(options);
}

export function resetMetricsAction(options = {}) {
  resetAllMetrics();
  return buildDashboardSnapshot(options);
}

export function buildDemoSnapshot() {
  const now = Date.now();
  const DAY = 24 * 3600_000;
  const dailySeries = [];
  for (let d = 13; d >= 0; d--) {
    const dt = new Date(now - d * DAY);
    const seed = ((14 - d) * 37) % 10;
    const inputTokens = 28_000 + seed * 9_500;
    const outputTokens = 14_000 + seed * 4_200;
    const cacheWrite = 45_000 + seed * 14_000;
    const cacheRead = 340_000 + seed * 72_000;
    const totalTokens = inputTokens + outputTokens + cacheWrite + cacheRead;
    const costUsd = Math.round(((inputTokens * 3 + outputTokens * 15 + cacheWrite * 3.75 + cacheRead * 0.3) / 1e6) * 1000) / 1000;
    dailySeries.push({
      date: dt.toISOString().slice(0, 10),
      inputTokens,
      outputTokens,
      cacheWrite,
      cacheRead,
      totalTokens,
      costUsd,
      turns: 14 + seed * 4,
    });
  }

  const liveCfg = loadConfig();
  const demoConfig = {
    ...liveCfg,
    localLlm: {
      enabled: true,
      autoOffload: true,
      provider: "ollama",
      endpoint: "http://192.168.1.50:11434",
      model: "qwen2.5-coder:14b",
      numCtx: 16384,
      timeoutMs: 45000,
      allowRemote: false,
      defaultDir: "my-web-app",
      defaultFiles: "src/server.ts",
    },
  };

  return {
    version: TURBO_VERSION,
    generatedAt: new Date(now).toISOString(),
    isDemo: true,
    hasRealData: true,
    scannedFiles: 12,
    config: demoConfig,
    mode: liveCfg.mode || "balanced",
    modes: OPERATING_MODES,
    budget: { plan: "pro", ...PLAN_PRESETS.pro },
    presets: PLAN_PRESETS,
    plainSummary: {
      tone: "good",
      text: "You're in great shape — 62% of your active context (~20 turns) and 69% of your 5-hour quota (~61 turns) are free, prompt cache is warm (3m 45s left), and Claude Turbo has saved you 214.2k tokens ($0.64).",
    },
    efficiencyScore: {
      score: 96,
      grade: "A+",
      breakdown: { cache: 38, routing: 23, shields: 20, context: 15 },
    },
    promptCache: {
      status: "warm",
      ttlMs: 300_000,
      ttlLabel: "5m",
      lastTurnMs: now - 75_000,
      expiresAtMs: now + 225_000,
      remainingMs: 225_000,
      cachedContextTokens: 76_400,
      estimatedRewriteUsd: 0.26,
      breaks7dCount: 2,
      breaks7dCostUsd: 0.48,
      breaks30dCount: 6,
      breaks30dCostUsd: 1.54,
      breaks30dTokens: 448_000,
    },
    activeContext: {
      source: "statusLine-live",
      model: "Sonnet",
      workspace: "my-web-app",
      windowSize: 200_000,
      usedTokens: 76_400,
      remainingTokens: 123_600,
      usedPercent: 38.2,
      remainingPercent: 61.8,
      estTurnsLeft: 20,
      sessionCostUsd: 0.42,
      updatedAt: new Date(now - 12_000).toISOString(),
    },
    quotas: {
      fiveHour: {
        source: "claude-live",
        unit: "billed-equiv",
        usedPercent: 31.5,
        remainingPercent: 68.5,
        usedTokens: 787_500,
        rawTokens: 4_820_000,
        limitTokens: 2_500_000,
        remainingTokensEst: 1_712_500,
        estTurnsLeft: 61,
        resetsAtMs: now + 2 * 3600_000 + 24 * 60_000,
      },
      sevenDay: {
        source: "claude-live",
        unit: "billed-equiv",
        usedPercent: 22.0,
        remainingPercent: 78.0,
        usedTokens: 5_500_000,
        rawTokens: 31_400_000,
        limitTokens: 25_000_000,
        remainingTokensEst: 19_500_000,
        resetsAtMs: now + 4 * DAY + 6 * 3600_000,
      },
      monthlyBudget: {
        isSubscription: true,
        limitUsd: 20,
        usedUsd: 42.8,
        remainingUsd: 0,
        usedPercent: 100,
        remainingPercent: 0,
        valueMultiplier: 2.1,
      },
    },
    burnRate: {
      status: "safe",
      tokensPerHour: 295_000,
      pctPerHour: 11.8,
      usdPerHour: 0.34,
      projectedMinutesLeft: 348,
      message: "On track — safe through window reset",
    },
    insights: [
      {
        level: "good",
        title: "Healthy Prompt Cache (81%)",
        detail: "Strong cache reuse is saving up to 90% on repeated context tokens.",
      },
      {
        level: "good",
        title: "Smart Model Routing (22% Haiku)",
        detail: "Offloading exploration and test verification to Haiku subagents is preserving your Sonnet/Opus quota.",
      },
      {
        level: "good",
        title: "214.2k Tokens Saved",
        detail: "claude-turbo prevented ~214,220 wasted tokens (~$0.64 saved, ~35 extra turns unlocked) across hooks & code-lens.",
      },
    ],
    windows: {
      fiveHour: { turns: 28, inputTokens: 61_200, outputTokens: 24_800, thinkingTokens: 6_400, thinkingSharePct: 25.8, cacheWrite: 96_500, cacheRead: 605_000, totalTokens: 787_500, cacheHitRate: 79.3, costUsd: 0.89 },
      today: { turns: 54, inputTokens: 114_000, outputTokens: 46_200, thinkingTokens: 12_100, thinkingSharePct: 26.2, cacheWrite: 162_000, cacheRead: 1_180_000, totalTokens: 1_502_200, cacheHitRate: 81.0, costUsd: 1.98 },
      sevenDay: { turns: 241, inputTokens: 448_000, outputTokens: 198_000, thinkingTokens: 48_900, thinkingSharePct: 24.7, cacheWrite: 640_000, cacheRead: 4_214_000, totalTokens: 5_500_000, cacheHitRate: 79.5, costUsd: 7.98 },
      thirtyDay: { turns: 412, inputTokens: 710_000, outputTokens: 312_000, thinkingTokens: 74_500, thinkingSharePct: 23.9, cacheWrite: 940_000, cacheRead: 6_620_000, totalTokens: 8_582_000, cacheHitRate: 80.0, costUsd: 11.45 },
      allTime: { turns: 412, inputTokens: 710_000, outputTokens: 312_000, thinkingTokens: 74_500, thinkingSharePct: 23.9, cacheWrite: 940_000, cacheRead: 6_620_000, totalTokens: 8_582_000, cacheHitRate: 80.0, costUsd: 11.45 },
    },
    dailySeries,
    modelBreakdown: [
      { model: "Sonnet", totalTokens: 6_410_000, inputTokens: 540_000, outputTokens: 235_000, thinkingTokens: 58_400, cacheRead: 4_920_000, costUsd: 8.42, turns: 298 },
      { model: "Haiku", totalTokens: 1_692_000, inputTokens: 120_000, outputTokens: 52_000, thinkingTokens: 0, cacheRead: 1_360_000, costUsd: 0.56, turns: 92 },
      { model: "Opus", totalTokens: 480_000, inputTokens: 50_000, outputTokens: 25_000, thinkingTokens: 16_100, cacheRead: 340_000, costUsd: 2.47, turns: 22 },
    ],
    topProjects: [
      { project: "my-web-app", totalTokens: 3_840_000, costUsd: 4.92, turns: 168, sessions: 6, cacheHitRate: 82.4 },
      { project: "billing-service", totalTokens: 2_610_000, costUsd: 3.48, turns: 121, sessions: 4, cacheHitRate: 78.9 },
      { project: "design-system", totalTokens: 1_240_000, costUsd: 2.31, turns: 64, sessions: 3, cacheHitRate: 74.2 },
      { project: "api-gateway", totalTokens: 892_000, costUsd: 0.74, turns: 59, sessions: 3, cacheHitRate: 86.1 },
    ],
    recentSessions: [
      {
        sessionId: "demo-01", project: "my-web-app", modelFamily: "Sonnet", turns: 28,
        inputTokens: 61_200, outputTokens: 24_800, thinkingTokens: 6_400, cacheWrite: 96_500, cacheRead: 605_000,
        totalTokens: 787_500, avgTokensPerTurn: 28_125, cacheHitRate: 82.4, costUsd: 0.89,
        startedAt: now - 52 * 60_000, lastActivityAt: now - 60_000,
      },
      {
        sessionId: "demo-02", project: "api-gateway", modelFamily: "Haiku", turns: 19,
        inputTokens: 22_000, outputTokens: 11_400, cacheWrite: 24_600, cacheRead: 254_000,
        totalTokens: 312_000, avgTokensPerTurn: 16_421, cacheHitRate: 86.1, costUsd: 0.14,
        startedAt: now - 3.6 * 3600_000, lastActivityAt: now - 3 * 3600_000,
      },
      {
        sessionId: "demo-03", project: "billing-service", modelFamily: "Sonnet", turns: 34,
        inputTokens: 98_000, outputTokens: 42_000, cacheWrite: 130_000, cacheRead: 850_000,
        totalTokens: 1_120_000, avgTokensPerTurn: 32_941, cacheHitRate: 78.9, costUsd: 1.42,
        startedAt: now - 20.5 * 3600_000, lastActivityAt: now - 19 * 3600_000,
      },
      {
        sessionId: "demo-04", project: "design-system", modelFamily: "Opus", turns: 11,
        inputTokens: 41_000, outputTokens: 19_000, cacheWrite: 55_000, cacheRead: 275_000,
        totalTokens: 390_000, avgTokensPerTurn: 35_455, cacheHitRate: 74.2, costUsd: 1.96,
        startedAt: now - 2 * DAY - 28 * 60_000, lastActivityAt: now - 2 * DAY,
      },
    ],
    savings: {
      totalSavedTokens: 214_220,
      estimatedAvoidedTokens: 48_600,
      hasLegacyEstimates: false,
      estimatedUsdSaved: 0.64,
      extraTurnsUnlocked: 35,
      reductionPercent: 9.8,
      byKind: {
        read_outline_intercept: { count: 14, savedTokens: 54_200 },
        shell_read_capped: { count: 12, savedTokens: 34_800 },
        bash_test: { count: 23, savedTokens: 32_400 },
        mcp_find_and_read: { count: 16, savedTokens: 28_400 },
        local_llm_offload: { count: 7, savedTokens: 22_600 },
        shell_repeat_dedup: { count: 11, savedTokens: 16_900 },
        read_duplicate_prevented: { count: 9, savedTokens: 12_800 },
        shell_search_grouped: { count: 6, savedTokens: 12_120 },
      },
      recentEvents: [
        { ts: new Date(now - 20_000).toISOString(), kind: "shell_repeat_dedup", command: "sed -n '1,180p' src/router.ts", savedTokens: 3_420 },
        { ts: new Date(now - 35_000).toISOString(), kind: "mcp_find_and_read", file: "verifyToken (alwaysLoad 1-turn)", savedTokens: 4_820 },
        { ts: new Date(now - 55_000).toISOString(), kind: "shell_read_capped", command: "cat src/schema.ts (INCOMPLETE)", savedTokens: 5_180 },
        { ts: new Date(now - 90_000).toISOString(), kind: "local_llm_offload", file: "summarize_files (qwen2.5-coder:14b)", savedTokens: 6_450 },
        { ts: new Date(now - 4 * 60_000).toISOString(), kind: "bash_test", command: "npx vitest run", savedTokens: 3_190 },
        { ts: new Date(now - 11 * 60_000).toISOString(), kind: "shell_search_grouped", command: "grep -rn 'export const' src/", savedTokens: 2_840 },
        { ts: new Date(now - 18 * 60_000).toISOString(), kind: "read_duplicate_prevented", file: "CheckoutController.ts", savedTokens: 4_310 },
      ],
    },
  };
}

function fmtK(n) {
  n = Number(n) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatSnapshotTextSummary(snap) {
  const ctx = snap.activeContext;
  const q5 = snap.quotas.fiveHour;
  const q7 = snap.quotas.sevenDay;
  const mb = snap.quotas.monthlyBudget;
  const pc = snap.promptCache;
  const cacheStr =
    pc?.status === "warm" || pc?.status === "expiring"
      ? `Warm (${Math.max(1, Math.ceil((pc.remainingMs || 0) / 1000))}s left, ${pc.ttlLabel} TTL)`
      : pc?.status === "cold"
        ? `Cold (next turn re-writes ~${fmtK(pc.cachedContextTokens)})`
        : "Idle";
  return [
    `⚡ claude-turbo v${TURBO_VERSION} Dashboard${snap.isDemo ? " (Demo)" : ""} | Mode: ${snap.mode || "balanced"} | Efficiency: ${snap.efficiencyScore?.grade || "A"} (${snap.efficiencyScore?.score ?? 90}/100)`,
    `Active Context: ${ctx.remainingPercent}% free (${fmtK(ctx.remainingTokens)} / ${fmtK(ctx.windowSize)} left${ctx.estTurnsLeft != null ? `, ~${ctx.estTurnsLeft} turns` : ""}) — ${ctx.model}`,
    `Prompt Cache  : ${cacheStr}${pc?.breaks30dCount ? ` | 30d cold breaks: ${pc.breaks30dCount} (~$${pc.breaks30dCostUsd.toFixed(2)})` : ""}`,
    `5-Hour Quota  : ${q5.remainingPercent}% left (~${fmtK(q5.remainingTokensEst)}${q5.estTurnsLeft != null ? `, ~${q5.estTurnsLeft} turns` : ""}) | ${snap.burnRate?.message || ""}`,
    `7-Day Quota   : ${q7.remainingPercent}% left (~${fmtK(q7.remainingTokensEst)})`,
    mb.isSubscription
      ? `30-Day Value  : $${mb.usedUsd.toFixed(2)} API-equiv (${mb.valueMultiplier ?? 0}x your $${mb.limitUsd.toFixed(0)}/mo plan)`
      : `Monthly Budget: $${mb.remainingUsd.toFixed(2)} left of $${mb.limitUsd.toFixed(2)}`,
    `Today Usage   : ${fmtK(snap.windows.today.totalTokens)} tokens (${snap.windows.today.cacheHitRate}% cache hit, ~$${snap.windows.today.costUsd.toFixed(2)})`,
    `Tokens Saved  : ${fmtK(snap.savings.totalSavedTokens)} (~$${snap.savings.estimatedUsdSaved.toFixed(3)} saved${snap.savings.extraTurnsUnlocked ? `, ~${snap.savings.extraTurnsUnlocked} extra turns` : ""})`,
  ].join("\n");
}
