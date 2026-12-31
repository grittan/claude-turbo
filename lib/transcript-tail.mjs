// Fast tail-only JSONL transcript reader for real context-window sizing.
// Reads backwards in fixed chunks (128 KB up to 2 MB max) using fs.readSync so even a
// 574 MB transcript resolves the latest API `usage` entry in < 5 ms with tiny memory.

import fs from "node:fs";

const MODEL_WINDOWS = [
  { rx: /(?:opus|sonnet|haiku)[-_ ]?(?:5|[6-9])/i, window: 1_000_000 },
  { rx: /\[1m\]/i, window: 1_000_000 },
];

const DEFAULT_HANDOFF_TOKENS = [250_000, 320_000];

export function inferContextWindowSize(model, fallback = 200_000) {
  const m = String(model || "");
  for (const row of MODEL_WINDOWS) {
    if (row.rx.test(m)) return row.window;
  }
  return fallback;
}

// Compute paired handoff thresholds shared by BOTH auto-router and post-tool-monitor:
// fires at WHICHEVER comes first — token threshold ([250k, 320k]) or % of window (60%/80%).
export function getHandoffMilestones(winSize, autoCfg = {}) {
  const firstPct = autoCfg.handoffContextPercent ?? 60;
  const pctLevels = [firstPct, Math.max(80, firstPct + 20)];
  const rawTokens =
    Array.isArray(autoCfg.handoffContextTokens) && autoCfg.handoffContextTokens.length > 0
      ? autoCfg.handoffContextTokens.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)
      : DEFAULT_HANDOFF_TOKENS;
  const count = Math.max(pctLevels.length, rawTokens.length);
  const milestones = [];
  for (let i = 0; i < count; i++) {
    const pct = pctLevels[i] ?? pctLevels[pctLevels.length - 1];
    const pctTokens = Math.round((winSize * pct) / 100);
    const tokThreshold = rawTokens[i] ?? Infinity;
    milestones.push({
      level: i,
      thresholdTokens: Math.min(pctTokens, tokThreshold),
      pct,
      tokThreshold,
    });
  }
  return milestones;
}

export function isSubagentTranscriptMismatch(transcriptPath, agentId) {
  if (!agentId) return false;
  const p = String(transcriptPath || "").replace(/\\/g, "/").toLowerCase();
  if (!p) return true;
  const aid = String(agentId).toLowerCase();
  // Subagent transcripts live under `/subagents/` or include `agent-` / the agentId
  if (p.includes("/subagents/") || p.includes(`agent-${aid}`) || p.includes(aid)) {
    return false;
  }
  // Looks like the parent/main session transcript — never apply main size to a subagent!
  return true;
}

export function readLastContextUsageFromTail(transcriptPath, options = {}) {
  const {
    maxScanBytes = 2 * 1024 * 1024,
    chunkBytes = 131_072,
    includeSidechain = false,
  } = options;

  if (!transcriptPath || typeof transcriptPath !== "string") return null;

  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return null;

    let pos = size;
    let scanned = 0;
    let carry = "";
    let foundUsage = null;
    let lastCompactBoundaryTs = null;

    const inspectLine = (line) => {
      if (!line || line.length < 10) return;

      if (!lastCompactBoundaryTs && (line.includes("compact_boundary") || line.includes("isCompactSummary"))) {
        try {
          const obj = JSON.parse(line);
          if (obj?.type === "system" && obj?.subtype === "compact_boundary") {
            lastCompactBoundaryTs = obj.timestamp || `boundary@${pos}`;
            if (!foundUsage) {
              foundUsage = {
                ok: true,
                contextTokens: 0,
                compactedJustNow: true,
                model: null,
                timestamp: obj.timestamp || null,
                lastCompactBoundaryTs,
              };
            }
          }
        } catch {
          // ignore malformed line
        }
      }

      if (foundUsage || !line.includes('"usage"')) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      if (!includeSidechain && obj?.isSidechain === true) return;

      const usage = obj?.message?.usage;
      if (!usage || typeof usage !== "object") return;

      const inputTokens = Number(usage.input_tokens || 0);
      const cacheCreationTokens = Number(usage.cache_creation_input_tokens || 0);
      const cacheReadTokens = Number(usage.cache_read_input_tokens || 0);
      const contextTokens = inputTokens + cacheCreationTokens + cacheReadTokens;
      if (contextTokens <= 0) return;

      foundUsage = {
        ok: true,
        contextTokens,
        inputTokens,
        cacheCreationTokens,
        cacheReadTokens,
        model: obj?.message?.model || null,
        timestamp: obj?.timestamp || null,
        compactedJustNow: false,
        lastCompactBoundaryTs: null,
      };
    };

    while (pos > 0 && scanned < maxScanBytes) {
      const readLen = Math.min(chunkBytes, pos, maxScanBytes - scanned);
      pos -= readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, pos);
      if (bytesRead <= 0) break;
      scanned += bytesRead;

      const text = buf.toString("utf8", 0, bytesRead) + carry;
      const lines = text.split(/\r?\n/);
      // Keep the first partial line for the previous (earlier-in-file) chunk
      carry = pos > 0 ? (lines.shift() ?? "") : "";

      for (let i = lines.length - 1; i >= 0; i--) {
        inspectLine(lines[i]);
        if (foundUsage && lastCompactBoundaryTs) break;
      }
      // Once we have found usage in the tail chunk, finish scanning that same chunk for any compact_boundary, then stop!
      if (foundUsage) break;
    }

    if (pos === 0 && carry && (!foundUsage || !lastCompactBoundaryTs)) {
      inspectLine(carry);
    }

    if (foundUsage) {
      foundUsage.lastCompactBoundaryTs = lastCompactBoundaryTs;
      return foundUsage;
    }

    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}
