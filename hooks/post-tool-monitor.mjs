#!/usr/bin/env node
// PostToolUse & PostToolUseFailure monitor, shell compressor, shell-read reducer,
// real-context handoff advisor, image build-up monitor & auto-workflow trigger.
// - Keyed strictly by (session_id + agent_id) via locked atomic lib/context-store.mjs.
// - Never holds the context lock while reading transcripts, files, or writing logs.
// - If the context lock cannot be acquired, fails open and returns tool output UNTRIMMED.
// - Skips Claude Code persisted outputs (>30k / persistedOutputPath / <persisted-output>)
//   so we never record false savings or phantom rerun entries.
// - Never rewrites commands in PreToolUse; uses PostToolUse updatedToolOutput with exact original shape.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyCommand, compressOutput } from "../lib/cmd-compress.mjs";
import { estimateTokens, loadConfig, recordMetric } from "../lib/config.mjs";
import { resetStateForCompaction, updateContextState } from "../lib/context-store.mjs";
import { savePrivateCommandLog } from "../lib/log-search.mjs";
import { recordEditedFile, recordVerifiedCommand } from "../lib/project-memory.mjs";
import { processShellReadOutput } from "../lib/shell-read.mjs";
import {
  getHandoffMilestones,
  inferContextWindowSize,
  isSubagentTranscriptMismatch,
  readLastContextUsageFromTail,
} from "../lib/transcript-tail.mjs";

const IMAGE_EXT_RX = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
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
    if (out && err) {
      if (out.endsWith("\n") || err.startsWith("\n")) return `${out}${err}`;
      return `${out}\n${err}`;
    }
    return out || err || "";
  }
  return "";
}

function wrapUpdatedShellOutput(toolResponse, newText) {
  if (toolResponse && typeof toolResponse === "object") {
    return {
      ...toolResponse,
      stdout: newText,
      stderr: "",
    };
  }
  return newText;
}

// Detect when Claude Code already persisted oversized Bash/PowerShell output (>30k chars)
// to disk and will show Claude a 2 KB `<persisted-output>` preview instead of `stdout`.
// In that case we must NEVER trim, credit savings, write logs, or store a rerun entry.
export function isPersistedToolOutput(payload, toolResponse, rawText) {
  if (
    (typeof payload?.persistedOutputPath === "string" && payload.persistedOutputPath.length > 0) ||
    Number(payload?.persistedOutputSize || 0) > 0
  ) {
    return true;
  }
  if (toolResponse && typeof toolResponse === "object") {
    if (
      (typeof toolResponse.persistedOutputPath === "string" && toolResponse.persistedOutputPath.length > 0) ||
      (typeof toolResponse.persisted_output_path === "string" && toolResponse.persisted_output_path.length > 0) ||
      Number(toolResponse.persistedOutputSize || toolResponse.persisted_output_size || 0) > 0
    ) {
      return true;
    }
    const envMax = Number(process.env.BASH_MAX_OUTPUT_LENGTH);
    const persistLimit = Number.isFinite(envMax) && envMax > 0 ? envMax : 30_000;
    const outLen = typeof toolResponse.stdout === "string" ? toolResponse.stdout.length : 0;
    const errLen = typeof toolResponse.stderr === "string" ? toolResponse.stderr.length : 0;
    const combinedLen = outLen + (outLen > 0 && errLen > 0 ? 1 : 0) + errLen;
    if (combinedLen > persistLimit) {
      return true;
    }
  }
  if (typeof rawText === "string" && rawText.includes("<persisted-output>")) {
    return true;
  }
  return false;
}

export { getHandoffMilestones };

