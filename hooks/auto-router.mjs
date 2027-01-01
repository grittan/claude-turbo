#!/usr/bin/env node
// UserPromptSubmit hook: silently analyzes incoming prompts and injects a crisp,
// zero-fluff workflow reminder ONLY when /plan-first, /smart-debug, or /handoff
// (with mandatory ask-before-/clear) is genuinely appropriate.
// Prints nothing (0 tokens) on normal short questions or follow-ups.

import { isHardJob } from "../lib/model-router.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/config.mjs";
import { resetStateForCompaction, updateContextState } from "../lib/context-store.mjs";
import {
  getHandoffMilestones,
  inferContextWindowSize,
  isSubagentTranscriptMismatch,
  readLastContextUsageFromTail,
} from "../lib/transcript-tail.mjs";
import { readLiveState } from "../lib/usage-scanner.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const DEBUG_RX =
  /\b(bug|error|exception|traceback|stack\s*trace|crash(?:es|ed|ing)?|broken|fail(?:s|ed|ing|ure)?|not\s+working|doesn'?t\s+work|won'?t\s+(?:run|build|compile|start|load)|typeerror|referenceerror|syntaxerror|segfault|panic|debug|diagnose|investigate\s+why|fix\s+(?:this|the|a)\s+(?:bug|error|issue|crash|test))\b/i;

const PLAN_RX =
  /\b(implement|build|create|architect|redesign|refactor|migrate|overhaul|integrate|add\s+(?:support|a\s+new|an|full)|convert\s+.+\s+to|rewrite|multi[- ]?file|end[- ]to[- ]end|full[- ]stack|across\s+(?:all|multiple|the)\s+files)\b/i;

const SWITCH_TASK_RX =
  /\b(new\s+task|unrelated\s+task|switch\s+to\s+(?:a\s+)?different|completely\s+different\s+topic|start\s+something\s+new)\b/i;

const OFFLOAD_SUMMARY_RX =
  /\b(summarize|summary|overview|walk\s+through|explain\s+(?:all|these|those|the)\s+(?:files?|modules?|codebase|repo|directory|folder)|read\s+(?:all|these|multiple)\s+files?|analyze\s+(?:this|the)\s+(?:log|output|stack\s*trace)|digest\s+(?:these|the))\b/i;

const OFFLOAD_DRAFT_RX =
  /\b(write|generate|draft|create)\s+(?:unit\s+tests?|boilerplate|docstrings?|jsdoc|types?|interfaces?|commit\s+message|release\s+notes|readme\s+section|mock\s+data|fixtures?)\b/i;

