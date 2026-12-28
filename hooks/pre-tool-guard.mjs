#!/usr/bin/env node
// Consolidated PreToolUse hook for Read and Bash.
// - Read: blocks noisy lockfiles/minified/dist dumps without offset/limit;
//   auto-caps huge unbounded source reads and injects full structural outline.
// - Bash: wraps strictly whitelisted non-piped commands through cmd-wrap.mjs.
// Fails open safely on any unexpected input so Claude Code is never disrupted.

import fs from "node:fs";
import path from "node:path";
import { classifyCommand } from "../lib/cmd-compress.mjs";
import { extractOutline, formatOutline } from "../lib/code-analyzer.mjs";
import { PLUGIN_ROOT, estimateTokens, loadConfig, recordMetric } from "../lib/config.mjs";
import { isNoisyFile } from "../lib/ignore.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function respond(hookSpecificOutput) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput }) + "\n");
}

function handleRead(toolInput, cwd, cfg) {
  const guard = cfg.readGuard || {};
  if (guard.enabled === false) return;

  const filePath = toolInput?.file_path;
  if (!filePath || typeof filePath !== "string") return;

  // Respect targeted reads: if Claude explicitly gave offset or limit, pass through untouched.
  if (toolInput.offset !== undefined || toolInput.limit !== undefined) return;

  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd || process.cwd(), filePath);

  if (guard.blockNoisyFiles !== false) {
    const check = isNoisyFile(filePath);
    if (check.noisy) {
      let estTokens = 4000;
      try {
        const stat = fs.statSync(resolved);
        estTokens = Math.max(500, estimateTokens(stat.size));
      } catch {
        // file may not exist yet
      }
      recordMetric({
        kind: "read_blocked_noisy",
        file: path.basename(filePath),
        reason: check.reason,
        savedTokens: estTokens,
      });
      respond({
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          `[claude-turbo] Blocked unbounded Read of ${check.reason} (${path.basename(filePath)}, ~${estTokens} tokens). ` +
          `Use code-lens smart_search or pass explicit Read offset & limit if you genuinely need a specific slice.`,
      });
      return;
    }
  }

  if (!fs.existsSync(resolved)) return;
  let stat;
  try {
    stat = fs.statSync(resolved);
    if (!stat.isFile()) return;
  } catch {
    return;
  }

  const thresholdBytes = guard.outlineThresholdBytes ?? 28000;
  const thresholdLines = guard.outlineThresholdLines ?? 400;
  const previewLimit = guard.previewLineLimit ?? 120;

  let content;
  try {
    // Only read up to 2MB for outline analysis
    if (stat.size > 2 * 1024 * 1024) {
      recordMetric({
        kind: "read_capped_giant",
        file: path.basename(filePath),
        savedTokens: estimateTokens(stat.size),
      });
      respond({
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        permissionDecisionReason: "[claude-turbo] Capped giant file Read to first lines to prevent context overflow.",
        updatedInput: { ...toolInput, offset: 1, limit: previewLimit },
        additionalContext:
          `[claude-turbo] ${path.basename(filePath)} is ${Math.round(stat.size / 1024)}KB. ` +
          `Read was capped to lines 1-${previewLimit}. Use code-lens smart_search or Read(offset, limit) for targeted inspection.`,
      });
      return;
    }
    content = fs.readFileSync(resolved, "utf8");
  } catch {
    return;
  }

  if (content.includes("\0")) return; // binary file — let Claude's built-in Read handle it

  const lines = content.split(/\r?\n/);
  if (lines.length < thresholdLines && stat.size < thresholdBytes) {
    return; // Normal-sized file — pass straight through
  }

  const outline = extractOutline(content, filePath, { includeImports: true });
  const outlineText = formatOutline(outline, 4500);
  const rawTokens = estimateTokens(content);
  const previewChars = lines.slice(0, previewLimit).join("\n").length;
  const newTokens = estimateTokens(previewChars) + estimateTokens(outlineText);
  const savedTokens = Math.max(0, rawTokens - newTokens);

  recordMetric({
    kind: "read_outline_intercept",
    file: path.basename(filePath),
    totalLines: lines.length,
    rawTokens,
    compressedTokens: newTokens,
    savedTokens,
  });

  respond({
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
    permissionDecisionReason: `[claude-turbo] Capped unbounded ${lines.length}-line Read to L1-${previewLimit} + injected full symbol outline (saved ~${savedTokens} tokens).`,
    updatedInput: {
      ...toolInput,
      offset: 1,
      limit: previewLimit,
    },
    additionalContext:
      `[claude-turbo] Auto-outlined large file (${lines.length} lines; Read capped to L1-${previewLimit} to save ~${savedTokens} tokens). ` +
      `Use code-lens read_symbol or Read(offset, limit) for exact symbols below:\n\n${outlineText}`,
  });
}

function handleBash(toolInput, cfg) {
  const bashCfg = cfg.bashCompression || {};
  if (bashCfg.enabled === false) return;

  const command = toolInput?.command;
  if (!command || typeof command !== "string") return;

  const cls = classifyCommand(command);
  if (!cls.wrappable) return;

  const wrapScript = path.join(PLUGIN_ROOT, "hooks", "cmd-wrap.mjs").replace(/\\/g, "/");
  const wrappedCmd = `node "${wrapScript}" --kind ${cls.kind} -- ${command}`;
  const decision = bashCfg.permissionDecision === "ask" ? "ask" : "allow";

  respond({
    hookEventName: "PreToolUse",
    permissionDecision: decision,
    permissionDecisionReason: `[claude-turbo] Compressing verbose ${cls.kind} output to save tokens.`,
    updatedInput: {
      ...toolInput,
      command: wrappedCmd,
    },
  });
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) return;
    const payload = JSON.parse(raw);
    const cfg = loadConfig();
    const toolName = payload.tool_name;
    const toolInput = payload.tool_input || {};

    if (toolName === "Read") {
      handleRead(toolInput, payload.cwd, cfg);
    } else if (toolName === "Bash") {
      handleBash(toolInput, cfg);
    }
  } catch {
    // Fail open cleanly — never block Claude Code on hook parse errors.
  }
}

main();
