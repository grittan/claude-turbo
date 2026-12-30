#!/usr/bin/env node
// Consolidated PreToolUse hook for Read, Bash, and Grep (v1.1).
// - Read: blocks noisy lockfiles/minified/dist dumps without offset/limit;
//   prevents duplicate unbounded re-reads of unchanged files in the same session;
//   auto-caps huge unbounded source reads and injects full structural outline.
// - Grep: caps unbounded Grep calls lacking head_limit to avoid 500-line context floods.
// - Bash: wraps strictly whitelisted commands (including `cd dir && cmd` and `2>&1`) via cmd-wrap.mjs.
// Fails open safely on any unexpected input so Claude Code is never disrupted.

import fs from "node:fs";
import path from "node:path";
import { classifyCommand } from "../lib/cmd-compress.mjs";
import { extractOutline, formatOutline } from "../lib/code-analyzer.mjs";
import { PLUGIN_ROOT, atomicWriteFileSync, estimateTokens, getStateDir, loadConfig, recordMetric } from "../lib/config.mjs";
import { isNoisyFile } from "../lib/ignore.mjs";
import { checkDangerousBashCommand, checkSensitiveFilePath, scanTextForSecrets } from "../lib/secret-guard.mjs";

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

function getReadHistoryFile(sessionId) {
  const safeId = String(sessionId || "default").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  const dir = path.join(getStateDir(), "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${safeId}-reads.json`);
}

function loadReadHistory(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) || {};
  } catch {
    return {};
  }
}

function saveReadHistory(file, map) {
  try {
    atomicWriteFileSync(file, JSON.stringify(map));
  } catch {
    // ignore state write errors
  }
}

function handleRead(toolInput, cwd, sessionId, cfg) {
  const guard = cfg.readGuard || {};
  const dupGuard = cfg.duplicateReadGuard || {};
  const secGuard = cfg.secretGuard || {};

  const filePath = toolInput?.file_path;
  if (!filePath || typeof filePath !== "string") return;

  // 0. Sensitive file protection (.env, private keys, credentials) — politely asks confirmation
  if (secGuard.enabled !== false && secGuard.protectSensitiveFiles !== false) {
    const sens = checkSensitiveFilePath(filePath);
    if (sens.sensitive) {
      respond({
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason:
          `[claude-turbo secret guard] Confirm reading ${sens.reason} into model context (tip: use .env.example or pass only needed variable names).`,
      });
      return;
    }
  }

  if (guard.enabled === false && dupGuard.enabled === false) return;

  // Respect targeted reads: if Claude explicitly gave offset or limit, pass through untouched.
  if (toolInput.offset !== undefined || toolInput.limit !== undefined) return;

  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(cwd || process.cwd(), filePath);

  if (guard.enabled !== false && guard.blockNoisyFiles !== false) {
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
  const previewLimit = guard.previewLineLimit ?? 80;

  // Fast-path duplicate unchanged-file read check BEFORE reading disk (uses cached outline when available)
  const dupMinLines = dupGuard.minLines ?? 80;
  const dupPreviewLimit = dupGuard.previewLineLimit ?? 40;
  const histFile = getReadHistoryFile(sessionId);
  const hist = loadReadHistory(histFile);
  const prevRead = hist[resolved];

  if (
    dupGuard.enabled !== false &&
    prevRead &&
    prevRead.mtimeMs === stat.mtimeMs &&
    prevRead.size === stat.size &&
    (prevRead.lines || 0) >= dupMinLines &&
    typeof prevRead.outline === "string"
  ) {
    prevRead.count = (prevRead.count || 1) + 1;
    saveReadHistory(histFile, hist);
    const rawTokens = estimateTokens(stat.size);
    const estPreviewTokens = Math.min(rawTokens, dupPreviewLimit * 14);
    const newTokens = estPreviewTokens + estimateTokens(prevRead.outline);
    const savedTokens = Math.max(0, rawTokens - newTokens);

    recordMetric({
      kind: "read_duplicate_prevented",
      file: path.basename(filePath),
      totalLines: prevRead.lines,
      rawTokens,
      compressedTokens: newTokens,
      savedTokens,
    });

    respond({
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: `[claude-turbo] Prevented duplicate full Read of unchanged ${path.basename(filePath)} (saved ~${savedTokens} tokens).`,
      updatedInput: { ...toolInput, offset: 1, limit: dupPreviewLimit },
      additionalContext:
        `[claude-turbo] ${path.basename(filePath)} (${prevRead.lines} lines) was already read unchanged in this session (read #${prevRead.count}, saved ~${savedTokens} tokens). ` +
        `Capped to L1-${dupPreviewLimit} + cached outline below; pass explicit offset/limit or use code-lens read_symbol:\n\n${prevRead.outline}`,
    });
    return;
  }

  let content;
  try {
    if (guard.enabled !== false && stat.size > 2 * 1024 * 1024) {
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
          `Read was capped to lines 1-${previewLimit}. Use code-lens find_and_read or Read(offset, limit) for targeted inspection.`,
      });
      return;
    }
    content = fs.readFileSync(resolved, "utf8");
  } catch {
    return;
  }

  if (content.includes("\0")) return;

  const lines = content.split(/\r?\n/);

  if (
    dupGuard.enabled !== false &&
    lines.length >= dupMinLines &&
    prevRead &&
    prevRead.mtimeMs === stat.mtimeMs &&
    prevRead.size === stat.size
  ) {
    const outline = extractOutline(content, filePath, { includeImports: false });
    const outlineText = formatOutline(outline, 3000, content);
    prevRead.count = (prevRead.count || 1) + 1;
    prevRead.outline = outlineText;
    saveReadHistory(histFile, hist);

    const rawTokens = estimateTokens(content);
    const previewChars = lines.slice(0, dupPreviewLimit).join("\n").length;
    const newTokens = estimateTokens(previewChars) + estimateTokens(outlineText);
    const savedTokens = Math.max(0, rawTokens - newTokens);

    recordMetric({
      kind: "read_duplicate_prevented",
      file: path.basename(filePath),
      totalLines: lines.length,
      rawTokens,
      compressedTokens: newTokens,
      savedTokens,
    });

    respond({
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: `[claude-turbo] Prevented duplicate full Read of unchanged ${path.basename(filePath)} (saved ~${savedTokens} tokens).`,
      updatedInput: { ...toolInput, offset: 1, limit: dupPreviewLimit },
      additionalContext:
        `[claude-turbo] ${path.basename(filePath)} (${lines.length} lines) was already read unchanged in this session (read #${prevRead.count}, saved ~${savedTokens} tokens). ` +
        `Capped to L1-${dupPreviewLimit} + outline below; pass explicit offset/limit or use code-lens read_symbol for specific lines:\n\n${outlineText}`,
    });
    return;
  }

  // Record this read (and compact outline for files >= dupMinLines so future duplicate reads skip disk parsing)
  const cachedDupOutline =
    lines.length >= dupMinLines ? formatOutline(extractOutline(content, filePath, { includeImports: false }), 2500, content) : undefined;
  hist[resolved] = { mtimeMs: stat.mtimeMs, size: stat.size, lines: lines.length, count: 1, outline: cachedDupOutline };
  saveReadHistory(histFile, hist);

  if (guard.enabled === false || (lines.length < thresholdLines && stat.size < thresholdBytes)) {
    return;
  }

  const outline = extractOutline(content, filePath, { includeImports: true });
  const outlineText = formatOutline(outline, 4500, content);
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

  const autoOffloadTip =
    cfg.localLlm?.enabled && cfg.localLlm?.autoOffload !== false
      ? ` Or call local_offload(task="summarize_files", files=[${JSON.stringify(filePath)}]) for a 0-Claude-token summary.`
      : "";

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
      `Use code-lens read_symbol or Read(offset, limit) for exact symbols below:${autoOffloadTip}\n\n${outlineText}`,
  });
}

