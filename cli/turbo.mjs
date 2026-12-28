#!/usr/bin/env node
// claude-turbo CLI: install, uninstall, ui, stats, doctor, benchmark

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compressOutput } from "../lib/cmd-compress.mjs";
import { buildRepoMap, extractOutline, formatOutline, readSymbolSlice } from "../lib/code-analyzer.mjs";
import { PLUGIN_ROOT, estimateTokens, getMetricsPath } from "../lib/config.mjs";
import { buildDashboardSnapshot, getClaudeConfigDir } from "../lib/usage-scanner.mjs";
import { startDashboardServer } from "../ui/server.mjs";

const CLAUDE_MD_START = "<!-- claude-turbo:start -->";
const CLAUDE_MD_END = "<!-- claude-turbo:end -->";
const MANAGED_AGENTS = ["scout.md", "verifier.md", "reviewer.md"];
const MANAGED_SKILLS = ["plan-first", "smart-debug", "handoff", "audit-diff", "turbo-stats"];

function normSlash(p) {
  return p.replace(/\\/g, "/");
}

function fmtTok(n) {
  n = Number(n) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function bar(usedPct, width = 18) {
  const c = Math.max(0, Math.min(100, Number(usedPct) || 0));
  const f = Math.round((c / 100) * width);
  return "█".repeat(f) + "░".repeat(width - f);
}

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function backupFile(filePath, dryRun) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const bak = `${filePath}.bak-${stamp}`;
  if (!dryRun) {
    fs.copyFileSync(filePath, bak);
  }
  return bak;
}

function writeJsonFile(filePath, data, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function copyDirRecursive(src, dest, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) copyDirRecursive(s, d, dryRun);
    else fs.copyFileSync(s, d);
  }
}

function isTurboHookEntry(entry) {
  const list = entry?.hooks || [];
  return list.some(
    (h) =>
      typeof h?.command === "string" &&
      (h.command.includes("claude-turbo") ||
        h.command.includes("auto-router.mjs") ||
        h.command.includes("pre-tool-guard.mjs") ||
        h.command.includes("session-orient.mjs") ||
        h.command.includes("post-tool-monitor.mjs") ||
        h.command.includes("pre-compact.mjs"))
  );
}

function buildResolvedHooks() {
  const root = normSlash(PLUGIN_ROOT);
  return {
    SessionStart: [
      {
        matcher: "",
        hooks: [{ type: "command", command: `node "${root}/hooks/session-orient.mjs"`, timeout: 10 }],
      },
    ],
    UserPromptSubmit: [
      {
        matcher: "",
        hooks: [{ type: "command", command: `node "${root}/hooks/auto-router.mjs"`, timeout: 5 }],
      },
    ],
    PreToolUse: [
      {
        matcher: "Read|Bash|Grep",
        hooks: [{ type: "command", command: `node "${root}/hooks/pre-tool-guard.mjs"`, timeout: 10 }],
      },
    ],
    PostToolUse: [
      {
        matcher: "Bash|Read|Grep|Edit|Write",
        hooks: [{ type: "command", command: `node "${root}/hooks/post-tool-monitor.mjs"`, timeout: 5 }],
      },
    ],
    PreCompact: [
      {
        matcher: "",
        hooks: [{ type: "command", command: `node "${root}/hooks/pre-compact.mjs"`, timeout: 10 }],
      },
    ],
  };
}

function upsertClaudeMdBlock(existingText, blockText) {
  const startIdx = existingText.indexOf(CLAUDE_MD_START);
  const endIdx = existingText.indexOf(CLAUDE_MD_END);
  const cleanBlock = blockText.trim();
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existingText.slice(0, startIdx).trimEnd();
    const after = existingText.slice(endIdx + CLAUDE_MD_END.length).trimStart();
    return [before, cleanBlock, after].filter(Boolean).join("\n\n") + "\n";
  }
  const trimmed = existingText.trim();
  return trimmed ? `${trimmed}\n\n${cleanBlock}\n` : `${cleanBlock}\n`;
}

