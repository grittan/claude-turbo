#!/usr/bin/env node
// Consolidated PreToolUse hook for Read, Bash, PowerShell, Grep, Edit, and Write.
// - Read: blocks noisy lockfiles/minified/project-build dumps without offset/limit (never blocks images/PDFs);
//   prevents duplicate unbounded re-reads of unchanged FULL reads in the same session (cleared on PreCompact);
//   auto-caps huge unbounded source reads and injects full structural outline WITHOUT auto-approving.
// - Grep: protects sensitive files (.env/keys) and caps unbounded Grep calls lacking head_limit WITHOUT auto-approving.
// - Bash/PowerShell: enforces destructive-command & secret-read guards (including piped commands like `cat .env | head`);
//   wraps strictly whitelisted Bash commands via cmd-wrap.mjs WITHOUT bypassing user permission prompts.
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

function checkSensitiveGlob(globStr) {
  const raw = String(globStr || "").trim().replace(/\\/g, "/");
  if (!raw) return { sensitive: false, reason: null };
  const direct = checkSensitiveFilePath(raw);
  if (direct.sensitive) return direct;
  const lower = raw.toLowerCase();
  if (
    /(?:^|\/|\*)(?:\.env(?:\b|\*|\.)|id_(?:rsa|ed25519|ecdsa|dsa)|\.credentials\.json|secrets\.(?:json|ya?ml)|\.npmrc|\.netrc)/i.test(lower) &&
    !/(?:\.example|\.sample|\.template|\.dist|\.schema)$/i.test(lower)
  ) {
    return { sensitive: true, reason: `sensitive glob pattern (${raw})` };
  }
  return { sensitive: false, reason: null };
}

function tokenizeShellSegment(seg) {
  const tokens = [];
  const rx = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = rx.exec(seg)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return tokens;
}

const SHELL_READ_CMDS = new Set([
  "cat", "type", "get-content", "gc", "head", "tail", "more", "less",
  "bat", "nl", "awk", "sed", "grep", "egrep", "fgrep", "rg", "ag",
  "select-string", "sls", "findstr", "base64", "strings", "xxd", "od",
  "cut", "sort", "uniq", "tr", "wc", "jq", "yq",
]);