// Count images returned by Read, browser, computer-use, or screenshot tools (never alters or blocks them!)
export function countImagesInToolResult(toolName, toolInput, toolResponse) {
  if (!toolResponse) return 0;

  let count = 0;
  const walk = (node, depth = 0) => {
    if (!node || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node === "object") {
      if (node.type === "image" || node.isImage === true) {
        count++;
        return;
      }
      if (node.source?.type === "base64" && String(node.source?.media_type || "").startsWith("image/")) {
        count++;
        return;
      }
      if (Array.isArray(node.content)) {
        walk(node.content, depth + 1);
        return;
      }
      if (node.image && typeof node.image === "object") {
        count++;
        return;
      }
      if (node.file && typeof node.file === "object" && String(node.file.type || "").toLowerCase() === "image") {
        count++;
      }
    }
  };

  walk(toolResponse, 0);

  // Fallback for Read on an image path when tool_response is a compact string/object without explicit `type: "image"`
  if (count === 0 && toolName === "Read" && typeof toolInput?.file_path === "string" && IMAGE_EXT_RX.test(toolInput.file_path)) {
    if (typeof toolResponse !== "string" || !/error|not found|denied/i.test(toolResponse.slice(0, 120))) {
      count = 1;
    }
  }
  return count;
}

function maybeCompressShellOutput(payload, toolInput, isFailureEvent, failed, cfg) {
  if (isFailureEvent) return null; // PostToolUseFailure does not support updatedToolOutput
  const bashCfg = cfg.bashCompression || {};
  if (bashCfg.enabled === false) return null;

  const toolResponse = payload.tool_response ?? payload.tool_output;
  if (toolResponse === undefined || toolResponse === null) return null;
  if (typeof toolResponse === "object" && toolResponse.isImage === true) return null;

  const rawText = extractRawShellText(toolResponse);
  if (!rawText || rawText.length < 300) return null;
  if (isPersistedToolOutput(payload, toolResponse, rawText)) return null;
  if (/\[full output saved:\s+cmd-[\w.-]+\.log\b/.test(rawText)) return null;

  const command = String(toolInput?.command || "").trim();
  const cls = classifyCommand(command);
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

  if ((compressed.truncated || compressed.omitted) && saveFullLog) {
    try {
      const logFile = savePrivateCommandLog(rawText);
      savedLogName = path.basename(logFile);
      finalOut += `\n[full output saved: ${savedLogName} — use code-lens query_log(log_file="${savedLogName}", mode="errors" or query="...") instead of reading raw log]`;
    } catch {
      // ignore log failures
    }
  }

  return {
    updatedToolOutput: wrapUpdatedShellOutput(toolResponse, finalOut),
    finalText: finalOut,
    savedLogName,
    handled: true,
    metric: {
      kind: `bash_${kind}`,
      command: command.slice(0, 80),
      exitCode,
      rawTokens: Math.round(compressed.rawChars / 4),
      compressedTokens: Math.round(compressed.compressedChars / 4),
      savedTokens: compressed.savedTokensEst,
    },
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
    const shellReadOn = cfg.shellReadGuard?.enabled !== false;
    const imageGuardOn = cfg.imageGuard?.enabled !== false;
    if (!monitorOn && !autoOn && !bashCompressOn && !shellReadOn && !imageGuardOn) return;

    const isFailureEvent =
      payload.hook_event_name === "PostToolUseFailure" ||
      (typeof payload.error === "string" && payload.tool_response === undefined && payload.tool_output === undefined);
    const hookEventName = isFailureEvent ? "PostToolUseFailure" : "PostToolUse";
    const toolName = payload.tool_name || "";
    const toolInput = payload.tool_input || {};
    const agentId = payload.agent_id || null;
    const isShellTool = toolName === "Bash" || toolName === "PowerShell";

    const rawToolResp = payload.tool_response ?? payload.tool_output;
    const toolOutput = isFailureEvent ? (payload.error || "") : (rawToolResp ?? "");
    const rawOutStr = typeof toolOutput === "string" ? toolOutput : JSON.stringify(toolOutput);
    const rawShellText = isShellTool && !isFailureEvent ? extractRawShellText(rawToolResp) : "";
    const failed = isShellTool ? looksLikeBashFailure(payload, rawOutStr, isFailureEvent) : false;
    const persisted =
      isShellTool && !isFailureEvent && isPersistedToolOutput(payload, rawToolResp, rawShellText);

    // === PHASE 1 (OUTSIDE LOCK): transcript tail read, cmd-compress, image scan, project memory ===
    let tailUsage = null;
    const candidateTranscript = agentId
      ? payload.agent_transcript_path ||
        (isSubagentTranscriptMismatch(payload.transcript_path, agentId) ? null : payload.transcript_path)
      : payload.transcript_path;

    if (candidateTranscript) {
      tailUsage = readLastContextUsageFromTail(candidateTranscript, { includeSidechain: Boolean(agentId) });
    }

    let comp = null;
    if (isShellTool && !persisted) {
      comp = maybeCompressShellOutput(payload, toolInput, isFailureEvent, failed, cfg);
    }

    const addedImages = !isFailureEvent && imageGuardOn ? countImagesInToolResult(toolName, toolInput, rawToolResp) : 0;

    // Cross-session project memory updates (independent file, kept outside context lock)
    if (!isFailureEvent && (toolName === "Edit" || toolName === "Write")) {
      const fp = toolInput.file_path;
      if (typeof fp === "string" && fp && !fp.endsWith(".claude-turbo-handoff.md")) {
        recordEditedFile(payload.cwd || process.cwd(), fp);
      }
    } else if (isShellTool && !failed && autoOn && autoCfg.autoSmartDebug !== false && toolInput.command) {
      recordVerifiedCommand(payload.cwd || process.cwd(), toolInput.command);
    }

    const canRunShellRead =
      isShellTool &&
      !comp &&
      !persisted &&
      !isFailureEvent &&
      !failed &&
      shellReadOn &&
      rawToolResp !== undefined &&
      rawToolResp !== null &&
      !(typeof rawToolResp === "object" && rawToolResp.isImage === true) &&
      rawShellText.length > 0 &&
      Boolean(String(toolInput?.command || "").trim());

    // === PHASE 2 (INSIDE PER-CONTEXT LOCK): fast atomic state load -> mutate -> save ===
    const lockRes = updateContextState(payload.session_id, agentId, (state) => {
      const notes = [];
      let shellReadComp = null;
      let shellReadMetric = null;

      // 0a. Re-arm context state automatically if a compaction occurred
      if (tailUsage) {
        const newBoundaryTs = tailUsage.lastCompactBoundaryTs || null;
        const boundaryChanged = Boolean(newBoundaryTs && state.lastCompactBoundaryTs && newBoundaryTs !== state.lastCompactBoundaryTs);
        const boundaryFresh = Boolean(newBoundaryTs && !state.lastCompactBoundaryTs && state.lastKnownContextTokens > 0);
        if (tailUsage.compactedJustNow || boundaryChanged || boundaryFresh) {
          resetStateForCompaction(state);
        } else if (
          tailUsage.contextTokens > 0 &&
          state.lastKnownContextTokens > 40_000 &&
          tailUsage.contextTokens < state.lastKnownContextTokens * 0.6
        ) {
          resetStateForCompaction(state);
        }
        if (newBoundaryTs) state.lastCompactBoundaryTs = newBoundaryTs;
        if (tailUsage.contextTokens > 0) state.lastKnownContextTokens = tailUsage.contextTokens;
      }

      // 0b. Read-only shell read/search context reducer (atomic with pendingRerun & shellOutputs)
      if (canRunShellRead) {
        const command = String(toolInput.command || "").trim();
        const res = processShellReadOutput({ command, rawText: rawShellText, contextState: state, config: cfg });
        if (res.action === "escape_hatch") {
          if (res.refundTokens > 0) {
            shellReadMetric = {
              kind: res.refundKind || "shell_read_capped",
              command: command.slice(0, 80),
              rerunRefund: true,
              savedTokens: -res.refundTokens,
            };
          }
          shellReadComp = { updatedToolOutput: null, finalText: rawShellText, savedLogName: null, handled: true };
        } else if (res.modified) {
          shellReadMetric = {
            kind: res.kind || "shell_read_capped",
            command: command.slice(0, 80),
            rawTokens: estimateTokens(res.rawChars),
            compressedTokens: estimateTokens(res.compressedChars),
            savedTokens: res.savedTokens,
          };
          shellReadComp = {
            updatedToolOutput: wrapUpdatedShellOutput(rawToolResp, res.text),
            finalText: res.text,
            savedLogName: null,
            handled: true,
          };
        }
      }

      const activeComp = comp || shellReadComp;
      const effectiveOutStr = activeComp ? activeComp.finalText : rawOutStr;
      const outChars = effectiveOutStr.length;
      const outTokens = estimateTokens(outChars);

      state.totalToolTokens = (state.totalToolTokens || 0) + outTokens;
      state.lastTool = toolName;

      // 1. Track Edit/Write -> auto /audit-diff
      if (!isFailureEvent && (toolName === "Edit" || toolName === "Write")) {
        const fp = toolInput.file_path;
        if (typeof fp === "string" && fp && !fp.endsWith(".claude-turbo-handoff.md")) {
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
            `Auto /audit-diff: You have edited ${state.editedFiles.length} files in this context. Before finishing your final reply, run /audit-diff (or the reviewer subagent) in an isolated context.`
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
          }
        }

        const hasSavedLog = Boolean(activeComp?.savedLogName) || /\[full output saved:\s+cmd-[\w.-]+\.log\b/.test(effectiveOutStr);
        if (cfg.localLlm?.enabled && cfg.localLlm?.autoOffload !== false && hasSavedLog) {
          notes.push(
            `Auto-Offload (${cfg.localLlm.model || "local LLM"}): Full command log was saved locally — call mcp__code-lens__local_offload(task="analyze_log") to diagnose it on your LAN GPU for 0 Claude tokens.`
          );
        }
      }

      // 3. Track image accumulation since last compaction (10, then every 15; never blocks or alters images)
      if (addedImages > 0) {
        state.imageCount = (state.imageCount || 0) + addedImages;
        const firstAt = cfg.imageGuard?.firstNudgeAt ?? 10;
        const every = cfg.imageGuard?.repeatEvery ?? 15;
        const nextAt = state.lastImageNudgeAt === 0 ? firstAt : state.lastImageNudgeAt + every;
        if (state.imageCount >= nextAt) {
          let mark = nextAt;
          while (mark + every <= state.imageCount) mark += every;
          state.lastImageNudgeAt = mark;
          notes.push(
            `Image context notice (${state.imageCount} images since last compaction): prefer text/DOM page reads, zoomed crop regions, or scaled screenshots, and delegate bulk visual checks to a subagent that returns a short text verdict.`
          );
        }
      }

      // 4. "Large output" warning: AT MOST ONCE per context, never when handled or already persisted by Claude Code
      if (monitorOn && !isFailureEvent) {
        const largeWarn = cfg.contextMonitor?.largeOutputWarnChars ?? 14000;
        if (
          !state.largeOutputWarned &&
          !activeComp?.handled &&
          !persisted &&
          outChars >= largeWarn &&
          toolName !== "Edit" &&
          toolName !== "Write"
        ) {
          state.largeOutputWarned = true;
          notes.push(
            `Large ${toolName} output (~${outTokens} tokens). Prefer code-lens (find_and_read/read_batch) or delegate heavy reads to the 'scout' subagent.`
          );
        }

        // 5. Handoff advice based on REAL context size from transcript tail (whichever comes first: token limit OR %)
        if (tailUsage && tailUsage.contextTokens > 0) {
          const winSize = inferContextWindowSize(tailUsage.model, cfg.budget?.contextWindow || 200_000);
          const usedPct = (tailUsage.contextTokens / winSize) * 100;
          const milestones = getHandoffMilestones(winSize, autoCfg);
          state.warnedContextLevels = Array.isArray(state.warnedContextLevels) ? state.warnedContextLevels : [];

          let triggeredLevel = -1;
          for (const m of milestones) {
            if (tailUsage.contextTokens >= m.thresholdTokens && !state.warnedContextLevels.includes(m.level)) {
              triggeredLevel = m.level;
            }
          }
          if (triggeredLevel >= 0) {
            for (let l = 0; l <= triggeredLevel; l++) {
              if (!state.warnedContextLevels.includes(l)) state.warnedContextLevels.push(l);
            }
            const tokK = Math.round(tailUsage.contextTokens / 1000);
            const winK = Math.round(winSize / 1000);
            const urgentPrefix = triggeredLevel >= 1 ? "URGENT: " : "";
            if (autoOn && autoCfg.autoHandoff !== false) {
              notes.push(
                `Auto /handoff: ${urgentPrefix}Real context is ~${Math.round(usedPct)}% (~${tokK}k/${winK}k tokens). At the next task boundary, save .claude-turbo-handoff.md via /handoff, then ASK THE USER FIRST before suggesting or running /clear.`
              );
            } else {
              notes.push(
                `${urgentPrefix}Context is ~${Math.round(usedPct)}% (~${tokK}k tokens). Consider /handoff at the next task boundary (ask before /clear).`
              );
            }
          }
        } else if (!agentId && !candidateTranscript) {
          // Fallback only when no transcript_path was provided (e.g. standalone hook tests)
          const thresholds = cfg.contextMonitor?.sessionWarnTokens ?? [65000, 115000];
          for (const th of thresholds) {
            if (state.totalToolTokens >= th && !state.warnedThresholds.includes(th)) {
              state.warnedThresholds.push(th);
              if (autoOn && autoCfg.autoHandoff !== false) {
                notes.push(
                  `Auto /handoff: Session tool context crossed ~${Math.round(th / 1000)}k tokens. At the next task boundary, save .claude-turbo-handoff.md via /handoff, then ASK THE USER FIRST before suggesting or running /clear.`
                );
              } else {
                notes.push(
                  `Session tool context crossed ~${Math.round(th / 1000)}k tokens. Consider /handoff at the next task boundary.`
                );
              }
            }
          }
        }
      }

      return { notes, shellReadComp, shellReadMetric };
    });

    // === PHASE 3 (OUTSIDE LOCK): metrics & fail-open response ===
    // If lock could not be acquired, fail open and return output UNTRIMMED!
    if (!lockRes.locked) {
      if (comp?.metric) recordMetric(comp.metric);
      if (comp?.updatedToolOutput) {
        process.stdout.write(
          JSON.stringify({
            continue: true,
            hookSpecificOutput: { hookEventName, updatedToolOutput: comp.updatedToolOutput },
          }) + "\n"
        );
      }
      return;
    }

    const { notes, shellReadComp, shellReadMetric } = lockRes.value;
    if (comp?.metric) recordMetric(comp.metric);
    if (shellReadMetric) recordMetric(shellReadMetric);

    const activeComp = comp || shellReadComp;
    if (notes.length > 0 || activeComp?.updatedToolOutput) {
      const hookSpecificOutput = { hookEventName };
      if (notes.length > 0) {
        hookSpecificOutput.additionalContext = `[claude-turbo] ${notes.join(" ")}`;
      }
      if (activeComp?.updatedToolOutput) {
        hookSpecificOutput.updatedToolOutput = activeComp.updatedToolOutput;
      }
      process.stdout.write(JSON.stringify({ continue: true, hookSpecificOutput }) + "\n");
    }
  } catch {
    // Fail open cleanly.
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
