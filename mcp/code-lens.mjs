#!/usr/bin/env node
// code-lens: Zero-dependency local MCP stdio server for token-efficient code navigation,
// impact/caller blast-radius analysis, AND an interactive MCP App (ui://claude-turbo/dashboard)
// embedded inside Claude Desktop.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { buildDemoBloatAudit, runBloatAudit } from "../lib/bloat-auditor.mjs";
import {
  buildGitBrief,
  buildImpactMap,
  buildRepoMap,
  extractOutline,
  findAndReadSymbols,
  formatOutline,
  readBatchSymbols,
  readSymbolSlice,
  smartSearch,
} from "../lib/code-analyzer.mjs";
import { PLUGIN_ROOT, TURBO_VERSION, estimateTokens, loadConfig, recordMetric } from "../lib/config.mjs";
import {
  applyModeAction,
  buildDemoSnapshot,
  formatSnapshotTextSummary,
  resetMetricsAction,
  updateBudgetAction,
  updateLocalLlmAction,
  updateSettingsAction,
} from "../lib/dashboard-actions.mjs";
import { runDoctorChecks } from "../lib/doctor.mjs";
import { ensureDashboardRunning } from "../lib/ensure-dashboard.mjs";
import { probeLocalLlm, runLocalOffload } from "../lib/local-llm.mjs";
import { querySavedLog } from "../lib/log-search.mjs";
import { optimizePrompt } from "../lib/prompt-optimizer.mjs";
import { pushCommandToClaudeApp } from "../lib/push-to-claude.mjs";
import { checkSensitiveFilePath } from "../lib/secret-guard.mjs";
import { buildDashboardSnapshot } from "../lib/usage-scanner.mjs";

const SERVER_INFO = {
  name: "code-lens",
  version: TURBO_VERSION,
};

const SERVER_INSTRUCTIONS =
  "Use find_and_read instead of grep+sed/cat when locating a symbol or pattern and reading its body in one turn. " +
  "Use read_batch instead of chained sed -n, cat, head, or tail when reading 1-8 symbols or line ranges across files. " +
  "Both skip lockfiles/binaries and keep context small. Other code-lens tools (file_outline, impact_map, query_log, local_offload, show_dashboard) load on demand via ToolSearch.";

export const DASHBOARD_UI_URI = "ui://claude-turbo/dashboard";
const DASHBOARD_HTML_PATH = path.join(PLUGIN_ROOT, "ui", "index.html");

const RESOURCES = [
  {
    uri: DASHBOARD_UI_URI,
    name: "Claude Turbo Dashboard",
    description: "Interactive Token Usage, Remaining Quota, Burn-Rate Forecast & Optimizer Cockpit embedded inside Claude.",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: true,
      },
    },
  },
];

