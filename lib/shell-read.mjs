// Read-only shell read/search classifier & non-silent context reducer.
// Handles chained/piped read-only shell commands (`cd`, `;`, `&&`, `|`, `VAR=...`, `echo`,
// `sed -n`, `cat`, `head`, `tail`, `grep`, `rg`, `Get-Content`, `Select-String`, etc.)
// that `classifyCommand()` intentionally skips.
//
// Design guarantees:
// - If ANY part of the command might mutate files, run scripts, or is unrecognized -> UNTOUCHED.
// - Never silently truncates: oversized reads/searches clearly state INCOMPLETE + what's missing + how to get it.
// - Escape hatch: rerunning the exact same command immediately returns the FULL output untouched (no retry loop).
// - Stores only SHA-256 hashes + redacted short command labels (zero raw output text or secrets on disk).

import { estimateTokens } from "./config.mjs";
import { sha256Hex } from "./context-store.mjs";
import { redactSecrets, tokenizeShellCommand } from "./secret-guard.mjs";

const NEUTRAL_CMDS = new Set(["cd", "pushd", "popd", "pwd", "echo", "printf", "write-output", "write-host", "true", ":"]);
const READ_CMDS = new Set(["cat", "head", "tail", "sed", "nl", "cut", "less", "more", "bat", "type", "get-content", "gc"]);
const SEARCH_CMDS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "select-string", "sls", "findstr"]);
const PIPE_FILTER_CMDS = new Set([
  "tr", "sort", "uniq", "wc", "awk", "gawk", "mawk", "column", "fold", "rev",
  "select-object", "select", "sort-object", "measure-object", "measure", "format-table", "ft",
]);
const LIST_HELPER_CMDS = new Set(["ls", "dir", "get-childitem", "gci"]);

// Quote-aware split into shell segments preserving operator context (`|` vs `;`/`&&`)
function splitSegmentsWithOps(command) {
  const s = String(command || "");
  const out = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let prevOp = null;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];

    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && (next === '"' || next === "\\")) {
        cur += ch + next;
        i++;
        continue;
      }
      cur += ch;
      if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '"') { inDouble = true; cur += ch; continue; }

    if (ch === "&" && next === "&") {
      out.push({ text: cur.trim(), prevOp, nextOp: "&&" });
      cur = "";
      prevOp = "&&";
      i++;
      continue;
    }
    if (ch === "|" && next === "|") {
      out.push({ text: cur.trim(), prevOp, nextOp: "||" });
      cur = "";
      prevOp = "||";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      const op = ch === "|" ? "|" : ";";
      out.push({ text: cur.trim(), prevOp, nextOp: op });
      cur = "";
      prevOp = op;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) {
    out.push({ text: cur.trim(), prevOp, nextOp: null });
  }
  return out.filter((seg) => seg.text.length > 0);
}

// Check for unsafe shell syntax OUTSIDE single/double quotes:
// output redirections (other than benign `2>&1` and `2>/dev/null`), command substitutions,
// heredocs, process substitutions, or backgrounding `&`.
function hasUnsafeShellConstruct(command) {
  const s = String(command || "");
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];

    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && next) { i++; continue; }
      if (ch === '"') { inDouble = false; continue; }
      // Inside double quotes, $(...) and backticks still execute!
      if ((ch === "$" && next === "(") || ch === "`") return true;
      continue;
    }

    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "`") return true;
    if (ch === "$" && next === "(") return true;
    if ((ch === "<" || ch === ">") && next === "(") return true; // process substitution
    if (ch === "<" && next === "<") return true; // heredoc / here-string

    // Output redirection `>`: allow ONLY `2>&1` or `2>/dev/null` or `2> /dev/null`
    if (ch === ">") {
      const before = s.slice(Math.max(0, i - 1), i);
      const after = s.slice(i);
      if (before === "2" && /^>&1(?:\s|$|[;|&])/.test(after)) {
        i += 2;
        continue;
      }
      if (before === "2" && /^>\s*\/dev\/null(?:\s|$|[;|&])/.test(after)) {
        const m = after.match(/^>\s*\/dev\/null/);
        i += (m ? m[0].length : 1) - 1;
        continue;
      }
      return true;
    }

    // Standalone background `&` (allow `&&` and `2>&1` already skipped above)
    if (ch === "&" && next !== "&" && s[i - 1] !== "&" && s[i - 1] !== ">") {
      return true;
    }
  }
  // Unclosed quotes -> unsure, leave untouched
  if (inSingle || inDouble) return true;
  return false;
}

