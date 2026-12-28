#!/usr/bin/env node
// Claude Code statusLine command:
// 1) Saves the live session telemetry (context window + 5h/7d rate limits + cost)
//    to ~/.claude-turbo/live-state.json for the live Web Dashboard UI.
// 2) Renders a crisp, color-coded one-line terminal HUD right inside Claude Code
//    showing exact context used/left, rate-limit quota left + reset countdown, and tokens saved.

import { loadConfig, readTotals } from "../lib/config.mjs";
import { writeLiveState } from "../lib/usage-scanner.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function fmtK(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtCountdown(resetsAt) {
  if (!resetsAt) return "";
  const targetMs = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) return "now";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hrs >= 24) {
    const days = Math.floor(hrs / 24);
    return `${days}d${hrs % 24}h`;
  }
  return rem > 0 ? `${hrs}h${rem}m` : `${hrs}h`;
}

function makeBar(usedPct, width = 8) {
  const clamped = Math.min(100, Math.max(0, Number(usedPct) || 0));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function colorPct(usedPct, text) {
  if (usedPct >= 75) return `\x1b[31m${text}\x1b[0m`; // red
  if (usedPct >= 50) return `\x1b[33m${text}\x1b[0m`; // yellow
  return `\x1b[32m${text}\x1b[0m`; // green
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write("⚡ claude-turbo ready\n");
      return;
    }
    const data = JSON.parse(raw);
    writeLiveState(data);

    const model = data.model?.display_name || data.model?.id || "Claude";
    const ctxSize = Number(data.context_window?.context_window_size || 200000);
    const usedPct = Math.min(100, Math.max(0, Number(data.context_window?.used_percentage || 0)));
    const usedTokens = Math.round((usedPct / 100) * ctxSize);
    const leftTokens = Math.max(0, ctxSize - usedTokens);

    const cfg = loadConfig();
    const mode = cfg.mode || "balanced";
    const modeIcon = mode === "max-savings" ? "⚡" : mode === "gentle" ? "🪶" : "🛡";
    const handoffPct = cfg.autoWorkflows?.handoffContextPercent ?? 60;

    const parts = [];
    parts.push(`\x1b[36m${modeIcon} ${model}\x1b[0m`);
    const handoffHint = usedPct >= handoffPct ? " \x1b[33m⚠ /handoff\x1b[0m" : "";
    parts.push(
      `Ctx ${colorPct(usedPct, `${makeBar(usedPct)} ${Math.round(usedPct)}%`)} (\x1b[1m${fmtK(leftTokens)} left\x1b[0m)${handoffHint}`
    );

    if (data.rate_limits?.five_hour) {
      const u5 = Number(data.rate_limits.five_hour.used_percentage || 0);
      const left5 = Math.max(0, Math.round(100 - u5));
      const rst = fmtCountdown(data.rate_limits.five_hour.resets_at);
      parts.push(`5h ${colorPct(u5, `${left5}% left`)}${rst ? ` ↻${rst}` : ""}`);
    }

    if (data.rate_limits?.seven_day) {
      const u7 = Number(data.rate_limits.seven_day.used_percentage || 0);
      const left7 = Math.max(0, Math.round(100 - u7));
      parts.push(`7d ${colorPct(u7, `${left7}% left`)}`);
    }

    const totals = readTotals();
    const totalSaved = totals.totalSavedTokens || 0;
    if (totalSaved > 0) {
      parts.push(`\x1b[35mSaved ${fmtK(totalSaved)}\x1b[0m`);
    }

    if (typeof data.cost?.total_cost_usd === "number") {
      parts.push(`$${data.cost.total_cost_usd.toFixed(2)}`);
    }

    process.stdout.write(parts.join(" │ ") + "\n");
  } catch {
    process.stdout.write("⚡ claude-turbo\n");
  }
}

main();
