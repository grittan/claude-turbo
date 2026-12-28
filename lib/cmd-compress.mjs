// Pure Node.js command classifier & high-signal terminal output compressor.
// Preserves exact failures, diffs, and error coordinates while stripping progress bars,
// ANSI escapes, passing-test chatter, lockfile diff spam, and repetitive noise.

const UNSAFE_SHELL_METACHARS = /[|;&><`$\n\r\0()]/;
const DANGEROUS_FLAGS = /(?:^|\s)(?:-e|--eval|--exec|--upload-pack|--receive-pack|-c\s+core\.)(?:\s|=|$)/i;

const COMMAND_PATTERNS = [
  // Test runners
  { kind: "test", rx: /^(?:npx\s+)?(?:vitest|jest|mocha|pytest|py\.test)(?:\s|$)/i },
  { kind: "test", rx: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:\s|$)/i },
  { kind: "test", rx: /^node\s+--test(?:\s|$)/i },
  { kind: "test", rx: /^(?:cargo|go|dotnet)\s+test(?:\s|$)/i },

  // Git read-only inspection
  { kind: "git-status", rx: /^git\s+status(?:\s|$)/i },
  { kind: "git-diff", rx: /^git\s+diff(?:\s|$)/i },
  { kind: "git-log", rx: /^git\s+log(?:\s|$)/i },

  // Linters & typecheckers
  { kind: "lint", rx: /^(?:npx\s+)?(?:tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint)(?:\s|$)/i },
  { kind: "lint", rx: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:lint|typecheck|check)(?:\s|$)/i },
  { kind: "lint", rx: /^cargo\s+(?:check|clippy)(?:\s|$)/i },
  { kind: "lint", rx: /^go\s+vet(?:\s|$)/i },

  // Builds
  { kind: "build", rx: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?:\s|$)/i },
  { kind: "build", rx: /^(?:cargo|go)\s+build(?:\s|$)/i },

  // Directory listings
  { kind: "list", rx: /^(?:ls|dir|tree)(?:\s|$)/i },
];

export function classifyCommand(command) {
  const cmd = String(command || "").trim();
  if (!cmd) return { wrappable: false, kind: null, reason: "empty" };
  if (cmd.includes("cmd-wrap.mjs")) return { wrappable: false, kind: null, reason: "already-wrapped" };
  if (UNSAFE_SHELL_METACHARS.test(cmd)) return { wrappable: false, kind: null, reason: "shell-metachars" };
  if (DANGEROUS_FLAGS.test(cmd)) return { wrappable: false, kind: null, reason: "dangerous-flag" };

  // Avoid wrapping interactive watch modes
  if (/\s--watch(?:\s|$)|--ui(?:\s|$)|\s-w(?:\s|$)/i.test(cmd)) {
    return { wrappable: false, kind: null, reason: "watch-mode" };
  }
  // Avoid wrapping git diff with output file flags
  if (/^git\s+diff/i.test(cmd) && /\s--output(?:=|\s)/i.test(cmd)) {
    return { wrappable: false, kind: null, reason: "writes-file" };
  }

  for (const rule of COMMAND_PATTERNS) {
    if (rule.rx.test(cmd)) {
      return { wrappable: true, kind: rule.kind };
    }
  }
  return { wrappable: false, kind: null, reason: "not-matched" };
}

export function stripAnsiAndProgress(raw) {
  // Strip ANSI CSI/OSC escape sequences
  let s = String(raw || "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, "")
    .replace(/\x1B[@-Z\\-_]/g, "");

  // Normalize CRLF -> LF, then resolve bare CR progress overwrites per line
  s = s.replace(/\r\n/g, "\n");
  const resolved = s.split("\n").map((line) => {
    if (!line.includes("\r")) return line;
    const segments = line.split("\r").filter((seg) => seg.trim().length > 0);
    return segments.length > 0 ? segments[segments.length - 1] : "";
  });
  return resolved.join("\n");
}

function collapseDuplicates(lines) {
  const out = [];
  let prev = null;
  let repeatCount = 0;

  const flush = () => {
    if (repeatCount > 0) {
      out.push(`  [previous line repeated ${repeatCount} more time(s)]`);
      repeatCount = 0;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      // Collapse consecutive blank lines to at most 1
      if (out.length > 0 && out[out.length - 1] !== "") {
        flush();
        out.push("");
        prev = "";
      }
      continue;
    }
    if (line === prev) {
      repeatCount++;
    } else {
      flush();
      out.push(line);
      prev = line;
    }
  }
  flush();
  return out;
}

function compressTestOutput(text, exitCode) {
  const lines = text.split("\n");
  if (exitCode === 0) {
    // Passing tests: keep only summary/totals/warnings, drop individual PASS/ok lines
    const kept = [];
    const summaryRx =
      /^(?:\s*(?:Test Files|Tests|Test Suites|Snapshots|Time|Duration|Ran all|PASS\s+.*total|ℹ\s*(?:tests|pass|fail|suites|duration_ms)|test result:|ok\s+\S+\s+[\d.]+s|\d+\s+passed|\d+\s+passing|=====.*passed.*=====|Summary|Total))/i;
    const warnRx = /(?:WARN|WARNING|DEPRECATED|skipped|todo)/i;

    for (const l of lines) {
      const t = l.trim();
      if (!t) continue;
      if (summaryRx.test(t) || (warnRx.test(t) && kept.length < 15)) {
        kept.push(l);
      }
    }
    if (kept.length > 0) {
      return `[tests passed — ${lines.length} raw lines compressed]\n` + collapseDuplicates(kept).slice(-25).join("\n");
    }
    // Fallback: last 15 non-empty lines
    const nonEmpty = lines.filter((l) => l.trim());
    return `[tests passed — showing tail of ${nonEmpty.length} lines]\n` + nonEmpty.slice(-15).join("\n");
  }

  // Failing tests: strip noisy passing-only lines and deep node_modules/internal stack frames
  const kept = [];
  let omittedPassing = 0;
  let omittedFrames = 0;

  for (const l of lines) {
    const t = l.trim();
    if (/^(?:✓|✔|PASS\b|ok \d+|PASSED\b|test .+ \.\.\. ok$)/.test(t)) {
      omittedPassing++;
      continue;
    }
    if (/^\s*at\s+.*(?:node_modules|node:internal|internal\/modules)/.test(l)) {
      omittedFrames++;
      continue;
    }
    kept.push(l);
  }

  const headerParts = [];
  if (omittedPassing > 0) headerParts.push(`${omittedPassing} passing lines omitted`);
  if (omittedFrames > 0) headerParts.push(`${omittedFrames} internal stack frames omitted`);
  const header = headerParts.length > 0 ? `[test failure — ${headerParts.join(", ")}]\n` : "";
  return header + collapseDuplicates(kept).join("\n");
}

function compressGitDiff(text) {
  const chunks = text.split(/(?=^diff --git )/m);
  const noisyDiffRx =
    /(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|poetry\.lock|go\.sum|\.min\.js|\.min\.css|\.map|\.svg)$/i;

  const out = [];
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const headerMatch = chunk.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    if (headerMatch && noisyDiffRx.test(headerMatch[2])) {
      const adds = (chunk.match(/^\+[^+]/gm) || []).length;
      const dels = (chunk.match(/^-[^-]/gm) || []).length;
      out.push(`diff --git a/${headerMatch[1]} b/${headerMatch[2]}\n  [lockfile/generated diff omitted: +${adds} -${dels} lines]`);
    } else {
      out.push(chunk.trimEnd());
    }
  }
  return out.join("\n");
}

function compressGitStatus(text) {
  const lines = text.split("\n");
  // Drop verbose git hint lines in parentheses
  const filtered = lines.filter((l) => !/^\s*\(use "git /.test(l));
  return collapseDuplicates(filtered).join("\n");
}

function compressLintOutput(text) {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const seen = new Map();
  const out = [];

  for (const l of lines) {
    const count = seen.get(l) || 0;
    seen.set(l, count + 1);
    if (count === 0) out.push(l);
  }
  const dupTotal = lines.length - out.length;
  if (dupTotal > 0) {
    out.push(`[${dupTotal} duplicate diagnostic line(s) collapsed]`);
  }
  return out.join("\n");
}

function applyBudget(text, maxChars, maxLines) {
  let truncated = false;
  let lines = text.split("\n");

  if (lines.length > maxLines) {
    const headCount = Math.floor(maxLines * 0.65);
    const tailCount = maxLines - headCount;
    const omitted = lines.length - maxLines;
    lines = [
      ...lines.slice(0, headCount),
      `\n... [${omitted} lines omitted by claude-turbo to save tokens] ...\n`,
      ...lines.slice(-tailCount),
    ];
    truncated = true;
  }

  let out = lines.join("\n");
  if (out.length > maxChars) {
    const headChars = Math.floor(maxChars * 0.65);
    const tailChars = maxChars - headChars - 90;
    const omittedChars = out.length - headChars - tailChars;
    out =
      out.slice(0, headChars) +
      `\n... [${omittedChars} chars omitted by claude-turbo] ...\n` +
      out.slice(-tailChars);
    truncated = true;
  }

  return { text: out, truncated };
}

export function compressOutput(rawText, options = {}) {
  const {
    kind = "generic",
    exitCode = 0,
    maxChars = 8000,
    maxLines = 150,
  } = options;

  const raw = String(rawText || "");
  const cleaned = stripAnsiAndProgress(raw);

  let processed;
  if (kind === "test") {
    processed = compressTestOutput(cleaned, exitCode);
  } else if (kind === "git-diff") {
    processed = compressGitDiff(cleaned);
  } else if (kind === "git-status") {
    processed = compressGitStatus(cleaned);
  } else if (kind === "lint") {
    processed = compressLintOutput(cleaned);
  } else {
    processed = collapseDuplicates(cleaned.split("\n")).join("\n");
  }

  const budgeted = applyBudget(processed.trim(), maxChars, maxLines);
  const rawChars = raw.length;
  const compressedChars = budgeted.text.length;
  const savedChars = Math.max(0, rawChars - compressedChars);

  return {
    text: budgeted.text,
    truncated: budgeted.truncated,
    rawChars,
    compressedChars,
    savedTokensEst: Math.round(savedChars / 4),
  };
}