function isSafeSedTokens(tokens, cmdIdx) {
  for (let i = cmdIdx + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    // Reject in-place editing (`-i`, `-i.bak`, `--in-place`, `-ni`)
    if (/^--in-place(?:=|$)/i.test(t)) return false;
    if (/^-[a-zA-Z]*i/.test(t) && !t.startsWith("--")) return false;
    // Reject sed write/exec commands (`w file`, `e` command) inside script tokens
    if (!t.startsWith("-") && /(?:^|[;\s])w\s+\S/.test(t)) return false;
  }
  return true;
}

function isSafeAwkTokens(tokens, cmdIdx) {
  for (let i = cmdIdx + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    if (/>|\bsystem\s*\(|\|\s*getline/i.test(t)) return false;
  }
  return true;
}

function isGitShowBlob(tokens, cmdIdx) {
  if ((tokens[cmdIdx] || "").toLowerCase().replace(/\.exe$/, "") !== "git") return false;
  const sub = (tokens[cmdIdx + 1] || "").toLowerCase();
  if (sub !== "show") return false;
  // Must have `<rev>:<path>` and NO write/exec flags
  let hasBlob = false;
  for (let i = cmdIdx + 2; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^--(?:output|ext-diff|exec-path)/i.test(t) || t === "-c") return false;
    if (!t.startsWith("-") && t.includes(":")) hasBlob = true;
  }
  return hasBlob;
}

function isPureVarAssignment(tok) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok);
}

// Strip benign trailing `2>&1` or `2>/dev/null` tokens before inspecting segment args
function stripBenignStderrRedir(segText) {
  return segText
    .replace(/\s+2>&1\b/g, "")
    .replace(/\s+2>\s*\/dev\/null\b/g, "")
    .trim();
}

export function classifyReadOnlyShellCommand(command) {
  const raw = String(command || "").trim();
  if (!raw || raw.length > 8000) return { readOnly: false, mode: null };
  if (hasUnsafeShellConstruct(raw)) return { readOnly: false, mode: null };

  const segments = splitSegmentsWithOps(raw);
  if (segments.length === 0) return { readOnly: false, mode: null };

  let readCount = 0;
  let searchCount = 0;

  for (const seg of segments) {
    // Allow benign `|| true` / `|| :` (common after grep); reject all other `||` chains
    if (seg.prevOp === "||") {
      const cleanFallback = stripBenignStderrRedir(seg.text);
      if (cleanFallback === "true" || cleanFallback === ":") continue;
      return { readOnly: false, mode: null };
    }

    const cleanSeg = stripBenignStderrRedir(seg.text);
    if (!cleanSeg) continue;

    // Reject shell control keywords (`for`, `while`, `if`, `case`, `function`)
    if (/^(?:for|while|until|if|then|else|elif|fi|case|esac|do|done|function)\b/i.test(cleanSeg)) {
      return { readOnly: false, mode: null };
    }

    const tokens = tokenizeShellCommand(cleanSeg);
    if (tokens.length === 0) continue;

    // Allow pure variable-assignment-only segment (`SP="/path/to/src"`)
    if (tokens.every(isPureVarAssignment)) continue;

    let cmdIdx = 0;
    while (cmdIdx < tokens.length && isPureVarAssignment(tokens[cmdIdx])) cmdIdx++;
    if (cmdIdx >= tokens.length) continue;

    const cmd = tokens[cmdIdx].toLowerCase().replace(/\.exe$/, "");

    if (NEUTRAL_CMDS.has(cmd)) continue;

    if (READ_CMDS.has(cmd)) {
      if (cmd === "sed" && !isSafeSedTokens(tokens, cmdIdx)) return { readOnly: false, mode: null };
      // `head`/`tail`/`cut` downstream of a search pipe (`grep ... | head -30 | cut -c1-200`) keep search mode!
      if ((cmd === "head" || cmd === "tail" || cmd === "cut") && seg.prevOp === "|") continue;
      readCount++;
      continue;
    }

    if (SEARCH_CMDS.has(cmd)) {
      // `grep` downstream of a read pipe (`cat file | grep foo`) acts as search filter!
      searchCount++;
      continue;
    }

    if (isGitShowBlob(tokens, cmdIdx)) {
      readCount++;
      continue;
    }

    if (PIPE_FILTER_CMDS.has(cmd)) {
      if ((cmd === "awk" || cmd === "gawk" || cmd === "mawk") && !isSafeAwkTokens(tokens, cmdIdx)) {
        return { readOnly: false, mode: null };
      }
      // Pipe filters are allowed downstream in a pipe (`| cut`, `| wc -l`, `| sort`) or standalone `wc -l`
      if (seg.prevOp === "|" || cmd === "wc") continue;
      return { readOnly: false, mode: null };
    }

    if (LIST_HELPER_CMDS.has(cmd) && segments.length > 1) {
      // Benign `ls` mixed into a multi-step read batch (standalone `ls` is handled by cmd-compress)
      continue;
    }

    // Any unrecognized command (`node`, `python`, `rm`, `diff`, `bash`, etc.) -> leave untouched!
    return { readOnly: false, mode: null };
  }

  if (readCount === 0 && searchCount === 0) {
    return { readOnly: false, mode: null };
  }

  const mode = readCount === 0 ? "search" : "read";
  return { readOnly: true, mode, readCount, searchCount };
}

