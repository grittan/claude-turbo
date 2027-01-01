// Universal Local & LAN LLM Offload Worker — Pure Node.js (zero dependencies).
// Supports Ollama (/api/tags, /api/chat) AND LM Studio / llama.cpp / vLLM (/v1/models, /v1/chat/completions)
// on localhost or another PC on your private LAN (e.g. http://my-llm-pc:11434).
// Security: restricts endpoints to localhost/private-LAN by default (SSRF defense) and enforces
// claude-turbo Secret Guard so .env, private keys, and live API tokens are never sent.

import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, estimateTokens, getStateDir, loadConfig, recordMetric } from "./config.mjs";
import { querySavedLog } from "./log-search.mjs";
import { STAY_ON_SMART_CHARS, chooseModel } from "./model-router.mjs";
import { checkSensitiveFilePath, scanTextForSecrets } from "./secret-guard.mjs";

const DEFAULT_LOCAL_LLM = {
  enabled: false,
  autoOffload: true,
  provider: "auto", // "auto" | "ollama" | "lmstudio" | "openai-compat"
  endpoint: "http://127.0.0.1:11434",
  model: "qwen2.5-coder:14b",
  numCtx: 16384,
  timeoutMs: 45000,
  keepAlive: "30m",
  smartModel: "", // optional second, stronger model for harder jobs; see model-router.mjs
  autoRoute: true,
  allowRemote: false,
};

const MODEL_CAPS_TTL_MS = 24 * 60 * 60 * 1000;
const modelThinkingCache = new Map(); // `${base}::${model}` -> { thinking: boolean, ts: number }

function getCapsCacheFile() {
  return path.join(getStateDir(), "ollama-model-caps.json");
}

export function clearModelCapabilitiesCache() {
  modelThinkingCache.clear();
  try {
    const f = getCapsCacheFile();
    if (fs.existsSync(f)) fs.unlinkSync(f);
  } catch {
    // ignore
  }
}

function readDiskCapsCache(cacheKey) {
  try {
    const f = getCapsCacheFile();
    if (!fs.existsSync(f)) return null;
    const data = JSON.parse(fs.readFileSync(f, "utf8"));
    const entry = data?.[cacheKey];
    if (entry && typeof entry.thinking === "boolean" && Date.now() - Number(entry.ts || 0) < MODEL_CAPS_TTL_MS) {
      return entry;
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function writeDiskCapsCache(cacheKey, entry) {
  try {
    const f = getCapsCacheFile();
    let data = {};
    if (fs.existsSync(f)) {
      try {
        data = JSON.parse(fs.readFileSync(f, "utf8")) || {};
      } catch {
        data = {};
      }
    }
    data[cacheKey] = entry;
    const keys = Object.keys(data);
    if (keys.length > 64) {
      keys.sort((a, b) => (data[b]?.ts || 0) - (data[a]?.ts || 0));
      const pruned = {};
      for (const k of keys.slice(0, 64)) pruned[k] = data[k];
      data = pruned;
    }
    atomicWriteFileSync(f, JSON.stringify(data));
  } catch {
    // fail open
  }
}

// Query Ollama /api/show once per (endpoint, model) and cache whether `capabilities` includes "thinking".
export async function ollamaModelSupportsThinking(base, model, timeoutMs = 3000) {
  const key = `${base}::${String(model || "").trim()}`;
  const mem = modelThinkingCache.get(key);
  if (mem && Date.now() - mem.ts < MODEL_CAPS_TTL_MS) {
    return mem.thinking;
  }
  const disk = readDiskCapsCache(key);
  if (disk) {
    modelThinkingCache.set(key, disk);
    return disk.thinking;
  }
  try {
    const r = await fetchJsonWithTimeout(
      `${base}/api/show`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
      },
      Math.min(3000, Math.max(500, timeoutMs))
    );
    if (r.ok && r.data && typeof r.data === "object") {
      const caps = Array.isArray(r.data.capabilities) ? r.data.capabilities : [];
      const thinking = caps.some((c) => String(c || "").toLowerCase() === "thinking");
      const entry = { thinking, ts: Date.now() };
      modelThinkingCache.set(key, entry);
      writeDiskCapsCache(key, entry);
      return thinking;
    }
  } catch {
    // Non-Ollama server or transient probe error -> do not poison cache; fail open to false
  }
  return false;
}

export function getLocalLlmConfig(override = null) {
  const cfg = loadConfig();
  return {
    ...DEFAULT_LOCAL_LLM,
    ...(cfg.localLlm || {}),
    ...(override || {}),
  };
}

export function isPrivateOrLocalHostname(rawHost) {
  const host = String(rawHost || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".home") || host.endsWith(".internal")) {
    return true;
  }
  // Single-label LAN machine hostname (e.g., "my-gpu-box", "llm-server")
  if (/^[a-z0-9][a-z0-9-]{0,62}$/.test(host)) return true;
  // IPv4 RFC-1918 + Tailscale CGNAT (100.64.0.0/10) + loopback (explicitly blocks 0.0.0.0/8 and cloud metadata 169.254.0.0/16)
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || (a === 169 && b === 254)) return false;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host === "::" || host === "0:0:0:0:0:0:0:0") return false;
  // IPv6 ULA (fc00::/7) or link-local (fe80::/10) — MUST be an IPv6 colon literal (never matches domains like fda.gov!)
  if (host.includes(":") && /^(?:fc|fd|fe[89ab])[0-9a-f]{0,2}:[0-9a-f:]+$/i.test(host)) return true;
  return false;
}

