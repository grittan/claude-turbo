// Startup Context & Unused MCP Bloat Auditor
// Inspired by unclog & claude-crusts — built zero-dependency, cross-platform (Windows/macOS/Linux),
// and 100% read-only/non-destructive (never deletes user files silently).
// Audits CLAUDE.md rules, installed skills, subagents, slash commands, MCP server configs
// (Claude Code + Claude Desktop MSIX/classic), and 30-day JSONL MCP invocation counts.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TURBO_VERSION, estimateTokens } from "./config.mjs";
import { getClaudeConfigDir } from "./usage-scanner.mjs";

const EST_TOKENS_PER_MCP_SERVER = 450; // Honest average schema footprint per connected MCP server
const DAY_MS = 24 * 3600_000;

function readTextSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  const raw = readTextSafe(filePath);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Parse YAML frontmatter description (the part loaded on EVERY turn for skills/agents)
function extractFrontmatterHeader(md) {
  const m = String(md || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { headerText: "", name: null, description: null };
  const fm = m[1];
  const nameMatch = fm.match(/^name:\s*["']?([^\r\n"']+)["']?/m);
  const descMatch = fm.match(/^description:\s*["']?([^\r\n"']+)["']?/m);
  return {
    headerText: m[0],
    name: nameMatch ? nameMatch[1].trim() : null,
    description: descMatch ? descMatch[1].trim() : null,
  };
}

function getDesktopConfigPaths(homeDir) {
  const out = [];
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const claudeDataDir = path.join(localApp, "Claude-Data");
    if (fs.existsSync(claudeDataDir)) {
      try {
        for (const ent of fs.readdirSync(claudeDataDir, { withFileTypes: true })) {
          if (ent.isDirectory() && ent.name.toLowerCase().startsWith("claude")) {
            out.push(path.join(claudeDataDir, ent.name, "claude_desktop_config.json"));
          }
        }
      } catch {
        // ignore
      }
    }
    const appData = process.env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    out.push(path.join(appData, "Claude", "claude_desktop_config.json"));
  } else if (process.platform === "darwin") {
    out.push(path.join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json"));
  } else {
    out.push(path.join(homeDir, ".config", "Claude", "claude_desktop_config.json"));
  }
  return Array.from(new Set(out));
}

function walkJsonlRecent(dir, cutoffMs, out = [], depth = 0) {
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
      walkJsonlRecent(full, cutoffMs, out, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs >= cutoffMs) out.push({ path: full, mtimeMs: st.mtimeMs });
      } catch {
        // ignore
      }
    }
  }
  return out;
}

// Count 30-day MCP tool_use calls (`mcp__<server>__<tool>`) AND duplicate Read calls across recent transcripts
function scanTranscriptToolUsage(claudeDir, nowMs, windowDays = 30) {
  const projectsDir = path.join(claudeDir, "projects");
  const cutoffMs = nowMs - windowDays * DAY_MS;
  const files = walkJsonlRecent(projectsDir, cutoffMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 120);

  const mcpCallsByServer = new Map();
  let totalToolCalls = 0;
  let duplicateReadsFound = 0;
  let scannedSessions = 0;

  // Regex is ~15x faster than JSON.parse on every line for tool_use tallying
  const mcpToolRx = /"name"\s*:\s*"mcp__([A-Za-z0-9_.-]+?)__([A-Za-z0-9_.-]+)"/g;
  const readCallRx = /"name"\s*:\s*"Read"[^\n]{0,360}/g;

  for (const f of files) {
    let raw;
    try {
      raw = fs.readFileSync(f.path, "utf8");
    } catch {
      continue;
    }
    scannedSessions++;

    let m;
    mcpToolRx.lastIndex = 0;
    while ((m = mcpToolRx.exec(raw)) !== null) {
      const server = m[1];
      mcpCallsByServer.set(server, (mcpCallsByServer.get(server) || 0) + 1);
      totalToolCalls++;
    }

    // Count only unbounded duplicate full-file Reads (skip targeted offset/limit slices!)
    const seenFullReads = new Map();
    readCallRx.lastIndex = 0;
    while ((m = readCallRx.exec(raw)) !== null) {
      const snippet = m[0];
      if (/"(?:offset|limit)"\s*:/.test(snippet)) continue;
      const fpMatch = snippet.match(/"file_path"\s*:\s*"([^"]+)"/);
      if (!fpMatch) continue;
      const fp = fpMatch[1];
      const prev = seenFullReads.get(fp) || 0;
      if (prev >= 1) duplicateReadsFound++;
      seenFullReads.set(fp, prev + 1);
    }
  }

  return {
    scannedSessions,
    totalToolCalls,
    mcpCallsByServer,
    duplicateReadsFound,
  };
}