export function normalizeCommandKey(command) {
  return String(command || "").trim().replace(/\s+/g, " ");
}

function sanitizeCmdLabel(command) {
  const red = redactSecrets(normalizeCommandKey(command));
  return red.length > 110 ? red.slice(0, 107) + "..." : red;
}

function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(?<!\r)\n/g) || []).length;
  return crlf > lf ? "\r\n" : "\n";
}

// Group search output lines (`file:line:text` or `file:text`) by file, capping matches per file
function groupOversizedSearchOutput(rawText, { maxChars, maxMatchesPerFile = 8, maxFiles = 30 }) {
  const eol = detectEol(rawText);
  const lines = rawText.split(/\r?\n/);
  // Trim trailing single empty line from trailing newline
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const fileLineRx = /^((?:[A-Za-z]:)?[^:\r\n]+):(\d+[:\-].*|.+$)/;
  const groups = new Map();
  let matchedLines = 0;
  let nonEmpty = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    nonEmpty++;
    const m = line.match(fileLineRx);
    // Avoid misparsing plain single-file `grep -n` lines (`123:some code`) as filenames!
    if (m && !/^\d+$/.test(m[1])) {
      matchedLines++;
      const file = m[1];
      if (!groups.has(file)) groups.set(file, []);
      groups.get(file).push(m[2]);
    }
  }

  // Only apply file-grouped search formatting when >= 50% of lines carry real file prefixes
  if (nonEmpty === 0 || matchedLines < nonEmpty * 0.5 || groups.size === 0) {
    return null;
  }

  const outLines = [];
  let charBudget = Math.max(2000, maxChars - 360);
  let usedChars = 0;
  let shownMatches = 0;
  let shownFiles = 0;
  let totalMatches = 0;
  for (const arr of groups.values()) totalMatches += arr.length;

  for (const [file, matches] of groups.entries()) {
    if (shownFiles >= maxFiles || usedChars >= charBudget) break;
    const header = `${file} (${matches.length} match${matches.length === 1 ? "" : "es"}):`;
    if (usedChars + header.length + 2 > charBudget) break;
    outLines.push(header);
    usedChars += header.length + eol.length;
    shownFiles++;

    let shownInFile = 0;
    for (const m of matches.slice(0, maxMatchesPerFile)) {
      const entry = `  ${m}`;
      if (usedChars + entry.length + eol.length > charBudget) break;
      outLines.push(entry);
      usedChars += entry.length + eol.length;
      shownInFile++;
      shownMatches++;
    }
    const omittedInFile = matches.length - shownInFile;
    if (omittedInFile > 0) {
      const om = `  ... (+${omittedInFile} more match${omittedInFile === 1 ? "" : "es"} omitted in ${file})`;
      outLines.push(om);
      usedChars += om.length + eol.length;
    }
  }

  const omittedFiles = groups.size - shownFiles;
  const omittedMatches = totalMatches - shownMatches;
  if (omittedMatches <= 0) return null;

  const extraFilesNote = omittedFiles > 0 ? `, plus ${omittedFiles} more file(s)` : "";
  const footer =
    `[claude-turbo: INCOMPLETE search output — showed ${shownMatches}/${totalMatches} matches across ${shownFiles}/${groups.size} files ` +
    `(${omittedMatches} matches omitted${extraFilesNote}). Narrow your pattern/path, use code-lens find_and_read, or rerun this exact command once for full output.]`;
  outLines.push("", footer);

  return {
    text: outLines.join(eol),
    shownMatches,
    totalMatches,
    omittedMatches,
  };
}

