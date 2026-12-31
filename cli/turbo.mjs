#!/usr/bin/env node
// claude-turbo CLI: install, uninstall, ui, stats, doctor, benchmark

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBloatAudit } from "../lib/bloat-auditor.mjs";
import { compressOutput } from "../lib/cmd-compress.mjs";
import { buildRepoMap, extractOutline, findAndReadSymbols, formatOutline, readSymbolSlice } from "../lib/code-analyzer.mjs";
import { PLUGIN_ROOT, TURBO_VERSION, estimateTokens, getStateDir, pruneStaleSessions, resetAllMetrics, rotateMetricsIfNeeded } from "../lib/config.mjs";
import { generateContextReport } from "../lib/context-report.mjs";
import { applyModeAction, updateLocalLlmAction } from "../lib/dashboard-actions.mjs";
import { runDoctorChecks } from "../lib/doctor.mjs";
import { ensureDashboardRunning } from "../lib/ensure-dashboard.mjs";
import { getLocalLlmConfig, probeLocalLlm, runLocalOffload } from "../lib/local-llm.mjs";
import { generateLanFirewallBat, generateUnixWorkerSh, generateWindowsWorkerBat, getLanHostInfo } from "../lib/ollama-setup.mjs";
import { OPERATING_MODES } from "../lib/modes.mjs";
import { addProjectNote, readProjectMemory } from "../lib/project-memory.mjs";
import { optimizePrompt } from "../lib/prompt-optimizer.mjs";
import { buildDashboardSnapshot, getClaudeConfigDir } from "../lib/usage-scanner.mjs";
import { startDashboardServer } from "../ui/server.mjs";

const CLAUDE_MD_START = "<!-- claude-turbo:start -->";
const CLAUDE_MD_END = "<!-- claude-turbo:end -->";
const MANAGED_AGENT_MARKER = "<!-- claude-turbo:managed -->";
const MANAGED_AGENTS = ["scout.md", "verifier.md", "reviewer.md"];
const MANAGED_SKILLS = ["plan-first", "smart-debug", "handoff", "audit-diff", "turbo-stats", "turbo-browser"];

function isManagedAgentContent(text) {
  const s = String(text || "");
  return s.includes(MANAGED_AGENT_MARKER) || s.includes("mcp__code-lens__query_log");
}

function getBackupDir(targets) {
  return path.join(targets.claudeDir, ".claude-turbo-backups");
}