function listMarkdownItems(dir, kind) {
  const items = [];
  if (!fs.existsSync(dir)) return items;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return items;
  }

  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (kind === "skill" && ent.isDirectory()) {
      const skillFile = path.join(full, "SKILL.md");
      const text = readTextSafe(skillFile);
      if (!text) continue;
      const fm = extractFrontmatterHeader(text);
      const startupText = fm.headerText || text.slice(0, 320);
      const startupTokens = estimateTokens(startupText);
      const bodyTokens = estimateTokens(text);
      items.push({
        name: fm.name || ent.name,
        kind: "skill",
        startupTokens,
        bodyTokens,
        bloated: startupTokens > 120 || bodyTokens > 2500,
      });
    } else if (ent.isFile() && ent.name.endsWith(".md")) {
      const text = readTextSafe(full);
      if (!text) continue;
      const fm = extractFrontmatterHeader(text);
      const startupText = kind === "agent" ? fm.headerText || text.slice(0, 280) : text.slice(0, 280);
      const startupTokens = estimateTokens(startupText);
      const bodyTokens = estimateTokens(text);
      items.push({
        name: fm.name || ent.name.replace(/\.md$/i, ""),
        kind,
        startupTokens,
        bodyTokens,
        bloated: startupTokens > 140 || bodyTokens > 2500,
      });
    }
  }
  return items.sort((a, b) => b.startupTokens - a.startupTokens);
}