function stripOuterQuotes(tok) {
  if (!tok || tok.length < 2) return tok;
  if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
    return tok.slice(1, -1);
  }
  return tok;
}

function hasGlobMeta(p) {
  return /[*?[\]{}]/.test(p);
}

function combineCdPath(cdDir, fileArg) {
  if (!cdDir) return fileArg;
  // Don't fabricate a joined path if fileArg is already absolute/tilde/var or cdDir has shell variable expansions
  if (
    !fileArg ||
    fileArg.startsWith("/") ||
    fileArg.startsWith("~") ||
    /^[A-Za-z]:[\\/]/.test(fileArg) ||
    fileArg.includes("$") ||
    cdDir.includes("$")
  ) {
    return fileArg;
  }
  const cleanDir = cdDir.replace(/\\+/g, "/").replace(/\/+$/, "");
  const cleanFile = fileArg.replace(/\\+/g, "/").replace(/^\.\//, "");
  if (!cleanDir || cleanDir === ".") return cleanFile;
  return `${cleanDir}/${cleanFile}`;
}

// Resolve a single-file read command with a simple, exact 1:1 line start (`cat`, `head`, or single `sed -n A,Bp`).
// Returns `{ filePath, startLine }` ONLY when output line `k` maps strictly to file line `startLine + k - 1`.
// Returns `null` for multi-file reads, multi-range commands, pipes (`sed | cut`, `grep | head`), `tail`, `grep`, `echo; cat`, etc.
export function resolveSingleFileSource(command) {
  const raw = String(command || "").trim();
  if (!raw || hasUnsafeShellConstruct(raw)) return null;

  const segments = splitSegmentsWithOps(raw);
  if (segments.length === 0) return null;

  let cdDir = "";
  let readSeg = null;

  for (const seg of segments) {
    // Any pipe or `||` fallback changes/filters output lines -> cannot map 1:1 to a single file line
    if (seg.prevOp === "|" || seg.nextOp === "|" || seg.prevOp === "||" || seg.nextOp === "||") {
      return null;
    }

    const cleanSeg = stripBenignStderrRedir(seg.text);
    if (!cleanSeg) continue;

    const tokens = tokenizeShellCommand(cleanSeg);
    if (tokens.length === 0) return null;

    // Pure var assignment or prefixed env vars could affect path expansion -> bail out to safe "output lines"
    if (tokens.every(isPureVarAssignment) || isPureVarAssignment(tokens[0])) return null;

    const cmd = tokens[0].toLowerCase().replace(/\.exe$/, "");

    if (cmd === "cd") {
      // Allow simple `cd <dir>` (single path arg, no flags like `cd -`)
      const cdArgs = tokens.slice(1).filter((t) => !t.startsWith("-"));
      if (cdArgs.length !== 1 || cdArgs[0] === "-") return null;
      const nextDir = stripOuterQuotes(cdArgs[0]);
      cdDir = cdDir ? combineCdPath(cdDir, nextDir) : nextDir;
      continue;
    }

    // Any other preceding/trailing command (echo, ls, wc, second sed/cat, grep) invalidates 1:1 line mapping
    if (readSeg !== null) return null;
    readSeg = { cmd, tokens };
  }

  if (!readSeg) return null;
  const { cmd, tokens } = readSeg;

  // 1. cat / Get-Content / gc (single file, no line-squeezing or tail flags)
  if (cmd === "cat" || cmd === "get-content" || cmd === "gc") {
    const files = [];
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (!t) continue;
      if (t === "--") {
        for (let j = i + 1; j < tokens.length; j++) files.push(stripOuterQuotes(tokens[j]));
        break;
      }
      if (t.startsWith("-")) {
        const lower = t.toLowerCase();
        // Reject flags that alter line numbering or start from end
        if (
          cmd === "cat" &&
          (lower === "--squeeze-blank" || (/^-[a-zA-Z]+$/.test(t) && lower.includes("s")))
        ) {
          return null;
        }
        if (cmd !== "cat") {
          if (/^-(?:tail|last|raw|delimiter|readcount|encoding)$/i.test(lower)) return null;
          if (/^-(?:totalcount|head|first|path|literalpath)$/i.test(lower)) {
            if (/^-(?:path|literalpath)$/i.test(lower) && i + 1 < tokens.length) {
              files.push(stripOuterQuotes(tokens[++i]));
            } else {
              i++; // skip value for -TotalCount / -Head
            }
            continue;
          }
          return null;
        }
        continue;
      }
      files.push(stripOuterQuotes(t));
    }
    if (files.length !== 1) return null;
    const fp = files[0];
    if (!fp || fp === "-" || hasGlobMeta(fp)) return null;
    return { filePath: combineCdPath(cdDir, fp), startLine: 1 };
  }

  // 2. head (single file, line mode only — reject byte mode `-c`/`--bytes`)
  if (cmd === "head") {
    const files = [];
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (!t) continue;
      if (t === "--") {
        for (let j = i + 1; j < tokens.length; j++) files.push(stripOuterQuotes(tokens[j]));
        break;
      }
      if (t.startsWith("-")) {
        if (/^(?:-c|--bytes(?:=|$))/.test(t) || /^-c\d+/.test(t)) return null;
        if (t === "-n" || t === "--lines") {
          i++; // consume line count
          continue;
        }
        if (/^(?:-n\d+|--lines=\d+|-\d+)$/.test(t)) continue;
        return null;
      }
      files.push(stripOuterQuotes(t));
    }
    if (files.length !== 1) return null;
    const fp = files[0];
    if (!fp || fp === "-" || hasGlobMeta(fp)) return null;
    return { filePath: combineCdPath(cdDir, fp), startLine: 1 };
  }

  // 3. Single `sed -n A,Bp <file>` (or `sed -n 'A,$p' <file>` / `sed -n Ap <file>`)
  if (cmd === "sed") {
    let hasQuiet = false;
    const exprs = [];
    const files = [];

    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (!t) continue;
      if (t === "--") {
        for (let j = i + 1; j < tokens.length; j++) files.push(stripOuterQuotes(tokens[j]));
        break;
      }
      if (t === "-n" || t === "--quiet" || t === "--silent") {
        hasQuiet = true;
        continue;
      }
      if (t === "-e" || t === "--expression") {
        if (i + 1 >= tokens.length) return null;
        exprs.push(stripOuterQuotes(tokens[++i]));
        continue;
      }
      if (t.startsWith("--expression=")) {
        exprs.push(stripOuterQuotes(t.slice("--expression=".length)));
        continue;
      }
      if (t === "-E" || t === "-r" || t === "--regexp-extended") continue;
      if (t.startsWith("-")) return null; // reject -f, -i, combined unknown flags

      if (exprs.length === 0) {
        exprs.push(stripOuterQuotes(t));
      } else {
        files.push(stripOuterQuotes(t));
      }
    }

    if (!hasQuiet || exprs.length !== 1 || files.length !== 1) return null;
    const fp = files[0];
    if (!fp || fp === "-" || hasGlobMeta(fp)) return null;

    const expr = exprs[0].trim();
    const m = expr.match(/^(\d+)\s*(?:,\s*(?:\d+|\$))?\s*p$/);
    if (!m) return null;
    const startLine = Number.parseInt(m[1], 10);
    if (!Number.isFinite(startLine) || startLine < 1) return null;

    return { filePath: combineCdPath(cdDir, fp), startLine };
  }

  return null;
}