export function validateLocalLlmEndpoint(endpoint, allowRemote = false) {
  const raw = String(endpoint || "").trim().replace(/\/+$/, "");
  if (!raw) return { ok: false, error: "Endpoint URL is required (e.g. http://127.0.0.1:11434)." };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: `Invalid URL "${raw}". Include http:// (e.g. http://192.168.1.50:11434).` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http:// or https:// endpoints are allowed." };
  }
  if (!allowRemote && !isPrivateOrLocalHostname(parsed.hostname)) {
    return {
      ok: false,
      error: `Blocked non-local host "${parsed.hostname}" for privacy/SSRF safety. Use localhost, a private LAN IP (192.168.x.x / 10.x.x.x), Tailscale IP, or a LAN hostname.`,
    };
  }
  return { ok: true, normalized: `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`.replace(/\/+$/, "") };
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 4000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ac.signal });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data, text };
  } finally {
    clearTimeout(timer);
  }
}

function stripTrailingV1(endpoint) {
  return endpoint.replace(/\/v1$/i, "");
}

// Probe Ollama (/api/tags) or LM Studio / OpenAI-compatible (/v1/models) and return live model list
export async function probeLocalLlm(override = null) {
  const cfg = getLocalLlmConfig(override);
  const check = validateLocalLlmEndpoint(cfg.endpoint, Boolean(cfg.allowRemote));
  if (!check.ok) {
    return {
      ok: false,
      reachable: false,
      endpoint: cfg.endpoint,
      providerDetected: null,
      models: [],
      selectedModel: cfg.model,
      error: check.error,
    };
  }

  const base = stripTrailingV1(check.normalized);
  const started = Date.now();
  const probeTimeout = Math.min(5000, Number(cfg.probeTimeoutMs || 3000));

  // 1. Try Ollama native /api/tags (unless explicitly forced to lmstudio/openai-compat)
  if (cfg.provider === "auto" || cfg.provider === "ollama") {
    try {
      const r = await fetchJsonWithTimeout(`${base}/api/tags`, { method: "GET" }, probeTimeout);
      if (r.ok && Array.isArray(r.data?.models)) {
        const models = r.data.models.map((m) => ({
          name: m.name || m.model,
          sizeGb: m.size ? Math.round((m.size / 1e9) * 10) / 10 : null,
          family: m.details?.family || null,
          paramSize: m.details?.parameter_size || null,
        }));
        const hasConfigured = models.some((m) => m.name === cfg.model);
        return {
          ok: true,
          reachable: true,
          endpoint: base,
          providerDetected: "ollama",
          latencyMs: Date.now() - started,
          models,
          selectedModel: hasConfigured ? cfg.model : models[0]?.name || cfg.model,
        };
      }
    } catch {
      // Fall through to OpenAI-compatible /v1/models
    }
  }

  // 2. Try OpenAI-compatible /v1/models (LM Studio, llama.cpp server, vLLM, or Ollama /v1)
  try {
    const r = await fetchJsonWithTimeout(`${base}/v1/models`, { method: "GET" }, probeTimeout);
    if (r.ok && Array.isArray(r.data?.data)) {
      const models = r.data.data.map((m) => ({
        name: m.id,
        sizeGb: null,
        family: m.owned_by || null,
        paramSize: null,
      }));
      const hasConfigured = models.some((m) => m.name === cfg.model);
      const isLmStudio = cfg.provider === "lmstudio" || base.includes(":1234");
      return {
        ok: true,
        reachable: true,
        endpoint: base,
        providerDetected: isLmStudio ? "lmstudio" : "openai-compat",
        latencyMs: Date.now() - started,
        models,
        selectedModel: hasConfigured ? cfg.model : models[0]?.name || cfg.model,
      };
    }
  } catch (err) {
    const isTimeout = err?.name === "AbortError";
    return {
      ok: false,
      reachable: false,
      endpoint: base,
      providerDetected: null,
      latencyMs: Date.now() - started,
      models: [],
      selectedModel: cfg.model,
      error: isTimeout
        ? `Timed out reaching ${base}. Make sure Ollama (Settings -> "Expose Ollama to the network" ON + OLLAMA_HOST=0.0.0.0, port 11434) or LM Studio ("Serve on Local Network", port 1234) is running and allowed through LAN firewall.`
        : `Could not connect to ${base}: ${err.message}`,
    };
  }

  return {
    ok: false,
    reachable: false,
    endpoint: base,
    providerDetected: null,
    latencyMs: Date.now() - started,
    models: [],
    selectedModel: cfg.model,
    error: `Server at ${base} responded but did not match Ollama (/api/tags) or OpenAI (/v1/models) format.`,
  };
}

