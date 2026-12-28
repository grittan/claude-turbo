#!/usr/bin/env node
// code-lens: Zero-dependency local MCP stdio server for token-efficient code navigation
// AND an interactive MCP App (ui://claude-turbo/dashboard) that renders the live
// Token Usage & Remaining-Quota Dashboard right inside Claude Desktop.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  buildRepoMap,
  extractOutline,
  formatOutline,
  readSymbolSlice,
  smartSearch,
} from "../lib/code-analyzer.mjs";
import { PLUGIN_ROOT, estimateTokens, recordMetric } from "../lib/config.mjs";
import {
  buildDemoSnapshot,
  formatSnapshotTextSummary,
  resetMetricsAction,
  updateBudgetAction,
  updateSettingsAction,
} from "../lib/dashboard-actions.mjs";
import { buildDashboardSnapshot } from "../lib/usage-scanner.mjs";

const SERVER_INFO = {
  name: "code-lens",
  version: "1.1.0",
};

export const DASHBOARD_UI_URI = "ui://claude-turbo/dashboard";
const DASHBOARD_HTML_PATH = path.join(PLUGIN_ROOT, "ui", "index.html");

const RESOURCES = [
  {
    uri: DASHBOARD_UI_URI,
    name: "Claude Turbo Dashboard",
    description: "Interactive Token Usage, Remaining Quota & Optimizer Cockpit embedded inside Claude.",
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
    description:
      "Compact gitignore-aware repo map with line counts and top-level symbols. Use first to orient in a codebase instead of running many ls/glob/Read calls.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Root directory (defaults to cwd)." },
        max_depth: { type: "integer", description: "Max directory depth (default 4)." },
        max_files: { type: "integer", description: "Max files to list (default 120)." },
        include_symbols: { type: "boolean", description: "Include top-level symbols (default true)." },
      },
    },
  },
  {
    name: "file_outline",
    description:
      "Extract structural outline (imports, classes, functions, methods, headings + exact line ranges) without reading full file bodies. Cuts file read tokens 80-95%.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file." },
        include_imports: { type: "boolean", description: "Include import summary (default true)." },
      },
      required: ["path"],
    },
  },
  {
    name: "read_symbol",
    description:
      "Read only a specific symbol (function/class/method/section) or exact line range from a file with line numbers. Use after file_outline instead of reading whole files.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path to the file." },
        symbol: { type: "string", description: "Symbol name (e.g. 'parseConfig' or 'Router.handle')." },
        start_line: { type: "integer", description: "1-indexed start line (if not querying by symbol)." },
        end_line: { type: "integer", description: "1-indexed end line (optional)." },
        context_lines: { type: "integer", description: "Extra context lines around symbol (default 2)." },
      },
      required: ["path"],
    },
  },
  {
    name: "smart_search",
    description:
      "Token-budgeted, gitignore-aware codebase search that skips binaries/minified lines, ranks source files above tests/docs, and groups results by file.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text or regex pattern to search for." },
        path: { type: "string", description: "Directory to search (defaults to cwd)." },
        regex: { type: "boolean", description: "Treat query as regex (default false)." },
        file_glob: { type: "string", description: "Optional glob filter (e.g. '*.ts,*.tsx')." },
        max_results: { type: "integer", description: "Max matches shown (default 40)." },
      },
      required: ["query"],
    },
  },
  {
    name: "show_dashboard",
    title: "Claude Turbo Dashboard",
    description:
      "Open the interactive Claude Turbo Token Usage, Remaining Quota & Optimizer Controls UI directly inside Claude. Use when the user asks to see token usage, remaining quota, or Claude Turbo controls.",
    inputSchema: {
      type: "object",
      properties: {
        demo: { type: "boolean", description: "Show sample demo data instead of local transcripts (default false)." },
      },
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_UI_URI,
      },
      "ui/resourceUri": DASHBOARD_UI_URI,
    },
  },
  // App-only backend tools (visibility: ["app"]) — invoked by the embedded dashboard UI over postMessage;
  // hidden from the model so they add 0 startup tokens to Claude's context.
  {
    name: "turbo_get_snapshot",
    description: "Fetch live or demo token usage snapshot for the Claude Turbo UI.",
    inputSchema: {
      type: "object",
      properties: {
        demo: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_update_budget",
    description: "Update Claude plan preset or custom token/USD limits from the Claude Turbo UI.",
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
    description: "Toggle claude-turbo optimizer hooks from the Claude Turbo UI.",
    inputSchema: {
      type: "object",
      properties: {
        readGuard: { type: "boolean" },
        bashCompression: { type: "boolean" },
        contextMonitor: { type: "boolean" },
        sessionOrient: { type: "boolean" },
        autoWorkflows: { type: "boolean" },
      },
    },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "turbo_reset_metrics",
    description: "Clear claude-turbo saved-token telemetry log from the UI.",
    inputSchema: { type: "object", properties: {} },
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

function handleToolCall(name, args = {}) {
  try {
    if (name === "show_dashboard") {
      const snap = args.demo ? buildDemoSnapshot() : buildDashboardSnapshot();
      return {
        content: [{ type: "text", text: formatSnapshotTextSummary(snap) }],
        structuredContent: snap,
      };
    }

    if (name === "turbo_get_snapshot") {
      const snap = args.demo ? buildDemoSnapshot() : buildDashboardSnapshot();
      return {
        content: [{ type: "text", text: "Snapshot refreshed." }],
        structuredContent: snap,
      };
    }

    if (name === "turbo_update_budget") {
      const snap = updateBudgetAction(args);
      return {
        content: [{ type: "text", text: `Updated budget plan to ${snap.budget.plan}.` }],
        structuredContent: snap,
      };
    }

    if (name === "turbo_update_settings") {
      const snap = updateSettingsAction(args);
      return {
        content: [{ type: "text", text: "Updated claude-turbo optimizer settings." }],
        structuredContent: snap,
      };
    }

    if (name === "turbo_reset_metrics") {
      const snap = resetMetricsAction();
      return {
        content: [{ type: "text", text: "Reset claude-turbo savings metrics." }],
        structuredContent: snap,
      };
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
      if (!fs.existsSync(target)) {
        return { isError: true, content: [{ type: "text", text: `File not found: ${target}` }] };
      }
      const content = fs.readFileSync(target, "utf8");
      const outline = extractOutline(content, target, {
        includeImports: args.include_imports ?? true,
      });
      const text = formatOutline(outline);
      const saved = Math.max(0, estimateTokens(content) - estimateTokens(text));
      if (saved > 50) {
        recordMetric({
          kind: "mcp_outline",
          file: path.basename(target),
          rawTokens: estimateTokens(content),
          compressedTokens: estimateTokens(text),
          savedTokens: saved,
        });
      }
      return { content: [{ type: "text", text }] };
    }

    if (name === "read_symbol") {
      const target = resolveTargetPath(args.path);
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
      const saved = Math.max(0, estimateTokens(content) - estimateTokens(slice.text));
      if (slice.found && saved > 50) {
        recordMetric({
          kind: "mcp_read_symbol",
          file: path.basename(target),
          symbol: args.symbol || `L${slice.startLine}-${slice.endLine}`,
          rawTokens: estimateTokens(content),
          compressedTokens: estimateTokens(slice.text),
          savedTokens: saved,
        });
      }
      return { isError: !slice.found, content: [{ type: "text", text: slice.text }] };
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
          _meta: {
            ui: {
              prefersBorder: true,
            },
          },
        },
      ],
    };
  }
  return null;
}

function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  if (method === "initialize") {
    const clientVersion = params?.protocolVersion || "2025-03-26";
    sendResult(id, {
      protocolVersion: clientVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
      },
      serverInfo: SERVER_INFO,
    });
    return;
  }

  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(id, { tools: TOOLS });
    return;
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const toolArgs = params?.arguments || {};
    const result = handleToolCall(toolName, toolArgs);
    sendResult(id, result);
    return;
  }

  if (method === "resources/list") {
    sendResult(id, { resources: RESOURCES });
    return;
  }

  if (method === "resources/read") {
    const res = handleReadResource(params?.uri);
    if (res) {
      sendResult(id, res);
    } else {
      sendError(id, -32002, `Resource not found: ${params?.uri}`);
    }
    return;
  }

  if (method === "prompts/list") {
    sendResult(id, { prompts: [] });
    return;
  }

  sendError(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    handleMessage(msg);
  } catch (err) {
    process.stderr.write(`[code-lens] Invalid JSON-RPC message: ${err.message}\n`);
  }
});

rl.on("close", () => {
  process.exit(0);
});
