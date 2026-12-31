// Pure Node.js command classifier & high-signal terminal output compressor.
// Supports safe single commands, `cd <dir> && <cmd>`, trailing `2>&1`, test runners,
// git inspection, linters, builds, installs, directory trees, GitHub CLI, Docker/K8s logs,
// and large JSON API payload summaries.

import { normalizeLogLineForGrouping } from "./log-search.mjs";

const UNSAFE_SHELL_METACHARS = /[|;><`$\n\r\0()]/;
const DANGEROUS_FLAGS = /(?:^|\s)(?:-e|--eval|--exec|--upload-pack|--receive-pack|-c\s+core\.)(?:\s|=|$)/i;
const SAFE_CD_DIR_RX = /^[A-Za-z0-9_./:\\ -]+$/;

const COMMAND_PATTERNS = [
  // Test runners
  { kind: "test", rx: /^(?:npx\s+)?(?:vitest|jest|mocha|pytest|py\.test|playwright\s+test)(?:\s|$)/i },
  { kind: "test", rx: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:\s|$)/i },
  { kind: "test", rx: /^node\s+--test(?:\s|$)/i },
  { kind: "test", rx: /^(?:cargo|go|dotnet|flutter|swift)\s+test(?:\s|$)/i },
  { kind: "test", rx: /^(?:rspec|phpunit)(?:\s|$)/i },

  // Git & GitHub CLI read-only inspection
  { kind: "git-status", rx: /^git\s+status(?:\s|$)/i },
  { kind: "git-diff", rx: /^git\s+(?:diff|show)(?:\s|$)/i },
  { kind: "git-log", rx: /^git\s+log(?:\s|$)/i },
  { kind: "git-diff", rx: /^gh\s+pr\s+diff(?:\s|$)/i },
  { kind: "gh-cli", rx: /^gh\s+(?:pr|issue|run)\s+(?:list|view|checks|status)(?:\s|$)/i },

  // Linters & typecheckers
  { kind: "lint", rx: /^(?:npx\s+)?(?:tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint)(?:\s|$)/i },
  { kind: "lint", rx: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:lint|typecheck|check)(?:\s|$)/i },
  { kind: "lint", rx: /^cargo\s+(?:check|clippy)(?:\s|$)/i },
  { kind: "lint", rx: /^go\s+vet(?:\s|$)/i },

  // Package installs & container builds
  { kind: "install", rx: /^(?:npm|pnpm|yarn|bun)\s+(?:install|ci|add|update)(?:\s|$)/i },
  { kind: "install", rx: /^(?:pip|pip3|uv\s+pip)\s+install(?:\s|$)/i },
  { kind: "build", rx: /^docker\s+(?:compose\s+)?build(?:\s|$)/i },

  // Container & Kubernetes read-only logs/tables
  { kind: "container-log", rx: /^(?:docker\s+(?:compose\s+)?logs|kubectl\s+logs)(?:\s|$)/i },
  { kind: "container-list", rx: /^(?:docker\s+(?:compose\s+)?(?:ps|images)|kubectl\s+get)(?:\s|$)/i },

  // Builds (only safe build targets; never wrap arbitrary targets like `make deploy` or `make install`)
  { kind: "build", rx: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?:\s|$)/i },
  { kind: "build", rx: /^(?:npx\s+)?(?:vite|next|webpack|esbuild|tsup)\s+build(?:\s|$)/i },
  { kind: "build", rx: /^(?:cargo|go)\s+build(?:\s|$)/i },
  { kind: "build", rx: /^make(?:\s+(?:all|build|test|check|lint))?(?:\s+-[A-Za-z0-9]+)*\s*$/i },
  { kind: "build", rx: /^(?:mvn|gradle|\.\/gradlew)\s+(?:compile|test|build|check)(?:\s|$)/i },

  // Directory listings
  { kind: "list", rx: /^(?:ls|dir|tree)(?:\s|$)/i },

  // Read-only curl GET (mutations/file writes rejected below)
  { kind: "json-fetch", rx: /^curl(?:\s|$)/i },
];

function hasUnsafeCurlFlags(cmd) {
  // Tokenize respecting single/double quotes so attached forms (-d@.env, -XDELETE, -so out.sh) are caught too
  const tokens = [];
  const rx = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = rx.exec(cmd)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  const longWriteRx = /^--(?:request|data(?:-[a-z]+)?|json|form(?:-string)?|upload-file|output(?:-dir)?|create-dirs|remote-name(?:-all)?|config|netrc(?:-file)?|cookie(?:-jar)?|dump-header|trace(?:-ascii)?|write-out|next|parallel)(?:=|$)/i;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("@")) return true;
    if (!t.startsWith("-")) continue;
    if (t.startsWith("--")) {
      if (t.toLowerCase() === "--request") {
        const next = String(tokens[i + 1] || "").toUpperCase();
        if (next !== "GET" && next !== "HEAD") return true;
        i++;
        continue;
      }
      if (/^--request=/i.test(t)) {
        const val = t.slice("--request=".length).toUpperCase();
        if (val !== "GET" && val !== "HEAD") return true;
        continue;
      }
      if (/^--[a-z-]+=@/i.test(t)) return true;
      if (longWriteRx.test(t)) return true;
      continue;
    }
    // Short flag or bundled short flags (e.g. -so, -d@.env, -XDELETE, -sSLo)
    const body = t.slice(1);
    for (let j = 0; j < body.length; j++) {
      const ch = body[j];
      if (ch === "X") {
        const attached = body.slice(j + 1);
        const method = (attached || tokens[i + 1] || "").toUpperCase();
        if (method !== "GET" && method !== "HEAD") return true;
        if (!attached) i++;
        break;
      }
      // d=data, F=form, T=upload, o/O=write file, K=config, b/c=cookies, D=dump-header
      if ("dFToOKbcD".includes(ch)) return true;
    }
  }
  return false;
}

export function classifyCommand(command) {
  let cmd = String(command || "").trim();
  if (!cmd) return { wrappable: false, kind: null, reason: "empty" };
  if (cmd.includes("cmd-wrap.mjs")) return { wrappable: false, kind: null, reason: "already-wrapped" };

  // Strip benign trailing `2>&1` (cmd-wrap already captures stdout + stderr combined)
  cmd = cmd.replace(/\s+2>&1\s*$/, "").trim();

  // Safely unwrap a single leading `cd <dir> && <innerCmd>`
  let cwdDir = null;
  const cdMatch = cmd.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*(.+)$/i);
  if (cdMatch) {
    const dir = (cdMatch[1] || cdMatch[2] || cdMatch[3] || "").trim();
    const rest = cdMatch[4].trim();
    if (!dir || !SAFE_CD_DIR_RX.test(dir) || dir.includes("..")) {
      return { wrappable: false, kind: null, reason: "unsafe-cd-dir" };
    }
    cwdDir = dir;
    cmd = rest;
  }

  // Reject any remaining chaining, pipes, redirection, subshells, or backgrounding
  if (cmd.includes("&") || UNSAFE_SHELL_METACHARS.test(cmd)) {
    return { wrappable: false, kind: null, reason: "shell-metachars" };
  }
  if (DANGEROUS_FLAGS.test(cmd)) return { wrappable: false, kind: null, reason: "dangerous-flag" };

  // Avoid wrapping interactive watch / streaming follow modes
  if (/\s--watch(?:\s|$)|--ui(?:\s|$)|\s-w(?:\s|$)|\s-f(?:\s|$)|\s--follow(?:\s|$)/i.test(cmd)) {
    return { wrappable: false, kind: null, reason: "watch-mode" };
  }
  // Avoid wrapping git commands with file-writing or external-exec flags (e.g. git show --output=x, git diff --ext-diff, git -c ...)
  if (
    /^git\s+/i.test(cmd) &&
    /(?:^|\s)(?:--output(?:=|\s|$)|--ext-diff\b|--exec-path(?:=|\s|$)|-c(?:\s|=))/i.test(cmd)
  ) {
    return { wrappable: false, kind: null, reason: "writes-file" };
  }
  // Never compress `git show <rev>:<path>` file-blob reads (must return complete file untouched)
  if (/^git\s+show\s+/i.test(cmd) && /\s\S+:\S+/.test(cmd)) {
    return { wrappable: false, kind: null, reason: "git-show-blob" };
  }
  // Only wrap strictly read-only curl GET/HEAD requests (rejects -d@.env, -XDELETE, -so, -F, -T, -o, -O, etc.)
  if (/^curl(?:\s|$)/i.test(cmd) && hasUnsafeCurlFlags(cmd)) {
    return { wrappable: false, kind: null, reason: "curl-write" };
  }

  const READ_ONLY_KINDS = new Set(["git-status", "git-diff", "git-log", "gh-cli", "list", "container-list"]);
  for (const rule of COMMAND_PATTERNS) {
    if (rule.rx.test(cmd)) {
      return { wrappable: true, kind: rule.kind, readOnly: READ_ONLY_KINDS.has(rule.kind), innerCommand: cmd, cwdDir };
    }
  }
  return { wrappable: false, kind: null, reason: "not-matched" };
}

export function stripAnsiAndProgress(raw) {
  let s = String(raw || "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, "")
    .replace(/\x1B[@-Z\\-_]/g, "");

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

// Unified failure/error/warning detector used across ALL command kinds and applyBudget
// so failure, error, and warning lines are never silently discarded regardless of exit code.
const FAILURE_ERROR_LINE_RX =
  /(?:\b(?:FATAL|PANIC|CRITICAL|ERROR|ERR!|EXCEPTION|FAIL(?:ED|URE|S)?|CRASH(?:ED)?|SEGFAULT|ABORT(?:ED)?|TRACEBACK|UNHANDLED|REJECTED|TIMEOUT|TIMED\s+OUT|PERMISSION\s+DENIED|CANNOT\s+ACCESS|NO\s+SUCH\s+FILE|COMMAND\s+NOT\s+FOUND|ERESOLVE|EACCES|ENOENT|ECONNREFUSED|TypeError|ReferenceError|SyntaxError|RangeError|AssertionError|ValueError|KeyError|RuntimeError|OSError|ImportError|ModuleNotFoundError|NullPointerException|Segmentation\s+fault)\b|^\s*(?:✗|✖|❌|not\s+ok\s+\d+\b|FAIL\s+|FAILED\s+|E\s{3,}\S)|\berror\s+TS\d+\b|\berror\[E\d+\]|\bexit\s+code\s+[1-9]\d*|\bexited\s+with\s+(?:code\s+)?[1-9]\d*)/i;

const WARNING_LINE_RX =
  /(?:\b(?:WARN(?:ING)?|DEPRECATED)\b|\bwarning\s+TS\d+\b|\bwarning\[)/i;

const INTERNAL_BANNER_RX =
  /^\[(?:tests |test failure|build |install |git log|directory listing|listing |JSON |full output saved|\d+ (?:duplicate|repeated)|claude-turbo:)|\.\.\.\s*\[\d+/;

function stripZeroDiagnosticCounts(line) {
  return String(line || "").replace(/\b0\s+(?:errors?|warnings?|failed|failures?|failing)\b/gi, "");
}

function classifyDiagnosticSeverity(line) {
  const t = String(line || "").trim();
  if (!t || INTERNAL_BANNER_RX.test(t)) return null;
  const stripped = stripZeroDiagnosticCounts(t);
  if (FAILURE_ERROR_LINE_RX.test(stripped)) return "error";
  if (WARNING_LINE_RX.test(stripped)) return "warning";
  return null;
}

function compressTestOutput(text, exitCode) {
  const lines = text.split("\n");
  if (exitCode === 0) {
    const errors = [];
    const warnings = [];
    const summaries = [];
    const summaryRx =
      /^(?:\s*(?:Test Files|Tests|Test Suites|Snapshots|Time|Duration|Ran all|PASS\s+.*total|ℹ\s*(?:tests|pass|fail|suites|duration_ms)|test result:|ok\s+\S+\s+[\d.]+s|\d+\s+passed|\d+\s+passing|=====.*passed.*=====|Summary|Total))/i;

    for (const l of lines) {
      const t = l.trim();
      if (!t) continue;
      const sev = classifyDiagnosticSeverity(l);
      if (sev === "error") {
        errors.push(l);
      } else if (sev === "warning") {
        warnings.push(l);
      } else if (summaryRx.test(t)) {
        summaries.push(l);
      }
    }

    if (errors.length > 0 || warnings.length > 0 || summaries.length > 0) {
      const uniqErrors = collapseDuplicates(errors);
      const uniqWarnings = collapseDuplicates(warnings);
      const uniqSummaries = collapseDuplicates(summaries);
      const keptSummaries = uniqSummaries.slice(-25);
      const omittedSummaries = uniqSummaries.length - keptSummaries.length;
      const omitted = omittedSummaries > 0;
      const header =
        uniqErrors.length > 0
          ? `[tests exited 0 with ${uniqErrors.length} failure/error line(s) — ${lines.length} raw lines compressed]\n`
          : `[tests passed — ${lines.length} raw lines compressed]\n`;
      return {
        text: header + [...uniqErrors, ...uniqWarnings, ...keptSummaries].join("\n"),
        omitted,
      };
    }
    const nonEmpty = lines.filter((l) => l.trim());
    return {
      text: `[tests passed — showing tail of ${nonEmpty.length} lines]\n` + nonEmpty.slice(-15).join("\n"),
      omitted: nonEmpty.length > 15,
    };
  }

  const kept = [];
  let omittedPassing = 0;
  let omittedFrames = 0;

  for (const l of lines) {
    const t = l.trim();
    if (/^(?:✓|✔|PASS\b|ok \d+|PASSED\b|test .+ \.\.\. ok$)/.test(t) && !classifyDiagnosticSeverity(l)) {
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
  return { text: header + collapseDuplicates(kept).join("\n"), omitted: omittedFrames > 0 };
}

function compressGitDiff(text) {
  const chunks = text.split(/(?=^diff --git )/m);
  const noisyDiffRx =
    /(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|poetry\.lock|go\.sum|\.min\.js|\.min\.css|\.map|\.svg)$/i;

  const out = [];
  let omitted = false;
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const headerMatch = chunk.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    if (headerMatch && noisyDiffRx.test(headerMatch[2])) {
      omitted = true;
      const adds = (chunk.match(/^\+[^+]/gm) || []).length;
      const dels = (chunk.match(/^-[^-]/gm) || []).length;
      out.push(`diff --git a/${headerMatch[1]} b/${headerMatch[2]}\n  [lockfile/generated diff omitted: +${adds} -${dels} lines]`);
    } else {
      out.push(chunk.trimEnd());
    }
  }
  return { text: out.join("\n"), omitted };
}

function compressGitStatus(text) {
  const lines = text.split("\n");
  const filtered = lines.filter((l) => !/^\s*\(use "git /.test(l));
  return { text: collapseDuplicates(filtered).join("\n"), omitted: false };
}

function compressGitLog(text) {
  const lines = text.split("\n");
  if (lines.length <= 35 || !lines.some((l) => /^commit [0-9a-f]{7,40}/i.test(l))) {
    return { text: collapseDuplicates(lines).join("\n"), omitted: false };
  }
  const diagnostics = [];
  const commits = [];
  let curHash = "";
  let curDate = "";
  let curMsg = "";
  let seenCommit = false;
  const flush = () => {
    if (curHash) {
      commits.push(`${curHash.slice(0, 8)}${curDate ? ` (${curDate})` : ""} ${curMsg || "(no subject)"}`);
    }
    curHash = "";
    curDate = "";
    curMsg = "";
  };
  for (const l of lines) {
    const cm = l.match(/^commit\s+([0-9a-f]{7,40})/i);
    if (cm) {
      seenCommit = true;
      flush();
      curHash = cm[1];
      continue;
    }
    if (!seenCommit || /^(?:fatal|error|warning):/i.test(l.trim())) {
      if (classifyDiagnosticSeverity(l)) {
        diagnostics.push(l.trim());
        continue;
      }
    }
    if (/^(?:Author:|Merge:|Signed-off-by:|Co-authored-by:|Change-Id:)/i.test(l.trim())) continue;
    const dm = l.match(/^Date:\s+(.+)$/i);
    if (dm) {
      curDate = dm[1].trim().slice(0, 16);
      continue;
    }
    const t = l.trim();
    if (t && !curMsg) curMsg = t.length > 100 ? t.slice(0, 97) + "..." : t;
  }
  flush();
  const diagPrefix = diagnostics.length > 0 ? collapseDuplicates(diagnostics).join("\n") + "\n" : "";
  return {
    text:
      `[git log compacted — ${commits.length} commit(s) from ${lines.length} raw lines]\n` +
      diagPrefix +
      commits.slice(0, 40).join("\n"),
    omitted: commits.length > 40,
  };
}

function compressBuildOutput(text, exitCode) {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const noiseRx =
    /^(?:\s*(?:Compiling|Downloading|Downloaded|Fetching|Fresh|Updating|Locking|Checking|Step\s+\d+\/\d+|#\d+\s+\[|transforming\s*\(|rendering chunks|computing gzip|\[info\]\s+Downloading|Progress:))/i;
  if (exitCode !== 0) {
    let dropped = 0;
    const kept = [];
    for (const l of lines) {
      if (noiseRx.test(l) && !classifyDiagnosticSeverity(l)) {
        dropped++;
        continue;
      }
      kept.push(l);
    }
    const hdr = dropped > 0 ? `[build failed — ${dropped} progress line(s) omitted]\n` : "";
    return { text: hdr + collapseDuplicates(kept).join("\n"), omitted: dropped > 0 };
  }
  let dropped = 0;
  const errors = [];
  const warnings = [];
  const otherKept = [];
  for (const l of lines) {
    const sev = classifyDiagnosticSeverity(l);
    if (sev === "error") {
      errors.push(l);
      continue;
    }
    if (sev === "warning") {
      warnings.push(l);
      continue;
    }
    if (noiseRx.test(l) && !/(?:built in|finished|success|dist\/|bundle|size)/i.test(l)) {
      dropped++;
      continue;
    }
    otherKept.push(l);
  }
  const uniqErrors = collapseDuplicates(errors);
  const uniqWarnings = collapseDuplicates(warnings);
  const tailOther = collapseDuplicates(otherKept);
  const keptTail = tailOther.slice(-25);
  const omittedTail = Math.max(0, tailOther.length - keptTail.length);
  const parts = [];
  if (dropped > 0) parts.push(`${dropped} progress line(s) omitted`);
  if (omittedTail > 0) parts.push(`${omittedTail} earlier info line(s) omitted`);
  const statusLabel = uniqErrors.length > 0 ? "build exited 0 with errors" : "build succeeded";
  const hdr = parts.length > 0 ? `[${statusLabel} — ${parts.join(", ")}]\n` : "";
  return {
    text: hdr + [...uniqErrors, ...uniqWarnings, ...keptTail].join("\n"),
    omitted: omittedTail > 0 || dropped > 0,
  };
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
  return { text: out.join("\n"), omitted: false };
}

function compressInstallOutput(text, exitCode) {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  if (exitCode !== 0) {
    const diagLines = lines.filter((l) => Boolean(classifyDiagnosticSeverity(l)));
    const tail = lines.slice(-30);
    return {
      text: collapseDuplicates([...diagLines, "--- tail ---", ...tail]).join("\n"),
      omitted: lines.length > 30,
    };
  }
  let droppedNoise = 0;
  const errors = [];
  const warnings = [];
  const kept = [];
  for (const l of lines) {
    const t = l.trim();
    if (
      /^(?:npm warn deprecated|Downloading|Using cached|Collecting|Installing collected|Progress:|Resolved|Packages:|Fetching|Linking|\[#+\s*\]|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏)/i.test(
        t
      )
    ) {
      droppedNoise++;
      continue;
    }
    const sev = classifyDiagnosticSeverity(l);
    if (sev === "error") {
      errors.push(l);
      continue;
    }
    if (sev === "warning") {
      warnings.push(l);
      continue;
    }
    kept.push(l);
  }
  const uniqErrors = collapseDuplicates(errors);
  const uniqWarnings = collapseDuplicates(warnings);
  const collapsed = collapseDuplicates(kept);
  const summary = collapsed.slice(-25);
  const omittedOther = Math.max(0, collapsed.length - summary.length);
  const parts = [];
  if (droppedNoise > 0) parts.push(`${droppedNoise} progress/deprecation lines omitted`);
  if (omittedOther > 0) parts.push(`${omittedOther} earlier info line(s) omitted`);
  const statusLabel = uniqErrors.length > 0 ? "install exited 0 with errors" : "install succeeded";
  const hdr = parts.length > 0 ? `[${statusLabel} — ${parts.join(", ")}]\n` : "";
  return {
    text: hdr + [...uniqErrors, ...uniqWarnings, ...summary].join("\n"),
    omitted: omittedOther > 0 || droppedNoise > 0,
  };
}

function collapseNormalizedRepeatedLogs(lines) {
  const counts = new Map();
  const order = [];
  for (const l of lines) {
    const t = l.trim();
    if (!t) continue;
    const key = normalizeLogLineForGrouping(t);
    const existing = counts.get(key);
    if (existing) {
      existing.count++;
    } else {
      const entry = { sample: t, count: 1 };
      counts.set(key, entry);
      order.push(entry);
    }
  }
  const collapsedTotal = lines.filter((l) => l.trim()).length - order.length;
  const formatted = order.map((e) => (e.count > 1 ? `${e.sample} (×${e.count})` : e.sample));
  if (collapsedTotal > 0) {
    return `[${collapsedTotal} repeated log line(s) grouped]\n` + formatted.join("\n");
  }
  return formatted.join("\n");
}

function compressListOutput(text) {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length <= 28) return { text: collapseDuplicates(lines).join("\n"), omitted: false };

  const lsLongRx = /^[dlcbps-][rwxstST-]{9}[@+.]?\s+\d+\s+\S+\s+\S+\s+\S+\s+(?:[A-Z][a-z]{2}\s+\d+\s+[\d:]+|\d{4}-\d{2}-\d{2}\s+[\d:]+)\s+(.+)$/;
  const lsNames = [];
  const diagnostics = [];
  let matchedLong = 0;
  for (const l of lines) {
    const m = l.match(lsLongRx);
    if (m) {
      matchedLong++;
      const name = m[1].trim();
      if (name !== "." && name !== "..") lsNames.push(l.startsWith("d") ? `${name}/` : name);
    } else if (classifyDiagnosticSeverity(l)) {
      diagnostics.push(l.trim());
    }
  }
  if (matchedLong >= Math.floor(lines.length * 0.6)) {
    const shown = lsNames.slice(0, 80);
    const omitted = lsNames.length > shown.length;
    const more = omitted ? `\n... [+${lsNames.length - shown.length} more entries]` : "";
    const diagPrefix = diagnostics.length > 0 ? collapseDuplicates(diagnostics).join("\n") + "\n" : "";
    return {
      text: `[directory listing compacted — ${lsNames.length} entries]\n` + diagPrefix + shown.join("  ") + more,
      omitted,
    };
  }

  const filtered = lines.filter(
    (l) => Boolean(classifyDiagnosticSeverity(l)) || !/(?:node_modules|\.git[\\/]|__pycache__|dist[\\/]|coverage[\\/])/i.test(l)
  );
  const dropped = lines.length - filtered.length;
  const hdr = dropped > 0 ? `[listing compacted — ${dropped} vendor/build line(s) omitted]\n` : "";
  return { text: hdr + collapseDuplicates(filtered).join("\n"), omitted: dropped > 0 };
}

function compressGhOutput(text) {
  const lines = text.split("\n").map((l) => l.replace(/\s{3,}/g, "  ").trimEnd());
  return { text: collapseDuplicates(lines).join("\n"), omitted: false };
}

function compressContainerLog(text) {
  const lines = text.split("\n");
  return { text: collapseNormalizedRepeatedLogs(lines), omitted: false };
}

function compressContainerTable(text) {
  const lines = text
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) =>
      l
        .replace(/\b([0-9a-f]{12})[0-9a-f]{20,}\b/gi, "$1")
        .replace(/\s{3,}/g, "  ")
        .trimEnd()
    );
  return { text: collapseDuplicates(lines).join("\n"), omitted: false };
}

function summarizeJsonValue(val, depth = 0) {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) {
    if (val.length === 0) return [];
    if (depth >= 2) return `[Array(${val.length})]`;
    const sample = val.slice(0, 2).map((item) => summarizeJsonValue(item, depth + 1));
    if (val.length > 2) sample.push(`... (+${val.length - 2} more items)`);
    return sample;
  }
  const keys = Object.keys(val);
  if (depth >= 2) return `{Object(${keys.length} keys: ${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", ..." : ""})}`;
  const out = {};
  for (const k of keys.slice(0, 14)) {
    const v = val[k];
    if (typeof v === "string" && v.length > 160) out[k] = v.slice(0, 140) + `... (${v.length} chars)`;
    else out[k] = summarizeJsonValue(v, depth + 1);
  }
  if (keys.length > 14) out._omittedKeys = `${keys.length - 14} more keys`;
  return out;
}

function compressJsonPayload(text) {
  const trimmed = text.trim();
  if (trimmed.length > 1800 && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
    try {
      const parsed = JSON.parse(trimmed);
      const summary = summarizeJsonValue(parsed, 0);
      const pretty = JSON.stringify(summary, null, 2);
      const rootMeta = Array.isArray(parsed)
        ? `JSON Array (${parsed.length} items)`
        : `JSON Object (${Object.keys(parsed).length} keys)`;
      return {
        text: `[${rootMeta} summarized from ${(trimmed.length / 1024).toFixed(1)} KB raw payload]\n${pretty}`,
        omitted: true,
      };
    } catch {
      // Fall through if not valid JSON
    }
  }
  return { text: collapseDuplicates(trimmed.split("\n")).join("\n"), omitted: false };
}

// Diagnostic-aware budget enforcer: always prioritizes failure/error lines first,
// then warning lines, then head/tail context lines. If there are too many failure/error
// or warning lines to fit within maxLines/maxChars, explicitly reports how many were left out.
function applyBudget(text, maxChars, maxLines, options = {}) {
  const { isDiff = false } = options;
  const lines = text.split("\n");
  if (lines.length <= maxLines && text.length <= maxChars) {
    return { text, truncated: false };
  }

  // Classify every line; for git-diff, treat only non-hunk git messages (before first `diff --git`
  // or `fatal:`/`error:`/`warning:` outside diff +/- code lines) as diagnostics.
  const severities = new Array(lines.length).fill(null);
  let inDiffHunk = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (isDiff) {
      if (/^diff --git /.test(l) || /^@@ /.test(l)) {
        inDiffHunk = true;
        continue;
      }
      if (inDiffHunk && (/^[+\- ]/.test(l) || /^(?:index |--- |\+\+\+ )/.test(l))) {
        continue;
      }
    }
    severities[i] = classifyDiagnosticSeverity(l);
  }

  const bannerIdx = lines.length > 0 && INTERNAL_BANNER_RX.test(lines[0].trim()) ? 0 : -1;
  const errorIndices = [];
  const warnIndices = [];
  const otherIndices = [];

  for (let i = 0; i < lines.length; i++) {
    if (i === bannerIdx) continue;
    if (severities[i] === "error") errorIndices.push(i);
    else if (severities[i] === "warning") warnIndices.push(i);
    else otherIndices.push(i);
  }

  const reserveChars = 150; // room for omission summary line(s)
  const charBudget = Math.max(400, maxChars - reserveChars);
  const lineBudget = Math.max(5, maxLines - 2);
  const selected = new Set();
  let usedChars = 0;

  const tryAdd = (idx) => {
    if (selected.has(idx)) return true;
    if (selected.size >= lineBudget) return false;
    const cost = lines[idx].length + 1;
    if (usedChars + cost > charBudget) {
      // If nothing added yet and single line exceeds charBudget, still allow first line clamped later
      if (selected.size === 0) {
        selected.add(idx);
        usedChars += Math.min(cost, charBudget);
        return true;
      }
      return false;
    }
    selected.add(idx);
    usedChars += cost;
    return true;
  };

  if (bannerIdx >= 0) tryAdd(bannerIdx);

  // Helper to select indices prioritizing head + tail symmetrically when overflowing
  const selectBalanced = (indices) => {
    let lo = 0;
    let hi = indices.length - 1;
    let takeHead = true;
    let added = 0;
    while (lo <= hi) {
      const idx = takeHead ? indices[lo++] : indices[hi--];
      if (tryAdd(idx)) {
        added++;
      } else {
        // Still try shorter remaining entries only briefly; once budget is full, stop
        if (selected.size >= lineBudget || usedChars >= charBudget - 20) break;
      }
      takeHead = !takeHead;
    }
    return indices.length - added;
  };

  // Priority 1: failure & error lines from ANYWHERE in the log
  const omittedErrors = selectBalanced(errorIndices);
  // Priority 2: warning lines from ANYWHERE in the log
  const omittedWarnings = selectBalanced(warnIndices);
  // Priority 3: surrounding head + tail context lines (with remaining budget)
  const omittedOther = selectBalanced(otherIndices);

  const ordered = Array.from(selected).sort((a, b) => a - b);
  const outLines = [];
  let prevIdx = -1;
  for (const idx of ordered) {
    if (prevIdx >= 0 && idx > prevIdx + 1) {
      const gap = idx - prevIdx - 1;
      // Only show intermediate gap marker when no diagnostics were dropped (otherwise put clear unified summary at end)
      if (omittedErrors === 0 && omittedWarnings === 0) {
        outLines.push(`... [${gap} lines omitted by claude-turbo] ...`);
      }
    }
    const lineText =
      lines[idx].length > charBudget && ordered.length === 1
        ? lines[idx].slice(0, charBudget) + "…"
        : lines[idx];
    outLines.push(lineText);
    prevIdx = idx;
  }

  const summaryParts = [];
  if (omittedErrors > 0) summaryParts.push(`${omittedErrors} failure/error line(s)`);
  if (omittedWarnings > 0) summaryParts.push(`${omittedWarnings} warning line(s)`);
  if (omittedOther > 0 && (omittedErrors > 0 || omittedWarnings > 0)) {
    summaryParts.push(`${omittedOther} info line(s)`);
  }

  if (summaryParts.length > 0) {
    outLines.push(`... [${summaryParts.join(", ")} omitted by claude-turbo due to size budget] ...`);
  } else if (omittedOther > 0 && !outLines.some((l) => l.includes("omitted by claude-turbo"))) {
    outLines.push(`... [${omittedOther} lines omitted by claude-turbo to save tokens] ...`);
  }

  let out = outLines.join("\n");
  // Hard safety clamp if very long lines + gap markers still edged slightly above maxChars
  if (out.length > maxChars) {
    const suffix =
      summaryParts.length > 0
        ? `\n... [${summaryParts.join(", ")} omitted by claude-turbo due to size budget] ...`
        : `\n... [truncated to ${maxChars} chars by claude-turbo] ...`;
    out = out.slice(0, Math.max(200, maxChars - suffix.length)) + suffix;
  }

  return { text: out, truncated: true };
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

  let res;
  if (kind === "test") {
    res = compressTestOutput(cleaned, exitCode);
  } else if (kind === "git-diff") {
    res = compressGitDiff(cleaned);
  } else if (kind === "git-status") {
    res = compressGitStatus(cleaned);
  } else if (kind === "git-log") {
    res = compressGitLog(cleaned);
  } else if (kind === "lint") {
    res = compressLintOutput(cleaned);
  } else if (kind === "install") {
    res = compressInstallOutput(cleaned, exitCode);
  } else if (kind === "build") {
    res = compressBuildOutput(cleaned, exitCode);
  } else if (kind === "list") {
    res = compressListOutput(cleaned);
  } else if (kind === "gh-cli") {
    res = compressGhOutput(cleaned);
  } else if (kind === "container-log") {
    res = compressContainerLog(cleaned);
  } else if (kind === "container-list") {
    res = compressContainerTable(cleaned);
  } else if (kind === "json-fetch") {
    res = compressJsonPayload(cleaned);
  } else {
    res = { text: collapseDuplicates(cleaned.split("\n")).join("\n"), omitted: false };
  }

  const budgeted = applyBudget(res.text.trim(), maxChars, maxLines, { isDiff: kind === "git-diff" });
  const rawChars = raw.length;
  const compressedChars = budgeted.text.length;
  const savedChars = Math.max(0, rawChars - compressedChars);

  return {
    text: budgeted.text,
    truncated: budgeted.truncated,
    omitted: Boolean(res.omitted || budgeted.truncated),
    rawChars,
    compressedChars,
    savedTokensEst: Math.round(savedChars / 4),
  };
}
