#!/usr/bin/env node
// Local zero-dependency HTTP + Server-Sent Events (SSE) server for the claude-turbo
// Token Usage & Quota Dashboard UI. Binds strictly to 127.0.0.1 for local-only privacy.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDemoBloatAudit, runBloatAudit } from "../lib/bloat-auditor.mjs";
import { getStateDir, loadConfig, PLUGIN_ROOT, TURBO_VERSION } from "../lib/config.mjs";
import {
  applyModeAction,
  buildDemoSnapshot,
  resetMetricsAction,
  updateBudgetAction,
  updateLocalLlmAction,
  updateSettingsAction,
} from "../lib/dashboard-actions.mjs";
import { runDoctorChecks } from "../lib/doctor.mjs";
import { probeLocalLlm, runLocalOffload } from "../lib/local-llm.mjs";
import {
  RECOMMENDED_OLLAMA_MODELS,
  generateLanFirewallBat,
  generateUnixWorkerSh,
  generateWindowsWorkerBat,
  getCopyableOneLiner,
  getLanHostInfo,
  getLocalOllamaInstallStatus,
  sanitizeOllamaModel,
  startLocalOllamaInstall,
} from "../lib/ollama-setup.mjs";
import { optimizePrompt } from "../lib/prompt-optimizer.mjs";
import { pushCommandToClaudeApp } from "../lib/push-to-claude.mjs";
import { checkSensitiveFilePath } from "../lib/secret-guard.mjs";
import { buildDashboardSnapshot } from "../lib/usage-scanner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.join(__dirname, "index.html");

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 256_000) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  // Allow framing strictly by localhost / Claude Desktop built-in browser/preview panes (blocks external sites)
  "Content-Security-Policy":
    "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* https://claude.ai",
};

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

// Defend local 127.0.0.1 dashboard against DNS rebinding and cross-site CSRF from random webpages
function isAllowedLocalRequest(req, actualPort) {
  const hostHdr = String(req.headers.host || "").toLowerCase().trim();
  const allowedHosts = new Set([
    `127.0.0.1:${actualPort}`,
    `localhost:${actualPort}`,
    `[::1]:${actualPort}`,
    "127.0.0.1",
    "localhost",
  ]);
  if (hostHdr && !allowedHosts.has(hostHdr)) {
    return { ok: false, reason: "Invalid Host header (blocked DNS rebinding)." };
  }

  const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (fetchSite === "cross-site") {
    return { ok: false, reason: "Cross-site browser request blocked." };
  }

  const origin = String(req.headers.origin || "").toLowerCase().trim();
  if (origin) {
    const allowedOrigins = new Set([
      `http://127.0.0.1:${actualPort}`,
      `http://localhost:${actualPort}`,
      `http://[::1]:${actualPort}`,
    ]);
    if (!allowedOrigins.has(origin)) {
      return { ok: false, reason: "Cross-origin request blocked." };
    }
  }
  return { ok: true };
}