function pruneEmptyDirs(dirPath) {
  try {
    if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {
    // ignore
  }
}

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

const RUNTIME_EXCLUDE_DIRS = new Set([".git", "dist", "node_modules", ".vscode", ".idea"]);
const RUNTIME_EXCLUDE_FILES = /(?:\.zip|\.tgz|\.log|\.bak-.*|^\.claude-turbo-handoff\.md|^Thumbs\.db|^\.DS_Store)$/i;

function expandUserPath(rawPath) {
  const s = String(rawPath || "").trim().replace(/^["']|["']$/g, "");
  if (!s) return "";
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function sameDirPath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isChildDirPath(parentDir, candidateDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidateDir));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function copyRuntimeTree(srcDir, destDir, dryRun) {
  if (dryRun) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (RUNTIME_EXCLUDE_DIRS.has(ent.name)) continue;
      copyRuntimeTree(path.join(srcDir, ent.name), path.join(destDir, ent.name), dryRun);
    } else if (ent.isFile()) {
      if (RUNTIME_EXCLUDE_FILES.test(ent.name)) continue;
      fs.copyFileSync(path.join(srcDir, ent.name), path.join(destDir, ent.name));
    }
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

function buildResolvedHooks(installRoot = PLUGIN_ROOT) {
  const root = normSlash(installRoot);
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
        matcher: "Read|Bash|PowerShell|Grep|Edit|Write",
        hooks: [{ type: "command", command: `node "${root}/hooks/pre-tool-guard.mjs"`, timeout: 10 }],
      },
    ],
    PostToolUse: [
      {
        matcher: "Bash|PowerShell|Read|Grep|Edit|Write|mcp__claude-in-chrome__.*|mcp__Claude_Browser__.*|mcp__computer-use__.*|mcp__.*screenshot.*|mcp__.*browser.*",
        hooks: [{ type: "command", command: `node "${root}/hooks/post-tool-monitor.mjs"`, timeout: 5 }],
      },
    ],
    PostToolUseFailure: [
      {
        matcher: "Bash|PowerShell",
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

function getDefaultDesktopConfigPaths(homeDir) {
  const paths = [];
  if (process.platform === "win32") {
    // 1. Modern Windows MSIX Claude Desktop (%LOCALAPPDATA%\Claude-Data\claude_*\claude_desktop_config.json)
    const localApp = process.env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const claudeDataDir = path.join(localApp, "Claude-Data");
    if (fs.existsSync(claudeDataDir)) {
      try {
        for (const ent of fs.readdirSync(claudeDataDir, { withFileTypes: true })) {
          if (ent.isDirectory() && ent.name.toLowerCase().startsWith("claude")) {
            paths.push(path.join(claudeDataDir, ent.name, "claude_desktop_config.json"));
          }
        }
      } catch {
        // ignore
      }
    }
    // 2. Classic Electron Windows path (%APPDATA%\Claude\claude_desktop_config.json)
    const appData = process.env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    paths.push(path.join(appData, "Claude", "claude_desktop_config.json"));
  } else if (process.platform === "darwin") {
    paths.push(path.join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json"));
  } else {
    paths.push(path.join(homeDir, ".config", "Claude", "claude_desktop_config.json"));
  }
  return Array.from(new Set(paths));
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
      launchPath: path.join(claudeDir, "launch.json"),
      claudeMdPath: path.join(projRoot, "CLAUDE.md"),
      mcpPath: path.join(projRoot, ".mcp.json"),
      desktopConfigPaths: [],
      extraLaunchPaths: [],
      agentsDir: path.join(claudeDir, "agents"),
      skillsDir: path.join(claudeDir, "skills"),
    };
  }
  const claudeDir = flags["claude-dir"] ? path.resolve(flags["claude-dir"]) : getClaudeConfigDir();
  const homeDir = flags["home-dir"] ? path.resolve(flags["home-dir"]) : os.homedir();
  const desktopConfigPaths = flags["desktop-config"]
    ? [path.resolve(flags["desktop-config"])]
    : getDefaultDesktopConfigPaths(homeDir);
  const extraLaunchPaths = [];
  const coworkDir = path.join(homeDir, "Claude");
  if (!flags["claude-dir"] && fs.existsSync(coworkDir)) {
    extraLaunchPaths.push(path.join(coworkDir, ".claude", "launch.json"));
  }
  return {
    mode: "global",
    rootDir: homeDir,
    claudeDir,
    settingsPath: path.join(claudeDir, "settings.json"),
    launchPath: path.join(claudeDir, "launch.json"),
    claudeMdPath: path.join(claudeDir, "CLAUDE.md"),
    mcpPath: path.join(homeDir, ".claude.json"),
    desktopConfigPaths,
    extraLaunchPaths,
    agentsDir: path.join(claudeDir, "agents"),
    skillsDir: path.join(claudeDir, "skills"),
  };
}

function cmdInstall(flags) {
  const dryRun = Boolean(flags["dry-run"]);
  const targets = resolveInstallTargets(flags);
  const actions = [];

  // Optional custom --install-dir <path>: copy clean runtime files to user's chosen location
  // and point all Claude hooks, statusLine, MCP servers & launch.json there (universal & portable).
  let effectiveRoot = PLUGIN_ROOT;
  if (flags["install-dir"] && typeof flags["install-dir"] === "string") {
    const expanded = expandUserPath(flags["install-dir"]);
    if (!expanded) {
      throw new Error("--install-dir requires a valid folder path.");
    }
    const destDir = path.resolve(expanded);
    if (path.parse(destDir).root === destDir) {
      throw new Error(`Refusing to install directly into filesystem root "${destDir}". Choose a subfolder like "${path.join(destDir, "claude-turbo")}".`);
    }
    if (!sameDirPath(destDir, PLUGIN_ROOT)) {
      if (isChildDirPath(PLUGIN_ROOT, destDir)) {
        throw new Error(`Install folder "${destDir}" cannot be inside the source folder "${PLUGIN_ROOT}".`);
      }
      copyRuntimeTree(PLUGIN_ROOT, destDir, dryRun);
      effectiveRoot = destDir;
      actions.push(`Installed claude-turbo runtime -> ${destDir}`);
    }
  }

  console.log(`⚡ claude-turbo install (${targets.mode}${dryRun ? " — DRY RUN" : ""})`);
  console.log(`   Install dir : ${effectiveRoot}`);
  console.log(`   Target dir  : ${targets.claudeDir}\n`);

  // 1. Merge settings.json (permissions.deny + hooks + statusLine)
  const settings = readJsonSafe(targets.settingsPath, {});
  const denyTemplate = readJsonSafe(path.join(PLUGIN_ROOT, "templates", "settings.deny.json"), {});
  const denyRules = denyTemplate.permissions?.deny || [];

  settings.permissions = settings.permissions || {};
  const legacyBroadDeny = new Set([
    "Read(./dist/**)",
    "Read(./build/**)",
    "Read(./**/package-lock.json)",
    "Read(./**/yarn.lock)",
    "Read(./**/pnpm-lock.yaml)",
  ]);
  const existingDeny = (Array.isArray(settings.permissions.deny) ? settings.permissions.deny : []).filter(
    (r) => !legacyBroadDeny.has(r)
  );
  settings.permissions.deny = Array.from(new Set([...existingDeny, ...denyRules]));

  settings.hooks = settings.hooks || {};
  const resolvedHooks = buildResolvedHooks(effectiveRoot);
  for (const [eventName, entries] of Object.entries(resolvedHooks)) {
    const prev = Array.isArray(settings.hooks[eventName]) ? settings.hooks[eventName] : [];
    const cleaned = prev.filter((e) => !isTurboHookEntry(e));
    settings.hooks[eventName] = [...cleaned, ...entries];
  }

  const backupDir = getBackupDir(targets);

  if (!flags["no-statusline"]) {
    // Preserve any pre-existing user statusLine so uninstall can restore it cleanly
    const prevSl = settings.statusLine;
    const isPrevTurbo = typeof prevSl?.command === "string" && prevSl.command.includes("statusline.mjs");
    if (prevSl && !isPrevTurbo) {
      const slBackupPath = path.join(backupDir, "statusLine.json");
      if (!fs.existsSync(slBackupPath) && !dryRun) {
        writeJsonFile(slBackupPath, prevSl, dryRun);
      }
      actions.push(`Backed up pre-existing statusLine -> ${path.relative(targets.claudeDir, slBackupPath)}`);
    }
    settings.statusLine = {
      type: "command",
      command: `node "${normSlash(effectiveRoot)}/hooks/statusline.mjs"`,
    };
  }

  const bakSettings = backupFile(targets.settingsPath, dryRun);
  writeJsonFile(targets.settingsPath, settings, dryRun);
  actions.push(`Updated ${targets.settingsPath} (hooks, deny rules${flags["no-statusline"] ? "" : ", live statusLine"})${bakSettings ? ` [backup: ${path.basename(bakSettings)}]` : ""}`);

  // 2. Copy agents & skills (back up any pre-existing user-owned agent files before replacing)
  const backedUpAgents = [];
  for (const agentFile of MANAGED_AGENTS) {
    const src = path.join(PLUGIN_ROOT, "agents", agentFile);
    const dst = path.join(targets.agentsDir, agentFile);
    if (!dryRun) {
      fs.mkdirSync(targets.agentsDir, { recursive: true });
      if (fs.existsSync(dst)) {
        const prevContent = fs.readFileSync(dst, "utf8");
        if (!isManagedAgentContent(prevContent)) {
          const agentBak = path.join(backupDir, "agents", agentFile);
          if (!fs.existsSync(agentBak)) {
            fs.mkdirSync(path.dirname(agentBak), { recursive: true });
            fs.copyFileSync(dst, agentBak);
          }
          backedUpAgents.push(agentFile);
        }
      }
      fs.copyFileSync(src, dst);
    }
  }
  actions.push(
    `Installed ${MANAGED_AGENTS.length} subagents -> ${targets.agentsDir}` +
      (backedUpAgents.length > 0 ? ` (backed up pre-existing: ${backedUpAgents.join(", ")})` : "")
  );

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
      args: [normSlash(path.join(effectiveRoot, "mcp", "code-lens.mjs"))],
    };
    const bakMcp = backupFile(targets.mcpPath, dryRun);
    writeJsonFile(targets.mcpPath, mcpCfg, dryRun);
    actions.push(`Registered MCP server 'code-lens' in ${targets.mcpPath}${bakMcp ? ` [backup: ${path.basename(bakMcp)}]` : ""}`);

    if (targets.desktopConfigPaths.length > 0 && !flags["no-desktop"]) {
      for (const deskPath of targets.desktopConfigPaths) {
        const desktopCfg = readJsonSafe(deskPath, {});
        desktopCfg.mcpServers = desktopCfg.mcpServers || {};
        desktopCfg.mcpServers["code-lens"] = {
          command: process.execPath,
          args: [path.join(effectiveRoot, "mcp", "code-lens.mjs")],
        };
        const bakDesk = backupFile(deskPath, dryRun);
        writeJsonFile(deskPath, desktopCfg, dryRun);
        actions.push(
          `Registered MCP App 'code-lens' in Claude Desktop (${deskPath})${bakDesk ? ` [backup: ${path.basename(bakDesk)}]` : ""}`
        );
      }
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

  // 5. Register Claude Desktop Built-In Preview/Browser launch config (.claude/launch.json)
  if (!flags["no-launch"]) {
    const launchTargets = [targets.launchPath, ...(targets.extraLaunchPaths || [])].filter(Boolean);
    const cliAbs = normSlash(path.join(effectiveRoot, "cli", "turbo.mjs"));
    const turboLaunchEntry = {
      name: "claude-turbo",
      runtimeExecutable: "node",
      runtimeArgs: [cliAbs, "ui", "--port", "4319", "--keep-alive"],
      port: 4319,
      autoPort: false,
    };
    for (const lp of Array.from(new Set(launchTargets))) {
      const launchCfg = readJsonSafe(lp, { version: "0.0.1", configurations: [] });
      launchCfg.version = launchCfg.version || "0.0.1";
      const prevList = Array.isArray(launchCfg.configurations) ? launchCfg.configurations : [];
      launchCfg.configurations = [...prevList.filter((c) => c?.name !== "claude-turbo"), turboLaunchEntry];
      writeJsonFile(lp, launchCfg, dryRun);
      actions.push(`Registered Claude Preview browser launch config in ${lp}`);
    }
  }

  for (const a of actions) console.log(`  ✓ ${a}`);
  console.log(`\n${dryRun ? "Dry run complete (no files changed)." : "Installation complete!"}`);
  console.log(`Launch live usage UI anytime: node "${path.join(effectiveRoot, "cli", "turbo.mjs")}" ui --open`);
}

function cmdUninstall(flags) {
  const dryRun = Boolean(flags["dry-run"]);
  const targets = resolveInstallTargets(flags);

  console.log(`⚡ claude-turbo uninstall (${targets.mode}${dryRun ? " — DRY RUN" : ""})\n`);

  const backupDir = getBackupDir(targets);

  if (fs.existsSync(targets.settingsPath)) {
    const settings = readJsonSafe(targets.settingsPath, {});
    const denyTemplate = readJsonSafe(path.join(PLUGIN_ROOT, "templates", "settings.deny.json"), {});
    const managedDeny = new Set([
      ...(denyTemplate.permissions?.deny || []),
      "Read(./dist/**)",
      "Read(./build/**)",
      "Read(./**/package-lock.json)",
      "Read(./**/yarn.lock)",
      "Read(./**/pnpm-lock.yaml)",
    ]);
    if (Array.isArray(settings.permissions?.deny)) {
      settings.permissions.deny = settings.permissions.deny.filter((r) => !managedDeny.has(r));
      if (settings.permissions.deny.length === 0) delete settings.permissions.deny;
      if (Object.keys(settings.permissions).length === 0) delete settings.permissions;
    }
    if (settings.hooks) {
      for (const [ev, list] of Object.entries(settings.hooks)) {
        if (Array.isArray(list)) {
          settings.hooks[ev] = list.filter((e) => !isTurboHookEntry(e));
          if (settings.hooks[ev].length === 0) delete settings.hooks[ev];
        }
      }
      if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
    }
    let restoredStatusLine = false;
    if (settings.statusLine?.command && settings.statusLine.command.includes("statusline.mjs")) {
      const slBackupPath = path.join(backupDir, "statusLine.json");
      if (fs.existsSync(slBackupPath)) {
        try {
          settings.statusLine = JSON.parse(fs.readFileSync(slBackupPath, "utf8"));
          if (!dryRun) fs.unlinkSync(slBackupPath);
          restoredStatusLine = true;
        } catch {
          delete settings.statusLine;
        }
      } else {
        delete settings.statusLine;
      }
    }
    writeJsonFile(targets.settingsPath, settings, dryRun);
    console.log(
      `  ✓ Removed claude-turbo hooks & deny rules from ${targets.settingsPath}` +
        (restoredStatusLine ? " (restored previous statusLine)" : " & removed statusLine")
    );
  }

  if (fs.existsSync(targets.mcpPath)) {
    const mcpCfg = readJsonSafe(targets.mcpPath, {});
    if (mcpCfg.mcpServers?.["code-lens"]) {
      delete mcpCfg.mcpServers["code-lens"];
      writeJsonFile(targets.mcpPath, mcpCfg, dryRun);
      console.log(`  ✓ Removed 'code-lens' MCP server from ${targets.mcpPath}`);
    }
  }

  for (const deskPath of targets.desktopConfigPaths || []) {
    if (fs.existsSync(deskPath)) {
      const deskCfg = readJsonSafe(deskPath, {});
      if (deskCfg.mcpServers?.["code-lens"]) {
        delete deskCfg.mcpServers["code-lens"];
        writeJsonFile(deskPath, deskCfg, dryRun);
        console.log(`  ✓ Removed 'code-lens' MCP App from Claude Desktop (${deskPath})`);
      }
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
    const agentBak = path.join(backupDir, "agents", agentFile);
    if (fs.existsSync(agentBak)) {
      if (!dryRun) {
        fs.mkdirSync(targets.agentsDir, { recursive: true });
        fs.copyFileSync(agentBak, p);
        fs.unlinkSync(agentBak);
      }
      console.log(`  ✓ Restored pre-existing user agent ${agentFile}`);
    } else if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, "utf8");
      if (isManagedAgentContent(content)) {
        if (!dryRun) fs.unlinkSync(p);
        console.log(`  ✓ Removed agent ${agentFile}`);
      } else {
        console.log(`  ✓ Preserved user-owned agent ${agentFile}`);
      }
    }
  }
  if (!dryRun) {
    pruneEmptyDirs(path.join(backupDir, "agents"));
    pruneEmptyDirs(backupDir);
  }

  for (const skillName of MANAGED_SKILLS) {
    const p = path.join(targets.skillsDir, skillName);
    if (fs.existsSync(p)) {
      if (!dryRun) fs.rmSync(p, { recursive: true, force: true });
      console.log(`  ✓ Removed skill ${skillName}`);
    }
  }

  for (const lp of [targets.launchPath, ...(targets.extraLaunchPaths || [])].filter(Boolean)) {
    if (fs.existsSync(lp)) {
      const launchCfg = readJsonSafe(lp, {});
      if (Array.isArray(launchCfg.configurations)) {
        const filtered = launchCfg.configurations.filter((c) => c?.name !== "claude-turbo");
        if (filtered.length !== launchCfg.configurations.length) {
          if (filtered.length === 0) {
            if (!dryRun) fs.unlinkSync(lp);
          } else {
            launchCfg.configurations = filtered;
            writeJsonFile(lp, launchCfg, dryRun);
          }
          console.log(`  ✓ Removed claude-turbo Preview launch config from ${lp}`);
        }
      }
    }
  }

  console.log(`\n${dryRun ? "Dry run complete." : "Uninstall complete."}`);
}

function cmdStats(flags) {
  if (flags.reset) {
    resetAllMetrics();
    console.log("Cleared claude-turbo savings metrics and totals.");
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
  const eff = snap.efficiencyScore;

  console.log(`⚡ claude-turbo v${TURBO_VERSION} — Usage & Remaining Quota Summary${eff ? ` | Efficiency: ${eff.grade} (${eff.score}/100)` : ""}\n`);
  console.log(`Active Context : ${bar(ctx.usedPercent)} ${ctx.usedPercent}% used | ${fmtTok(ctx.remainingTokens)} / ${fmtTok(ctx.windowSize)} left${ctx.estTurnsLeft != null ? ` (~${ctx.estTurnsLeft} turns)` : ""} (${ctx.model})`);
  if (snap.promptCache) {
    const pc = snap.promptCache;
    const pcLabel =
      pc.status === "warm" || pc.status === "expiring"
        ? `Warm (${Math.max(1, Math.ceil((pc.remainingMs || 0) / 1000))}s left, ${pc.ttlLabel} TTL)`
        : pc.status === "cold"
          ? `Cold (next turn re-writes ~${fmtTok(pc.cachedContextTokens)})`
          : "Idle";
    const brk = pc.breaks30dCount > 0 ? ` | 30d cold breaks: ${pc.breaks30dCount} (~$${pc.breaks30dCostUsd.toFixed(2)})` : "";
    console.log(`Prompt Cache   : ${pcLabel}${brk}`);
  }
  const src5 = q5.source === "claude-desktop-live" ? "Desktop Live" : q5.source === "claude-live" ? "Live" : "Est.";
  console.log(`5-Hour Quota   : ${bar(q5.usedPercent)} ${q5.usedPercent}% used | ${q5.remainingPercent}% left (~${fmtTok(q5.remainingTokensEst)}${q5.estTurnsLeft != null ? `, ~${q5.estTurnsLeft} turns` : ""}) [${src5}]`);
  if (snap.burnRate?.message) {
    const rateTxt = snap.burnRate.pctPerHour ? `${snap.burnRate.pctPerHour}%/hr, ` : "";
    console.log(`Burn Forecast  : ${snap.burnRate.message} (${rateTxt}~${fmtTok(snap.burnRate.tokensPerHour)} eff/hr)`);
  }
  console.log(`7-Day Quota    : ${bar(q7.usedPercent)} ${q7.usedPercent}% used | ${q7.remainingPercent}% left (~${fmtTok(q7.remainingTokensEst)})`);
  if (mb.isSubscription) {
    console.log(`30-Day Value   : $${mb.usedUsd.toFixed(2)} API-equiv (${mb.valueMultiplier ?? 0}x your $${mb.limitUsd.toFixed(0)}/mo flat plan)\n`);
  } else {
    console.log(`Monthly Budget : ${bar(mb.usedPercent)} $${mb.usedUsd.toFixed(2)} / $${mb.limitUsd.toFixed(2)} | $${mb.remainingUsd.toFixed(2)} left\n`);
  }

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

function cmdDoctor(flags = {}) {
  const report = runDoctorChecks({ skipSubprocess: false });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exit(1);
    return;
  }
  console.log(`⚡ claude-turbo v${report.version} doctor\n`);
  for (const c of report.checks) {
    console.log(`  ${c.ok ? "✓" : "✗"} ${c.label}${c.detail ? ` — ${c.detail}` : ""}`);
  }
  console.log(`\n${report.ok ? "All core checks passed!" : "Some core checks failed."} (${report.passed}/${report.total})`);
  if (!report.ok) process.exit(1);
}

function cmdMode(flags) {
  const requested = flags._[0];
  if (!requested) {
    console.log("Available claude-turbo operating modes:\n");
    for (const m of Object.values(OPERATING_MODES)) {
      console.log(`  - ${m.id.padEnd(12)} : ${m.tagline}`);
    }
    console.log("\nUsage: node cli/turbo.mjs mode <balanced|max-savings|gentle>");
    return;
  }
  const snap = applyModeAction(requested);
  console.log(`✓ Switched claude-turbo mode to "${snap.mode}" (${OPERATING_MODES[snap.mode]?.tagline || ""})`);
}

function cmdInitProject(flags) {
  const dir = path.resolve(flags._[0] || process.cwd());
  const outPath = path.join(dir, "CLAUDE.md");
  const pkgPath = path.join(dir, "package.json");
  const stack = [];
  const scripts = [];

  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      stack.push(pkg.type === "module" ? "Node.js (ESM)" : "Node.js");
      if (fs.existsSync(path.join(dir, "tsconfig.json"))) stack.push("TypeScript");
      if (pkg.scripts) {
        for (const [k, v] of Object.entries(pkg.scripts).slice(0, 8)) {
          scripts.push(`- \`npm run ${k}\` — \`${String(v).slice(0, 80)}\``);
        }
      }
    } catch {
      stack.push("Node.js");
    }
  }
  if (fs.existsSync(path.join(dir, "pyproject.toml")) || fs.existsSync(path.join(dir, "requirements.txt"))) stack.push("Python");
  if (fs.existsSync(path.join(dir, "Cargo.toml"))) stack.push("Rust");
  if (fs.existsSync(path.join(dir, "go.mod"))) stack.push("Go");

  const topDirs = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !["node_modules", ".git", "dist", "build", ".next", "coverage", "__pycache__", "target"].includes(e.name))
    .map((e) => `\`${e.name}/\``)
    .slice(0, 12);

  const md = [
    `# ${path.basename(dir)} — Project Guide for Claude`,
    "",
    "## Stack & Layout",
    `- **Stack**: ${stack.length ? stack.join(", ") : "General"}`,
    topDirs.length ? `- **Key Directories**: ${topDirs.join(", ")}` : "- **Key Directories**: root",
    "",
    scripts.length ? "## Common Commands\n" + scripts.join("\n") : "## Common Commands\n- *(Add your primary test, lint, and build commands here)*",
    "",
    "## Working Conventions",
    "- Orient with `code-lens` (`repo_map`, `file_outline`, `read_batch`, `impact_map`) before reading full files.",
    "- Run the narrowest relevant test before running the full test suite.",
    "- Keep changes minimal, tested, and free of hardcoded credentials.",
    "",
  ].join("\n");

  if (flags["dry-run"]) {
    console.log(`Dry run — would write ${outPath}:\n\n${md}`);
    return;
  }
  if (fs.existsSync(outPath) && !flags.force) {
    console.log(`CLAUDE.md already exists at ${outPath}. Re-run with --force to overwrite (a backup will be created).`);
    return;
  }
  if (fs.existsSync(outPath)) backupFile(outPath, false);
  fs.writeFileSync(outPath, md, "utf8");
  console.log(`✓ Generated lean project guide at ${outPath}`);
}