// Keep whole lines from the start up to maxChars, with an accurate INCOMPLETE notice.
// Only cites a real file path + `read_batch(path=..., start_line=...)` when the command
// is a simple single-file read (`cat`, `head`, or single `sed -n A,Bp`); otherwise refers
// strictly to "output lines" and advises a narrower command or rerun.
function capOversizedReadOutput(rawText, { maxChars, command = "" }) {
  const eol = detectEol(rawText);
  const lines = rawText.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const totalLines = lines.length;

  const reserveForFooter = 340;
  const limit = Math.max(1500, maxChars - reserveForFooter);
  const kept = [];
  let chars = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const addLen = line.length + (kept.length > 0 ? eol.length : 0);
    // Always keep at least line 1 (unless single line itself is gigantic > maxChars, in which case slice cleanly)
    if (kept.length === 0 && line.length > limit) {
      kept.push(line.slice(0, limit));
      chars = limit;
      break;
    }
    if (chars + addLen > limit) break;
    kept.push(line);
    chars += addLen;
  }

  const keptLines = kept.length;
  const omittedLines = Math.max(0, totalLines - keptLines);
  const omittedChars = Math.max(0, rawText.length - chars);
  if (omittedChars <= 0) return null;

  const src = resolveSingleFileSource(command);
  let footer;

  if (src) {
    const startLine = src.startLine;
    const endShown = startLine + keptLines - 1;
    const nextFileLine = startLine + keptLines;
    const endTotal = startLine + totalLines - 1;

    if (omittedLines > 0) {
      footer =
        `[claude-turbo: INCOMPLETE read output — showed ${src.filePath} L${startLine}-L${endShown} ` +
        `(${keptLines}/${totalLines} lines, ${chars.toLocaleString()}/${rawText.length.toLocaleString()} chars); ` +
        `${src.filePath} lines L${nextFileLine}-L${endTotal} (${omittedLines} lines, ~${omittedChars.toLocaleString()} chars) are missing. ` +
        `To get the missing part: use code-lens read_batch (path="${src.filePath}", start_line=${nextFileLine}), request a narrower range, or rerun this exact command once for full output.]`;
    } else {
      footer =
        `[claude-turbo: INCOMPLETE read output — showed partial ${src.filePath} L${startLine} ` +
        `(${chars.toLocaleString()}/${rawText.length.toLocaleString()} chars); remainder of line ${startLine} (~${omittedChars.toLocaleString()} chars) is missing. ` +
        `To get the missing part: run a narrower command or rerun this exact command once for full output.]`;
    }
  } else if (omittedLines > 0) {
    footer =
      `[claude-turbo: INCOMPLETE read output — showed output lines 1-${keptLines} of ${totalLines} ` +
      `(${chars.toLocaleString()}/${rawText.length.toLocaleString()} chars); ` +
      `output lines ${keptLines + 1}-${totalLines} (${omittedLines} output lines, ~${omittedChars.toLocaleString()} chars) are missing. ` +
      `To get the missing part: run a narrower command or rerun this exact command once for full output.]`;
  } else {
    footer =
      `[claude-turbo: INCOMPLETE read output — showed partial output line 1 ` +
      `(${chars.toLocaleString()}/${rawText.length.toLocaleString()} chars); remainder of output line 1 (~${omittedChars.toLocaleString()} chars) is missing. ` +
      `To get the missing part: run a narrower command or rerun this exact command once for full output.]`;
  }

  return {
    text: kept.join(eol) + eol + eol + footer,
    keptLines,
    totalLines,
    omittedLines,
  };
}