function removeClaudeMdBlock(existingText) {
  const startIdx = existingText.indexOf(CLAUDE_MD_START);
  const endIdx = existingText.indexOf(CLAUDE_MD_END);
  if (startIdx < 0 || endIdx <= startIdx) return existingText;
  const before = existingText.slice(0, startIdx).trimEnd();
  const after = existingText.slice(endIdx + CLAUDE_MD_END.length).trimStart();
  const joined = [before, after].filter(Boolean).join("\n\n");
  return joined ? joined + "\n" : "";
}

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

function getDefaultDesktopConfigPath(homeDir) {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Claude", "claude_desktop_config.json");
  }
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  return path.join(homeDir, ".config", "Claude", "claude_desktop_config.json");
}

function resolveInstallTargets(flags) {
  if (flags.project && typeof flags.project === "string") {
    const projRoot = path.resolve(flags.project);
    const claudeDir = path.join(projRoot, ".claude");
    return {
      mode: "project",
      rootDir: projRoot,
      claudeDir,
      settingsPath: path.join(claudeDir, "settings.json"),
      claudeMdPath: path.join(projRoot, "CLAUDE.md"),
      mcpPath: path.join(projRoot, ".mcp.json"),
      desktopConfigPath: null,
      agentsDir: path.join(claudeDir, "agents"),
      skillsDir: path.join(claudeDir, "skills"),
    };
  }
  const claudeDir = flags["claude-dir"] ? path.resolve(flags["claude-dir"]) : getClaudeConfigDir();
  const homeDir = flags["home-dir"] ? path.resolve(flags["home-dir"]) : os.homedir();
  const desktopConfigPath = flags["desktop-config"]
    ? path.resolve(flags["desktop-config"])
    : getDefaultDesktopConfigPath(homeDir);
  return {
    mode: "global",
    rootDir: homeDir,
    claudeDir,
    settingsPath: path.join(claudeDir, "settings.json"),
    claudeMdPath: path.join(claudeDir, "CLAUDE.md"),
    mcpPath: path.join(homeDir, ".claude.json"),
    desktopConfigPath,
    agentsDir: path.join(claudeDir, "agents"),
    skillsDir: path.join(claudeDir, "skills"),
  };
}