// Low-level completion call supporting both Ollama native /api/chat and OpenAI-compatible /v1/chat/completions
export async function callLocalLlm({ system, prompt, model, maxTokens = 900, numCtx, cfgOverride = null }) {
  const cfg = getLocalLlmConfig(cfgOverride);
  const check = validateLocalLlmEndpoint(cfg.endpoint, Boolean(cfg.allowRemote));
  if (!check.ok) return { ok: false, error: check.error };

  const base = stripTrailingV1(check.normalized);
  const targetModel = model || cfg.model;
  const ctxSize = Number(numCtx || cfg.numCtx || 16384);
  const timeoutMs = Number(cfg.timeoutMs || 45000);
  const started = Date.now();

  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });

  // Prefer Ollama native /api/chat when provider is ollama or auto on :11434 (allows explicit num_ctx!)
  const tryOllamaFirst = cfg.provider === "ollama" || (cfg.provider === "auto" && !base.includes(":1234"));

  if (tryOllamaFirst) {
    const supportsThinking = await ollamaModelSupportsThinking(base, targetModel, timeoutMs);
    const ollamaBody = {
      model: targetModel,
      stream: false,
      keep_alive: cfg.keepAlive || "30m",
      messages,
      options: {
        temperature: 0.1,
        num_ctx: ctxSize,
        num_predict: maxTokens,
      },
    };
    if (supportsThinking) {
      ollamaBody.think = false;
    }

    try {
      const r = await fetchJsonWithTimeout(
        `${base}/api/chat`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(ollamaBody),
        },
        timeoutMs
      );
      if (r.ok && r.data && typeof r.data === "object" && (r.data.message !== undefined || r.data.done !== undefined)) {
        const text = String(r.data.message?.content ?? "").trim();
        if (!text) {
          return {
            ok: false,
            provider: "ollama",
            model: r.data.model || targetModel,
            durationMs: Date.now() - started,
            error: `Ollama (${targetModel}) returned an empty response${r.data.message?.thinking ? " (thinking exhausted token limit)" : ""}.`,
          };
        }
        return {
          ok: true,
          provider: "ollama",
          model: r.data.model || targetModel,
          text,
          durationMs: Date.now() - started,
          inputTokensEst: r.data.prompt_eval_count || estimateTokens((system || "") + prompt),
          outputTokensEst: r.data.eval_count || estimateTokens(text),
        };
      }
      if (r.status === 404 && r.data?.error) {
        return {
          ok: false,
          error: `Ollama reported: ${r.data.error}. Pull it on your LLM PC with: ollama pull ${targetModel}`,
        };
      }
    } catch (err) {
      if (cfg.provider === "ollama" || err?.name === "AbortError") {
        return { ok: false, error: `Ollama request failed (${base}): ${err.message}` };
      }
      // Fall through to OpenAI-compatible endpoint only when Ollama /api/chat is unavailable
    }
  }

  try {
    const r = await fetchJsonWithTimeout(
      `${base}/v1/chat/completions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: targetModel,
          temperature: 0.1,
          max_tokens: maxTokens,
          messages,
        }),
      },
      timeoutMs
    );
    const content = r.data?.choices?.[0]?.message?.content;
    if (r.ok && typeof content === "string") {
      const text = content.trim();
      if (!text) {
        return {
          ok: false,
          provider: base.includes(":1234") ? "lmstudio" : "openai-compat",
          model: r.data.model || targetModel,
          durationMs: Date.now() - started,
          error: `Local LLM (${targetModel}) returned an empty response.`,
        };
      }
      return {
        ok: true,
        provider: base.includes(":1234") ? "lmstudio" : "openai-compat",
        model: r.data.model || targetModel,
        text,
        durationMs: Date.now() - started,
        inputTokensEst: r.data.usage?.prompt_tokens || estimateTokens((system || "") + prompt),
        outputTokensEst: r.data.usage?.completion_tokens || estimateTokens(text),
      };
    }
    return {
      ok: false,
      error: r.data?.error?.message || r.data?.error || `Local LLM returned HTTP ${r.status} from ${base}`,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Local LLM unreachable at ${base}: ${err.message}. Proceed normally with code-lens tools.`,
    };
  }
}