function cmdOptimize(flags) {
  const prompt = flags._.join(" ").trim();
  if (!prompt) {
    console.log('Usage: node cli/turbo.mjs optimize "<your draft prompt>" [--json]');
    return;
  }
  const res = optimizePrompt(prompt);
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`⚡ claude-turbo Local Prompt Optimizer (0 API calls)\n`);
  console.log(`  Tokens   : ${res.rawTokens} -> ${res.optimizedTokens} est. tokens`);
  console.log(`  Model    : ${res.recommendedModel} (${res.modelReason})`);
  if (res.recommendedWorkflow) console.log(`  Workflow : ${res.recommendedWorkflow}`);
  console.log(`  Secrets  : ${res.secretAlerts.length > 0 ? "WARNING — " + res.secretAlerts.join(", ") : "None detected"}`);
  console.log("\nTips:");
  for (const t of res.tips) console.log(`  - ${typeof t === "string" ? t : t.text}`);
  console.log(`\nOptimized Prompt:\n${res.optimizedPrompt}`);
}

function cmdAudit(flags = {}) {
  const projectDir = flags.project ? path.resolve(flags.project) : process.cwd();
  const rep = runBloatAudit({ projectDir });
  if (flags.json) {
    console.log(JSON.stringify(rep, null, 2));
    return;
  }
  console.log(`⚡ claude-turbo v${TURBO_VERSION} Startup Context & Unused MCP Audit | Grade: ${rep.grade} (${rep.healthScore}/100)\n`);
  console.log(`Fixed Startup Tax : ~${rep.baselineTokens.toLocaleString()} tokens loaded on EVERY turn`);
  console.log(
    `  Breakdown       : CLAUDE.md ${rep.breakdown.rules}t · MCP ${rep.breakdown.mcpServers}t · Skills ${rep.breakdown.skills}t · Agents ${rep.breakdown.agents}t · Cmds ${rep.breakdown.commands}t`
  );
  console.log(`  30-Day Activity : Scanned ${rep.scannedSessions30d} session(s) · ${rep.counts.unusedMcpServers} unused MCP server(s) · ${rep.counts.duplicateReads30d} repeated file reads\n`);

  if (rep.mcpServers.length > 0) {
    console.log("MCP Servers:");
    for (const m of rep.mcpServers) {
      const flag = m.unused ? " [UNUSED 30d]" : "";
      console.log(`  - ${m.name.padEnd(20)} (${m.scope}) | ${String(m.calls30d).padStart(4)} calls/30d | ~${m.estStartupTokens}t/turn${flag}`);
    }
    console.log("");
  }

  console.log("Top Ranked Recommendations (non-destructive):");
  for (const r of rep.recommendations) {
    const sav = r.estSavingsPerTurn > 0 ? ` (~${r.estSavingsPerTurn}t/turn)` : "";
    console.log(`  • [${r.severity.toUpperCase()}] ${r.title}${sav}`);
    console.log(`    ${r.detail}`);
    console.log(`    Fix: ${r.fixHint}`);
  }
  console.log(`\nSuggested focused compact:\n  ${rep.suggestedCompactCmd}`);
}

