// Searchable Saved-Log Archive & Error-Deduplicating Query Engine
// Inspired by context-mode & claude-context-optimizer — pure Node.js (zero SQLite/native deps).
// Strictly sandboxed to ~/.claude-turbo/logs/ so Claude can surgically query huge compressed
// command outputs (errors summary, regex/text search, or tail) without ever dumping raw logs
// into the context window.

import fs from "node:fs";
import path from "node:path";
import { getStateDir } from "./config.mjs";
import { redactSecrets } from "./secret-guard.mjs";

export function getSavedLogsDir() {
  const dir = path.join(getStateDir(), "logs");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function savePrivateCommandLog(content) {
  const logsDir = getSavedLogsDir();
  const logFile = path.join(logsDir, `cmd-${Date.now()}-${process.pid}.log`);
  // Always redact live API tokens, private keys, and KEY=/TOKEN=/SECRET=/PASSWORD= values before touching disk
  const safeContent = redactSecrets(String(content || ""));
  fs.writeFileSync(logFile, safeContent, { encoding: "utf8", mode: 0o600 });
  try {
    const entries = fs
      .readdirSync(logsDir)
      .filter((n) => n.startsWith("cmd-") && n.endsWith(".log"))
      .map((n) => {
        const full = path.join(logsDir, n);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(10)) {
      fs.unlinkSync(old.full);
    }
  } catch {
    // ignore prune errors
  }
  return logFile;
}

export function listSavedLogs() {
  const dir = getSavedLogsDir();
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.startsWith("cmd-") && n.endsWith(".log"))
      .map((name) => {
        const fullPath = path.join(dir, name);
        const st = fs.statSync(fullPath);
        return {
          name,
          fullPath,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          updatedAt: new Date(st.mtimeMs).toISOString(),
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

// Normalize timestamps, request IDs, and line-local numbers when grouping identical error lines
export function normalizeLogLineForGrouping(line) {
  return String(line || "")
    .trim()
    .replace(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s*/i, "")
    .replace(/^\[?\d{2}:\d{2}:\d{2}(?:\.\d+)?\]?\s*/i, "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]{6,}\b/gi, "<hex>")
    .replace(/\s+/g, " ");
}

export function summarizeLogErrors(rawText, maxUnique = 30) {
  const lines = String(rawText || "").split(/\r?\n/);
  const severityRx = /\b(FATAL|PANIC|CRITICAL|ERROR|ERR!|EXCEPTION|FAIL(?:ED|URE)?|TRACEBACK|TYPEERROR|REFERENCEERROR|SYNTAXERROR|ASSERTIONERROR|WARN(?:ING)?)\b/i;

  const grouped = new Map();
  let totalSignalLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || !severityRx.test(raw)) continue;
    totalSignalLines++;
    const key = normalizeLogLineForGrouping(raw);
    const existing = grouped.get(key);
    if (existing) {
      existing.count++;
      existing.lastLine = i + 1;
    } else {
      const isWarnOnly = /\bWARN(?:ING)?\b/i.test(raw) && !/\b(FATAL|PANIC|CRITICAL|ERROR|ERR!|FAIL|EXCEPTION)\b/i.test(raw);
      grouped.set(key, {
        sample: raw.trim().slice(0, 260),
        count: 1,
        firstLine: i + 1,
        lastLine: i + 1,
        rank: isWarnOnly ? 1 : 0,
      });
    }
  }

  const ranked = Array.from(grouped.values())
    .sort((a, b) => a.rank - b.rank || b.count - a.count || a.firstLine - b.firstLine)
    .slice(0, maxUnique);

  if (ranked.length === 0) {
    return {
      matchedCount: 0,
      text: `[No error/warning lines detected across ${lines.length} log lines. Use mode="tail" or query="..." to inspect.]`,
    };
  }

  const formatted = ranked.map((r) => {
    const mult = r.count > 1 ? ` (×${r.count}, L${r.firstLine}..L${r.lastLine})` : ` (L${r.firstLine})`;
    return `${r.sample}${mult}`;
  });

  return {
    matchedCount: totalSignalLines,
    uniqueCount: ranked.length,
    text: `[Deduplicated ${totalSignalLines} error/warn line(s) into ${ranked.length} unique entries from ${lines.length} raw lines]\n${formatted.join("\n")}`,
  };
}

function resolveSandboxedLogFile(requestedName) {
  const logsDir = getSavedLogsDir();
  const logs = listSavedLogs();
  if (logs.length === 0) return { error: "No saved command logs found yet in ~/.claude-turbo/logs/." };

  if (!requestedName || requestedName === "latest") {
    return { log: logs[0], logs };
  }

  const base = path.basename(String(requestedName).trim());
  // Block any traversal or non-cmd-log access
  if (!/^cmd-[A-Za-z0-9._-]+\.log$/.test(base)) {
    return { error: `Invalid log filename "${requestedName}". Only saved cmd-*.log files inside ~/.claude-turbo/logs/ can be queried.` };
  }
  const full = path.resolve(logsDir, base);
  if (path.dirname(full) !== path.resolve(logsDir) || !fs.existsSync(full)) {
    return { error: `Saved log "${base}" not found. Available: ${logs.slice(0, 5).map((l) => l.name).join(", ")}` };
  }
  return {
    log: logs.find((l) => l.name === base) || { name: base, fullPath: full, sizeBytes: fs.statSync(full).size },
    logs,
  };
}

export function querySavedLog(options = {}) {
  const mode = String(options.mode || (options.query ? "search" : "errors")).toLowerCase();
  const maxMatches = Math.min(80, Math.max(1, Number(options.maxMatches ?? 30)));
  const contextLines = Math.min(5, Math.max(0, Number(options.contextLines ?? 1)));

  if (mode === "list") {
    const logs = listSavedLogs();
    if (logs.length === 0) {
      return { ok: true, rawChars: 0, compressedChars: 40, text: "No saved command logs in ~/.claude-turbo/logs/ yet." };
    }
    const text =
      `Saved command logs (${logs.length}):\n` +
      logs.map((l, i) => `${i + 1}. ${l.name} (${(l.sizeBytes / 1024).toFixed(1)} KB, ${l.updatedAt})`).join("\n");
    return { ok: true, rawChars: text.length, compressedChars: text.length, text };
  }

  const resolved = resolveSandboxedLogFile(options.logFile);
  if (resolved.error) {
    return { ok: false, rawChars: 0, compressedChars: resolved.error.length, text: resolved.error };
  }

  const content = fs.readFileSync(resolved.log.fullPath, "utf8");
  const rawChars = content.length;
  const lines = content.split(/\r?\n/);

  if (mode === "errors") {
    const sum = summarizeLogErrors(content, maxMatches);
    const header = `# ${resolved.log.name} (${lines.length} lines, ${(rawChars / 1024).toFixed(1)} KB)\n`;
    const text = header + sum.text;
    return { ok: true, logName: resolved.log.name, rawChars, compressedChars: text.length, text };
  }

  if (mode === "tail") {
    const slice = lines.slice(-maxMatches);
    const startLine = Math.max(1, lines.length - slice.length + 1);
    const body = slice.map((l, idx) => `${startLine + idx}: ${l}`).join("\n");
    const text = `# ${resolved.log.name} (tail ${slice.length} of ${lines.length} lines)\n${body}`;
    return { ok: true, logName: resolved.log.name, rawChars, compressedChars: text.length, text };
  }

  // Search mode (substring or regex)
  const query = String(options.query || "").trim();
  if (!query) {
    const sum = summarizeLogErrors(content, maxMatches);
    const text = `# ${resolved.log.name} (${lines.length} lines)\n${sum.text}`;
    return { ok: true, logName: resolved.log.name, rawChars, compressedChars: text.length, text };
  }

  let matcher;
  if (options.regex) {
    try {
      const rx = new RegExp(query, "i");
      matcher = (line) => rx.test(line);
    } catch (err) {
      return { ok: false, rawChars, compressedChars: 60, text: `Invalid regex "${query}": ${err.message}` };
    }
  } else {
    const needle = query.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(needle);
  }

  const matchedLineIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (matcher(lines[i])) {
      matchedLineIndices.push(i);
      if (matchedLineIndices.length >= maxMatches) break;
    }
  }

  if (matchedLineIndices.length === 0) {
    const text = `# ${resolved.log.name} (${lines.length} lines)\nNo lines matched "${query}".`;
    return { ok: true, logName: resolved.log.name, rawChars, compressedChars: text.length, text };
  }

  // Merge overlapping context windows cleanly
  const ranges = [];
  for (const idx of matchedLineIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(lines.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const chunks = ranges.map((r) => {
    const out = [];
    for (let i = r.start; i <= r.end; i++) {
      const mark = matcher(lines[i]) ? ">" : " ";
      out.push(`${mark} ${i + 1}: ${lines[i].slice(0, 300)}`);
    }
    return out.join("\n");
  });

  const text =
    `# ${resolved.log.name} — ${matchedLineIndices.length} match(es) for "${query}" across ${lines.length} lines\n` +
    chunks.join("\n---\n");

  return {
    ok: true,
    logName: resolved.log.name,
    matchCount: matchedLineIndices.length,
    rawChars,
    compressedChars: text.length,
    text: text.slice(0, 12_000),
  };
}
