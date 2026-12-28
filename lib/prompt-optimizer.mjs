// Pure local Prompt Optimizer & Pre-Send Secret Scanner (v1.4).
// Runs 100% locally in <2ms with zero API calls:
// - Estimates prompt tokens & model cost (Haiku / Sonnet / Opus)
// - Flags accidental hardcoded secrets before pasting into Claude
// - Detects token-wasting anti-patterns and produces a crisp, turbo-ready prompt

import { estimateTokens } from "./config.mjs";
import { scanTextForSecrets } from "./secret-guard.mjs";

const DEBUG_RX =
  /\b(bug|error|exception|traceback|stack\s*trace|crash(?:es|ed|ing)?|broken|fail(?:s|ed|ing|ure)?|not\s+working|doesn'?t\s+work|typeerror|referenceerror|syntaxerror|debug|diagnose|fix)\b/i;

const PLAN_RX =
  /\b(implement|build|create|architect|redesign|refactor|migrate|overhaul|integrate|rewrite|multi[- ]?file|end[- ]to[- ]end|full[- ]stack|across\s+(?:all|multiple|the)\s+files)\b/i;

const AUDIT_RX = /\b(review\s+(?:my|the)\s+(?:diff|changes|pr|code)|audit\s+(?:my|the)\s+diff|check\s+for\s+bugs)\b/i;

const SIMPLE_HAIKU_RX =
  /\b(find|search|where\s+is|list|summarize|explain\s+briefly|what\s+does|run\s+tests?|check\s+status|rename|typo|format)\b/i;

const DEEP_OPUS_RX =
  /\b(system\s+architecture|security\s+audit|cryptograph|concurrency\s+bug|race\s+condition|distributed\s+consensus|RFC|trade-?off\s+analysis)\b/i;

const BROAD_READ_RX =
  /\b(read\s+(?:all|every|the\s+entire|the\s+whole)\s+(?:files?|codebase|repo|project)|look\s+at\s+everything|check\s+all\s+files)\b/i;

const MULTI_TASK_RX =
  /\b(and\s+also|oh\s+also|by\s+the\s+way|while\s+you'?re\s+at\s+it|separately|unrelated(?:ly)?)\b/i;

const FILLER_PREFIX_RX =
  /^(?:(?:hey|hi|hello)\s+(?:claude)?[,!.\s]*|(?:can|could|would)\s+you\s+(?:please\s+|mind\s+)?|please\s+|i\s+was\s+wondering\s+if\s+you\s+could\s+|i\s+(?:want|need)\s+you\s+to\s+)+/i;

const FILLER_SUFFIX_RX =
  /(?:\s*(?:thanks\s+in\s+advance|thank\s+you\s+so\s+much|thanks\s+a\s+lot|please\s+and\s+thank\s+you|let\s+me\s+know\s+what\s+you\s+think)[!.?\s]*)$/i;

export function optimizePrompt(rawPrompt) {
  const input = String(rawPrompt || "").trim();
  if (!input) {
    return {
      rawTokens: 0,
      optimizedTokens: 0,
      savedTokens: 0,
      recommendedModel: "Sonnet",
      modelReason: "Default balanced coding model",
      recommendedWorkflow: null,
      secretAlerts: [],
      tips: ["Paste a draft prompt to estimate tokens, check for accidental secrets, and get a leaner version."],
      optimizedPrompt: "",
      estCostsUsd: { haiku: 0, sonnet: 0, opus: 0 },
    };
  }

  const rawTokens = estimateTokens(input);
  const words = input.split(/\s+/).filter(Boolean);
  const secretAlerts = scanTextForSecrets(input);
  const tips = [];

  // 1. Secret safety check
  if (secretAlerts.length > 0) {
    tips.push({
      level: "danger",
      text: `Secret detected (${secretAlerts.join(", ")}) — redact credentials or use env var names before sending to Claude.`,
    });
  }

  // 2. Detect recommended workflow
  let recommendedWorkflow = null;
  if (AUDIT_RX.test(input)) {
    recommendedWorkflow = "/audit-diff";
  } else if (DEBUG_RX.test(input)) {
    recommendedWorkflow = "/smart-debug";
  } else if (words.length >= 8 && PLAN_RX.test(input)) {
    recommendedWorkflow = "/plan-first";
  }

  // 3. Recommend cheapest smart model
  let recommendedModel = "Sonnet";
  let modelReason = "Best balance for multi-file edits, debugging, and code generation";
  if (DEEP_OPUS_RX.test(input)) {
    recommendedModel = "Opus";
    modelReason = "Complex architecture, concurrency, or deep security reasoning";
  } else if (words.length <= 25 && SIMPLE_HAIKU_RX.test(input) && !PLAN_RX.test(input)) {
    recommendedModel = "Haiku";
    modelReason = "Fast lookup/search/verification — ~4x faster & ~75% cheaper than Sonnet";
  }

  // 4. Trim conversational filler & repeated whitespace cleanly
  let cleaned = input
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const beforeFiller = cleaned;
  cleaned = cleaned.replace(FILLER_PREFIX_RX, "").replace(FILLER_SUFFIX_RX, "").trim();
  if (cleaned && cleaned !== beforeFiller) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    tips.push({
      level: "good",
      text: "Trimmed conversational filler so Claude starts directly on the task.",
    });
  }

  // 5. Token-efficiency diagnostics
  const hasBroadRead = BROAD_READ_RX.test(input);
  if (hasBroadRead) {
    cleaned = cleaned.replace(BROAD_READ_RX, "use code-lens (find_and_read)");
    tips.push({
      level: "warn",
      text: 'Replaced "read all files" with targeted code-lens navigation — saves up to 90% on input tokens.',
    });
  }

  if (MULTI_TASK_RX.test(input)) {
    tips.push({
      level: "warn",
      text: "Multiple tasks detected in one prompt — split unrelated tasks with /clear between them to keep context sharp and cheap.",
    });
  }

  const mentionsPathOrSymbol = /(?:[\w-]+\.(?:js|mjs|ts|tsx|jsx|py|go|rs|java|cs|md|json|html|css)|`[^`]+`|\/[\w-]+)/i.test(input);
  if (words.length >= 12 && !mentionsPathOrSymbol && !hasBroadRead) {
    tips.push({
      level: "info",
      text: "Tip: Naming the target file or symbol lets Claude jump straight in with code-lens find_and_read in 1 turn.",
    });
  }

  if (rawTokens > 450) {
    tips.push({
      level: "info",
      text: `Long prompt (~${rawTokens} tokens). If pasting logs or code, keep only the failing block or point Claude to the file path.`,
    });
  }

  // Compose lean optimized prompt (only add prefix/hint when genuinely useful)
  const parts = [];
  if (recommendedWorkflow && !cleaned.startsWith("/")) {
    parts.push(`${recommendedWorkflow} ${cleaned}`);
  } else {
    parts.push(cleaned || input);
  }
  if ((PLAN_RX.test(input) || DEBUG_RX.test(input)) && !/code-lens|find_and_read|read_batch/i.test(parts[0])) {
    parts.push("Use code-lens (find_and_read / read_batch) to inspect only relevant symbols; keep response concise.");
  }

  const optimizedPrompt = parts.join("\n");
  const optimizedTokens = estimateTokens(optimizedPrompt);
  const savedTokens = Math.max(0, rawTokens - optimizedTokens);

  if (tips.length === 0) {
    tips.push({
      level: "good",
      text: "Already crisp and focused! Great prompt hygiene.",
    });
  }

  // Estimated single-turn prompt input cost (USD per 1M input tokens: Haiku $0.80, Sonnet $3.00, Opus 4.5/5.x $5.00)
  const estCostsUsd = {
    haiku: Math.round((optimizedTokens / 1_000_000) * 0.8 * 100000) / 100000,
    sonnet: Math.round((optimizedTokens / 1_000_000) * 3.0 * 100000) / 100000,
    opus: Math.round((optimizedTokens / 1_000_000) * 5.0 * 100000) / 100000,
  };

  return {
    rawTokens,
    optimizedTokens,
    savedTokens,
    recommendedModel,
    modelReason,
    recommendedWorkflow,
    secretAlerts,
    tips: tips.slice(0, 4),
    optimizedPrompt,
    estCostsUsd,
  };
}
