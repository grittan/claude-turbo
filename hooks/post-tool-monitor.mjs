#!/usr/bin/env node
// PostToolUse monitor & automatic workflow trigger:
// - Tracks cumulative session tool output tokens -> triggers /handoff (ALWAYS ask before /clear!)
// - Tracks consecutive Bash command failures -> triggers /smart-debug automatically
// - Tracks multi-file edits (Edit|Write) -> triggers /audit-diff automatically before wrapping up
// Emits 0 tokens on normal turns; fires each milestone at most once per batch/threshold.

import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, estimateTokens, getStateDir, loadConfig } from "../lib/config.mjs";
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

function looksLikeBashFailure(payload, outStr) {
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

async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) return;
    const payload = JSON.parse(raw);
    const cfg = loadConfig();
    const monitorOn = cfg.contextMonitor?.enabled !== false;
    const autoCfg = cfg.autoWorkflows || {};
    const autoOn = autoCfg.enabled !== false;
    if (!monitorOn && !autoOn) return;

    const toolName = payload.tool_name || "";
    const toolInput = payload.tool_input || {};
    const toolOutput = payload.tool_output ?? payload.tool_response ?? "";
    const outStr = typeof toolOutput === "string" ? toolOutput : JSON.stringify(toolOutput);
    const outChars = outStr.length;
    const outTokens = estimateTokens(outChars);

    const sessionFile = getSessionFile(payload.session_id);
    const state = loadSessionState(sessionFile);
    state.totalToolTokens = (state.totalToolTokens || 0) + outTokens;
    state.lastTool = toolName;
    state.updatedAt = new Date().toISOString();

    const notes = [];

    // 1. Track Edit/Write -> auto /audit-diff once multi-file edits cross threshold + learn hot files
    if (toolName === "Edit" || toolName === "Write") {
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
    const isShellTool = toolName === "Bash" || toolName === "PowerShell";
    if (autoOn && autoCfg.autoSmartDebug !== false && isShellTool) {
      if (looksLikeBashFailure(payload, outStr)) {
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
      // Only trigger saved-log offload when cmd-wrap ACTUALLY emitted its exact saved-log marker!
      if (
        cfg.localLlm?.enabled &&
        cfg.localLlm?.autoOffload !== false &&
        /\[full output saved:\s+cmd-[\w.-]+\.log\b/.test(outStr)
      ) {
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

    if (notes.length > 0) {
      process.stdout.write(
        JSON.stringify({
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext: `[claude-turbo] ${notes.join(" ")}`,
          },
        }) + "\n"
      );
    }
  } catch {
    // Fail open cleanly.
  }
}

main();