function detectSensitiveShellRead(command) {
  const trimmed = String(command || "").trim();
  if (!trimmed) return null;

  // Check shell input redirection `< .env` anywhere in the command
  const redirRx = /<\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&><]+))/g;
  let rm;
  while ((rm = redirRx.exec(trimmed)) !== null) {
    const target = (rm[1] || rm[2] || rm[3] || "").trim();
    const sens = checkSensitiveFilePath(target);
    if (sens.sensitive) return sens;
  }

  // Inspect every piped or chained segment (`cat .env | head`, `Get-Content .env | ...`, `curl -d@.env ...`)
  const segments = trimmed.split(/(?:&&|\|\||[;|\n\r]+)/);
  for (const seg of segments) {
    const tokens = tokenizeShellSegment(seg.trim());
    if (tokens.length === 0) continue;
    let idx = 0;
    while (idx < tokens.length && (/^(?:sudo|env|command|time)$/i.test(tokens[idx]) || /^[A-Za-z_]\w*=/.test(tokens[idx]))) {
      idx++;
    }
    const cmd = (tokens[idx] || "").toLowerCase();
    if (!cmd) continue;

    // Catch curl reading a sensitive file via @path (e.g. `curl -d@.env`, `curl --json @.env`, `curl -F f=@.env`)
    if (cmd === "curl") {
      for (let i = idx + 1; i < tokens.length; i++) {
        const atIdx = tokens[i].indexOf("@");
        if (atIdx >= 0) {
          const candidate = tokens[i].slice(atIdx + 1).replace(/^["']|["']$/g, "");
          const sens = checkSensitiveFilePath(candidate);
          if (sens.sensitive) return sens;
        }
      }
      continue;
    }

    if (SHELL_READ_CMDS.has(cmd)) {
      for (let i = idx + 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!tok || tok.startsWith("-")) continue;
        const sens = checkSensitiveFilePath(tok);
        if (sens.sensitive) return sens;
      }
    }
  }
  return null;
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
    const check = isNoisyFile(filePath, cwd);
    if (check.noisy) {
      let estTokens = 0;
      if (check.isText) {
        try {
          const stat = fs.statSync(resolved);
          estTokens = Math.min(50_000, Math.max(0, estimateTokens(stat.size)));
        } catch {
          estTokens = 0;
        }
      }
      recordMetric({
        kind: "read_blocked_noisy",
        file: path.basename(filePath),
        reason: check.reason,
        savedTokens: estTokens,
      });
      const tokNote = estTokens > 0 ? `, ~${estTokens} tokens` : "";
      respond({
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          `[claude-turbo] Blocked unbounded Read of ${check.reason} (${path.basename(filePath)}${tokNote}). ` +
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

  // Fast-path duplicate unchanged-file read check BEFORE reading disk (only matches previous FULL uncapped reads)
  const dupMinLines = dupGuard.minLines ?? 80;
  const dupPreviewLimit = dupGuard.previewLineLimit ?? 40;
  const histFile = getReadHistoryFile(sessionId);
  const hist = loadReadHistory(histFile);
  const prevRead = hist[resolved];

  if (
    dupGuard.enabled !== false &&
    prevRead &&
    prevRead.fullRead !== false &&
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

    // Omit permissionDecision so Claude Code's normal permission rules still apply to updatedInput
    respond({
      hookEventName: "PreToolUse",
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
      // Only check if file appears to be text (inspect first 4KB for NUL bytes) before capping or counting tokens
      const fd = fs.openSync(resolved, "r");
      const probe = Buffer.alloc(4096);
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (probe.subarray(0, bytesRead).includes(0)) return;

      recordMetric({
        kind: "read_capped_giant",
        file: path.basename(filePath),
        savedTokens: Math.min(50_000, estimateTokens(stat.size)),
      });
      respond({
        hookEventName: "PreToolUse",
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
    prevRead.fullRead !== false &&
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
      updatedInput: { ...toolInput, offset: 1, limit: dupPreviewLimit },
      additionalContext:
        `[claude-turbo] ${path.basename(filePath)} (${lines.length} lines) was already read unchanged in this session (read #${prevRead.count}, saved ~${savedTokens} tokens). ` +
        `Capped to L1-${dupPreviewLimit} + outline below; pass explicit offset/limit or use code-lens read_symbol for specific lines:\n\n${outlineText}`,
    });
    return;
  }

  // If this read will be capped to previewLimit (e.g. 80 lines), do NOT record it as a full read in history!
  if (guard.enabled !== false && (lines.length >= thresholdLines || stat.size >= thresholdBytes)) {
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
      updatedInput: {
        ...toolInput,
        offset: 1,
        limit: previewLimit,
      },
      additionalContext:
        `[claude-turbo] Auto-outlined large file (${lines.length} lines; Read capped to L1-${previewLimit} to save ~${savedTokens} tokens). ` +
        `Use code-lens read_symbol or Read(offset, limit) for exact symbols below:${autoOffloadTip}\n\n${outlineText}`,
    });
    return;
  }

  // Record this FULL uncapped read (with compact outline if >= dupMinLines so future duplicate reads skip disk parsing)
  const cachedDupOutline =
    lines.length >= dupMinLines ? formatOutline(extractOutline(content, filePath, { includeImports: false }), 2500, content) : undefined;
  hist[resolved] = { fullRead: true, mtimeMs: stat.mtimeMs, size: stat.size, lines: lines.length, count: 1, outline: cachedDupOutline };
  saveReadHistory(histFile, hist);
}

function handleGrep(toolInput, cfg) {
  const secGuard = cfg.secretGuard || {};
  if (secGuard.enabled !== false && secGuard.protectSensitiveFiles !== false) {
    if (typeof toolInput?.path === "string") {
      const sens = checkSensitiveFilePath(toolInput.path);
      if (sens.sensitive) {
        respond({
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason:
            `[claude-turbo secret guard] Confirm searching ${sens.reason} with Grep (tip: search .env.example or exclude secret files).`,
        });
        return;
      }
    }
    if (typeof toolInput?.glob === "string") {
      const sensGlob = checkSensitiveGlob(toolInput.glob);
      if (sensGlob.sensitive) {
        respond({
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason:
            `[claude-turbo secret guard] Confirm searching ${sensGlob.reason} with Grep.`,
        });
        return;
      }
    }
  }

  const grepCfg = cfg.grepGuard || {};
  if (grepCfg.enabled === false) return;

  // Respect explicit limits or compact file-only/count modes
  if (toolInput?.head_limit !== undefined && Number(toolInput.head_limit) > 0) return;
  if (toolInput?.output_mode === "count") return;

  const limit = grepCfg.defaultHeadLimit ?? 50;
  // Do NOT fabricate a flat savedTokens estimate — actual match count is unknown pre-execution
  recordMetric({
    kind: "grep_capped",
    pattern: String(toolInput?.pattern || "").slice(0, 60),
    headLimit: limit,
    savedTokens: 0,
  });

  // Omit permissionDecision so Claude Code evaluates normal permission rules on updatedInput
  respond({
    hookEventName: "PreToolUse",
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

function handleBash(toolName, toolInput, cwd, cfg) {
  const command = toolInput?.command;
  if (!command || typeof command !== "string") return;
  const trimmed = command.trim();

  // 1. Destructive / unsafe command guard (asks confirmation on reversible/risky ops; hard denies root/home wipes)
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

  // 2. Shell secret-read guard across ALL segments (cathes `cat .env | head`, `Get-Content .env`, `curl -d@.env`, `< .env`)
  if (secGuard.enabled !== false && secGuard.protectSensitiveFiles !== false) {
    const sensShell = detectSensitiveShellRead(trimmed);
    if (sensShell) {
      respond({
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason:
          `[claude-turbo secret guard] Confirm reading ${sensShell.reason} via ${toolName} into model context (tip: inspect .env.example instead).`,
      });
      return;
    }
  }

  // 3. Standalone shell raw-dump guard: block giant/noisy `cat`/`type`/`Get-Content` dumps
  const readCfg = cfg.readGuard || {};
  if (!/[|;&><`$\n\r()]/.test(trimmed)) {
    const rawDumpMatch = trimmed.match(/^(?:cat|type|Get-Content|gc)\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i);
    const dumpTarget = rawDumpMatch ? (rawDumpMatch[1] || rawDumpMatch[2] || rawDumpMatch[3] || "").trim() : "";
    if (dumpTarget && !dumpTarget.startsWith("-") && readCfg.enabled !== false) {
      const noisyCheck = isNoisyFile(dumpTarget, cwd);
      const resolved = path.isAbsolute(dumpTarget) ? dumpTarget : path.resolve(cwd || process.cwd(), dumpTarget);
      if (noisyCheck.noisy) {
        let estTok = 0;
        if (noisyCheck.isText) {
          try {
            const st = fs.statSync(resolved);
            estTok = Math.min(50_000, estimateTokens(st.size));
          } catch {
            estTok = 0;
          }
        }
        recordMetric({ kind: "bash_cat_blocked", file: path.basename(dumpTarget), savedTokens: estTok });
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
            const estTok = Math.min(50_000, estimateTokens(stat.size));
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

  // 4. Whitelisted verbose Bash command output compression (never auto-approves!)
  if (toolName !== "Bash") return;
  const bashCfg = cfg.bashCompression || {};
  if (bashCfg.enabled === false) return;

  const cls = classifyCommand(command);
  if (!cls.wrappable) return;

  const wrapScript = path.join(PLUGIN_ROOT, "hooks", "cmd-wrap.mjs").replace(/\\/g, "/");
  const cwdFlag = cls.cwdDir ? ` --cwd "${cls.cwdDir.replace(/"/g, "")}"` : "";
  const wrappedCmd = `node "${wrapScript}" --kind ${cls.kind}${cwdFlag} -- ${cls.innerCommand || command}`;

  const hookOut = {
    hookEventName: "PreToolUse",
    updatedInput: {
      ...toolInput,
      command: wrappedCmd,
    },
  };
  // Default "passthrough" omits permissionDecision so Claude Code evaluates user permission rules & prompts normally.
  // Explicit "ask" always prompts; explicit "allow" is only honored for strictly read-only inspection commands.
  if (bashCfg.permissionDecision === "ask") {
    hookOut.permissionDecision = "ask";
    hookOut.permissionDecisionReason = `[claude-turbo] Compressing verbose ${cls.kind} output to save tokens.`;
  } else if (bashCfg.permissionDecision === "allow" && cls.readOnly === true) {
    hookOut.permissionDecision = "allow";
    hookOut.permissionDecisionReason = `[claude-turbo] Compressing read-only ${cls.kind} output to save tokens.`;
  }

  respond(hookOut);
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
    } else if (toolName === "Bash" || toolName === "PowerShell") {
      handleBash(toolName, toolInput, payload.cwd, cfg);
    }
  } catch {
    // Fail open cleanly — never block Claude Code on hook parse errors.
  }
}

main();
