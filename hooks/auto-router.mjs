#!/usr/bin/env node
// UserPromptSubmit hook: silently analyzes incoming prompts and injects a crisp,
// zero-fluff workflow reminder ONLY when /plan-first, /smart-debug, or /handoff
// (with mandatory ask-before-/clear) is genuinely appropriate.
// Prints nothing (0 tokens) on normal short questions or follow-ups.

import { loadConfig } from "../lib/config.mjs";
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

export function analyzePromptForWorkflows(prompt, options = {}) {
  const text = String(prompt || "").trim();
  if (!text || text.startsWith("/")) return [];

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

  // 3. Auto /handoff (always ask before /clear) if context is already high or user switches tasks
  if (auto.autoHandoff !== false) {
    const live = options.liveState !== undefined ? options.liveState : readLiveState();
    const usedPct = Number(live?.context_window?.used_percentage || 0);
    const liveFresh = live?.updatedAt && Date.now() - Date.parse(live.updatedAt) < 4 * 3600_000;
    const handoffPct = auto.handoffContextPercent ?? 60;

    if ((liveFresh && usedPct >= handoffPct) || SWITCH_TASK_RX.test(text)) {
      const urgent = liveFresh && usedPct >= 80;
      const reason =
        liveFresh && usedPct >= handoffPct
          ? `${urgent ? "URGENT: " : ""}Context is at ${Math.round(usedPct)}%`
          : "Task switch detected";
      hints.push(
        `Auto /handoff (${reason}): Save a compact .claude-turbo-handoff.md checkpoint at the next clean boundary, then ASK THE USER FOR PERMISSION before suggesting or running /clear (never clear without asking first).`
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
    const hints = analyzePromptForWorkflows(prompt);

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

main();