function cmdRemember(flags = {}) {
  const cwd = flags.project ? path.resolve(flags.project) : process.cwd();
  const note = flags._.join(" ").trim();
  if (!note || flags.list) {
    const mem = readProjectMemory(cwd);
    console.log(`⚡ Project Memory for ${path.basename(cwd)}\n`);
    if (!mem) {
      console.log("  No project memory recorded yet.");
      console.log('  Add a note: node cli/turbo.mjs remember "Use pnpm test:unit for fast verification"');
      return;
    }
    if (mem.commands && Object.keys(mem.commands).length > 0) {
      console.log("  Verified Commands:", JSON.stringify(mem.commands));
    }
    if (mem.keyFiles?.length) {
      console.log("  Hot Files        :", mem.keyFiles.join(", "));
    }
    if (mem.notes?.length) {
      console.log("  Saved Notes      :");
      mem.notes.forEach((n, i) => console.log(`    ${i + 1}. ${n}`));
    }
    return;
  }
  const res = addProjectNote(cwd, note);
  if (!res.ok) {
    console.error(res.error);
    process.exit(1);
  }
  console.log(`✓ Saved cross-session note for ${path.basename(cwd)} (${res.memory.notes.length}/6 stored)`);
}

async function cmdLlm(flags = {}) {
  const action = (flags._[0] || "status").toLowerCase();
  if (action === "share") {
    const info = getLanHostInfo(11434);
    const model = typeof flags.model === "string" ? flags.model : getLocalLlmConfig().model || "qwen2.5-coder:14b";
    if (flags.out) {
      const outPath = path.resolve(flags.out);
      fs.writeFileSync(outPath, generateLanFirewallBat(), "utf8");
      console.log(`✓ Generated LocalSubnet Firewall + LAN Sharing script -> ${outPath}`);
    }
    const probe = await probeLocalLlm({ endpoint: info.lanUrl });
    console.log(`⚡ Share THIS PC's Local LLM on Your Private LAN\n`);
    console.log(`  LAN IP URL    : ${info.lanUrl}${info.interfaceName ? ` (${info.interfaceName})` : ""}`);
    console.log(`  Hostname URL  : ${info.hostUrl}`);
    console.log(`  LAN Probe     : ${probe.ok ? `ONLINE (${probe.providerDetected}, ${probe.latencyMs}ms)` : `Not reachable yet — ${probe.error}`}`);
    console.log(`\nOn your OTHER computer, open Claude Turbo -> Local LLM and enter:\n  ${info.lanUrl}\n`);
    console.log(`Or run on your OTHER computer:\n  node cli/turbo.mjs llm config --url ${info.lanUrl} --model ${model} --enable`);
    return;
  }
  if (action === "setup") {
    const model = typeof flags.model === "string" ? flags.model : "qwen2.5-coder:14b";
    const targetOs = (typeof flags.os === "string" ? flags.os : process.platform === "win32" ? "windows" : "unix").toLowerCase();
    const isWin = targetOs === "windows" || targetOs === "win" || targetOs === "bat";
    const scriptText = isWin ? generateWindowsWorkerBat({ model, lanAccess: true }) : generateUnixWorkerSh({ model, lanAccess: true });
    const outPath = flags.out
      ? path.resolve(flags.out)
      : path.resolve(process.cwd(), isWin ? "Setup-Ollama-Worker.bat" : "setup-ollama-worker.sh");
    fs.writeFileSync(outPath, scriptText, "utf8");
    console.log(`✓ Generated 1-click Ollama Worker installer (${model}) -> ${outPath}`);
    console.log(isWin ? "  Copy & double-click it on your 2nd Windows PC (or run locally)." : "  Run: chmod +x setup-ollama-worker.sh && ./setup-ollama-worker.sh");
    return;
  }
  if (action === "config") {
    const patch = {};
    if (flags.url) patch.endpoint = flags.url;
    if (flags.endpoint) patch.endpoint = flags.endpoint;
    if (flags.model) patch.model = flags.model;
    if (flags.provider) patch.provider = flags.provider;
    if (flags.ctx) patch.numCtx = Number(flags.ctx);
    if (flags.enable) patch.enabled = true;
    if (flags.disable) patch.enabled = false;
    const snap = updateLocalLlmAction(patch);
    const l = snap.config.localLlm;
    console.log(`✓ Saved Local/LAN LLM config: ${l.enabled ? "ENABLED" : "DISABLED"} | ${l.provider} | ${l.endpoint} | model=${l.model} | ctx=${l.numCtx}`);
    return;
  }

  if (action === "ask") {
    const prompt = flags._.slice(1).join(" ").trim();
    const files = typeof flags.files === "string" ? flags.files.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const res = await runLocalOffload({
      task: files.length > 0 ? "summarize_files" : "ask",
      prompt,
      files,
      model: typeof flags.model === "string" ? flags.model : undefined,
      force: true,
    });
    console.log(res.text);
    if (!res.ok) process.exit(1);
    return;
  }

  // Default: status + live probe
  const cfg = getLocalLlmConfig();
  const probe = await probeLocalLlm();
  if (flags.json) {
    console.log(JSON.stringify({ config: cfg, probe }, null, 2));
    return;
  }
  console.log(`⚡ claude-turbo Local/LAN LLM Worker\n`);
  console.log(`  Enabled  : ${cfg.enabled ? "YES" : "NO"}`);
  console.log(`  Endpoint : ${cfg.endpoint}`);
  console.log(`  Model    : ${cfg.model} (ctx=${cfg.numCtx})`);
  if (probe.ok) {
    console.log(`  Status   : ONLINE (${probe.providerDetected}, ${probe.latencyMs}ms)`);
    console.log(`  Models   : ${probe.models.length > 0 ? probe.models.map((m) => m.name).join(", ") : "(none pulled yet)"}`);
  } else {
    console.log(`  Status   : OFFLINE — ${probe.error}`);
  }
}

