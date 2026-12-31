#!/usr/bin/env node
// PostToolUse & PostToolUseFailure monitor, shell output compressor & auto-workflow trigger:
// - Compresses verbose Bash & PowerShell outputs via PostToolUse `updatedToolOutput` WITHOUT
//   rewriting commands in PreToolUse (preserves 100% of user allow/deny/ask permission rules!).
// - Tracks cumulative session tool output tokens -> triggers /handoff (ALWAYS ask before /clear!)
// - Tracks consecutive Bash/PowerShell failures -> triggers /smart-debug automatically
// - Tracks multi-file edits (Edit|Write) -> triggers /audit-diff automatically before wrapping up
// Emits 0 tokens on normal turns; fires each milestone at most once per batch/threshold.

import fs from "node:fs";
import path from "node:path";
import { classifyCommand, compressOutput } from "../lib/cmd-compress.mjs";
import { atomicWriteFileSync, estimateTokens, getStateDir, loadConfig, recordMetric } from "../lib/config.mjs";
import { savePrivateCommandLog } from "../lib/log-search.mjs";
import { recordEditedFile, recordVerifiedCommand } from "../lib/project-memory.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function getSessionFile(sessionId) {
  const safeId = String(sessionId || "default").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  const dir = path.join(getStateDir(), "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${safeId}.json`);
}

function loadSessionState(file) {
  if (!fs.existsSync(file)) {
    return {
      totalToolTokens: 0,
      warnedThresholds: [],
      consecutiveFailures: 0,
      debugNudgedAtFailureCount: 0,
      editedFiles: [],
      auditNudgedAtFileCount: 0,
    };
  }
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      totalToolTokens: 0,
      warnedThresholds: [],
      consecutiveFailures: 0,
      debugNudgedAtFailureCount: 0,
      editedFiles: [],
      auditNudgedAtFileCount: 0,
      ...s,
    };
  } catch {
    return {
      totalToolTokens: 0,
      warnedThresholds: [],
      consecutiveFailures: 0,
      debugNudgedAtFailureCount: 0,
      editedFiles: [],
      auditNudgedAtFileCount: 0,
    };
  }
}

function looksLikeBashFailure(payload, outStr, isFailureEvent) {
  if (isFailureEvent) return true;
  if (payload.is_error === true) return true;
  if (typeof payload.exit_code === "number") return payload.exit_code !== 0;
  if (typeof payload.tool_response === "object" && payload.tool_response) {
    if (payload.tool_response.is_error === true || payload.tool_response.interrupted === true) return true;
    if (typeof payload.tool_response.exitCode === "number") return payload.tool_response.exitCode !== 0;
    if (typeof payload.tool_response.exit_code === "number") return payload.tool_response.exit_code !== 0;
  }
  if (payload.is_error === false) return false;
  return /(?:Command exited with code [1-9]|Exit code [1-9]|^FAIL\s+|^FAILED\s+|error TS\d+|Traceback \(most recent call last\))/im.test(
    outStr.slice(0, 4000)
  );
}

function extractRawShellText(toolResponse) {
  if (typeof toolResponse === "string") return toolResponse;
  if (toolResponse && typeof toolResponse === "object") {
    const out = typeof toolResponse.stdout === "string" ? toolResponse.stdout : "";
    const err = typeof toolResponse.stderr === "string" ? toolResponse.stderr : "";
    if (out && err) return out.endsWith("\n") ? `${out}${err}` : `${out}\n${err}`;
    return out || err || "";
  }
  return "";
}