// Names of the models Ollama has in memory now; [] when it cannot say.
async function listLoadedModels(endpoint, allowRemote) {
  const check = validateLocalLlmEndpoint(endpoint, Boolean(allowRemote));
  if (!check.ok) return [];
  try {
    const r = await fetchJsonWithTimeout(`${stripTrailingV1(check.normalized)}/api/ps`, {}, 1500);
    return Array.isArray(r.data?.models) ? r.data.models.map((m) => String(m?.name || "")) : [];
  } catch {
    return [];
  }
}

// How many characters of source fit in the model's context next to the prompt and the answer.
// Ollama silently drops whatever does not fit, so the limit has to follow numCtx.
// Code measured ~3.4 chars/token on qwen3.5; 3 leaves headroom for denser text.
export function inputCharBudget(numCtx, maxTokens, instructionChars = 0) {
  const inputTokens = Number(numCtx || DEFAULT_LOCAL_LLM.numCtx) - maxTokens - 600;
  return Math.min(180_000, Math.max(2_000, inputTokens * 3 - instructionChars));
}

// High-level safe offload orchestrator exposed to code-lens MCP & CLI
export async function runLocalOffload(options = {}) {
  const cfg = getLocalLlmConfig(options.cfgOverride);
  if (!cfg.enabled && !options.force) {
    return {
      ok: false,
      text:
        "Local/LAN LLM offloading is currently disabled. Enable it in claude-turbo Dashboard -> Local LLM (or run `node cli/turbo.mjs llm config --enable`) and proceed with code-lens tools for now.",
    };
  }

  const task = String(options.task || (Array.isArray(options.files) && options.files.length > 0 ? "summarize_files" : "ask")).toLowerCase();
  const instruction = String(options.prompt || options.question || "").trim();
  const resolvePathFn = options.resolvePathFn || ((p) => (path.isAbsolute(p) ? p : path.resolve(process.cwd(), p)));

  const secEnabled = loadConfig().secretGuard?.enabled !== false;
  let contextBundle = "";
  let rawContextChars = 0;
  let sourceSummary = task;
  const maxTokens = Number(options.maxTokens || (task === "draft" ? 1400 : 750));
  const charBudget = inputCharBudget(cfg.numCtx, maxTokens, instruction.length);
  const cutNotes = [];

  if (task === "summarize_files") {
    const files = Array.isArray(options.files) ? options.files.slice(0, 8) : [];
    if (files.length === 0) {
      return { ok: false, text: "Error: task='summarize_files' requires a `files` array (1-8 paths)." };
    }
    const parts = [];
    const missingFiles = [];
    let loadedCount = 0;
    const maxTotalChars = charBudget;
    for (const rel of files) {
      const target = resolvePathFn(rel);
      if (secEnabled && checkSensitiveFilePath(target).sensitive) {
        return {
          ok: false,
          text: `[claude-turbo secret guard] Refused to send sensitive file (${path.basename(target)}) to local/LAN LLM.`,
        };
      }
      if (!fs.existsSync(target)) {
        missingFiles.push(rel);
        continue;
      }
      let raw;
      try {
        raw = fs.readFileSync(target, "utf8");
      } catch {
        missingFiles.push(rel);
        continue;
      }
      if (raw.includes("\0")) continue;
      if (secEnabled && scanTextForSecrets(raw).length > 0) {
        return {
          ok: false,
          text: `[claude-turbo secret guard] Detected potential hardcoded secret in ${path.basename(target)} — refused to send to local/LAN LLM.`,
        };
      }
      const remaining = Math.max(0, maxTotalChars - rawContextChars);
      if (remaining <= 0) {
        cutNotes.push(`${rel} not read`);
        continue;
      }
      const slice = raw.slice(0, remaining);
      if (slice.length < raw.length) cutNotes.push(`${rel} read to line ${slice.split("\n").length} of ${raw.split("\n").length}`);
      rawContextChars += slice.length;
      loadedCount++;
      parts.push(`=== FILE: ${rel} (${raw.split(/\r?\n/).length} lines) ===\n${slice}`);
    }
    if (loadedCount === 0) {
      return {
        ok: false,
        text: `File(s) not found: ${missingFiles.join(", ")}. Check Default Folder or pick a file from the Quick-Pick list.`,
      };
    }
    contextBundle = parts.join("\n\n");
    sourceSummary = `${loadedCount} file(s)`;
  } else if (task === "analyze_log") {
    const logRes = querySavedLog({ logFile: options.logFile, mode: "tail", maxMatches: 120 });
    const errRes = querySavedLog({ logFile: options.logFile, mode: "errors", maxMatches: 40 });
    if (!logRes.ok && !errRes.ok) {
      return { ok: false, text: logRes.text };
    }
    contextBundle = `${errRes.text}\n\n--- RECENT TAIL ---\n${logRes.text}`;
    rawContextChars = Math.max(logRes.rawChars || 0, contextBundle.length);
    sourceSummary = logRes.logName || "saved log";
  } else {
    const inlineCtx = String(options.context || "");
    if (secEnabled && scanTextForSecrets(inlineCtx + "\n" + instruction).length > 0) {
      return {
        ok: false,
        text: "[claude-turbo secret guard] Detected potential hardcoded secret in offload payload — refused to send to local/LAN LLM.",
      };
    }
    contextBundle = inlineCtx.slice(0, charBudget);
    if (contextBundle.length < inlineCtx.length) cutNotes.push(`context cut to ${contextBundle.length} of ${inlineCtx.length} characters`);
    rawContextChars = contextBundle.length + instruction.length;
  }

  const systemPrompts = {
    summarize_files:
      "You are a precision local code-analysis assistant helping Claude save context tokens. Read the provided files carefully and answer the user's question concisely using exact file paths, symbol names, and line numbers where helpful. No filler.",
    analyze_log:
      "You are a senior build/test log analyst helping Claude save context tokens. Identify the root failure(s), exact file:line culprits, and concise fix direction in <=10 crisp bullets. Skip passing noise.",
    draft:
      "You are a clean, idiomatic software engineer drafting code, tests, docs, or commit messages for Claude to verify. Output clean, directly usable content with minimal prose.",
    ask:
      "You are a concise technical assistant helping Claude save tokens. Answer accurately and directly with zero fluff.",
  };

  // Source first, question last: the server reuses what it already read when the same files are asked about again.
  const fullPrompt = contextBundle
    ? `${contextBundle}\n\n${instruction || "Summarize key architecture, entrypoints, exports, and any issues concisely."}`
    : instruction;

  if (!fullPrompt.trim()) {
    return { ok: false, text: "Error: provide `prompt` (and optionally `files` or `context`)." };
  }

  // Unconditional Secret Guard across ALL tasks (summarize_files prompts, saved logs, draft, ask)
  if (secEnabled && scanTextForSecrets(fullPrompt).length > 0) {
    return {
      ok: false,
      text: "[claude-turbo secret guard] Detected potential hardcoded secret in offload payload — refused to send to local/LAN LLM.",
    };
  }

  const job = { task, instruction, inputChars: fullPrompt.length, cfg, explicitModel: options.model };
  let route = chooseModel(job);
  if (!route.smart && route.reason && fullPrompt.length <= STAY_ON_SMART_CHARS) {
    route = chooseModel({ ...job, loadedModels: await listLoadedModels(cfg.endpoint, cfg.allowRemote) });
  }
  const call = (model) =>
    callLocalLlm({
      system: systemPrompts[task] || systemPrompts.ask,
      prompt: fullPrompt,
      model,
      maxTokens,
      numCtx: cfg.numCtx,
      cfgOverride: options.cfgOverride,
    });
  let res = await call(route.model);
  if (route.smart && (!res.ok || !String(res.text || "").trim())) {
    route = { model: cfg.model, smart: false, reason: `auto: ${route.model} failed, fast model answered` };
    res = await call(route.model);
  }

  if (!res.ok || !String(res.text || "").trim()) {
    return { ok: false, text: `[claude-turbo local-llm] ${res.error || "Local LLM returned an empty response."}` };
  }

  // Claude saved reading the rawContextChars directly (net of the short brief returned to Claude)
  const rawTokens = Math.max(estimateTokens(rawContextChars), res.inputTokensEst || 0);
  const returnedTokens = estimateTokens(res.text);
  const savedClaudeTokens =
    task === "summarize_files" || task === "analyze_log"
      ? Math.max(0, rawTokens - returnedTokens)
      : Math.max(0, Math.round(returnedTokens * 0.85)); // drafting saved Claude generating those output tokens

  if (savedClaudeTokens > 0) {
    recordMetric({
      kind: "local_llm_offload",
      file: `${res.model} (${sourceSummary})`,
      rawTokens,
      compressedTokens: returnedTokens,
      savedTokens: savedClaudeTokens,
    });
  }

  const header = `[Local LLM (${res.provider}:${res.model}, ${(res.durationMs / 1000).toFixed(1)}s${route.reason ? `, ${route.reason}` : ""}) — saved ~${savedClaudeTokens.toLocaleString()} Claude tokens]\n${cutNotes.length ? `[INCOMPLETE INPUT: ${cutNotes.join("; ")}]\n` : ""}`;
  return {
    ok: true,
    provider: res.provider,
    model: res.model,
    durationMs: res.durationMs,
    savedClaudeTokens,
    text: header + res.text,
  };
}