const TOOLS = [
  {
    name: "repo_map",
    description: "Gitignore-aware repo map with cached line counts, top symbols, scripts & verified cmds.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Root dir (default cwd)." },
        max_depth: { type: "integer", description: "Max depth (default 4)." },
        max_files: { type: "integer", description: "Max files (default 120)." },
        include_symbols: { type: "boolean", description: "Include symbols (default true)." },
      },
    },
  },
  {
    name: "file_outline",
    description: "Structural outline (symbols + line ranges) or CSV/JSON/log preview. Cuts read tokens 80-95%.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path." },
        include_imports: { type: "boolean", description: "Include imports (default true)." },
      },
      required: ["path"],
    },
  },
  {
    name: "read_symbol",
    description: "Read one symbol (function/class/method) or exact line slice with line numbers.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path." },
        symbol: { type: "string", description: "Symbol name (e.g. 'Class.method')." },
        start_line: { type: "integer" },
        end_line: { type: "integer" },
        context_lines: { type: "integer", description: "Extra context lines (default 2)." },
      },
      required: ["path"],
    },
  },
  {
    name: "find_and_read",
    description: "Find symbol/pattern and return matching symbol bodies in 1 turn. Prefer over grep+sed/cat.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Symbol or text." },
        path: { type: "string", description: "Dir (default cwd)." },
        file_glob: { type: "string", description: "Glob (e.g. '*.ts')." },
        max_matches: { type: "integer", description: "Max bodies (1-6, default 3)." },
      },
      required: ["query"],
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: "smart_search",
    description: "Gitignore-aware search skipping binaries/minified lines; ranks definitions [def] & source files first.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text or regex." },
        path: { type: "string", description: "Dir (default cwd)." },
        regex: { type: "boolean" },
        file_glob: { type: "string", description: "Glob filter (e.g. '*.ts')." },
        max_results: { type: "integer", description: "Max hits (default 40)." },
      },
      required: ["query"],
    },
  },
  {
    name: "impact_map",
    description: "Blast-radius check before refactors: lists importers, symbol callers, and related tests in one call.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Target file." },
        symbol: { type: "string", description: "Optional symbol name." },
        root: { type: "string", description: "Repo root (default cwd)." },
      },
      required: ["path"],
    },
  },
  {
    name: "read_batch",
    description: "Read 1-8 symbols or line slices across files in 1 call. Prefer over chained sed/cat/head.",
    inputSchema: {
      type: "object",
      properties: {
        targets: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              symbol: { type: "string" },
              start_line: { type: "integer" },
              end_line: { type: "integer" },
            },
            required: ["path"],
          },
        },
      },
      required: ["targets"],
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: "git_brief",
    description: "Lockfile-free git working tree summary: branch, commits, changed files, hunk headers & learned cmds.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo dir (default cwd)." },
        include_diff: { type: "boolean", description: "Include hunk headers (default true)." },
      },
    },
  },
  {
    name: "query_log",
    description: "Query/deduplicate saved truncated command logs (~/.claude-turbo/logs) by error summary, regex/text, or tail.",
    inputSchema: {
      type: "object",
      properties: {
        log_file: { type: "string", description: "Saved cmd-*.log filename (default: latest)." },
        mode: { type: "string", enum: ["errors", "search", "tail", "list"], description: "Query mode (default errors or search)." },
        query: { type: "string", description: "Substring or regex to search." },
        regex: { type: "boolean" },
        max_matches: { type: "integer", description: "Max entries/lines (default 30)." },
      },
    },
  },
  {
    name: "local_offload",
    description: "Offload bulky file summaries, saved-log triage, or boilerplate/test drafts to your configured local/LAN Ollama or LM Studio GPU (0 Claude tokens; secret-guarded). The fast or smart model is picked automatically: also use it for a first diagnosis, code review or draft, and check its facts.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", enum: ["summarize_files", "analyze_log", "draft", "ask"], description: "Offload task type." },
        prompt: { type: "string", description: "Question or drafting instruction." },
        files: { type: "array", items: { type: "string" }, description: "1-8 file paths for summarize_files." },
        log_file: { type: "string", description: "Optional cmd-*.log filename for analyze_log." },
        context: { type: "string", description: "Optional inline text for ask/draft." },
        model: { type: "string", description: "Optional override. Leave out: the right model is picked per job." },
      },
    },
  },
  {
    name: "show_dashboard",
    title: "Claude Turbo Dashboard",
    description: "Open interactive Claude Turbo Token Usage, Quota Left, Burn Forecast & Controls UI inside Claude.",
    inputSchema: {
      type: "object",
      properties: {
        demo: { type: "boolean", description: "Use sample demo data (default false)." },
      },
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_UI_URI,
      },
      "ui/resourceUri": DASHBOARD_UI_URI,
    },
  },
  // App-only backend tools (hidden from LLM context — 0 extra startup tokens)
  {
    name: "turbo_get_snapshot",
    description: "Fetch token usage snapshot for UI.",
    inputSchema: { type: "object", properties: { demo: { type: "boolean" } } },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_update_budget",
    description: "Update plan preset or quota limits from UI.",
    inputSchema: {
      type: "object",
      properties: {
        plan: { type: "string" },
        fiveHourTokens: { type: "number" },
        sevenDayTokens: { type: "number" },
        monthlyUsdBudget: { type: "number" },
        contextWindow: { type: "number" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_update_settings",
    description: "Toggle optimizer shields & workflow thresholds from UI.",
    inputSchema: {
      type: "object",
      properties: {
        readGuard: { type: "boolean" },
        duplicateReadGuard: { type: "boolean" },
        grepGuard: { type: "boolean" },
        bashCompression: { type: "boolean" },
        secretGuard: { type: "boolean" },
        contextMonitor: { type: "boolean" },
        sessionOrient: { type: "boolean" },
        autoWorkflows: { type: "boolean" },
        autoPlanFirst: { type: "boolean" },
        autoSmartDebug: { type: "boolean" },
        autoAuditDiff: { type: "boolean" },
        autoHandoff: { type: "boolean" },
        autoOpenInClaudeBrowser: { type: "boolean" },
        autoStartServer: { type: "boolean" },
        handoffContextPercent: { type: "number" },
        auditAfterFiles: { type: "number" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_reset_metrics",
    description: "Clear saved-token log from UI.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_run_doctor",
    description: "Run health checks from UI.",
    inputSchema: { type: "object", properties: {} },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_set_mode",
    description: "Switch operating mode preset from UI.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["balanced", "max-savings", "gentle"] },
      },
      required: ["mode"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_optimize_prompt",
    description: "Analyze & optimize a draft prompt locally from UI.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
      },
      required: ["prompt"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_push_command",
    description: "Push an allowlisted Claude slash command into the Claude Desktop app from UI.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        autoSubmit: { type: "boolean" },
        confirmClear: { type: "boolean" },
        dryRun: { type: "boolean" },
      },
      required: ["command"],
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_audit_bloat",
    description: "Audit startup context token tax (CLAUDE.md, skills, agents, MCP servers & 30d usage) from UI.",
    inputSchema: {
      type: "object",
      properties: {
        demo: { type: "boolean" },
        projectDir: { type: "string" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_test_local_llm",
    description: "Probe a local/LAN Ollama or LM Studio endpoint and list installed models from UI.",
    inputSchema: {
      type: "object",
      properties: {
        endpoint: { type: "string" },
        provider: { type: "string" },
        allowRemote: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_update_local_llm",
    description: "Save Local/LAN LLM offload worker settings from UI.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        provider: { type: "string" },
        endpoint: { type: "string" },
        model: { type: "string" },
        numCtx: { type: "number" },
        timeoutMs: { type: "number" },
        allowRemote: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function resolveTargetPath(p) {
  if (!p) return process.cwd();
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

function kickOffDashboardAutoStart() {
  try {
    if (process.env.CLAUDE_TURBO_NO_AUTOSTART === "1") return;
    const cfg = loadConfig();
    if (cfg.ui?.autoStartServer === false) return;
    const port = Number(cfg.ui?.port || process.env.PORT || 4319);
    // Non-blocking background startup so Claude Desktop always has http://127.0.0.1:4319 ready on launch
    ensureDashboardRunning({ port, waitMs: 2500 }).catch(() => {});
  } catch {
    // Never disrupt MCP stdio protocol
  }
}

async function handleToolCall(name, args = {}) {
  try {
    if (name === "show_dashboard") {
      if (!args.demo) kickOffDashboardAutoStart();
      const snap = args.demo ? buildDemoSnapshot() : buildDashboardSnapshot();
      const port = Number(loadConfig().ui?.port || 4319);
      const summary =
        formatSnapshotTextSummary(snap) +
        `\nBuilt-in Browser URL: http://127.0.0.1:${port} (or http://127.0.0.1:${port}/?mini=1 for compact side-pane HUD)`;
      return {
        content: [{ type: "text", text: summary }],
        structuredContent: snap,
      };
    }

    if (name === "turbo_get_snapshot") {
      const snap = args.demo ? buildDemoSnapshot() : buildDashboardSnapshot();
      return { content: [{ type: "text", text: "Snapshot refreshed." }], structuredContent: snap };
    }

    if (name === "turbo_update_budget") {
      const snap = updateBudgetAction(args);
      return { content: [{ type: "text", text: `Updated budget plan to ${snap.budget.plan}.` }], structuredContent: snap };
    }

    if (name === "turbo_update_settings") {
      const snap = updateSettingsAction(args);
      return { content: [{ type: "text", text: "Updated claude-turbo optimizer settings." }], structuredContent: snap };
    }

    if (name === "turbo_reset_metrics") {
      const snap = resetMetricsAction();
      return { content: [{ type: "text", text: "Reset claude-turbo savings metrics." }], structuredContent: snap };
    }

    if (name === "turbo_run_doctor") {
      const report = runDoctorChecks({ skipSubprocess: true });
      return { content: [{ type: "text", text: `Doctor: ${report.passed}/${report.total} checks passed.` }], structuredContent: report };
    }

    if (name === "turbo_set_mode") {
      const snap = applyModeAction(args.mode);
      return { content: [{ type: "text", text: `Switched claude-turbo mode to ${snap.mode}.` }], structuredContent: snap };
    }

    if (name === "turbo_optimize_prompt") {
      const res = optimizePrompt(args.prompt || "");
      return { content: [{ type: "text", text: res.optimizedPrompt }], structuredContent: res };
    }

    if (name === "turbo_push_command") {
      const res = pushCommandToClaudeApp(args.command, {
        autoSubmit: Boolean(args.autoSubmit),
        confirmClear: Boolean(args.confirmClear),
        dryRun: Boolean(args.dryRun),
      });
      return { isError: !res.ok, content: [{ type: "text", text: res.message || res.error || "Done" }], structuredContent: res };
    }

    if (name === "turbo_audit_bloat") {
      const report = args.demo ? buildDemoBloatAudit() : runBloatAudit({ projectDir: args.projectDir || undefined });
      return {
        content: [{ type: "text", text: `Startup audit: ~${report.baselineTokens} tokens/turn (Grade ${report.grade}, ${report.counts.unusedMcpServers} unused MCP).` }],
        structuredContent: report,
      };
    }

    if (name === "turbo_test_local_llm") {
      const probe = await probeLocalLlm({
        endpoint: args.endpoint,
        provider: args.provider,
        allowRemote: args.allowRemote,
      });
      return {
        isError: !probe.ok,
        content: [{ type: "text", text: probe.ok ? `Connected (${probe.providerDetected}, ${probe.models.length} models)` : probe.error }],
        structuredContent: probe,
      };
    }

    if (name === "turbo_update_local_llm") {
      const snap = updateLocalLlmAction(args);
      return {
        content: [{ type: "text", text: `Updated Local LLM worker (${snap.config.localLlm?.enabled ? "ON" : "OFF"} -> ${snap.config.localLlm?.endpoint}).` }],
        structuredContent: snap,
      };
    }

    if (name === "local_offload") {
      const res = await runLocalOffload({
        task: args.task,
        prompt: args.prompt,
        files: args.files,
        logFile: args.log_file,
        context: args.context,
        model: args.model,
        resolvePathFn: resolveTargetPath,
      });
      return { isError: !res.ok, content: [{ type: "text", text: res.text }] };
    }

    if (name === "query_log") {
      const res = querySavedLog({
        logFile: args.log_file,
        mode: args.mode,
        query: args.query,
        regex: Boolean(args.regex),
        maxMatches: args.max_matches,
      });
      // Saved command logs were already omitted by cmd-compress; track avoided raw-log reads separately (savedTokens: 0).
      const avoided = Math.max(0, estimateTokens(res.rawChars) - estimateTokens(res.compressedChars));
      if (res.ok && avoided > 50 && !res.truncated) {
        recordMetric({
          kind: "mcp_query_log",
          file: res.logName || "cmd.log",
          savedTokens: 0,
          estimatedAvoidedTokens: avoided,
        });
      }
      return { isError: !res.ok, content: [{ type: "text", text: res.text }] };
    }

    if (name === "repo_map") {
      const target = resolveTargetPath(args.path);
      if (!fs.existsSync(target)) {
        return { isError: true, content: [{ type: "text", text: `Directory not found: ${target}` }] };
      }
      const text = buildRepoMap(target, {
        maxDepth: args.max_depth ?? 4,
        maxFiles: args.max_files ?? 120,
        includeSymbols: args.include_symbols ?? true,
      });
      return { content: [{ type: "text", text }] };
    }

    if (name === "file_outline") {
      const target = resolveTargetPath(args.path);
      const cfg = loadConfig();
      if (cfg.secretGuard?.enabled !== false && cfg.secretGuard?.protectSensitiveFiles !== false) {
        const sens = checkSensitiveFilePath(target);
        if (sens.sensitive) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `[claude-turbo secret guard] Blocked code-lens outline of ${sens.reason}. Use built-in Read so the user can explicitly confirm, or inspect .env.example instead.`,
              },
            ],
          };
        }
      }
      if (!fs.existsSync(target)) {
        return { isError: true, content: [{ type: "text", text: `File not found: ${target}` }] };
      }
      const content = fs.readFileSync(target, "utf8");
      const outline = extractOutline(content, target, {
        includeImports: args.include_imports ?? true,
      });
      const text = formatOutline(outline, 6000, content);
      const isTruncated = text.includes("outline truncated");
      const avoided = Math.max(0, estimateTokens(content) - estimateTokens(text));
      // Do not inflate totalSavedTokens with whole-file hypotheticals; record non-truncated avoided reads separately.
      if (!isTruncated && avoided > 50) {
        recordMetric({
          kind: "mcp_outline",
          file: path.basename(target),
          savedTokens: 0,
          estimatedAvoidedTokens: avoided,
        });
      }
      return { content: [{ type: "text", text }] };
    }

    if (name === "read_symbol") {
      const target = resolveTargetPath(args.path);
      const cfg = loadConfig();
      if (cfg.secretGuard?.enabled !== false && cfg.secretGuard?.protectSensitiveFiles !== false) {
        const sens = checkSensitiveFilePath(target);
        if (sens.sensitive) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `[claude-turbo secret guard] Blocked code-lens read of ${sens.reason}. Use built-in Read so the user can explicitly confirm, or inspect .env.example instead.`,
              },
            ],
          };
        }
      }
      if (!fs.existsSync(target)) {
        return { isError: true, content: [{ type: "text", text: `File not found: ${target}` }] };
      }
      const content = fs.readFileSync(target, "utf8");
      const slice = readSymbolSlice(content, target, {
        symbol: args.symbol ?? null,
        startLine: args.start_line ?? null,
        endLine: args.end_line ?? null,
        contextLines: args.context_lines ?? 2,
      });
      // Explicit line ranges credit 0 (sed -n returns the same text).
      // Non-truncated symbol lookups record avoided whole-file reading separately (outside totalSavedTokens).
      const isSymbolLookup = Boolean(args.symbol) && args.start_line == null && args.end_line == null;
      const avoided = isSymbolLookup && slice.found && !slice.truncated
        ? Math.max(0, estimateTokens(content) - estimateTokens(slice.text))
        : 0;
      if (avoided > 50) {
        recordMetric({
          kind: "mcp_read_symbol",
          file: path.basename(target),
          symbol: args.symbol,
          savedTokens: 0,
          estimatedAvoidedTokens: avoided,
        });
      }
      return { isError: !slice.found, content: [{ type: "text", text: slice.text }] };
    }

    if (name === "find_and_read") {
      const target = resolveTargetPath(args.path);
      if (!fs.existsSync(target)) {
        return { isError: true, content: [{ type: "text", text: `Path not found: ${target}` }] };
      }
      const res = findAndReadSymbols(target, {
        query: args.query,
        fileGlob: args.file_glob ?? null,
        maxMatches: args.max_matches ?? 3,
      });
      // Never inflate totalSavedTokens or credit truncated/missing text; track clean symbol lookup avoided reads separately.
      const avoided = res.matchCount > 0 && !res.truncated
        ? Math.max(0, estimateTokens(res.rawChars) - estimateTokens(res.compressedChars))
        : 0;
      if (avoided > 50) {
        recordMetric({
          kind: "mcp_find_and_read",
          file: String(args.query || "").slice(0, 48),
          savedTokens: 0,
          estimatedAvoidedTokens: avoided,
        });
      }
      return { content: [{ type: "text", text: res.text }] };
    }

    if (name === "smart_search") {
      const target = resolveTargetPath(args.path);
      if (!fs.existsSync(target)) {
        return { isError: true, content: [{ type: "text", text: `Path not found: ${target}` }] };
      }
      const text = smartSearch(target, {
        query: args.query,
        regex: Boolean(args.regex),
        fileGlob: args.file_glob ?? null,
        maxResults: args.max_results ?? 40,
      });
      return { content: [{ type: "text", text }] };
    }

    if (name === "impact_map") {
      const root = resolveTargetPath(args.root);
      const target = resolveTargetPath(args.path);
      if (!fs.existsSync(target)) {
        return { isError: true, content: [{ type: "text", text: `File not found: ${target}` }] };
      }
      const text = buildImpactMap(root, target, { symbol: args.symbol ?? null });
      return { content: [{ type: "text", text }] };
    }

    if (name === "read_batch") {
      const batch = readBatchSymbols(args.targets, resolveTargetPath);
      // Explicit line ranges credit 0 (sed -n returns the same text); truncated batches credit 0.
      // Clean non-truncated symbol lookups record estimated avoided whole-file reading separately (outside totalSavedTokens).
      const avoided = !batch.truncated && !batch.explicitRangeOnly
        ? estimateTokens(batch.symbolAvoidedChars || 0)
        : 0;
      if (avoided > 50) {
        recordMetric({
          kind: "mcp_read_batch",
          file: `${Array.isArray(args.targets) ? args.targets.length : 0} targets`,
          savedTokens: 0,
          estimatedAvoidedTokens: avoided,
        });
      }
      return { content: [{ type: "text", text: batch.text }] };
    }

    if (name === "git_brief") {
      const target = resolveTargetPath(args.path);
      const text = buildGitBrief(target, { includeDiff: args.include_diff ?? true });
      return { content: [{ type: "text", text }] };
    }

    return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: `Tool error (${name}): ${err.message}` }],
    };
  }
}

function handleReadResource(uri) {
  if (uri === DASHBOARD_UI_URI) {
    const html = fs.readFileSync(DASHBOARD_HTML_PATH, "utf8");
    return {
      contents: [
        {
          uri: DASHBOARD_UI_URI,
          mimeType: "text/html;profile=mcp-app",
          text: html,
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    };
  }
  return null;
}

const PROMPTS = [
  {
    name: "claude-turbo-dashboard",
    title: "⚡ Open Claude Turbo Dashboard",
    description: "Load the interactive Claude Turbo Token Usage, Remaining Quota, Burn Forecast & Optimizer Cockpit right inside Claude.",
    arguments: [
      { name: "demo", description: "Optional: 'true' to open in sanitized Demo Preview mode.", required: false },
    ],
  },
  {
    name: "claude-turbo-stats",
    title: "📊 Quick Token Stats & Quota Left",
    description: "Check active context remaining, 5-hour/7-day quota left, burn pace, and total tokens saved by claude-turbo.",
    arguments: [],
  },
  {
    name: "claude-turbo-workflow",
    title: "🤖 Run Smart Workflow (Plan / Debug / Audit / Handoff)",
    description: "Launch plan-first, smart-debug, audit-diff, or handoff (always asks before /clear) directly from Claude's + menu.",
    arguments: [
      { name: "mode", description: "One of: plan-first, smart-debug, audit-diff, handoff (default: plan-first).", required: false },
    ],
  },
  {
    name: "claude-turbo-impact",
    title: "🔍 Trace Refactor Impact Map",
    description: "Use code-lens impact_map to list all importers, symbol callers, and related tests before editing a file.",
    arguments: [
      { name: "file", description: "Target file path to inspect.", required: true },
      { name: "symbol", description: "Optional symbol name to trace.", required: false },
    ],
  },
  {
    name: "claude-turbo-mode",
    title: "🎛️ Switch Mode (Balanced / Max Savings / Gentle)",
    description: "Switch Claude Turbo's token-saving & guardrail intensity preset right from Claude's + menu.",
    arguments: [
      { name: "mode", description: "One of: balanced, max-savings, gentle (default: balanced).", required: false },
    ],
  },
  {
    name: "claude-turbo-find",
    title: "⚡ Find & Read Symbol (1-Turn)",
    description: "Locate and read a function, class, or symbol implementation in ONE fast code-lens call.",
    arguments: [
      { name: "symbol", description: "Function, class, or identifier to locate and read.", required: true },
    ],
  },
  {
    name: "claude-turbo-audit",
    title: "🧹 Audit Startup Context & Unused MCP Bloat",
    description: "Inspect fixed per-turn tokens eaten by CLAUDE.md, skills, agents, and MCP servers unused in 30 days.",
    arguments: [],
  },
  {
    name: "claude-turbo-browser",
    title: "🌐 Open Claude Turbo in Claude's Built-in Browser",
    description: "Auto-start the local cockpit and open http://127.0.0.1:4319 inside Claude Desktop's built-in Browser / Preview pane.",
    arguments: [
      { name: "mini", description: "Optional: 'true' to open compact Mini-HUD mode (?mini=1).", required: false },
    ],
  },
  {
    name: "claude-turbo-offload",
    title: "🖥️ Offload Heavy Read/Draft to Local/LAN LLM",
    description: "Send bulky file summaries, log analysis, or boilerplate drafting to your local/LAN Ollama or LM Studio machine to save Claude tokens.",
    arguments: [
      { name: "task", description: "What you want your local/LAN LLM worker to summarize, analyze, or draft.", required: true },
    ],
  },
];

function handleGetPrompt(name, args = {}) {
  if (name === "claude-turbo-dashboard") {
    const demo = String(args?.demo || "").toLowerCase() === "true";
    return {
      description: "Open the interactive Claude Turbo Token Usage & Quota Dashboard inside Claude.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Call the code-lens \`show_dashboard\` tool${demo ? " with demo=true" : ""} right now so I can view my interactive Claude Turbo token usage, remaining quota, and optimizer controls directly here.`,
          },
        },
      ],
    };
  }
  if (name === "claude-turbo-stats") {
    const snap = buildDashboardSnapshot();
    return {
      description: "Live snapshot of Claude Code token usage and remaining quota.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Here is my live claude-turbo telemetry. Call \`show_dashboard\` if interactive UI is available, or give me a 3-line summary highlighting what I have left and any efficiency tips:\n\n${formatSnapshotTextSummary(snap)}`,
          },
        },
      ],
    };
  }
  if (name === "claude-turbo-workflow") {
    const mode = String(args?.mode || "plan-first").trim().toLowerCase();
    const map = {
      "plan-first": "Run the /plan-first workflow: map scope cheaply with code-lens (repo_map, file_outline, impact_map) and present a concise verified plan before editing files.",
      "smart-debug": "Run the /smart-debug workflow: reproduce minimally, inspect surgically with code-lens, state the verified root cause before editing, and lock in a regression check.",
      "audit-diff": "Run the /audit-diff workflow in an isolated context: inspect git diff and caller impact via impact_map, and surface only real bugs, regressions, or edge cases.",
      handoff: "Run the /handoff workflow: write a compact .claude-turbo-handoff.md checkpoint grounded in git status, then ASK MY PERMISSION before suggesting or running /clear.",
    };
    return {
      description: `Launch claude-turbo ${mode} workflow.`,
      messages: [{ role: "user", content: { type: "text", text: map[mode] || map["plan-first"] } }],
    };
  }
  if (name === "claude-turbo-impact") {
    const file = args?.file || "";
    const sym = args?.symbol ? ` for symbol "${args.symbol}"` : "";
    return {
      description: "Trace callers, importers, and related test files before refactoring.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Call code-lens \`impact_map\` on "${file}"${sym} and summarize the blast radius and exact test files we should run after editing.`,
          },
        },
      ],
    };
  }
  if (name === "claude-turbo-mode") {
    const mode = String(args?.mode || "balanced").trim().toLowerCase();
    try {
      const snap = applyModeAction(mode);
      return {
        description: `Switched claude-turbo mode to ${snap.mode}.`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `I just switched claude-turbo to "${snap.mode}" mode. Call \`show_dashboard\` so I can see the updated shields and status.`,
            },
          },
        ],
      };
    } catch (err) {
      return {
        description: "Mode selection help.",
        messages: [{ role: "user", content: { type: "text", text: `Explain claude-turbo modes (balanced, max-savings, gentle). Error: ${err.message}` } }],
      };
    }
  }
  if (name === "claude-turbo-find") {
    const sym = String(args?.symbol || "").trim();
    return {
      description: "Find and read symbol implementation in one fast code-lens call.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Call code-lens \`find_and_read\` with query="${sym}" and briefly explain how it works and where it is used.`,
          },
        },
      ],
    };
  }
  if (name === "claude-turbo-audit") {
    const rep = runBloatAudit();
    const recLines = rep.recommendations
      .slice(0, 4)
      .map((r) => `- ${r.title}: ${r.detail}`)
      .join("\n");
    return {
      description: "Startup context bloat & unused MCP server audit.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Here is my local claude-turbo startup context audit (Grade ${rep.grade}, ~${rep.baselineTokens} tokens/turn across ${rep.counts.mcpServers} MCP server(s), ${rep.counts.skills} skills, ${rep.counts.agents} agents):\n\n${recLines}\n\nSummarize the top 2 highest-ROI cleanups I should make safely (do not delete any files without asking me first).`,
          },
        },
      ],
    };
  }
  if (name === "claude-turbo-browser") {
    kickOffDashboardAutoStart();
    const port = Number(loadConfig().ui?.port || 4319);
    const mini = String(args?.mini || "").toLowerCase() === "true";
    const url = `http://127.0.0.1:${port}${mini ? "/?mini=1" : ""}`;
    return {
      description: "Open the live Claude Turbo cockpit inside Claude's built-in Browser / Preview pane.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Open ${url} right now inside Claude's own built-in Browser or Preview pane (use preview_start "claude-turbo" or Claude's built-in browser tool — do NOT open an external system browser). If no browser/preview pane is available in this tab, call code-lens \`show_dashboard\` to render it inline here.`,
          },
        },
      ],
    };
  }
  if (name === "claude-turbo-offload") {
    const req = String(args?.task || "Summarize the main files in this project").trim();
    return {
      description: "Delegate bulky summarization, log analysis, or boilerplate drafting to the configured local/LAN LLM.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Use code-lens \`local_offload\` to delegate this heavy work to my configured local/LAN LLM (0 Claude tokens), then concisely review and present the result: ${req}`,
          },
        },
      ],
    };
  }
  return null;
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  if (method === "initialize") {
    // Automatically ensure the local live dashboard server is up whenever Claude Desktop opens
    kickOffDashboardAutoStart();
    const clientVersion = params?.protocolVersion || "2025-03-26";
    sendResult(id, {
      protocolVersion: clientVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
        extensions: {
          "io.modelcontextprotocol/ui": {
            mimeTypes: ["text/html;profile=mcp-app"],
          },
        },
      },
      serverInfo: SERVER_INFO,
      instructions: SERVER_INSTRUCTIONS,
    });
    return;
  }

  if (method === "ping") return sendResult(id, {});
  if (method === "tools/list") return sendResult(id, { tools: TOOLS });
  if (method === "tools/call") {
    try {
      const res = await handleToolCall(params?.name, params?.arguments || {});
      sendResult(id, res);
    } catch (err) {
      sendResult(id, { isError: true, content: [{ type: "text", text: `Tool error: ${err.message}` }] });
    }
    return;
  }
  if (method === "resources/list") return sendResult(id, { resources: RESOURCES });
  if (method === "resources/read") {
    const res = handleReadResource(params?.uri);
    return res ? sendResult(id, res) : sendError(id, -32002, `Resource not found: ${params?.uri}`);
  }
  if (method === "prompts/list") return sendResult(id, { prompts: PROMPTS });
  if (method === "prompts/get") {
    const p = handleGetPrompt(params?.name, params?.arguments || {});
    return p ? sendResult(id, p) : sendError(id, -32602, `Prompt not found: ${params?.name}`);
  }

  sendError(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let msgQueue = Promise.resolve();

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[code-lens] Invalid JSON-RPC message: ${err.message}\n`);
    return;
  }
  msgQueue = msgQueue
    .then(() => handleMessage(parsed))
    .catch((err) => {
      process.stderr.write(`[code-lens] Handler error: ${err.message}\n`);
    });
});

rl.on("close", () => {
  msgQueue.finally(() => {
    process.exitCode = 0;
    process.stdout.end();
  });
});
