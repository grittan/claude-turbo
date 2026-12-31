// Shared health check diagnostics used by both `cli/turbo.mjs doctor`
// and the 1-click in-UI Doctor modal (/api/doctor & MCP App turbo_run_doctor).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PLUGIN_ROOT, TURBO_VERSION, getStateDir, loadConfig, readTotals } from "./config.mjs";
import { getClaudeConfigDir } from "./usage-scanner.mjs";

export function runDoctorChecks(options = {}) {
  const skipSubprocess = Boolean(options.skipSubprocess);
  const checks = [];
  const add = (label, ok, detail = "") => checks.push({ label, ok: Boolean(ok), detail });

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add("Node.js runtime", nodeMajor >= 18, `v${process.versions.node}`);

  for (const rel of [
    ".claude-plugin/plugin.json",
    ".mcp.json",
    "hooks/hooks.json",
    "config.default.json",
    "templates/settings.deny.json",
  ]) {
    try {
      JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, rel), "utf8"));
      add(`Manifest ${rel}`, true, "valid JSON");
    } catch (err) {
      add(`Manifest ${rel}`, false, err.message);
    }
  }

  // Check active Claude Code installation in ~/.claude/settings.json
  const claudeDir = getClaudeConfigDir();
  const settingsPath = path.join(claudeDir, "settings.json");
  let hooksInstalled = false;
  let statusLineInstalled = false;
  if (fs.existsSync(settingsPath)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      hooksInstalled = Boolean(s.hooks?.PreToolUse?.some((e) => JSON.stringify(e).includes("pre-tool-guard.mjs")));
      statusLineInstalled = Boolean(s.statusLine?.command && s.statusLine.command.includes("statusline.mjs"));
    } catch {
      // ignore
    }
  }
  add("Global Claude Code hooks", hooksInstalled, hooksInstalled ? "active in ~/.claude/settings.json" : "not installed globally (plugin-dir mode ok)");
  add("Live terminal statusLine", statusLineInstalled, statusLineInstalled ? "active" : "not enabled in ~/.claude/settings.json");

  if (!skipSubprocess) {
    const mcpProbe = spawnSync(process.execPath, [path.join(PLUGIN_ROOT, "mcp", "code-lens.mjs")], {
      input:
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://claude-turbo/dashboard" } }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "prompts/list" }) +
        "\n",
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, CLAUDE_TURBO_NO_AUTOSTART: "1" },
    });
    let mcpOk = false;
    let mcpAppOk = false;
    let promptsCount = 0;
    let toolCount = 0;
    if (mcpProbe.status === 0 && mcpProbe.stdout) {
      const lines = mcpProbe.stdout.trim().split(/\r?\n/);
      try {
        const r1 = JSON.parse(lines[0]);
        const r2 = JSON.parse(lines[1]);
        const r3 = JSON.parse(lines[2]);
        const r4 = JSON.parse(lines[3]);
        const tools = r2?.result?.tools || [];
        toolCount = tools.length;
        const hasCore =
          tools.some((t) => t.name === "impact_map") &&
          tools.some((t) => t.name === "read_batch") &&
          tools.some((t) => t.name === "find_and_read") &&
          tools.some((t) => t.name === "query_log") &&
          tools.some((t) => t.name === "local_offload") &&
          tools.some((t) => t.name === "turbo_audit_bloat") &&
          tools.some((t) => t.name === "git_brief");
        mcpOk = r1?.result?.serverInfo?.name === "code-lens" && toolCount >= 22 && hasCore;
        const uiContent = r3?.result?.contents?.[0];
        mcpAppOk = uiContent?.mimeType === "text/html;profile=mcp-app" && String(uiContent?.text || "").includes("ui/initialize");
        promptsCount = (r4?.result?.prompts || []).length;
      } catch {
        mcpOk = false;
      }
    }
    add("MCP server code-lens handshake", mcpOk, `${toolCount} tools (incl. find_and_read, local_offload, query_log, read_batch, git_brief)`);
    add("Claude Desktop MCP App & + Menu", mcpAppOk && promptsCount >= 9, `ui://claude-turbo/dashboard + ${promptsCount} prompts (incl. Browser & Local LLM)`);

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
    add("Live statusLine HUD script", stProbe.status === 0 && stProbe.stdout.includes("150.0k left"), "rendered cleanly");
  }

  const cfg = loadConfig();
  const totals = readTotals();
  const passed = checks.filter((c) => c.ok).length;
  const criticalFailed = checks.filter((c) => !c.ok && !c.label.startsWith("Global Claude") && !c.label.startsWith("Live terminal")).length;

  return {
    ok: criticalFailed === 0,
    version: TURBO_VERSION,
    passed,
    total: checks.length,
    checks,
    stateDir: getStateDir(),
    lifetimeSavedTokens: totals.totalSavedTokens,
    activeShields: {
      readGuard: cfg.readGuard?.enabled !== false,
      duplicateReadGuard: cfg.duplicateReadGuard?.enabled !== false,
      grepGuard: cfg.grepGuard?.enabled !== false,
      bashCompression: cfg.bashCompression?.enabled !== false,
      secretGuard: cfg.secretGuard?.enabled !== false,
      autoWorkflows: cfg.autoWorkflows?.enabled !== false,
    },
  };
}