export function runBloatAudit(options = {}) {
  const nowMs = options.nowMs || Date.now();
  const claudeDir = options.claudeDir || getClaudeConfigDir();
  const homeDir = options.homeDir || os.homedir();
  const projectDir = options.projectDir ? path.resolve(options.projectDir) : null;
  const includeDesktop = options.includeDesktop !== false;

  // 1. Rules (CLAUDE.md) — loaded in FULL on every single turn!
  const rules = [];
  const globalClaudeMd = path.join(claudeDir, "CLAUDE.md");
  const globalText = readTextSafe(globalClaudeMd);
  if (globalText !== null) {
    const tokens = estimateTokens(globalText);
    rules.push({
      name: "Global CLAUDE.md",
      scope: "global",
      chars: globalText.length,
      tokens,
      bloated: tokens > 1200,
    });
  }
  if (projectDir) {
    const projClaudeMd = path.join(projectDir, "CLAUDE.md");
    const projText = readTextSafe(projClaudeMd);
    if (projText !== null) {
      const tokens = estimateTokens(projText);
      rules.push({
        name: `Project CLAUDE.md (${path.basename(projectDir)})`,
        scope: "project",
        chars: projText.length,
        tokens,
        bloated: tokens > 1800,
      });
    }
  }

  // 2. Skills, Agents & Commands
  const skills = [
    ...listMarkdownItems(path.join(claudeDir, "skills"), "skill").map((x) => ({ ...x, scope: "global" })),
    ...(projectDir
      ? listMarkdownItems(path.join(projectDir, ".claude", "skills"), "skill").map((x) => ({ ...x, scope: "project" }))
      : []),
  ];
  const agents = [
    ...listMarkdownItems(path.join(claudeDir, "agents"), "agent").map((x) => ({ ...x, scope: "global" })),
    ...(projectDir
      ? listMarkdownItems(path.join(projectDir, ".claude", "agents"), "agent").map((x) => ({ ...x, scope: "project" }))
      : []),
  ];
  const commands = [
    ...listMarkdownItems(path.join(claudeDir, "commands"), "command").map((x) => ({ ...x, scope: "global" })),
    ...(projectDir
      ? listMarkdownItems(path.join(projectDir, ".claude", "commands"), "command").map((x) => ({ ...x, scope: "project" }))
      : []),
  ];

  // 3. MCP Servers across Claude Code (~/.claude.json, project .mcp.json) + Claude Desktop
  const usageScan = scanTranscriptToolUsage(claudeDir, nowMs, 30);
  const mcpServers = [];
  const seenNames = new Map();

  const registerMcpMap = (obj, scope) => {
    const servers = obj?.mcpServers;
    if (!servers || typeof servers !== "object") return;
    for (const [name, cfg] of Object.entries(servers)) {
      if (!cfg || typeof cfg !== "object") continue;
      const calls30d = usageScan.mcpCallsByServer.get(name) || 0;
      const duplicate = seenNames.has(name);
      seenNames.set(name, (seenNames.get(name) || 0) + 1);
      // Claude-turbo's code-lens has 10 compact model-visible tools (~420 tokens)
      const estTokens = name === "code-lens" ? 420 : EST_TOKENS_PER_MCP_SERVER;
      mcpServers.push({
        name,
        scope,
        calls30d,
        unused: calls30d === 0 && usageScan.scannedSessions > 0,
        duplicate,
        estStartupTokens: estTokens,
      });
    }
  };

  registerMcpMap(readJsonSafe(path.join(homeDir, ".claude.json")), "claude-code-global");
  if (projectDir) {
    registerMcpMap(readJsonSafe(path.join(projectDir, ".mcp.json")), "project");
  }
  if (includeDesktop) {
    const deskPaths = options.desktopConfigPaths || getDesktopConfigPaths(homeDir);
    for (const dp of deskPaths) {
      const parsed = readJsonSafe(dp);
      if (parsed) {
        registerMcpMap(parsed, "claude-desktop");
        break; // Avoid double counting classic + MSIX copies
      }
    }
  }

  // Deduplicate exact same server declared in both Claude Code & Desktop when estimating Claude Code baseline
  const codeMcpNames = new Set();
  let mcpStartupTokens = 0;
  for (const s of mcpServers) {
    if (s.scope === "claude-desktop") continue;
    if (!codeMcpNames.has(s.name)) {
      codeMcpNames.add(s.name);
      mcpStartupTokens += s.estStartupTokens;
    }
  }

  const rulesTokens = rules.reduce((s, r) => s + r.tokens, 0);
  const skillsTokens = skills.reduce((s, x) => s + x.startupTokens, 0);
  const agentsTokens = agents.reduce((s, x) => s + x.startupTokens, 0);
  const commandsTokens = commands.reduce((s, x) => s + x.startupTokens, 0);
  const baselineTokens = rulesTokens + mcpStartupTokens + skillsTokens + agentsTokens + commandsTokens;

  // 4. Settings deny rules & stale handoff check
  const settings = readJsonSafe(path.join(claudeDir, "settings.json")) || {};
  const denyCount = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny.length : 0;
  let staleHandoffHours = null;
  if (projectDir) {
    const hPath = path.join(projectDir, ".claude-turbo-handoff.md");
    if (fs.existsSync(hPath)) {
      try {
        const ageHrs = (nowMs - fs.statSync(hPath).mtimeMs) / 3600_000;
        if (ageHrs > 48) staleHandoffHours = Math.round(ageHrs);
      } catch {
        // ignore
      }
    }
  }

  // 5. Ranked non-destructive recommendations
  const recommendations = [];
  const unusedMcps = mcpServers.filter((m) => m.unused && m.scope !== "claude-desktop");
  if (unusedMcps.length > 0) {
    const sav = unusedMcps.reduce((s, m) => s + m.estStartupTokens, 0);
    recommendations.push({
      severity: unusedMcps.length >= 2 ? "warn" : "info",
      title: `${unusedMcps.length} MCP server(s) unused in the last 30 days`,
      detail: `Servers with 0 logged calls: ${unusedMcps.map((m) => m.name).join(", ")}. Removing unused MCP servers saves ~${sav} tokens on EVERY turn.`,
      estSavingsPerTurn: sav,
      fixHint: `Inspect ~/.claude.json -> mcpServers and remove unused entries (or keep only per-project in .mcp.json).`,
    });
  }

  const bloatedRules = rules.filter((r) => r.bloated);
  for (const r of bloatedRules) {
    const excess = Math.max(0, r.tokens - 900);
    recommendations.push({
      severity: "warn",
      title: `${r.name} is large (~${r.tokens.toLocaleString()} tokens/turn)`,
      detail: `CLAUDE.md loads into every single message. Trimming verbose rules or moving reference docs into on-demand skills saves ~${excess.toLocaleString()} tokens per turn.`,
      estSavingsPerTurn: excess,
      fixHint: `Keep CLAUDE.md under ~1,000 tokens; run \`node cli/turbo.mjs init-project\` for a lean template.`,
    });
  }

  const bloatedSkills = skills.filter((s) => s.bloated);
  if (bloatedSkills.length > 0) {
    recommendations.push({
      severity: "info",
      title: `${bloatedSkills.length} skill(s) have large descriptions or bodies`,
      detail: `Check: ${bloatedSkills.slice(0, 4).map((s) => `${s.name} (${s.startupTokens}t header / ${s.bodyTokens}t body)`).join(", ")}.`,
      estSavingsPerTurn: bloatedSkills.reduce((s, x) => s + Math.max(0, x.startupTokens - 60), 0),
      fixHint: `Shorten YAML \`description:\` lines in SKILL.md to 1 concise sentence.`,
    });
  }

  if (usageScan.duplicateReadsFound >= 5) {
    recommendations.push({
      severity: "info",
      title: `${usageScan.duplicateReadsFound} repeated file reads detected in recent transcripts`,
      detail: `Keep Duplicate-Read Guard enabled in claude-turbo so unchanged files aren't re-sent into context.`,
      estSavingsPerTurn: Math.min(4000, usageScan.duplicateReadsFound * 250),
      fixHint: `Ensure Duplicate-Read Guard is ON in claude-turbo Dashboard -> Controls.`,
    });
  }

  if (denyCount === 0) {
    recommendations.push({
      severity: "warn",
      title: "No Read deny rules configured in ~/.claude/settings.json",
      detail: "Without deny rules for node_modules/.git/build artifacts, Claude may accidentally waste thousands of tokens scanning vendor directories.",
      estSavingsPerTurn: 1200,
      fixHint: "Run `node cli/turbo.mjs install --global` to install safe non-blocking noise deny rules.",
    });
  }

  if (staleHandoffHours !== null) {
    recommendations.push({
      severity: "info",
      title: `Stale handoff checkpoint (${staleHandoffHours}h old)`,
      detail: ".claude-turbo-handoff.md is over 48 hours old. Archive or delete it if you finished that task.",
      estSavingsPerTurn: 200,
      fixHint: "Delete .claude-turbo-handoff.md once its checklist items are complete.",
    });
  }

  if (recommendations.length === 0) {
    recommendations.push({
      severity: "good",
      title: "Lean startup footprint — no major bloat found!",
      detail: `Your fixed startup tax (~${baselineTokens.toLocaleString()} tokens/turn) is clean and well-optimized.`,
      estSavingsPerTurn: 0,
      fixHint: "Keep using code-lens & /handoff to maintain crisp context hygiene.",
    });
  }

  recommendations.sort((a, b) => (b.estSavingsPerTurn || 0) - (a.estSavingsPerTurn || 0));

  // Health score (0-100): penalize high fixed startup tax, unused MCPs, bloated CLAUDE.md
  let score = 100;
  if (baselineTokens > 2500) score -= Math.min(35, Math.round((baselineTokens - 2500) / 180));
  score -= Math.min(25, unusedMcps.length * 9);
  score -= Math.min(20, bloatedRules.length * 12);
  if (denyCount === 0) score -= 10;
  score = Math.max(15, Math.min(100, score));
  const grade = score >= 92 ? "A+" : score >= 84 ? "A" : score >= 75 ? "B+" : score >= 65 ? "B" : score >= 50 ? "C" : "D";

  // Tailored /compact focus suggestion (inspired by claude-crusts)
  const suggestedCompactCmd =
    '/compact focus "Keep current task goal, modified file paths, active root-cause findings, and pending test results; drop stale file reads and superseded command logs."';

  return {
    version: TURBO_VERSION,
    auditedAt: new Date(nowMs).toISOString(),
    scannedSessions30d: usageScan.scannedSessions,
    baselineTokens,
    breakdown: {
      rules: rulesTokens,
      mcpServers: mcpStartupTokens,
      skills: skillsTokens,
      agents: agentsTokens,
      commands: commandsTokens,
    },
    healthScore: score,
    grade,
    counts: {
      rules: rules.length,
      mcpServers: seenNames.size,
      mcpServerEntries: mcpServers.length,
      unusedMcpServers: unusedMcps.length,
      skills: skills.length,
      agents: agents.length,
      commands: commands.length,
      denyRules: denyCount,
      duplicateReads30d: usageScan.duplicateReadsFound,
    },
    rules,
    mcpServers: mcpServers.sort((a, b) => Number(b.unused) - Number(a.unused) || b.calls30d - a.calls30d),
    skills,
    agents,
    commands,
    recommendations,
    suggestedCompactCmd,
  };
}

