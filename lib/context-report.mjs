// Streaming line-by-line context-report engine for `claude-turbo context-report`.
// Handles 500MB+ transcripts with minimal RAM via fs.createReadStream + readline.
// Supports `--since <date>` filtering and reports:
// - Measured average & peak context (from real API usage fields)
// - Compactions (`compact_boundary` / `isCompactSummary`)
// - Exact code-lens tool call counts & code-lens-reads to shell-reads ratio
// - Exact repeated Bash/PowerShell outputs within the same compaction window
// - Estimated carried cost by tool (`output_tokens_est * later_requests_before_compaction`)

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { TURBO_VERSION, estimateTokens } from "./config.mjs";
import { sha256Hex } from "./context-store.mjs";
import { classifyReadOnlyShellCommand } from "./shell-read.mjs";
import { getClaudeConfigDir } from "./usage-scanner.mjs";

const EST_TOKENS_PER_IMAGE = 1600; // clearly labeled estimate for Claude vision blocks

const CODE_LENS_READ_TOOLS = new Set([
  "find_and_read",
  "read_batch",
  "read_symbol",
  "file_outline",
  "repo_map",
  "smart_search",
  "impact_map",
  "git_brief",
]);

export function parseSinceOption(since) {
  if (since === undefined || since === null || since === "") return null;
  if (typeof since === "number" && Number.isFinite(since)) return since;
  const s = String(since).trim();
  if (!s) return null;
  // Support shorthand relative windows like `24h`, `7d`, `today`
  if (s.toLowerCase() === "today") {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  const rel = s.match(/^(\d+)([hdw])$/i);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === "h" ? 3600_000 : unit === "d" ? 86_400_000 : 7 * 86_400_000;
    return Date.now() - n * mult;
  }
  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --since date "${since}". Use ISO date (e.g. 2026-12-30) or relative window (e.g. 24h, 7d).`);
  }
  return parsed;
}

function collectTranscriptFiles(projectsDir, sinceMs = null) {
  const out = [];
  if (!fs.existsSync(projectsDir)) return out;
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        if (sinceMs !== null) {
          try {
            if (fs.statSync(full).mtimeMs < sinceMs) continue;
          } catch {
            continue;
          }
        }
        out.push({
          filePath: full,
          isSubagent: full.replace(/\\/g, "/").toLowerCase().includes("/subagents/"),
        });
      }
    }
  }
  walk(projectsDir);
  return out;
}

function classifyToolBucket(toolName, command, hasImage) {
  if (hasImage) return "Images (est.)";
  if (toolName === "Bash" || toolName === "PowerShell") {
    return classifyReadOnlyShellCommand(command).readOnly ? "Bash/PS (read/search)" : "Bash/PS (other)";
  }
  if (toolName === "Read") return "Read (text)";
  if (toolName === "Grep" || toolName === "Glob") return "Grep/Glob";
  if (String(toolName || "").startsWith("mcp__code-lens__")) return "code-lens MCP";
  if (String(toolName || "").startsWith("mcp__")) return "Other MCP";
  return toolName || "Other";
}

function extractResultTextAndImages(content) {
  if (typeof content === "string") return { text: content, imageCount: 0 };
  if (!Array.isArray(content)) return { text: "", imageCount: 0 };
  let text = "";
  let imageCount = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "image") imageCount++;
    else if (typeof part.text === "string") text += (text ? "\n" : "") + part.text;
  }
  return { text, imageCount };
}

async function analyzeSingleTranscript(fileInfo, sinceMs = null) {
  const rl = readline.createInterface({
    input: fs.createReadStream(fileInfo.filePath, { encoding: "utf8", highWaterMark: 256 * 1024 }),
    crlfDelay: Infinity,
  });

  const seenReqIds = new Set();
  const toolUseById = new Map();
  const codeLensCalls = {};
  let codeLensReadCalls = 0;
  let shellReadCalls = 0;
  let compactions = 0;
  let requestCount = 0;
  let contextSum = 0;
  let peakContext = 0;
  let peakModel = null;

  let repeatCount = 0;
  let repeatChars = 0;
  let totalBashChars = 0;
  let totalBashReadSearchChars = 0;
  let imageResultsTotal = 0;
  let lastSeenTsMs = null;

  let segReqCount = 0;
  let segOutputs = []; // { bucket, estTokens, atReq }
  let segBashHashes = new Set();
  const carriedByBucket = {};
  const rawTokensByBucket = {};
  const callsByBucket = {};

  function flushSegment() {
    for (const item of segOutputs) {
      const laterReqs = Math.max(0, segReqCount - item.atReq);
      carriedByBucket[item.bucket] = (carriedByBucket[item.bucket] || 0) + item.estTokens * laterReqs;
    }
    segReqCount = 0;
    segOutputs = [];
    segBashHashes = new Set();
  }

  for await (const line of rl) {
    if (!line || line.length < 10) continue;

    // Fast string prefilter before JSON.parse so 500MB files stream at ~150+ MB/s
    const maybeCompact = line.includes("compact_boundary") || line.includes("isCompactSummary");
    const maybeUsage = line.includes('"usage"');
    const maybeTool = line.includes("tool_use") || line.includes("tool_result");
    if (!maybeCompact && !maybeUsage && !maybeTool) continue;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (typeof obj?.timestamp === "string") {
      const parsedTs = Date.parse(obj.timestamp);
      if (Number.isFinite(parsedTs)) lastSeenTsMs = parsedTs;
    }

    if (obj?.type === "system" && obj?.subtype === "compact_boundary") {
      if (sinceMs === null || (lastSeenTsMs !== null && lastSeenTsMs >= sinceMs)) {
        compactions++;
      }
      flushSegment();
      continue;
    }

    const inWindow = sinceMs === null || (lastSeenTsMs !== null && lastSeenTsMs >= sinceMs);
    // Subagent transcripts mark their own rows with isSidechain=true, so include them ONLY in subagent files;
    // keep skipping isSidechain=true rows in main transcripts to avoid double counting.
    const includeSidechainRow = fileInfo.isSubagent || obj?.isSidechain !== true;
    if (!includeSidechainRow) continue;

    // Track deduplicated API request context sizes
    const usage = obj?.message?.usage;
    if (inWindow && usage && typeof usage === "object") {
      const reqKey = obj.requestId || obj.message?.id || obj.uuid;
      const ctx =
        Number(usage.input_tokens || 0) +
        Number(usage.cache_creation_input_tokens || 0) +
        Number(usage.cache_read_input_tokens || 0);
      if (ctx > 0 && (!reqKey || !seenReqIds.has(reqKey))) {
        if (reqKey) seenReqIds.add(reqKey);
        requestCount++;
        segReqCount++;
        contextSum += ctx;
        if (ctx > peakContext) {
          peakContext = ctx;
          peakModel = obj?.message?.model || peakModel;
        }
      }
    }

    const content = obj?.message?.content;
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== "object") continue;

      if (block.type === "tool_use" && block.id) {
        const name = String(block.name || "");
        const command = block.input?.command || "";
        toolUseById.set(block.id, { name, command, inWindow });
        if (!inWindow) continue;

        if (name.startsWith("mcp__code-lens__")) {
          const shortName = name.slice("mcp__code-lens__".length);
          codeLensCalls[shortName] = (codeLensCalls[shortName] || 0) + 1;
          if (CODE_LENS_READ_TOOLS.has(shortName)) {
            codeLensReadCalls++;
          }
        } else if ((name === "Bash" || name === "PowerShell") && classifyReadOnlyShellCommand(command).readOnly) {
          shellReadCalls++;
        }
      } else if (block.type === "tool_result") {
        const meta = toolUseById.get(block.tool_use_id) || { name: "Unknown", command: "", inWindow };
        if (!inWindow && !meta.inWindow) continue;

        const { text, imageCount } = extractResultTextAndImages(block.content);
        const textTokens = estimateTokens(text.length);
        const imgTokens = imageCount * EST_TOKENS_PER_IMAGE;

        if (imageCount > 0) {
          imageResultsTotal += imageCount;
          const imgBucket = "Images (est.)";
          rawTokensByBucket[imgBucket] = (rawTokensByBucket[imgBucket] || 0) + imgTokens;
          callsByBucket[imgBucket] = (callsByBucket[imgBucket] || 0) + imageCount;
          segOutputs.push({ bucket: imgBucket, estTokens: imgTokens, atReq: segReqCount });
        }

        if (text.length > 0) {
          const bucket = classifyToolBucket(meta.name, meta.command, false);
          rawTokensByBucket[bucket] = (rawTokensByBucket[bucket] || 0) + textTokens;
          callsByBucket[bucket] = (callsByBucket[bucket] || 0) + 1;
          segOutputs.push({ bucket, estTokens: textTokens, atReq: segReqCount });

          if (meta.name === "Bash" || meta.name === "PowerShell") {
            totalBashChars += text.length;
            if (bucket === "Bash/PS (read/search)") {
              totalBashReadSearchChars += text.length;
            }
            if (text.length >= 400) {
              const h = sha256Hex(text.replace(/\r\n/g, "\n"));
              if (segBashHashes.has(h)) {
                repeatCount++;
                repeatChars += text.length;
              } else {
                segBashHashes.add(h);
              }
            }
          }
        }
      }
    }
  }

  flushSegment();

  return {
    file: path.basename(fileInfo.filePath),
    isSubagent: fileInfo.isSubagent,
    requestCount,
    contextSum,
    peakContext,
    peakModel,
    compactions,
    codeLensCalls,
    codeLensReadCalls,
    shellReadCalls,
    repeatCount,
    repeatChars,
    totalBashChars,
    totalBashReadSearchChars,
    imageResultsTotal,
    carriedByBucket,
    rawTokensByBucket,
    callsByBucket,
  };
}

export async function generateContextReport(options = {}) {
  const claudeDir = options.claudeDir ? path.resolve(options.claudeDir) : getClaudeConfigDir();
  const sinceMs = parseSinceOption(options.since);
  const projectsDir = path.join(claudeDir, "projects");
  let files = collectTranscriptFiles(projectsDir, sinceMs);
  if (options.limit && Number(options.limit) > 0) {
    files = files.slice(0, Number(options.limit));
  }

  let mainFiles = 0;
  let subagentFiles = 0;
  let mainRequests = 0;
  let subagentRequests = 0;
  let mainContextSum = 0;
  let subagentContextSum = 0;
  let totalRequests = 0;
  let totalContextSum = 0;
  let peakContext = 0;
  let peakModel = null;
  let totalCompactions = 0;
  let totalRepeatCount = 0;
  let totalRepeatChars = 0;
  let totalBashChars = 0;
  let totalBashReadSearchChars = 0;
  let totalImages = 0;
  let totalCodeLensReadCalls = 0;
  let totalShellReadCalls = 0;
  const codeLensCalls = {};
  const carriedByBucket = {};
  const rawTokensByBucket = {};
  const callsByBucket = {};

  for (const fi of files) {
    if (fi.isSubagent) subagentFiles++;
    else mainFiles++;
    const r = await analyzeSingleTranscript(fi, sinceMs);
    totalRequests += r.requestCount;
    totalContextSum += r.contextSum;
    if (fi.isSubagent) {
      subagentRequests += r.requestCount;
      subagentContextSum += r.contextSum;
    } else {
      mainRequests += r.requestCount;
      mainContextSum += r.contextSum;
    }
    if (r.peakContext > peakContext) {
      peakContext = r.peakContext;
      peakModel = r.peakModel;
    }
    totalCompactions += r.compactions;
    totalRepeatCount += r.repeatCount;
    totalRepeatChars += r.repeatChars;
    totalBashChars += r.totalBashChars;
    totalBashReadSearchChars += r.totalBashReadSearchChars;
    totalImages += r.imageResultsTotal;
    totalCodeLensReadCalls += r.codeLensReadCalls;
    totalShellReadCalls += r.shellReadCalls;

    for (const [k, v] of Object.entries(r.codeLensCalls)) {
      codeLensCalls[k] = (codeLensCalls[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(r.carriedByBucket)) {
      carriedByBucket[k] = (carriedByBucket[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(r.rawTokensByBucket)) {
      rawTokensByBucket[k] = (rawTokensByBucket[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(r.callsByBucket)) {
      callsByBucket[k] = (callsByBucket[k] || 0) + v;
    }
  }

  const totalCarriedEst = Object.values(carriedByBucket).reduce((a, b) => a + b, 0);
  const carriedBreakdown = Object.entries(carriedByBucket)
    .map(([tool, carriedTokensEst]) => ({
      tool,
      calls: callsByBucket[tool] || 0,
      rawTokensEst: rawTokensByBucket[tool] || 0,
      carriedTokensEst,
      sharePct: totalCarriedEst > 0 ? Math.round((carriedTokensEst / totalCarriedEst) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.carriedTokensEst - a.carriedTokensEst);

  const combinedReads = totalCodeLensReadCalls + totalShellReadCalls;
  const readAdoption = {
    codeLensReadCalls: totalCodeLensReadCalls,
    shellReadCalls: totalShellReadCalls,
    ratio:
      totalShellReadCalls > 0
        ? Math.round((totalCodeLensReadCalls / totalShellReadCalls) * 1000) / 1000
        : totalCodeLensReadCalls > 0
          ? null
          : 0,
    codeLensSharePct:
      combinedReads > 0 ? Math.round((totalCodeLensReadCalls / combinedReads) * 1000) / 10 : 0,
  };

  return {
    version: TURBO_VERSION,
    generatedAt: new Date().toISOString(),
    since: sinceMs !== null ? new Date(sinceMs).toISOString() : null,
    filesScanned: files.length,
    mainTranscripts: mainFiles,
    subagentTranscripts: subagentFiles,
    requests: totalRequests,
    mainRequests,
    subagentRequests,
    avgContextTokens: totalRequests > 0 ? Math.round(totalContextSum / totalRequests) : 0,
    mainAvgContextTokens: mainRequests > 0 ? Math.round(mainContextSum / mainRequests) : 0,
    subagentAvgContextTokens: subagentRequests > 0 ? Math.round(subagentContextSum / subagentRequests) : 0,
    peakContextTokens: peakContext,
    peakModel,
    compactions: totalCompactions,
    codeLensCalls,
    codeLensTotalCalls: Object.values(codeLensCalls).reduce((a, b) => a + b, 0),
    readAdoption,
    repeatedShellOutputs: {
      count: totalRepeatCount,
      chars: totalRepeatChars,
      estTokens: estimateTokens(totalRepeatChars),
      pctOfBashChars: totalBashChars > 0 ? Math.round((totalRepeatChars / totalBashChars) * 1000) / 10 : 0,
    },
    bashChars: {
      total: totalBashChars,
      readSearch: totalBashReadSearchChars,
      readSearchPct: totalBashChars > 0 ? Math.round((totalBashReadSearchChars / totalBashChars) * 1000) / 10 : 0,
    },
    imagesReturned: totalImages,
    carriedCostNote:
      "Estimated carried tokens = est_output_tokens x later_requests_before_compaction (text ~chars/4; images ~1,600 tok/image est.).",
    totalCarriedTokensEst: totalCarriedEst,
    carriedByTool: carriedBreakdown,
  };
}