export function processShellReadOutput({ command, rawText, contextState, config = {} }) {
  const cfg = config.shellReadGuard || {};
  if (cfg.enabled === false) return { action: "disabled", modified: false, savedTokens: 0 };

  const text = String(rawText || "");
  if (!text) return { action: "empty", modified: false, savedTokens: 0 };
  // Never double-process output that already carries a claude-turbo notice
  if (text.includes("[claude-turbo: INCOMPLETE") || text.includes("[claude-turbo: exact repeat")) {
    return { action: "already_handled", modified: false, savedTokens: 0 };
  }

  const cls = classifyReadOnlyShellCommand(command);
  if (!cls.readOnly) {
    return { action: "not_read_search", modified: false, savedTokens: 0 };
  }

  const normCmd = normalizeCommandKey(command);
  const cmdHash = sha256Hex(normCmd);
  const normOut = text.replace(/\r\n/g, "\n");
  const outHash = sha256Hex(normOut);
  const now = Date.now();

  contextState.shellOutputs = contextState.shellOutputs || {};
  contextState.pendingRerun = contextState.pendingRerun || {};

  // d. Escape hatch: if Claude reruns the exact same command right after a/b/c, return FULL output untouched!
  const pending = contextState.pendingRerun[cmdHash];
  if (pending) {
    const refundTokens = Math.max(0, Number(pending.savedTokens || 0));
    const refundKind = pending.kind || "shell_read_capped";
    delete contextState.pendingRerun[cmdHash];
    // Record full output hash so subsequent unrelated repeats know it's in context
    contextState.shellOutputs[outHash] = {
      cmdHash,
      cmdLabel: sanitizeCmdLabel(command),
      chars: text.length,
      ts: now,
    };
    return {
      action: "escape_hatch",
      modified: false,
      savedTokens: 0,
      refundTokens,
      refundKind,
    };
  }

  const minRepeatChars = cfg.minRepeatChars ?? 400;
  const maxReadChars = cfg.maxChars ?? 16000;
  const maxSearchChars = cfg.searchMaxChars ?? 12000;
  const minTrimSavingsCfg = cfg.minTrimSavingsChars ?? 2500;
  const maxMatchesPerFile = cfg.maxMatchesPerFile ?? 8;
  const maxSearchFiles = cfg.maxSearchFiles ?? 30;

  // a. Exact repeat: identical output already shown in this context since last compaction
  const prev = contextState.shellOutputs[outHash];
  if (text.length >= minRepeatChars && prev) {
    const lineCount = normOut.split("\n").filter((_, i, a) => !(i === a.length - 1 && a[i] === "")).length;
    const note =
      `[claude-turbo: exact repeat — identical ${lineCount}-line (${text.length.toLocaleString()} char) output is already in this context from earlier command: \`${prev.cmdLabel}\`. ` +
      `Rerun this exact command once if you need it printed again in full.]`;
    if (note.length < text.length) {
      const savedTokens = Math.max(0, estimateTokens(text.length - note.length));
      contextState.pendingRerun[cmdHash] = { action: "repeat", kind: "shell_repeat_dedup", savedTokens, ts: now };
      prev.ts = now;
      return {
        action: "repeat",
        kind: "shell_repeat_dedup",
        modified: true,
        text: note,
        rawChars: text.length,
        compressedChars: note.length,
        savedTokens,
      };
    }
  }

  // b. Oversized search output: group by file, cap matches per file, state omitted count
  if (cls.mode === "search" && text.length > maxSearchChars) {
    const minSearchSavings = Math.min(minTrimSavingsCfg, Math.floor(maxSearchChars * 0.2));
    const grouped = groupOversizedSearchOutput(text, {
      maxChars: maxSearchChars,
      maxMatchesPerFile,
      maxFiles: maxSearchFiles,
    });
    if (grouped && text.length - grouped.text.length >= minSearchSavings) {
      const savedTokens = Math.max(0, estimateTokens(text.length - grouped.text.length));
      contextState.pendingRerun[cmdHash] = { action: "search_grouped", kind: "shell_search_grouped", savedTokens, ts: now };
      return {
        action: "search_grouped",
        kind: "shell_search_grouped",
        modified: true,
        text: grouped.text,
        rawChars: text.length,
        compressedChars: grouped.text.length,
        savedTokens,
      };
    }
  }

  // c. Oversized read (or non-file-prefixed oversized search): keep whole lines from start + clear INCOMPLETE notice
  const capThreshold = cls.mode === "search" ? maxSearchChars : maxReadChars;
  if (text.length > capThreshold) {
    const minReadSavings = Math.min(minTrimSavingsCfg, Math.floor(capThreshold * 0.2));
    const capped = capOversizedReadOutput(text, { maxChars: capThreshold, command });
    if (capped && text.length - capped.text.length >= minReadSavings) {
      const savedTokens = Math.max(0, estimateTokens(text.length - capped.text.length));
      const metricKind = cls.mode === "search" ? "shell_search_capped" : "shell_read_capped";
      contextState.pendingRerun[cmdHash] = { action: "read_capped", kind: metricKind, savedTokens, ts: now };
      return {
        action: "read_capped",
        kind: metricKind,
        modified: true,
        text: capped.text,
        rawChars: text.length,
        compressedChars: capped.text.length,
        savedTokens,
      };
    }
  }

  // Full output passed through cleanly — remember its hash in this context for exact-repeat detection
  if (text.length >= minRepeatChars) {
    contextState.shellOutputs[outHash] = {
      cmdHash,
      cmdLabel: sanitizeCmdLabel(command),
      chars: text.length,
      ts: now,
    };
  }

  return { action: "pass", modified: false, savedTokens: 0 };
}