export function buildDemoBloatAudit() {
  return {
    version: TURBO_VERSION,
    isDemo: true,
    auditedAt: new Date().toISOString(),
    scannedSessions30d: 18,
    baselineTokens: 2140,
    breakdown: {
      rules: 340,
      mcpServers: 1320,
      skills: 260,
      agents: 180,
      commands: 40,
    },
    healthScore: 86,
    grade: "A",
    counts: {
      rules: 2,
      mcpServers: 3,
      unusedMcpServers: 1,
      skills: 5,
      agents: 3,
      commands: 1,
      denyRules: 11,
      duplicateReads30d: 4,
    },
    rules: [
      { name: "Global CLAUDE.md", scope: "global", chars: 760, tokens: 190, bloated: false },
      { name: "Project CLAUDE.md (my-web-app)", scope: "project", chars: 600, tokens: 150, bloated: false },
    ],
    mcpServers: [
      { name: "code-lens", scope: "claude-code-global", calls30d: 142, unused: false, duplicate: false, estStartupTokens: 420 },
      { name: "github-mcp", scope: "claude-code-global", calls30d: 29, unused: false, duplicate: false, estStartupTokens: 450 },
      { name: "legacy-jira-mcp", scope: "claude-code-global", calls30d: 0, unused: true, duplicate: false, estStartupTokens: 450 },
    ],
    skills: [
      { name: "plan-first", kind: "skill", scope: "global", startupTokens: 54, bodyTokens: 320, bloated: false },
      { name: "smart-debug", kind: "skill", scope: "global", startupTokens: 52, bodyTokens: 310, bloated: false },
      { name: "audit-diff", kind: "skill", scope: "global", startupTokens: 50, bodyTokens: 290, bloated: false },
      { name: "handoff", kind: "skill", scope: "global", startupTokens: 55, bodyTokens: 340, bloated: false },
      { name: "turbo-stats", kind: "skill", scope: "global", startupTokens: 49, bodyTokens: 220, bloated: false },
    ],
    agents: [
      { name: "scout", kind: "agent", scope: "global", startupTokens: 62, bodyTokens: 280, bloated: false },
      { name: "verifier", kind: "agent", scope: "global", startupTokens: 58, bodyTokens: 240, bloated: false },
      { name: "reviewer", kind: "agent", scope: "global", startupTokens: 60, bodyTokens: 290, bloated: false },
    ],
    commands: [{ name: "deploy-check", kind: "command", scope: "project", startupTokens: 40, bodyTokens: 160, bloated: false }],
    recommendations: [
      {
        severity: "info",
        title: "1 MCP server(s) unused in the last 30 days",
        detail: "Servers with 0 logged calls: legacy-jira-mcp. Removing unused MCP servers saves ~450 tokens on EVERY turn.",
        estSavingsPerTurn: 450,
        fixHint: "Inspect ~/.claude.json -> mcpServers and remove unused entries (or keep only per-project in .mcp.json).",
      },
    ],
    suggestedCompactCmd:
      '/compact focus "Keep current task goal, modified file paths, active root-cause findings, and pending test results; drop stale file reads and superseded command logs."',
  };
}