function maybeCompressShellOutput(payload, toolInput, isFailureEvent, failed, cfg) {
  if (isFailureEvent) return null; // PostToolUseFailure does not support updatedToolOutput
  const bashCfg = cfg.bashCompression || {};
  if (bashCfg.enabled === false) return null;

  const toolResponse = payload.tool_response ?? payload.tool_output;
  if (toolResponse === undefined || toolResponse === null) return null;
  // Never rewrite image outputs or already-compressed cmd-wrap outputs
  if (typeof toolResponse === "object" && toolResponse.isImage === true) return null;

  const rawText = extractRawShellText(toolResponse);
  if (!rawText || rawText.length < 300) return null;
  if (/\[full output saved:\s+cmd-[\w.-]+\.log\b/.test(rawText)) return null;

  const command = String(toolInput?.command || "").trim();
  const cls = classifyCommand(command);
  // Only compress explicitly recognized command kinds (never truncate arbitrary file reads/searches like cat, sed -n, Get-Content, grep, node script.js)
  if (!cls.wrappable || !cls.kind) return null;
  const kind = cls.kind;

  const maxChars = bashCfg.maxOutputChars ?? 8000;
  const maxLines = bashCfg.maxOutputLines ?? 150;
  const saveFullLog = bashCfg.saveFullLogOnTruncate ?? true;
  const exitCode = failed ? 1 : 0;

  const compressed = compressOutput(rawText, { kind, exitCode, maxChars, maxLines });
  if (compressed.compressedChars >= compressed.rawChars) return null;
  if (!compressed.truncated && compressed.savedTokensEst < 25) return null;

  let finalOut = compressed.text;
  let savedLogName = null;

  // Only persist a (secret-redacted) log to disk when output was truncated OR lines were omitted by a compressor
  if ((compressed.truncated || compressed.omitted) && saveFullLog) {
    try {
      const logFile = savePrivateCommandLog(rawText);
      savedLogName = path.basename(logFile);
      finalOut += `\n[full output saved: ${savedLogName} — use code-lens query_log(log_file="${savedLogName}", mode="errors" or query="...") instead of reading raw log]`;
    } catch {
      // ignore log failures
    }
  }

  recordMetric({
    kind: `bash_${kind}`,
    command: command.slice(0, 80),
    exitCode,
    rawTokens: Math.round(compressed.rawChars / 4),
    compressedTokens: Math.round(compressed.compressedChars / 4),
    savedTokens: compressed.savedTokensEst,
  });

  // Preserve exact built-in Bash / PowerShell tool_response shape per Claude Code PostToolUse spec
  let updatedToolOutput;
  if (typeof toolResponse === "object") {
    updatedToolOutput = {
      ...toolResponse,
      stdout: finalOut,
      stderr: "",
    };
  } else {
    updatedToolOutput = finalOut;
  }

  return {
    updatedToolOutput,
    finalText: finalOut,
    savedLogName,
  };
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) return;
    const payload = JSON.parse(raw);
    const cfg = loadConfig();
    const monitorOn = cfg.contextMonitor?.enabled !== false;
    const autoCfg = cfg.autoWorkflows || {};
    const autoOn = autoCfg.enabled !== false;
    const bashCompressOn = cfg.bashCompression?.enabled !== false;
    if (!monitorOn && !autoOn && !bashCompressOn) return;

    const isFailureEvent = payload.hook_event_name === "PostToolUseFailure" || (typeof payload.error === "string" && payload.tool_response === undefined && payload.tool_output === undefined);
    const hookEventName = isFailureEvent ? "PostToolUseFailure" : "PostToolUse";
    const toolName = payload.tool_name || "";
    const toolInput = payload.tool_input || {};
    const isShellTool = toolName === "Bash" || toolName === "PowerShell";

    const toolOutput = isFailureEvent ? (payload.error || "") : (payload.tool_output ?? payload.tool_response ?? "");
    const rawOutStr = typeof toolOutput === "string" ? toolOutput : JSON.stringify(toolOutput);
    const failed = isShellTool ? looksLikeBashFailure(payload, rawOutStr, isFailureEvent) : false;

    // 0. Compress verbose Bash/PowerShell output in PostToolUse via updatedToolOutput (0 command rewriting!)
    const comp = isShellTool ? maybeCompressShellOutput(payload, toolInput, isFailureEvent, failed, cfg) : null;
    const effectiveOutStr = comp ? comp.finalText : rawOutStr;
    const outChars = effectiveOutStr.length;
    const outTokens = estimateTokens(outChars);

    const sessionFile = getSessionFile(payload.session_id);
    const state = loadSessionState(sessionFile);
    state.totalToolTokens = (state.totalToolTokens || 0) + outTokens;
    state.lastTool = toolName;
    state.updatedAt = new Date().toISOString();

    const notes = [];

    // 1. Track Edit/Write -> auto /audit-diff once multi-file edits cross threshold + learn hot files
    if (!isFailureEvent && (toolName === "Edit" || toolName === "Write")) {
      const fp = toolInput.file_path;
      if (typeof fp === "string" && fp && !fp.endsWith(".claude-turbo-handoff.md")) {
        recordEditedFile(payload.cwd || process.cwd(), fp);
        if (!state.editedFiles.includes(fp)) state.editedFiles.push(fp);
      }
      const auditMinFiles = autoCfg.auditAfterFiles ?? 3;
      if (
        autoOn &&
        autoCfg.autoAuditDiff !== false &&
        state.editedFiles.length >= auditMinFiles &&
        state.editedFiles.length - (state.auditNudgedAtFileCount || 0) >= auditMinFiles
      ) {
        state.auditNudgedAtFileCount = state.editedFiles.length;
        notes.push(
          `Auto /audit-diff: You have edited ${state.editedFiles.length} files in this session. Before finishing your final reply, automatically run /audit-diff (or the reviewer subagent) in an isolated context to catch bugs or missed call sites.`
        );
      }
    }

    // 2. Track consecutive Bash/PowerShell failures -> auto /smart-debug
    if (isShellTool) {
      if (autoOn && autoCfg.autoSmartDebug !== false) {
        if (failed) {
          state.consecutiveFailures = (state.consecutiveFailures || 0) + 1;
          const failThreshold = autoCfg.debugAfterFailures ?? 2;
          if (
            state.consecutiveFailures >= failThreshold &&
            state.consecutiveFailures !== state.debugNudgedAtFailureCount
          ) {
            state.debugNudgedAtFailureCount = state.consecutiveFailures;
            notes.push(
              `Auto /smart-debug: ${state.consecutiveFailures} consecutive command failures detected. Pause edits, inspect the failing symbol surgically with code-lens, and state the verified root cause before patching again.`
            );
          }
        } else {
          state.consecutiveFailures = 0;
          state.debugNudgedAtFailureCount = 0;
          if (toolInput.command) {
            recordVerifiedCommand(payload.cwd || process.cwd(), toolInput.command);
          }
        }
      }

      // Only trigger saved-log offload when a real command log was saved by post-tool compression or cmd-wrap
      const hasSavedLog = Boolean(comp?.savedLogName) || /\[full output saved:\s+cmd-[\w.-]+\.log\b/.test(effectiveOutStr);
      if (cfg.localLlm?.enabled && cfg.localLlm?.autoOffload !== false && hasSavedLog) {
        notes.push(
          `Auto-Offload (${cfg.localLlm.model || "local LLM"}): Full command log was saved locally — call mcp__code-lens__local_offload(task="analyze_log") to diagnose it on your LAN GPU for 0 Claude tokens.`
        );
      }
    }

    // 3. Large single tool output warning
    if (monitorOn) {
      const largeWarn = cfg.contextMonitor?.largeOutputWarnChars ?? 14000;
      if (outChars >= largeWarn && toolName !== "Edit" && toolName !== "Write") {
        notes.push(
          `Large ${toolName} output (~${outTokens} tokens). Prefer code-lens (file_outline/read_symbol/smart_search) or delegate heavy reads to the 'scout' subagent.`
        );
      }

      // 4. Context milestone -> auto /handoff, ALWAYS ask user before /clear
      const thresholds = cfg.contextMonitor?.sessionWarnTokens ?? [65000, 115000];
      for (const th of thresholds) {
        if (state.totalToolTokens >= th && !state.warnedThresholds.includes(th)) {
          state.warnedThresholds.push(th);
          if (autoOn && autoCfg.autoHandoff !== false) {
            notes.push(
              `Auto /handoff: Session tool context crossed ~${Math.round(th / 1000)}k tokens. At the next clean milestone, automatically run /handoff to save .claude-turbo-handoff.md, then ASK THE USER FIRST before suggesting or running /clear.`
            );
          } else {
            notes.push(
              `Session tool context crossed ~${Math.round(th / 1000)}k tokens. Consider /compact or /handoff at the next clean milestone.`
            );
          }
        }
      }
    }

    atomicWriteFileSync(sessionFile, JSON.stringify(state));

    if (notes.length > 0 || comp) {
      const hookSpecificOutput = { hookEventName };
      if (notes.length > 0) {
        hookSpecificOutput.additionalContext = `[claude-turbo] ${notes.join(" ")}`;
      }
      if (comp) {
        hookSpecificOutput.updatedToolOutput = comp.updatedToolOutput;
      }
      process.stdout.write(JSON.stringify({ continue: true, hookSpecificOutput }) + "\n");
    }
  } catch {
    // Fail open cleanly.
  }
}

main();