function cmdInstall(flags) {
  const dryRun = Boolean(flags["dry-run"]);
  const targets = resolveInstallTargets(flags);
  const actions = [];

  console.log(`⚡ claude-turbo install (${targets.mode}${dryRun ? " — DRY RUN" : ""})`);
  console.log(`   Plugin root : ${PLUGIN_ROOT}`);
  console.log(`   Target dir  : ${targets.claudeDir}\n`);

  // 1. Merge settings.json (permissions.deny + hooks + statusLine)
  const settings = readJsonSafe(targets.settingsPath, {});
  const denyTemplate = readJsonSafe(path.join(PLUGIN_ROOT, "templates", "settings.deny.json"), {});
  const denyRules = denyTemplate.permissions?.deny || [];

  settings.permissions = settings.permissions || {};
  const existingDeny = Array.isArray(settings.permissions.deny) ? settings.permissions.deny : [];
  settings.permissions.deny = Array.from(new Set([...existingDeny, ...denyRules]));

  settings.hooks = settings.hooks || {};
  const resolvedHooks = buildResolvedHooks();
  for (const [eventName, entries] of Object.entries(resolvedHooks)) {
    const prev = Array.isArray(settings.hooks[eventName]) ? settings.hooks[eventName] : [];
    const cleaned = prev.filter((e) => !isTurboHookEntry(e));
    settings.hooks[eventName] = [...cleaned, ...entries];
  }

  if (!flags["no-statusline"]) {
    settings.statusLine = {
      type: "command",
      command: `node "${normSlash(PLUGIN_ROOT)}/hooks/statusline.mjs"`,
    };
  }

  const bakSettings = backupFile(targets.settingsPath, dryRun);
  writeJsonFile(targets.settingsPath, settings, dryRun);
  actions.push(`Updated ${targets.settingsPath} (hooks, deny rules${flags["no-statusline"] ? "" : ", live statusLine"})${bakSettings ? ` [backup: ${path.basename(bakSettings)}]` : ""}`);

  // 2. Copy agents & skills
  for (const agentFile of MANAGED_AGENTS) {
    const src = path.join(PLUGIN_ROOT, "agents", agentFile);
    const dst = path.join(targets.agentsDir, agentFile);
    if (!dryRun) {
      fs.mkdirSync(targets.agentsDir, { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
  actions.push(`Installed ${MANAGED_AGENTS.length} subagents -> ${targets.agentsDir}`);

  for (const skillName of MANAGED_SKILLS) {
    copyDirRecursive(path.join(PLUGIN_ROOT, "skills", skillName), path.join(targets.skillsDir, skillName), dryRun);
  }
  actions.push(`Installed ${MANAGED_SKILLS.length} skills -> ${targets.skillsDir}`);

  // 3. Register code-lens MCP server (Claude Code + Claude Desktop App)
  if (!flags["no-mcp"]) {
    const mcpCfg = readJsonSafe(targets.mcpPath, {});
    mcpCfg.mcpServers = mcpCfg.mcpServers || {};
    mcpCfg.mcpServers["code-lens"] = {
      type: "stdio",
      command: "node",
      args: [normSlash(path.join(PLUGIN_ROOT, "mcp", "code-lens.mjs"))],
    };
    const bakMcp = backupFile(targets.mcpPath, dryRun);
    writeJsonFile(targets.mcpPath, mcpCfg, dryRun);
    actions.push(`Registered MCP server 'code-lens' in ${targets.mcpPath}${bakMcp ? ` [backup: ${path.basename(bakMcp)}]` : ""}`);

    if (targets.desktopConfigPath && !flags["no-desktop"]) {
      const desktopCfg = readJsonSafe(targets.desktopConfigPath, {});
      desktopCfg.mcpServers = desktopCfg.mcpServers || {};
      desktopCfg.mcpServers["code-lens"] = {
        command: process.execPath,
        args: [path.join(PLUGIN_ROOT, "mcp", "code-lens.mjs")],
      };
      const bakDesk = backupFile(targets.desktopConfigPath, dryRun);
      writeJsonFile(targets.desktopConfigPath, desktopCfg, dryRun);
      actions.push(
        `Registered MCP App 'code-lens' in Claude Desktop (${targets.desktopConfigPath})${bakDesk ? ` [backup: ${path.basename(bakDesk)}]` : ""}`
      );
    }
  }

  // 4. Upsert lean CLAUDE.md block
  if (!flags["no-claude-md"]) {
    const templateMd = fs.readFileSync(path.join(PLUGIN_ROOT, "templates", "CLAUDE.global.md"), "utf8");
    const prevMd = fs.existsSync(targets.claudeMdPath) ? fs.readFileSync(targets.claudeMdPath, "utf8") : "";
    const nextMd = upsertClaudeMdBlock(prevMd, templateMd);
    if (!dryRun) {
      if (fs.existsSync(targets.claudeMdPath)) backupFile(targets.claudeMdPath, dryRun);
      fs.mkdirSync(path.dirname(targets.claudeMdPath), { recursive: true });
      fs.writeFileSync(targets.claudeMdPath, nextMd, "utf8");
    }
    actions.push(`Updated lean efficiency rules in ${targets.claudeMdPath}`);
  }

  for (const a of actions) console.log(`  ✓ ${a}`);
  console.log(`\n${dryRun ? "Dry run complete (no files changed)." : "Installation complete!"}`);
  console.log(`Launch live usage UI anytime: node "${path.join(PLUGIN_ROOT, "cli", "turbo.mjs")}" ui --open`);
}

function cmdUninstall(flags) {
  const dryRun = Boolean(flags["dry-run"]);
  const targets = resolveInstallTargets(flags);

  console.log(`⚡ claude-turbo uninstall (${targets.mode}${dryRun ? " — DRY RUN" : ""})\n`);

  if (fs.existsSync(targets.settingsPath)) {
    const settings = readJsonSafe(targets.settingsPath, {});
    if (settings.hooks) {
      for (const [ev, list] of Object.entries(settings.hooks)) {
        if (Array.isArray(list)) {
          settings.hooks[ev] = list.filter((e) => !isTurboHookEntry(e));
          if (settings.hooks[ev].length === 0) delete settings.hooks[ev];
        }
      }
      if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
    }
    if (settings.statusLine?.command && settings.statusLine.command.includes("statusline.mjs")) {
      delete settings.statusLine;
    }
    writeJsonFile(targets.settingsPath, settings, dryRun);
    console.log(`  ✓ Removed claude-turbo hooks & statusLine from ${targets.settingsPath}`);
  }

  if (fs.existsSync(targets.mcpPath)) {
    const mcpCfg = readJsonSafe(targets.mcpPath, {});
    if (mcpCfg.mcpServers?.["code-lens"]) {
      delete mcpCfg.mcpServers["code-lens"];
      writeJsonFile(targets.mcpPath, mcpCfg, dryRun);
      console.log(`  ✓ Removed 'code-lens' MCP server from ${targets.mcpPath}`);
    }
  }

  if (targets.desktopConfigPath && fs.existsSync(targets.desktopConfigPath)) {
    const deskCfg = readJsonSafe(targets.desktopConfigPath, {});
    if (deskCfg.mcpServers?.["code-lens"]) {
      delete deskCfg.mcpServers["code-lens"];
      writeJsonFile(targets.desktopConfigPath, deskCfg, dryRun);
      console.log(`  ✓ Removed 'code-lens' MCP App from Claude Desktop (${targets.desktopConfigPath})`);
    }
  }

  if (fs.existsSync(targets.claudeMdPath)) {
    const prev = fs.readFileSync(targets.claudeMdPath, "utf8");
    const next = removeClaudeMdBlock(prev);
    if (next !== prev && !dryRun) {
      fs.writeFileSync(targets.claudeMdPath, next, "utf8");
    }
    console.log(`  ✓ Removed claude-turbo block from ${targets.claudeMdPath}`);
  }

  for (const agentFile of MANAGED_AGENTS) {
    const p = path.join(targets.agentsDir, agentFile);
    if (fs.existsSync(p)) {
      if (!dryRun) fs.unlinkSync(p);
      console.log(`  ✓ Removed agent ${agentFile}`);
    }
  }

  for (const skillName of MANAGED_SKILLS) {
    const p = path.join(targets.skillsDir, skillName);
    if (fs.existsSync(p)) {
      if (!dryRun) fs.rmSync(p, { recursive: true, force: true });
      console.log(`  ✓ Removed skill ${skillName}`);
    }
  }

  console.log(`\n${dryRun ? "Dry run complete." : "Uninstall complete."}`);
}

function cmdStats(flags) {
  if (flags.reset) {
    const mp = getMetricsPath();
    if (fs.existsSync(mp)) fs.unlinkSync(mp);
    console.log("Cleared claude-turbo savings metrics.");
    return;
  }

  const snap = buildDashboardSnapshot();
  if (flags.json) {
    console.log(JSON.stringify(snap, null, 2));
    return;
  }

  const ctx = snap.activeContext;
  const q5 = snap.quotas.fiveHour;
  const q7 = snap.quotas.sevenDay;
  const mb = snap.quotas.monthlyBudget;

  console.log("⚡ claude-turbo — Usage & Remaining Quota Summary\n");
  console.log(`Active Context : ${bar(ctx.usedPercent)} ${ctx.usedPercent}% used | ${fmtTok(ctx.remainingTokens)} left (${ctx.model})`);
  console.log(`5-Hour Quota   : ${bar(q5.usedPercent)} ${q5.usedPercent}% used | ${q5.remainingPercent}% left (~${fmtTok(q5.remainingTokensEst)})`);
  if (snap.burnRate?.message) {
    console.log(`Burn Forecast  : ${snap.burnRate.message} (~${fmtTok(snap.burnRate.tokensPerHour)}/hr)`);
  }
  console.log(`7-Day Quota    : ${bar(q7.usedPercent)} ${q7.usedPercent}% used | ${q7.remainingPercent}% left (~${fmtTok(q7.remainingTokensEst)})`);
  console.log(`Monthly Budget : ${bar(mb.usedPercent)} $${mb.usedUsd.toFixed(2)} / $${mb.limitUsd.toFixed(2)} | $${mb.remainingUsd.toFixed(2)} left\n`);

  console.log("Consumption:");
  console.log(`  Today   : ${fmtTok(snap.windows.today.totalTokens)} tokens | Cache hit ${snap.windows.today.cacheHitRate}% | ~$${snap.windows.today.costUsd.toFixed(2)}`);
  console.log(`  7 Days  : ${fmtTok(snap.windows.sevenDay.totalTokens)} tokens | Cache hit ${snap.windows.sevenDay.cacheHitRate}% | ~$${snap.windows.sevenDay.costUsd.toFixed(2)}`);
  console.log(`  30 Days : ${fmtTok(snap.windows.thirtyDay.totalTokens)} tokens | Cache hit ${snap.windows.thirtyDay.cacheHitRate}% | ~$${snap.windows.thirtyDay.costUsd.toFixed(2)}\n`);

  console.log(`Tokens Saved by claude-turbo: ${fmtTok(snap.savings.totalSavedTokens)} (~$${snap.savings.estimatedUsdSaved.toFixed(3)} saved)`);
  for (const [k, v] of Object.entries(snap.savings.byKind)) {
    console.log(`  - ${k}: ${v.count}x (+${fmtTok(v.savedTokens)} tokens saved)`);
  }
  console.log(`\nLive Web UI: node "${path.join(PLUGIN_ROOT, "cli", "turbo.mjs")}" ui --open`);
}

function cmdDoctor() {
  console.log("⚡ claude-turbo doctor\n");
  let failed = 0;
  const check = (label, ok, detail = "") => {
    console.log(`  ${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
    if (!ok) failed++;
  };

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  check("Node.js runtime", nodeMajor >= 18, `v${process.versions.node}`);

  for (const rel of [
    ".claude-plugin/plugin.json",
    ".mcp.json",
    "hooks/hooks.json",
    "config.default.json",
    "templates/settings.deny.json",
  ]) {
    try {
      JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, rel), "utf8"));
      check(`Manifest ${rel}`, true, "valid JSON");
    } catch (err) {
      check(`Manifest ${rel}`, false, err.message);
    }
  }

  // Live MCP handshake + MCP Apps UI resource test
  const mcpProbe = spawnSync(process.execPath, [path.join(PLUGIN_ROOT, "mcp", "code-lens.mjs")], {
    input:
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }) +
      "\n" +
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) +
      "\n" +
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://claude-turbo/dashboard" } }) +
      "\n",
    encoding: "utf8",
    timeout: 5000,
  });
  let mcpOk = false;
  let mcpAppOk = false;
  let toolCount = 0;
  if (mcpProbe.status === 0 && mcpProbe.stdout) {
    const lines = mcpProbe.stdout.trim().split(/\r?\n/);
    try {
      const r1 = JSON.parse(lines[0]);
      const r2 = JSON.parse(lines[1]);
      const r3 = JSON.parse(lines[2]);
      toolCount = r2?.result?.tools?.length || 0;
      const hasImpact = (r2?.result?.tools || []).some((t) => t.name === "impact_map");
      mcpOk = r1?.result?.serverInfo?.name === "code-lens" && toolCount >= 10 && hasImpact;
      const uiContent = r3?.result?.contents?.[0];
      mcpAppOk = uiContent?.mimeType === "text/html;profile=mcp-app" && String(uiContent?.text || "").includes("ui/initialize");
    } catch {
      mcpOk = false;
      mcpAppOk = false;
    }
  }
  check("MCP server code-lens handshake", mcpOk, `${toolCount} tools exposed (incl. impact_map)`);
  check("Claude Desktop MCP App UI resource", mcpAppOk, "ui://claude-turbo/dashboard ready");

  // Live statusLine probe
  const stProbe = spawnSync(process.execPath, [path.join(PLUGIN_ROOT, "hooks", "statusline.mjs")], {
    input: JSON.stringify({
      model: { display_name: "Sonnet" },
      context_window: { used_percentage: 25, context_window_size: 200000 },
      rate_limits: { five_hour: { used_percentage: 10, resets_at: Math.floor(Date.now() / 1000) + 3600 } },
    }),
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, CLAUDE_TURBO_STATE_DIR: path.join(os.tmpdir(), "claude-turbo-doctor-state") },
  });
  check("Live statusLine HUD script", stProbe.status === 0 && stProbe.stdout.includes("150.0k left"), "rendered cleanly");

  console.log(`\n${failed === 0 ? "All checks passed!" : `${failed} check(s) failed.`}`);
  if (failed > 0) process.exit(1);
}

function cmdBenchmark(flags) {
  const targetDir = path.resolve(flags._[0] || PLUGIN_ROOT);
  console.log(`⚡ claude-turbo Token-Reduction Benchmark on ${targetDir}\n`);

  // 1. Codebase exploration: naive full read of JS/MJS/TS/PY files vs repo_map + file_outline + read_symbol
  const sourceFiles = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "dist", "build"].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(mjs|js|ts|tsx|py|go|rs)$/.test(ent.name)) sourceFiles.push(full);
    }
  }
  walk(targetDir);

  let naiveReadTokens = 0;
  let largestFile = null;
  let largestContent = "";
  for (const f of sourceFiles) {
    const content = fs.readFileSync(f, "utf8");
    naiveReadTokens += estimateTokens(content);
    if (content.length > largestContent.length) {
      largestContent = content;
      largestFile = f;
    }
  }

  const mapText = buildRepoMap(targetDir, { maxDepth: 4, maxFiles: 120, includeSymbols: true });
  const mapTokens = estimateTokens(mapText);

  const outline = largestFile ? extractOutline(largestContent, largestFile) : { symbols: [] };
  const outlineText = largestFile ? formatOutline(outline) : "";
  const sampleSym = outline.symbols.find((s) => s.kind === "fn" || s.kind === "class")?.name;
  const symSlice = largestFile && sampleSym ? readSymbolSlice(largestContent, largestFile, { symbol: sampleSym }) : { text: "" };
  const smartReadTokens = mapTokens + estimateTokens(outlineText) + estimateTokens(symSlice.text);
  const readReduction = naiveReadTokens > 0 ? Math.round(((naiveReadTokens - smartReadTokens) / naiveReadTokens) * 100) : 0;

  // 2. Simulated noisy test run (200 passing tests + ANSI)
  const rawTestLog = [
    ...Array.from({ length: 180 }, (_, i) => `\x1b[32m✓\x1b[0m tests/module_${i % 12}.test.ts > handles scenario #${i + 1} (${(i % 9) + 1}ms)`),
    "",
    " Test Files  12 passed (12)",
    "      Tests  180 passed (180)",
    "   Duration  1.42s",
  ].join("\n");
  const compTest = compressOutput(rawTestLog, { kind: "test", exitCode: 0 });
  const testRawTok = estimateTokens(rawTestLog);
  const testCompTok = estimateTokens(compTest.text);
  const testReduction = Math.round(((testRawTok - testCompTok) / testRawTok) * 100);

  // 3. Simulated git diff with huge lockfile
  const rawDiff = [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "@@ -10,4 +10,5 @@ export function verifyToken(token: string) {",
    "-  if (!token) return false;",
    "+  if (!token || token.length < 10) return false;",
    "diff --git a/package-lock.json b/package-lock.json",
    ...Array.from({ length: 240 }, (_, i) => `+    "dep-${i}": { "version": "1.0.${i}", "integrity": "sha512-abcdef0123456789" },`),
  ].join("\n");
  const compDiff = compressOutput(rawDiff, { kind: "git-diff", exitCode: 0 });
  const diffRawTok = estimateTokens(rawDiff);
  const diffCompTok = estimateTokens(compDiff.text);
  const diffReduction = Math.round(((diffRawTok - diffCompTok) / diffRawTok) * 100);

  console.log(`1. Codebase Navigation (${sourceFiles.length} source files):`);
  console.log(`   Naive full reads            : ~${fmtTok(naiveReadTokens)} tokens`);
  console.log(`   code-lens (map+outline+sym) : ~${fmtTok(smartReadTokens)} tokens  ->  ${readReduction}% saved!\n`);

  console.log("2. Passing Test Suite Output (180 tests + ANSI):");
  console.log(`   Raw stdout                  : ~${fmtTok(testRawTok)} tokens`);
  console.log(`   claude-turbo compressed     : ~${fmtTok(testCompTok)} tokens  ->  ${testReduction}% saved!\n`);

  console.log("3. Git Diff with Lockfile Noise:");
  console.log(`   Raw git diff                : ~${fmtTok(diffRawTok)} tokens`);
  console.log(`   claude-turbo compressed     : ~${fmtTok(diffCompTok)} tokens  ->  ${diffReduction}% saved!`);
}

function openUrlInBrowser(url) {
  if (process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}

async function cmdUi(flags) {
  const port = flags.port ? Number(flags.port) : Number(process.env.PORT || 4319);
  const targetUrl = `http://127.0.0.1:${port}`;

  try {
    const { url } = await startDashboardServer({ port });
    console.log(`⚡ claude-turbo Token & Quota Dashboard running at ${url}`);
    console.log(`   Reading transcripts from: ${path.join(getClaudeConfigDir(), "projects")}`);
    console.log("   Press Ctrl+C to stop.");
    if (flags.open) openUrlInBrowser(url);
  } catch (err) {
    if (err && err.code === "EADDRINUSE") {
      try {
        const res = await fetch(`${targetUrl}/api/health`);
        const health = await res.json();
        if (health?.ok && health?.service === "claude-turbo-ui") {
          console.log(`⚡ claude-turbo Dashboard is already running at ${targetUrl}`);
          if (flags.open) {
            openUrlInBrowser(targetUrl);
            console.log("   Opened in your browser.");
          }
          return;
        }
      } catch {
        // Different process occupies the port
      }
    }
    throw err;
  }
}

function showHelp() {
  console.log(`⚡ claude-turbo — Token Optimizer & Live Usage Cockpit for Claude Code

Usage:
  node cli/turbo.mjs <command> [options]

Commands:
  ui [--port 4319] [--open]       Launch the live Token Usage & Remaining-Quota Web Dashboard
  stats [--json] [--reset]        Print current usage, remaining quota, and tokens saved
  install [--global]              Install hooks, code-lens MCP, subagents, skills, statusLine & CLAUDE.md
  install --project <dir>         Install into a single project instead of ~/.claude
          [--dry-run]             Preview install/uninstall without writing files
  uninstall [--global|--project]  Cleanly remove only claude-turbo entries
  doctor                          Verify manifests, MCP handshake, and statusLine health
  benchmark [dir]                 Measure real token reduction on any codebase
`);
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    showHelp();
    return;
  }
  if (sub === "install") return cmdInstall(flags);
  if (sub === "uninstall") return cmdUninstall(flags);
  if (sub === "stats") return cmdStats(flags);
  if (sub === "doctor") return cmdDoctor();
  if (sub === "benchmark") return cmdBenchmark(flags);
  if (sub === "ui") return await cmdUi(flags);

  console.error(`Unknown command: ${sub}\n`);
  showHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