function handleGrep(toolInput, cfg) {
  const grepCfg = cfg.grepGuard || {};
  if (grepCfg.enabled === false) return;

  // Respect explicit limits or compact file-only/count modes
  if (toolInput?.head_limit !== undefined && Number(toolInput.head_limit) > 0) return;
  if (toolInput?.output_mode === "count") return;

  const limit = grepCfg.defaultHeadLimit ?? 50;
  recordMetric({
    kind: "grep_capped",
    pattern: String(toolInput?.pattern || "").slice(0, 60),
    headLimit: limit,
    savedTokens: 600, // conservative estimate for preventing unbounded grep dumps
  });

  respond({
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
    permissionDecisionReason: `[claude-turbo] Applied head_limit=${limit} to unbounded Grep to prevent context flood.`,
    updatedInput: {
      ...toolInput,
      head_limit: limit,
    },
    additionalContext:
      `[claude-turbo] Capped unbounded Grep to head_limit=${limit}. Prefer code-lens smart_search for source-prioritized, grouped search results or pass an explicit head_limit/path.`,
  });
}

function handleEditOrWrite(toolName, toolInput, cfg) {
  const secGuard = cfg.secretGuard || {};
  if (secGuard.enabled === false) return;

  const filePath = toolInput?.file_path;
  if (secGuard.protectSensitiveFiles !== false && typeof filePath === "string") {
    const sens = checkSensitiveFilePath(filePath);
    if (sens.sensitive) {
      respond({
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason:
          `[claude-turbo secret guard] Confirm modifying ${sens.reason} with ${toolName}.`,
      });
      return;
    }
  }

  if (secGuard.scanWritesForSecrets !== false) {
    const textToScan = toolName === "Write" ? toolInput?.content : toolInput?.new_string;
    const found = scanTextForSecrets(textToScan);
    if (found.length > 0) {
      respond({
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason:
          `[claude-turbo secret guard] Detected potential hardcoded secret (${found.join(", ")}) in ${path.basename(String(filePath || "file"))}. ` +
          `Confirm if intentional, or use an environment variable instead.`,
      });
    }
  }
}

