import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, "..");

function deepMerge(base, override) {
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return base;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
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

export function loadConfig() {
  const defaultPath = path.join(PLUGIN_ROOT, "config.default.json");
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(defaultPath, "utf8"));
  } catch {
    cfg = {};
  }

  const userConfigPath =
    process.env.CLAUDE_TURBO_CONFIG || path.join(getStateDir(), "config.json");
  if (fs.existsSync(userConfigPath)) {
    try {
      const userCfg = JSON.parse(fs.readFileSync(userConfigPath, "utf8"));
      cfg = deepMerge(cfg, userCfg);
    } catch {
      // Ignore malformed user config and fall back to defaults.
    }
  }
  return cfg;
}

export function estimateTokens(textOrChars) {
  const chars = typeof textOrChars === "number" ? textOrChars : String(textOrChars || "").length;
  return Math.max(0, Math.round(chars / 4));
}

export function getMetricsPath() {
  return path.join(getStateDir(), "metrics.jsonl");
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
    fs.appendFileSync(getMetricsPath(), JSON.stringify(entry) + "\n", "utf8");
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