function cmdClean() {
  const prunedSessions = pruneStaleSessions(7);
  const rotated = rotateMetricsIfNeeded();
  const cacheFile = path.join(getStateDir(), "cache", "outline-cache.json");
  let clearedCache = false;
  if (fs.existsSync(cacheFile)) {
    try {
      fs.unlinkSync(cacheFile);
      clearedCache = true;
    } catch {
      // ignore
    }
  }
  console.log("⚡ claude-turbo clean complete");
  console.log(`  ✓ Pruned stale session files (>7d): ${prunedSessions}`);
  console.log(`  ✓ Compacted metrics log           : ${rotated ? "yes (lifetime totals preserved)" : "already compact"}`);
  console.log(`  ✓ Reset outline disk cache        : ${clearedCache ? "yes" : "none present"}`);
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

  // 4. 1-Turn compound find_and_read on largest symbol
  const farTarget = sampleSym || "main";
  const farRes = findAndReadSymbols(targetDir, { query: farTarget, maxMatches: 1 });
  const farRawTok = estimateTokens(farRes.rawChars);
  const farCompTok = estimateTokens(farRes.compressedChars);
  const farReduction = farRawTok > 0 ? Math.round(((farRawTok - farCompTok) / farRawTok) * 100) : 0;

  // 5. Verbose build output (120 compile steps + warning)
  const rawBuild = [
    ...Array.from({ length: 120 }, (_, i) => `   Compiling workspace-crate-${i} v0.4.${i} (/repo/crates/c${i})`),
    "warning: unused import in router.rs:14",
    "    Finished release [optimized] target(s) in 18.42s",
  ].join("\n");
  const compBuild = compressOutput(rawBuild, { kind: "build", exitCode: 0 });
  const buildRawTok = estimateTokens(rawBuild);
  const buildCompTok = estimateTokens(compBuild.text);
  const buildReduction = Math.round(((buildRawTok - buildCompTok) / buildRawTok) * 100);

  // 6. Verbose git log (40 commits with headers & trailers)
  const rawLog = Array.from(
    { length: 40 },
    (_, i) =>
      `commit abcdef1234567890${i}\nAuthor: Dev <dev@example.com>\nDate: Mon Dec 27 10:00:00 2026 -0700\n\n    Improve caching and fix edge case #${i}\n\n    Signed-off-by: Dev <dev@example.com>\n`
  ).join("\n");
  const compLog = compressOutput(rawLog, { kind: "git-log", exitCode: 0 });
  const logRawTok = estimateTokens(rawLog);
  const logCompTok = estimateTokens(compLog.text);
  const logReduction = Math.round(((logRawTok - logCompTok) / logRawTok) * 100);

  console.log(`1. Codebase Navigation (${sourceFiles.length} source files):`);
  console.log(`   Naive full reads            : ~${fmtTok(naiveReadTokens)} tokens`);
  console.log(`   code-lens (map+outline+sym) : ~${fmtTok(smartReadTokens)} tokens  ->  ${readReduction}% saved!\n`);

  if (farRawTok > 0) {
    console.log(`2. 1-Turn find_and_read (symbol '${farTarget}'):`);
    console.log(`   Full matched file           : ~${fmtTok(farRawTok)} tokens`);
    console.log(`   code-lens find_and_read     : ~${fmtTok(farCompTok)} tokens  ->  ${farReduction}% saved (1 turn vs 3)!\n`);
  }

  console.log("3. Passing Test Suite Output (180 tests + ANSI):");
  console.log(`   Raw stdout                  : ~${fmtTok(testRawTok)} tokens`);
  console.log(`   claude-turbo compressed     : ~${fmtTok(testCompTok)} tokens  ->  ${testReduction}% saved!\n`);

  console.log("4. Git Diff with Lockfile Noise:");
  console.log(`   Raw git diff                : ~${fmtTok(diffRawTok)} tokens`);
  console.log(`   claude-turbo compressed     : ~${fmtTok(diffCompTok)} tokens  ->  ${diffReduction}% saved!\n`);

  console.log("5. Verbose Build Output (120 compile steps + warning):");
  console.log(`   Raw build stdout            : ~${fmtTok(buildRawTok)} tokens`);
  console.log(`   claude-turbo compressed     : ~${fmtTok(buildCompTok)} tokens  ->  ${buildReduction}% saved!\n`);

  // 7. Container / server log with 150 repeated timestamped errors
  const rawErrLog = [
    ...Array.from({ length: 75 }, (_, i) => `2026-12-28T10:12:${String(i % 60).padStart(2, "0")}Z ERROR Connection refused to postgres:5432`),
    ...Array.from({ length: 75 }, (_, i) => `2026-12-28T10:13:${String(i % 60).padStart(2, "0")}Z WARN Retrying database pool acquisition`),
    "2026-12-28T10:14:01Z FATAL Database connection pool exhausted after 75 retries",
  ].join("\n");
  const compErrLog = compressOutput(rawErrLog, { kind: "container-log", exitCode: 1 });
  const errRawTok = estimateTokens(rawErrLog);
  const errCompTok = estimateTokens(compErrLog.text);
  const errReduction = Math.round(((errRawTok - errCompTok) / errRawTok) * 100);

  // 8. Large JSON API response payload (curl GET)
  const rawJson = JSON.stringify(
    {
      status: "ok",
      total: 120,
      items: Array.from({ length: 120 }, (_, i) => ({
        id: `item-${i}`,
        name: `Service Worker Node #${i}`,
        region: "us-west-2",
        healthy: true,
        metrics: { cpu: 12.4, memMb: 512, latencyMs: 18 },
      })),
    },
    null,
    2
  );
  const compJson = compressOutput(rawJson, { kind: "json-fetch", exitCode: 0 });
  const jsonRawTok = estimateTokens(rawJson);
  const jsonCompTok = estimateTokens(compJson.text);
  const jsonReduction = Math.round(((jsonRawTok - jsonCompTok) / jsonRawTok) * 100);

  console.log(`6. Verbose Git Log (40 commits):`);
  console.log(`   Raw git log                 : ~${fmtTok(logRawTok)} tokens`);
  console.log(`   claude-turbo compressed     : ~${fmtTok(logCompTok)} tokens  ->  ${logReduction}% saved!\n`);

  console.log("7. Repeated Timestamped Server/Container Logs (151 lines):");
  console.log(`   Raw container logs          : ~${fmtTok(errRawTok)} tokens`);
  console.log(`   claude-turbo grouped        : ~${fmtTok(errCompTok)} tokens  ->  ${errReduction}% saved!\n`);

  console.log("8. Large JSON API Payload (120 records):");
  console.log(`   Raw JSON payload            : ~${fmtTok(jsonRawTok)} tokens`);
  console.log(`   claude-turbo schema summary : ~${fmtTok(jsonCompTok)} tokens  ->  ${jsonReduction}% saved!`);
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

  // Fast background auto-start mode (used by /turbo-browser, SessionStart & MCP)
  if (flags.ensure) {
    const res = await ensureDashboardRunning({ port });
    console.log(JSON.stringify(res));
    if (!res.ok) process.exit(1);
    return;
  }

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
          // When launched by Claude Desktop's Preview pane (.claude/launch.json), stay alive
          // attached to the existing server instead of exiting immediately.
          if (flags["keep-alive"]) {
            await new Promise((resolve) => {
              const done = () => resolve();
              process.once("SIGINT", done);
              process.once("SIGTERM", done);
            });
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

async function cmdContextReport(flags = {}) {
  const report = await generateContextReport({
    claudeDir: typeof flags["claude-dir"] === "string" ? flags["claude-dir"] : undefined,
    limit: flags.limit ? Number(flags.limit) : undefined,
    since: typeof flags.since === "string" ? flags.since : undefined,
  });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`⚡ claude-turbo v${report.version} Context & Carried-Cost Report\n`);
  if (report.since) {
    console.log(`Since          : >= ${report.since}`);
  }
  console.log(`Transcripts    : ${report.filesScanned} JSONL (${report.mainTranscripts} main, ${report.subagentTranscripts} subagents)`);
  console.log(
    `Requests       : ${report.requests.toLocaleString()} (${(report.mainRequests || 0).toLocaleString()} main, ${(report.subagentRequests || 0).toLocaleString()} subagent) | Compactions: ${report.compactions}`
  );
  console.log(
    `Context Size   : main avg ${fmtTok(report.mainAvgContextTokens || 0)} | subagent avg ${fmtTok(report.subagentAvgContextTokens || 0)} | peak ${fmtTok(report.peakContextTokens)}${report.peakModel ? ` (${report.peakModel})` : ""} [measured from API usage]`
  );
  console.log(
    `Bash Output    : ${(report.bashChars.total / 1e6).toFixed(2)}M chars (${(report.bashChars.readSearch / 1e6).toFixed(2)}M / ${report.bashChars.readSearchPct}% read/search)`
  );
  console.log(
    `Exact Repeats  : ${report.repeatedShellOutputs.count} repeated shell outputs (~${(report.repeatedShellOutputs.chars / 1e6).toFixed(2)}M chars / ~${fmtTok(report.repeatedShellOutputs.estTokens)} est. tokens, ${report.repeatedShellOutputs.pctOfBashChars}% of Bash)`
  );
  console.log(`Images Loaded  : ${report.imagesReturned.toLocaleString()}`);

  const clEntries = Object.entries(report.codeLensCalls).sort((a, b) => b[1] - a[1]);
  console.log(
    `code-lens Calls: ${report.codeLensTotalCalls}` +
      (clEntries.length > 0 ? ` (${clEntries.map(([k, v]) => `${k}: ${v}`).join(", ")})` : " (none yet)")
  );
  const ra = report.readAdoption || { codeLensReadCalls: 0, shellReadCalls: 0, ratio: 0, codeLensSharePct: 0 };
  const ratioStr = ra.ratio === null ? "∞:1" : `${ra.ratio}:1`;
  console.log(
    `Read Ratio     : ${ra.codeLensReadCalls} code-lens reads / ${ra.shellReadCalls} shell reads (${ratioStr} · ${ra.codeLensSharePct}% code-lens share)`
  );

  console.log(`\nEstimated Carried Cost by Tool (output_tokens_est x later_requests_before_compaction):`);
  console.log(`  Note: ${report.carriedCostNote}`);
  for (const row of report.carriedByTool) {
    console.log(
      `  - ${row.tool.padEnd(23)} ${String(row.sharePct.toFixed(1) + "%").padStart(6)} | ~${fmtTok(row.carriedTokensEst).padStart(7)} carried est. | ${String(row.calls).padStart(5)} calls (~${fmtTok(row.rawTokensEst)} raw est.)`
    );
  }
}

function showHelp() {
  console.log(`⚡ claude-turbo — Token Optimizer & Live Usage Cockpit for Claude Code

Usage:
  node cli/turbo.mjs <command> [options]

Commands:
  ui [--port 4319] [--open]       Launch the live Token Usage & Remaining-Quota Web Dashboard
  stats [--json] [--reset]        Print current usage, remaining quota, and tokens saved
  context-report [--since <date>] [--json]  Stream transcripts: context size, repeats, read ratio & carried cost
  llm status|config|setup|ask     Configure, generate 1-click Ollama worker installer, or test local/LAN LLM
  audit [--project <dir>] [--json] Audit fixed startup tokens (CLAUDE.md, skills, agents & unused 30d MCPs)
  remember "<note>" [--list]      Save/list cross-session architectural notes for the current repo
  mode [balanced|max-savings|gentle] Switch 1-click token-saving & guardrail preset
  optimize "<prompt>" [--json]    Analyze & trim a draft prompt locally + check for secret leaks
  init-project [dir] [--force]    Generate a lean, cache-friendly CLAUDE.md for any repo
  install [--global] [--install-dir <dir>]  Install hooks, code-lens MCP, subagents, skills, statusLine & CLAUDE.md
  install --project <dir>         Install into a single project instead of ~/.claude
          [--dry-run]             Preview install/uninstall without writing files
  uninstall [--global|--project]  Cleanly remove only claude-turbo entries
  doctor [--json]                 Verify manifests, MCP App handshake, prompts & statusLine
  clean                           Prune stale >7d sessions, rotate metrics log & reset outline cache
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
  if (sub === "context-report") return await cmdContextReport(flags);
  if (sub === "llm") return await cmdLlm(flags);
  if (sub === "audit") return cmdAudit(flags);
  if (sub === "remember") return cmdRemember(flags);
  if (sub === "mode") return cmdMode(flags);
  if (sub === "optimize") return cmdOptimize(flags);
  if (sub === "init-project") return cmdInitProject(flags);
  if (sub === "doctor") return cmdDoctor(flags);
  if (sub === "clean") return cmdClean();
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