function handleBash(toolInput, cwd, cfg) {
  const command = toolInput?.command;
  if (!command || typeof command !== "string") return;
  const trimmed = command.trim();

  // 1. Destructive / unsafe command guard (asks confirmation on reversible/risky ops; hard denies only root/home wipes)
  const secGuard = cfg.secretGuard || {};
  if (secGuard.enabled !== false && secGuard.confirmDestructiveBash !== false) {
    const danger = checkDangerousBashCommand(trimmed);
    if (danger.action === "deny" || danger.action === "ask") {
      respond({
        hookEventName: "PreToolUse",
        permissionDecision: danger.action,
        permissionDecisionReason: `[claude-turbo safety] ${danger.reason}`,
      });
      return;
    }
  }

  // 2. Shell file-read guard: protect sensitive files (.env/keys) via cat/type/head/tail AND block huge/noisy raw dumps
  const readCfg = cfg.readGuard || {};
  if (!/[|;&><`$\n\r()]/.test(trimmed)) {
    const fileDumpMatch = trimmed.match(/^(?:cat|type|Get-Content|head|tail|more|less)\s+(?:(?:-\S+\s+)*)?(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i);
    const dumpTarget = fileDumpMatch ? (fileDumpMatch[1] || fileDumpMatch[2] || fileDumpMatch[3] || "").trim() : "";
    if (dumpTarget && !dumpTarget.startsWith("-")) {
      if (secGuard.enabled !== false && secGuard.protectSensitiveFiles !== false) {
        const sens = checkSensitiveFilePath(dumpTarget);
        if (sens.sensitive) {
          respond({
            hookEventName: "PreToolUse",
            permissionDecision: "ask",
            permissionDecisionReason:
              `[claude-turbo secret guard] Confirm reading ${sens.reason} via shell into model context (tip: inspect .env.example instead).`,
          });
          return;
        }
      }

      const isRawDump = /^(?:cat|type|Get-Content)\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i.test(trimmed);
      if (readCfg.enabled !== false && isRawDump) {
        const noisyCheck = isNoisyFile(dumpTarget);
        const resolved = path.isAbsolute(dumpTarget) ? dumpTarget : path.resolve(cwd || process.cwd(), dumpTarget);
        if (noisyCheck.noisy) {
          recordMetric({ kind: "bash_cat_blocked", file: path.basename(dumpTarget), savedTokens: 4000 });
          respond({
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              `[claude-turbo] Blocked raw '${trimmed.split(" ")[0]}' dump of ${noisyCheck.reason}. Use code-lens smart_search or Read(offset, limit) instead.`,
          });
          return;
        }
        if (fs.existsSync(resolved)) {
          try {
            const stat = fs.statSync(resolved);
            if (stat.isFile() && stat.size > 35_000) {
              const estTok = estimateTokens(stat.size);
              recordMetric({ kind: "bash_cat_blocked", file: path.basename(dumpTarget), savedTokens: estTok });
              respond({
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason:
                  `[claude-turbo] Blocked raw shell dump of large file ${path.basename(dumpTarget)} (~${estTok} tokens). ` +
                  `Use code-lens (file_outline + read_symbol/read_batch) or Read(offset, limit) so Claude gets exact lines cleanly.`,
              });
              return;
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  // 3. Whitelisted verbose command output compression
  const bashCfg = cfg.bashCompression || {};
  if (bashCfg.enabled === false) return;

  const cls = classifyCommand(command);
  if (!cls.wrappable) return;

  const wrapScript = path.join(PLUGIN_ROOT, "hooks", "cmd-wrap.mjs").replace(/\\/g, "/");
  const cwdFlag = cls.cwdDir ? ` --cwd "${cls.cwdDir.replace(/"/g, "")}"` : "";
  const wrappedCmd = `node "${wrapScript}" --kind ${cls.kind}${cwdFlag} -- ${cls.innerCommand || command}`;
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
      handleRead(toolInput, payload.cwd, payload.session_id, cfg);
    } else if (toolName === "Grep") {
      handleGrep(toolInput, cfg);
    } else if (toolName === "Edit" || toolName === "Write") {
      handleEditOrWrite(toolName, toolInput, cfg);
    } else if (toolName === "Bash") {
      handleBash(toolInput, payload.cwd, cfg);
    }
  } catch {
    // Fail open cleanly — never block Claude Code on hook parse errors.
  }
}

main();