const SYSTEM_OR_SUBAGENT_PROMPT_RX =
  /^\s*(?:<(?:task-notification|system-reminder|teammate-message|command-message|command-name|local-command-stdout|local-command-caveat|antml:|subagent)[\s>]|\[Request interrupted|This session is being continued from a previous conversation)/i;

export function isSystemOrSubagentMessage(prompt, payload = {}) {
  if (payload?.agent_id || payload?.is_subagent === true) return true;
  const text = String(prompt || "").trim();
  if (!text) return true;
  if (SYSTEM_OR_SUBAGENT_PROMPT_RX.test(text)) return true;
  // Also skip XML-wrapped task notifications / system envelopes even with leading whitespace/metadata
  if (/<task-notification>[\s\S]*<\/task-notification>/i.test(text.slice(0, 600))) return true;
  return false;
}

export function analyzePromptForWorkflows(prompt, options = {}) {
  const text = String(prompt || "").trim();
  if (!text || text.startsWith("/")) return [];
  if (isSystemOrSubagentMessage(text, options.payload)) return [];

  const cfg = options.config || loadConfig();
  const auto = cfg.autoWorkflows || {};
  if (auto.enabled === false) return [];

  const hints = [];
  const wordCount = text.split(/\s+/).filter(Boolean).length;

  // 1. Auto /smart-debug detection
  if (auto.autoSmartDebug !== false && DEBUG_RX.test(text) && !/\/smart-debug\b/i.test(text)) {
    hints.push(
      "Auto /smart-debug: Reproduce minimally first, inspect surgically with code-lens (file_outline/read_symbol), state verified root cause before editing, and verify with a regression check."
    );
  }
  // 2. Auto /plan-first detection (non-trivial build/refactor prompts)
  else if (
    auto.autoPlanFirst !== false &&
    wordCount >= 8 &&
    PLAN_RX.test(text) &&
    !/\/plan-first\b/i.test(text)
  ) {
    hints.push(
      "Auto /plan-first: If this touches >2 files or has architectural impact, orient cheaply via code-lens (impact_map/read_batch) or `scout` and present a concise plan before editing."
    );
  }

  // 3. Auto /handoff (always ask before /clear) — triggers on WHICHEVER comes first:
  //    token threshold (default [250k, 320k]) OR percentage (default 60%/80%).
  //    Shares per-context `warnedContextLevels` with post-tool-monitor via locked context-store
  //    so each level fires ONCE per context across BOTH hooks and re-arms after compaction.
  //    Explicit task-switch hints may still appear independently.
  if (auto.autoHandoff !== false) {
    const payload = options.payload || {};
    const agentId = payload.agent_id || null;
    const live = options.liveState !== undefined ? options.liveState : readLiveState();
    const liveFresh = Boolean(live?.updatedAt && Date.now() - Date.parse(live.updatedAt) < 4 * 3600_000);

    // Prefer real tail-read from transcript_path (never main transcript for a subagent), fallback to live-state
    let tailUsage = null;
    const candidateTranscript = agentId
      ? payload.agent_transcript_path ||
        (isSubagentTranscriptMismatch(payload.transcript_path, agentId) ? null : payload.transcript_path)
      : payload.transcript_path;
    if (candidateTranscript) {
      tailUsage = readLastContextUsageFromTail(candidateTranscript, { includeSidechain: Boolean(agentId) });
    }

    let winSize = Number(live?.context_window?.context_window_size || cfg.budget?.contextWindow || 200_000);
    let usedTokens = 0;
    let usedPct = 0;

    if (tailUsage && tailUsage.contextTokens > 0) {
      winSize = inferContextWindowSize(tailUsage.model, cfg.budget?.contextWindow || 200_000);
      usedTokens = tailUsage.contextTokens;
      usedPct = (usedTokens / winSize) * 100;
    } else if (liveFresh) {
      usedPct = Number(live?.context_window?.used_percentage || 0);
      usedTokens = Number(live?.context_window?.used_tokens || Math.round((usedPct / 100) * winSize));
    }

    const milestones = getHandoffMilestones(winSize, auto);
    let crossedLevel = -1;
    if (usedTokens > 0) {
      for (const m of milestones) {
        if (usedTokens >= m.thresholdTokens) crossedLevel = m.level;
      }
    }

    let emitLevel = -1;
    if (usedTokens > 0 || tailUsage?.compactedJustNow) {
      const lockRes = updateContextState(payload.session_id, agentId, (state) => {
        const newBoundaryTs = tailUsage?.lastCompactBoundaryTs || null;
        const boundaryChanged = Boolean(
          newBoundaryTs && state.lastCompactBoundaryTs && newBoundaryTs !== state.lastCompactBoundaryTs
        );
        const boundaryFresh = Boolean(
          newBoundaryTs && !state.lastCompactBoundaryTs && state.lastKnownContextTokens > 0
        );
        if (tailUsage?.compactedJustNow || boundaryChanged || boundaryFresh) {
          resetStateForCompaction(state);
        } else if (
          usedTokens > 0 &&
          state.lastKnownContextTokens > 40_000 &&
          usedTokens < state.lastKnownContextTokens * 0.6
        ) {
          resetStateForCompaction(state);
        }
        if (newBoundaryTs) state.lastCompactBoundaryTs = newBoundaryTs;
        if (usedTokens > 0) state.lastKnownContextTokens = usedTokens;

        state.warnedContextLevels = Array.isArray(state.warnedContextLevels) ? state.warnedContextLevels : [];
        if (crossedLevel >= 0 && !state.warnedContextLevels.includes(crossedLevel)) {
          for (let l = 0; l <= crossedLevel; l++) {
            if (!state.warnedContextLevels.includes(l)) state.warnedContextLevels.push(l);
          }
          return crossedLevel;
        }
        return -1;
      });
      if (lockRes.locked && typeof lockRes.value === "number") {
        emitLevel = lockRes.value;
      }
    }

    if (emitLevel >= 0) {
      const urgent = emitLevel >= 1;
      const tokK = Math.round(usedTokens / 1000);
      const reason = `${urgent ? "URGENT: " : ""}Context is at ${Math.round(usedPct)}% (~${tokK}k tokens)`;
      hints.push(
        `Auto /handoff (${reason}): Save a compact .claude-turbo-handoff.md checkpoint at the next clean boundary, then ASK THE USER FOR PERMISSION before suggesting or running /clear (never clear without asking first).`
      );
    } else if (SWITCH_TASK_RX.test(text)) {
      hints.push(
        "Auto /handoff (Task switch detected): Save a compact .claude-turbo-handoff.md checkpoint at the next clean boundary, then ASK THE USER FOR PERMISSION before suggesting or running /clear (never clear without asking first)."
      );
    }
  }

  // 4. Auto-Offload to Local/LAN GPU LLM when enabled & prompt suits bulk summary/log/draft (0 Claude tokens!)
  const llm = cfg.localLlm || {};
  if (llm.enabled && llm.autoOffload !== false) {
    if (OFFLOAD_SUMMARY_RX.test(text)) {
      hints.push(
        `Auto-Offload (${llm.model || "local LLM"}): Call mcp__code-lens__local_offload(task="summarize_files" or "analyze_log") FIRST to digest bulky files/logs on the local/LAN GPU at 0 Claude tokens, then synthesize from the compact brief.`
      );
    } else if (OFFLOAD_DRAFT_RX.test(text)) {
      hints.push(
        `Auto-Offload (${llm.model || "local LLM"}): Consider calling mcp__code-lens__local_offload(task="draft") to generate the first draft on the local/LAN GPU at 0 Claude tokens, then review/refine cleanly.`
      );
    } else if (llm.smartModel && llm.autoRoute !== false && isHardJob(text)) {
      hints.push(
        `Auto-Offload (${llm.smartModel}): For a first diagnosis or review of specific files, call mcp__code-lens__local_offload with files and a precise question (0 Claude tokens; the model is picked automatically), then verify its claims in the source.`
      );
    }
  }

  return hints;
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) return;
    const payload = JSON.parse(raw);
    const prompt = payload.prompt ?? payload.user_prompt ?? "";
    const hints = analyzePromptForWorkflows(prompt, { payload });

    if (hints.length > 0) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: `[claude-turbo] ${hints.join(" ")}`,
          },
        }) + "\n"
      );
    }
  } catch {
    // Fail open cleanly — never block user prompts.
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