export function startDashboardServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const port = options.port ?? 4319;
  const claudeDir = options.claudeDir;

  const sseClients = new Set();
  let broadcastTimer = null;
  let watcher = null;

  function broadcastSnapshot(snap) {
    if (sseClients.size === 0) return;
    const payload = `event: snapshot\ndata: ${JSON.stringify(snap || buildDashboardSnapshot({ claudeDir }))}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function scheduleBroadcast() {
    if (sseClients.size === 0) return;
    clearTimeout(broadcastTimer);
    broadcastTimer = setTimeout(() => broadcastSnapshot(), 250);
  }

  // Watch ~/.claude-turbo state dir for instant live-state / metrics / config updates
  try {
    const stateDir = getStateDir();
    fs.mkdirSync(stateDir, { recursive: true });
    watcher = fs.watch(stateDir, { persistent: false }, () => scheduleBroadcast());
    watcher.on("error", () => {});
  } catch {
    watcher = null;
  }

  // Gentle periodic refresh for transcript changes while SSE clients are connected
  const heartbeat = setInterval(() => {
    if (sseClients.size > 0) broadcastSnapshot();
  }, 10_000);
  heartbeat.unref();

  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    const authCheck = isAllowedLocalRequest(req, actualPort);
    if (!authCheck.ok) {
      sendJson(res, 403, { error: authCheck.reason });
      return;
    }

    const url = new URL(req.url || "/", `http://${host}`);

    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = fs.readFileSync(INDEX_HTML_PATH, "utf8");
        res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          service: "claude-turbo-ui",
          version: TURBO_VERSION,
          port: actualPort,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/audit") {
        const demo = url.searchParams.get("demo") === "1" || url.searchParams.get("demo") === "true";
        const report = demo ? buildDemoBloatAudit() : runBloatAudit({ claudeDir });
        sendJson(res, 200, report);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/doctor") {
        sendJson(res, 200, runDoctorChecks({ skipSubprocess: false }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/stream") {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        sseClients.add(res);
        const snap = buildDashboardSnapshot({ claudeDir });
        res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/snapshot") {
        sendJson(res, 200, buildDashboardSnapshot({ claudeDir }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/demo") {
        sendJson(res, 200, buildDemoSnapshot());
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/budget") {
        const body = await readJsonBody(req);
        const snap = updateBudgetAction(body, { claudeDir });
        sendJson(res, 200, snap);
        broadcastSnapshot(snap);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/mode") {
        const body = await readJsonBody(req);
        const snap = applyModeAction(body.mode, { claudeDir });
        sendJson(res, 200, snap);
        broadcastSnapshot(snap);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/settings") {
        const body = await readJsonBody(req);
        const snap = updateSettingsAction(body, { claudeDir });
        sendJson(res, 200, snap);
        broadcastSnapshot(snap);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/metrics/reset") {
        const snap = resetMetricsAction({ claudeDir });
        sendJson(res, 200, snap);
        broadcastSnapshot(snap);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/optimize-prompt") {
        const body = await readJsonBody(req);
        sendJson(res, 200, optimizePrompt(body.prompt || ""));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/local-llm/setup-info") {
        const model = url.searchParams.get("model") || "qwen2.5-coder:14b";
        const isDemo = url.searchParams.get("demo") === "1" || url.searchParams.get("demo") === "true";
        try {
          const safeModel = sanitizeOllamaModel(model);
          const lanInfo = isDemo
            ? {
                hostname: "my-gpu-pc",
                lanIp: "192.168.1.50",
                interfaceName: "Ethernet",
                port: 11434,
                lanUrl: "http://192.168.1.50:11434",
                hostUrl: "http://my-gpu-pc:11434",
                ollamaHostEnv: "0.0.0.0:11434",
              }
            : getLanHostInfo(11434);
          sendJson(res, 200, {
            ok: true,
            recommendedModels: RECOMMENDED_OLLAMA_MODELS,
            lanInfo,
            clientConnectCmd: `node cli/turbo.mjs llm config --url ${lanInfo.lanUrl} --model ${safeModel} --enable`,
            oneLiners: {
              windows: getCopyableOneLiner("windows", safeModel),
              macos: getCopyableOneLiner("macos", safeModel),
              linux: getCopyableOneLiner("linux", safeModel),
            },
            installJob: getLocalOllamaInstallStatus(),
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/local-llm/firewall-script") {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": 'attachment; filename="Enable-Ollama-LAN-Firewall.bat"',
          "Cache-Control": "no-store",
        });
        res.end(generateLanFirewallBat());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/local-llm/setup-script") {
        const targetOs = (url.searchParams.get("os") || "windows").toLowerCase();
        const model = url.searchParams.get("model") || "qwen2.5-coder:14b";
        const lanAccess = url.searchParams.get("lan") !== "0";
        try {
          const isWin = targetOs === "windows" || targetOs === "win" || targetOs === "bat";
          const content = isWin
            ? generateWindowsWorkerBat({ model, lanAccess })
            : generateUnixWorkerSh({ model, lanAccess });
          const filename = isWin ? "Setup-Ollama-Worker.bat" : "setup-ollama-worker.sh";
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Disposition": `attachment; filename="${filename}"`,
            "Cache-Control": "no-store",
          });
          res.end(content);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/local-llm/install-status") {
        sendJson(res, 200, { ok: true, job: getLocalOllamaInstallStatus() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-llm/install-local") {
        const body = await readJsonBody(req);
        try {
          const resJob = startLocalOllamaInstall({
            model: body.model || "qwen2.5-coder:14b",
            lanAccess: body.lanAccess !== false,
            dryRun: Boolean(body.dryRun),
          });
          sendJson(res, 200, resJob);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-llm/test") {
        const body = await readJsonBody(req);
        const probe = await probeLocalLlm({
          endpoint: body.endpoint,
          provider: body.provider,
          allowRemote: Boolean(body.allowRemote),
        });
        sendJson(res, 200, probe);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/local-llm/files") {
        const isDemo = url.searchParams.get("demo") === "1" || url.searchParams.get("demo") === "true";
        if (isDemo) {
          sendJson(res, 200, {
            ok: true,
            dir: "my-web-app",
            defaultFile: "src/server.ts",
            files: ["README.md", "src/server.ts", "src/auth.ts", "src/checkout.ts", "package.json"],
          });
          return;
        }
        const cfg = loadConfig();
        const requestedDir = String(url.searchParams.get("dir") || "").trim();
        const fallbackDir = cfg.localLlm?.defaultDir || process.cwd() || PLUGIN_ROOT;
        const targetDir = path.resolve(requestedDir || fallbackDir);
        if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
          sendJson(res, 200, { ok: false, dir: targetDir, defaultFile: "", files: [], error: "Folder not found." });
          return;
        }
        const skipDirs = new Set([".git", "node_modules", "dist", "build", ".next", "__pycache__", ".venv", "venv"]);
        const found = [];
        try {
          for (const ent of fs.readdirSync(targetDir, { withFileTypes: true })) {
            if (found.length >= 24) break;
            if (ent.isFile()) {
              const full = path.join(targetDir, ent.name);
              if (checkSensitiveFilePath(full).sensitive) continue;
              if (/\.(png|jpg|jpeg|webp|gif|ico|zip|exe|dll|pdf|mp4|woff2?)$/i.test(ent.name)) continue;
              found.push(ent.name);
            } else if (ent.isDirectory() && !skipDirs.has(ent.name) && !ent.name.startsWith(".")) {
              try {
                for (const sub of fs.readdirSync(path.join(targetDir, ent.name), { withFileTypes: true })) {
                  if (found.length >= 24) break;
                  if (!sub.isFile()) continue;
                  const rel = `${ent.name}/${sub.name}`;
                  const full = path.join(targetDir, ent.name, sub.name);
                  if (checkSensitiveFilePath(full).sensitive) continue;
                  if (/\.(png|jpg|jpeg|webp|gif|ico|zip|exe|dll|pdf|mp4|woff2?)$/i.test(sub.name)) continue;
                  found.push(rel);
                }
              } catch {
                // ignore unreadable subdir
              }
            }
          }
        } catch {
          // ignore
        }
        const preferred =
          found.find((f) => /^readme\.md$/i.test(f)) ||
          found.find((f) => /\.(mjs|js|ts|tsx|py|go|rs)$/i.test(f)) ||
          found[0] ||
          "";
        sendJson(res, 200, { ok: true, dir: targetDir, defaultFile: preferred, files: found });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-llm/offload") {
        const body = await readJsonBody(req);
        const task = String(body.task || "ask");
        const prompt = String(body.prompt || "").trim();
        const baseDir = String(body.baseDir || "").replace(/[\r\n\0]/g, "").trim();
        const files = (Array.isArray(body.files)
          ? body.files.map((s) => String(s || "").trim()).filter(Boolean)
          : typeof body.files === "string"
            ? body.files
                .split(/[\r\n,]+/)
                .map((s) => s.trim())
                .filter(Boolean)
            : []
        ).slice(0, 8);
        const safeModelOpt = body.model ? String(body.model).replace(/[\r\n\0]/g, "").trim().slice(0, 120) : undefined;
        if (!prompt && files.length === 0 && task !== "analyze_log") {
          sendJson(res, 400, { ok: false, error: "Enter a prompt or file path to offload." });
          return;
        }
        if (body.demo) {
          sendJson(res, 200, {
            ok: true,
            demo: true,
            provider: "ollama",
            model: "qwen2.5-coder:14b",
            latencyMs: 2400,
            savedClaudeTokens: 4820,
            text: "[Local LLM Demo Preview (ollama:qwen2.5-coder:14b, 2.4s) — saved ~4,820 Claude tokens]\n- Summarized input files locally without spending any Claude tokens.\n- Ready to copy this compact brief straight into your Claude conversation.",
          });
          return;
        }
        try {
          const resolvePathFn = baseDir
            ? (p) => (path.isAbsolute(p) ? p : path.resolve(baseDir, p))
            : undefined;
          const result = await runLocalOffload({
            task,
            prompt,
            files,
            resolvePathFn,
            logFile: body.logFile ? String(body.logFile).trim() : undefined,
            model: safeModelOpt,
          });
          if (result.ok) broadcastSnapshot();
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/local-llm") {
        const body = await readJsonBody(req);
        try {
          const snap = updateLocalLlmAction(body, { claudeDir });
          sendJson(res, 200, snap);
          broadcastSnapshot(snap);
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/push-command") {
        const body = await readJsonBody(req);
        const result = pushCommandToClaudeApp(body.command, {
          autoSubmit: Boolean(body.autoSubmit),
          confirmClear: Boolean(body.confirmClear),
          dryRun: Boolean(body.dryRun),
        });
        sendJson(res, result.statusCode || (result.ok ? 200 : 400), result);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  server.on("close", () => {
    clearInterval(heartbeat);
    clearTimeout(broadcastTimer);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    for (const c of sseClients) {
      try {
        c.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({ server, host, port: actualPort, url: `http://${host}:${actualPort}` });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const portArgIdx = process.argv.indexOf("--port");
  const port = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : Number(process.env.PORT || 4319);
  startDashboardServer({ port })
    .then(({ url }) => {
      console.log(`⚡ claude-turbo v${TURBO_VERSION} Dashboard running at ${url} (SSE live stream enabled)`);
      console.log(`   Press Ctrl+C to stop.`);
    })
    .catch((err) => {
      console.error(`Failed to start dashboard: ${err.message}`);
      process.exit(1);
    });
}
