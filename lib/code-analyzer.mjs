import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.mjs";
import { flushOutlineCache, getCachedOutline, setCachedOutline } from "./file-cache.mjs";
import { formatProjectMemoryLine, readProjectMemory } from "./project-memory.mjs";
import { checkSensitiveFilePath } from "./secret-guard.mjs";
import {
  DEFAULT_IGNORE_DIRS,
  NOISY_FILE_NAMES,
  loadGitignoreMatcher,
  matchesFileGlob,
  normalizeRelPath,
} from "./ignore.mjs";

const EXT_LANG = {
  ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "js",
  ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "ts",
  ".py": "py", ".pyi": "py",
  ".go": "go",
  ".rs": "rs",
  ".java": "java",
  ".cs": "cs",
  ".c": "c", ".h": "c",
  ".cpp": "cpp", ".cc": "cpp", ".cxx": "cpp", ".hpp": "cpp", ".hh": "cpp",
  ".rb": "rb",
  ".php": "php",
  ".sh": "sh", ".bash": "sh", ".zsh": "sh",
  ".ps1": "ps1", ".psm1": "ps1",
  ".md": "md", ".mdx": "md",
  ".json": "json",
  ".yaml": "yaml", ".yml": "yaml",
  ".toml": "toml",
  ".css": "css", ".scss": "css", ".less": "css",
  ".sql": "sql",
  ".html": "html", ".htm": "html",
};

export function detectLanguage(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return EXT_LANG[ext] || "text";
}

function findBraceBlockEnd(lines, startIdx) {
  let depth = 0;
  let parenDepth = 0;
  let seenOpen = false;
  let inBlockComment = false;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;
    let inRegex = false;
    let inRegexClass = false;
    let prevNonWs = "";

    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          j++;
        }
        continue;
      }

      if (inRegex) {
        if (ch === "\\") { j++; continue; }
        if (ch === "[") { inRegexClass = true; continue; }
        if (ch === "]") { inRegexClass = false; continue; }
        if (ch === "/" && !inRegexClass) { inRegex = false; prevNonWs = "/"; }
        continue;
      }

      if (inSingle) {
        if (ch === "\\") { j++; continue; }
        if (ch === "'") { inSingle = false; prevNonWs = "'"; }
        continue;
      }
      if (inDouble) {
        if (ch === "\\") { j++; continue; }
        if (ch === '"') { inDouble = false; prevNonWs = '"'; }
        continue;
      }
      if (inBacktick) {
        if (ch === "\\") { j++; continue; }
        if (ch === "`") { inBacktick = false; prevNonWs = "`"; }
        continue;
      }

      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        j++;
        continue;
      }
      // Skip JS/TS regex literals like `/\s*\{\s*$/` so braces inside regexes never skew depth
      if (
        ch === "/" &&
        next !== undefined &&
        next !== "/" &&
        next !== "*" &&
        (prevNonWs === "" || "(,=:[!&|?{};~^+-*%><".includes(prevNonWs))
      ) {
        inRegex = true;
        inRegexClass = false;
        continue;
      }
      if (ch === "'") { inSingle = true; continue; }
      if (ch === '"') { inDouble = true; continue; }
      if (ch === "`") { inBacktick = true; continue; }

      if (!/\s/.test(ch)) prevNonWs = ch;

      // Track parameter-list parentheses BEFORE the body opens so `{}` in default/destructured
      // params like `f(options = {})` or `f({ a, b })` never count as the function body.
      if (!seenOpen) {
        if (ch === "(") {
          parenDepth++;
          continue;
        }
        if (ch === ")") {
          if (parenDepth > 0) parenDepth--;
          continue;
        }
        if (parenDepth > 0) continue;
      }

      if (ch === "{") {
        depth++;
        seenOpen = true;
      } else if (ch === "}") {
        depth--;
        if (seenOpen && depth <= 0) {
          // Handle TypeScript generic constraints (`<T extends { id: string }>(...) {`) and
          // inline return object types (`): { ok: boolean } {` or `): { a: number } | null => {`)
          // where a type-literal brace closes right before the real body continues.
          const rest = line.slice(j + 1).trimStart();
          if (i <= startIdx + 12 && /^(?:>|\{|\||&|=>)/.test(rest)) {
            depth = 0;
            seenOpen = false;
            continue;
          }
          return i + 1;
        }
      }
    }

    if (!seenOpen && i > startIdx + (parenDepth > 0 ? 25 : 5)) {
      return startIdx + 1;
    }
    if (!seenOpen && parenDepth === 0 && line.trimEnd().endsWith(";")) {
      return i + 1;
    }
  }
  return Math.min(lines.length, startIdx + 1);
}

function findIndentBlockEnd(lines, startIdx) {
  const baseLine = lines[startIdx];
  const baseIndent = baseLine.length - baseLine.trimStart().length;
  let lastNonEmpty = startIdx;

  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= baseIndent) {
      return lastNonEmpty + 1;
    }
    lastNonEmpty = i;
  }
  return lastNonEmpty + 1;
}

function cleanSig(line, maxLen = 115) {
  const s = line.trim().replace(/\s*\{\s*$/, "").replace(/\s+/g, " ");
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
}

function hasTopLevelStopChar(text, stopChar) {
  let parenDepth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) { if (ch === "\\") { i++; continue; } if (ch === "'") inSingle = false; continue; }
    if (inDouble) { if (ch === "\\") { i++; continue; } if (ch === '"') inDouble = false; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (parenDepth === 0 && ch === stopChar) return true;
  }
  return false;
}

// Stitch multi-line function/method signatures up to top-level `{`, `=>`, or `:` (max 6 lines)
function stitchSignature(lines, startIdx, stopChar = "{", maxLookahead = 6) {
  let acc = lines[startIdx].trim();
  if (hasTopLevelStopChar(acc, stopChar) || acc.endsWith(";") || acc.includes("=>")) {
    return cleanSig(acc);
  }
  for (let k = 1; k < maxLookahead && startIdx + k < lines.length; k++) {
    const next = lines[startIdx + k].trim();
    if (!next) break;
    acc += " " + next;
    if (hasTopLevelStopChar(acc, stopChar) || next.endsWith(";") || next.includes("=>")) break;
  }
  return cleanSig(acc);
}

// Collect immediately preceding decorator/attribute lines (`@decorator`, `#[attr]`)
function getLeadingDecorator(lines, idx) {
  const decs = [];
  for (let i = idx - 1; i >= Math.max(0, idx - 3); i--) {
    const t = lines[i].trim();
    if (/^(?:@[A-Za-z_][\w.]*(?:\([^)]*\))?|#\[[^\]]+\])$/.test(t)) {
      decs.unshift(t.length > 48 ? t.slice(0, 45) + "…" : t);
    } else {
      break;
    }
  }
  return decs.length > 0 ? decs.join(" ") + " " : "";
}

export function extractOutline(content, filePath = "", options = {}) {
  const { includeImports = true } = options;
  const lang = detectLanguage(filePath);
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(content, "utf8");
  const imports = [];
  const symbols = [];

  if (lang === "js" || lang === "ts") {
    let currentClass = null;
    let currentClassEnd = -1;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      const lineNo = i + 1;

      if (currentClass && lineNo > currentClassEnd) {
        currentClass = null;
        currentClassEnd = -1;
      }
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

      if (includeImports && (/^import\s+/.test(trimmed) || /^(?:const|let|var)\s+.*=\s*require\(/.test(trimmed))) {
        imports.push({ line: lineNo, text: cleanSig(trimmed, 90) });
        continue;
      }

      let m;
      if ((m = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/))) {
        const endLine = findBraceBlockEnd(lines, i);
        const dec = getLeadingDecorator(lines, i);
        symbols.push({ kind: "class", name: m[1], signature: cleanSig(dec + stitchSignature(lines, i, "{")), startLine: lineNo, endLine });
        currentClass = m[1];
        currentClassEnd = endLine;
        continue;
      }
      if ((m = trimmed.match(/^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: "interface", name: m[1], signature: stitchSignature(lines, i, "{"), startLine: lineNo, endLine });
        continue;
      }
      if ((m = trimmed.match(/^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/))) {
        const endLine = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : lineNo;
        symbols.push({ kind: "type", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
        continue;
      }
      if ((m = trimmed.match(/^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: "enum", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
        continue;
      }
      if ((m = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: "fn", name: m[1], signature: stitchSignature(lines, i, "{"), startLine: lineNo, endLine });
        continue;
      }
      if (
        (m = trimmed.match(
          /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/
        )) ||
        ((m = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?\([^)]*$/)) &&
          lines.slice(i + 1, Math.min(lines.length, i + 6)).some((l) => l.includes("=>")))
      ) {
        const hasBraceSoon = lines.slice(i, Math.min(lines.length, i + 6)).some((l) => l.includes("{"));
        const endLine = hasBraceSoon ? findBraceBlockEnd(lines, i) : lineNo;
        symbols.push({ kind: "fn", name: m[1], signature: stitchSignature(lines, i, "{"), startLine: lineNo, endLine });
        continue;
      }
      if (
        currentClass &&
        lineNo <= currentClassEnd &&
        (m = trimmed.match(
          /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/
        ))
      ) {
        const name = m[1];
        if (!["if", "for", "while", "switch", "catch", "else", "return"].includes(name)) {
          const endLine = findBraceBlockEnd(lines, i);
          const dec = getLeadingDecorator(lines, i);
          symbols.push({
            kind: "method",
            name: `${currentClass}.${name}`,
            signature: cleanSig(dec + stitchSignature(lines, i, "{")),
            startLine: lineNo,
            endLine,
            parent: currentClass,
          });
        }
      }
    }
  } else if (lang === "py") {
    let currentClass = null;
    let currentClassEnd = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      const lineNo = i + 1;
      if (currentClass && lineNo > currentClassEnd) {
        currentClass = null;
        currentClassEnd = -1;
      }
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (includeImports && (/^import\s+/.test(trimmed) || /^from\s+\S+\s+import\s+/.test(trimmed))) {
        imports.push({ line: lineNo, text: cleanSig(trimmed, 90) });
        continue;
      }
      let m;
      if ((m = trimmed.match(/^class\s+([A-Za-z_]\w*)/))) {
        const endLine = findIndentBlockEnd(lines, i);
        const dec = getLeadingDecorator(lines, i);
        symbols.push({ kind: "class", name: m[1], signature: cleanSig(dec + stitchSignature(lines, i, ":")), startLine: lineNo, endLine });
        currentClass = m[1];
        currentClassEnd = endLine;
        continue;
      }
      if ((m = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/))) {
        const endLine = findIndentBlockEnd(lines, i);
        const indent = line.length - line.trimStart().length;
        const isMethod = currentClass && indent > 0 && lineNo <= currentClassEnd;
        const dec = getLeadingDecorator(lines, i);
        symbols.push({
          kind: isMethod ? "method" : "fn",
          name: isMethod ? `${currentClass}.${m[1]}` : m[1],
          signature: cleanSig(dec + stitchSignature(lines, i, ":")),
          startLine: lineNo,
          endLine,
          parent: isMethod ? currentClass : undefined,
        });
      }
    }
  } else if (lang === "go") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const lineNo = i + 1;
      if (includeImports && /^import\s+/.test(trimmed)) {
        imports.push({ line: lineNo, text: cleanSig(trimmed, 90) });
        continue;
      }
      let m;
      if ((m = trimmed.match(/^func\s+(?:\(([^)]+)\)\s+)?([A-Za-z_]\w*)\s*\(/))) {
        const endLine = findBraceBlockEnd(lines, i);
        const recv = m[1] ? m[1].trim().split(/\s+/).pop().replace(/^\*/, "") + "." : "";
        symbols.push({
          kind: recv ? "method" : "fn",
          name: recv + m[2],
          signature: stitchSignature(lines, i, "{"),
          startLine: lineNo,
          endLine,
        });
      } else if ((m = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: m[2], name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
      }
    }
  } else if (lang === "rs") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const lineNo = i + 1;
      if (includeImports && /^(?:pub\s+)?use\s+/.test(trimmed)) {
        imports.push({ line: lineNo, text: cleanSig(trimmed, 90) });
        continue;
      }
      let m;
      if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/))) {
        const endLine = findBraceBlockEnd(lines, i);
        const dec = getLeadingDecorator(lines, i);
        symbols.push({ kind: "fn", name: m[1], signature: cleanSig(dec + stitchSignature(lines, i, "{")), startLine: lineNo, endLine });
      } else if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod)\s+([A-Za-z_]\w*)/))) {
        const endLine = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : lineNo;
        const dec = getLeadingDecorator(lines, i);
        symbols.push({ kind: m[1], name: m[2], signature: cleanSig(dec + trimmed), startLine: lineNo, endLine });
      } else if ((m = trimmed.match(/^impl(?:<[^>]*>)?\s+(?:[A-Za-z_:<>]+\s+for\s+)?([A-Za-z_]\w*)/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: "impl", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
      }
    }
  } else if (lang === "java" || lang === "cs" || lang === "c" || lang === "cpp" || lang === "php") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const lineNo = i + 1;
      if (includeImports && (/^(?:import|using|#include)\s+/.test(trimmed))) {
        imports.push({ line: lineNo, text: cleanSig(trimmed, 90) });
        continue;
      }
      let m;
      if ((m = trimmed.match(/^(?:(?:public|private|protected|internal|abstract|sealed|static|final|partial)\s+)*(class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: m[1], name: m[2], signature: cleanSig(trimmed), startLine: lineNo, endLine });
      } else if ((m = trimmed.match(/^(?:(?:public|private|protected|internal|static|virtual|override|async|final|inline|extern|function)\s+)*(?:[A-Za-z_][\w:<>,\[\]*&\s]+\s+)?([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?\{/))) {
        if (!["if", "for", "while", "switch", "catch", "foreach", "lock", "using"].includes(m[1])) {
          const endLine = findBraceBlockEnd(lines, i);
          symbols.push({ kind: "fn", name: m[1], signature: stitchSignature(lines, i, "{"), startLine: lineNo, endLine });
        }
      }
    }
  } else if (lang === "sh" || lang === "ps1") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const lineNo = i + 1;
      let m;
      if ((m = trimmed.match(/^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: "fn", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
      } else if (lang === "ps1" && (m = trimmed.match(/^function\s+([A-Za-z_][\w-]*)/i))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: "fn", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
      }
    }
  } else if (lang === "md") {
    const headings = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(#{1,4})\s+(.+)$/);
      if (m) {
        headings.push({ level: m[1].length, name: m[2].trim(), startLine: i + 1 });
      }
    }
    for (let idx = 0; idx < headings.length; idx++) {
      const h = headings[idx];
      let endLine = totalLines;
      for (let j = idx + 1; j < headings.length; j++) {
        if (headings[j].level <= h.level) {
          endLine = headings[j].startLine - 1;
          break;
        }
      }
      symbols.push({
        kind: `h${h.level}`,
        name: h.name,
        signature: `${"#".repeat(h.level)} ${h.name}`,
        startLine: h.startLine,
        endLine,
      });
    }
  } else if (lang === "json") {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^  "([^"]+)"\s*:/);
      if (m) {
        const endLine = lines[i].includes("{") ? findBraceBlockEnd(lines, i) : i + 1;
        symbols.push({ kind: "key", name: m[1], signature: cleanSig(lines[i], 80), startLine: i + 1, endLine });
      }
    }
  } else if (lang === "yaml" || lang === "toml") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m;
      if (lang === "yaml" && (m = line.match(/^([A-Za-z0-9_.-]+)\s*:/))) {
        const endLine = findIndentBlockEnd(lines, i);
        symbols.push({ kind: "key", name: m[1], signature: cleanSig(line, 80), startLine: i + 1, endLine });
      } else if (lang === "toml" && (m = line.match(/^\[([^\]]+)\]/))) {
        symbols.push({ kind: "section", name: m[1], signature: cleanSig(line, 80), startLine: i + 1, endLine: i + 1 });
      }
    }
  }

  return {
    filePath: normalizeRelPath(filePath),
    language: lang,
    totalLines,
    totalBytes,
    imports,
    symbols,
  };
}

function buildDataFilePreview(content, filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const lines = content.split(/\r?\n/);

  if (ext === ".csv" || ext === ".tsv") {
    const header = (lines[0] || "").trim();
    const sep = ext === ".tsv" ? "\t" : ",";
    const cols = header ? header.split(sep).map((c) => c.trim()).slice(0, 16) : [];
    const samples = lines.slice(1, 4).filter(Boolean).map((l) => (l.length > 120 ? l.slice(0, 117) + "..." : l));
    return [
      `Data Preview (CSV/TSV, ${Math.max(0, lines.length - 1)} data rows, ${cols.length} cols):`,
      `  Columns: ${cols.join(", ")}`,
      ...samples.map((s, i) => `  Row ${i + 1}: ${s}`),
    ].join("\n");
  }

  if (ext === ".json") {
    try {
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        const sampleKeys = parsed[0] && typeof parsed[0] === "object" ? Object.keys(parsed[0]).slice(0, 15).join(", ") : typeof parsed[0];
        return `Data Preview (JSON Array, ${parsed.length} items): item shape -> [${sampleKeys}]`;
      }
      if (parsed && typeof parsed === "object") {
        const entries = Object.entries(parsed).slice(0, 18).map(([k, v]) => {
          if (Array.isArray(v)) return `${k}: Array(${v.length})`;
          if (v && typeof v === "object") return `${k}: Object(${Object.keys(v).length} keys)`;
          return `${k}: ${typeof v}`;
        });
        return `Data Preview (JSON Object, ${Object.keys(parsed).length} top keys):\n  ${entries.join(" | ")}`;
      }
    } catch {
      // fall through
    }
  }

  if (ext === ".log" || ext === ".txt" || ext === ".out") {
    let errCount = 0;
    let warnCount = 0;
    for (const l of lines) {
      if (/\b(ERROR|FATAL|EXCEPTION|PANIC|CRITICAL|FAIL)\b/i.test(l)) errCount++;
      else if (/\bWARN(?:ING)?\b/i.test(l)) warnCount++;
    }
    const tail = lines.filter((l) => l.trim()).slice(-10).map((l) => (l.length > 130 ? l.slice(0, 127) + "..." : l));
    return [
      `Log Preview (${lines.length} lines | ${errCount} error line(s), ${warnCount} warning line(s))`,
      "Last 10 non-empty lines:",
      ...tail.map((l) => `  ${l}`),
    ].join("\n");
  }

  return "";
}

export function formatOutline(outline, maxChars = 6000, rawContent = null) {
  const parts = [];
  parts.push(
    `# Outline: ${outline.filePath} (${outline.language}, ${outline.totalLines} lines, ${Math.round((outline.totalBytes / 1024) * 10) / 10} KB)`
  );

  if (outline.imports.length > 0) {
    const first = outline.imports[0].line;
    const last = outline.imports[outline.imports.length - 1].line;
    const preview = outline.imports
      .slice(0, 5)
      .map((im) => im.text)
      .join(" | ");
    const more = outline.imports.length > 5 ? ` (+${outline.imports.length - 5} more)` : "";
    parts.push(`Imports (L${first}-L${last}, ${outline.imports.length}): ${preview}${more}`);
  }

  if (outline.symbols.length === 0) {
    const preview = rawContent ? buildDataFilePreview(rawContent, outline.filePath) : "";
    if (preview) {
      parts.push(preview);
    } else {
      parts.push("Symbols: (none detected — use read_symbol with start_line/end_line or Read with offset/limit)");
    }
  } else {
    parts.push(`Symbols (${outline.symbols.length}):`);
    for (const sym of outline.symbols) {
      const indent = sym.parent ? "  " : "";
      const range = sym.endLine > sym.startLine ? `L${sym.startLine}-L${sym.endLine}` : `L${sym.startLine}`;
      parts.push(`${indent}${range} [${sym.kind}] ${sym.signature}`);
    }
  }

  let text = parts.join("\n");
  if (text.length > maxChars) {
    text = text.slice(0, maxChars - 80) + `\n... [outline truncated at ${maxChars} chars; use read_symbol or targeted Read]`;
  }
  return text;
}

export function readSymbolSlice(content, filePath, options = {}) {
  const {
    symbol = null,
    startLine = null,
    endLine = null,
    contextLines = 2,
    maxChars = 10000,
  } = options;

  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;
  let from = 1;
  let to = Math.min(totalLines, 120);
  let headerNote = "";

  if (symbol) {
    const outline = extractOutline(content, filePath, { includeImports: false });
    const queryLower = symbol.toLowerCase();
    let matches = outline.symbols.filter((s) => s.name.toLowerCase() === queryLower);
    if (matches.length === 0) {
      matches = outline.symbols.filter(
        (s) =>
          s.name.toLowerCase().endsWith("." + queryLower) ||
          s.name.toLowerCase().includes(queryLower)
      );
    }

    if (matches.length === 0) {
      const available = outline.symbols.slice(0, 25).map((s) => `${s.name} (L${s.startLine})`).join(", ");
      return {
        found: false,
        text: `Symbol "${symbol}" not found in ${filePath}. Available symbols: ${available || "none"}`,
      };
    }

    const best = matches[0];
    from = Math.max(1, best.startLine - contextLines);
    to = Math.min(totalLines, best.endLine + contextLines);
    headerNote = `Symbol ${best.kind} ${best.name} (L${best.startLine}-L${best.endLine})`;
    if (matches.length > 1) {
      headerNote += ` | Other matches: ${matches.slice(1, 5).map((m) => `${m.name}@L${m.startLine}`).join(", ")}`;
    }
  } else if (startLine != null) {
    from = Math.max(1, Number(startLine));
    to = Math.min(totalLines, endLine != null ? Number(endLine) : from + 99);
    headerNote = `Lines L${from}-L${to} of ${totalLines}`;
  } else {
    headerNote = `Lines L1-L${to} of ${totalLines}`;
  }

  const relFile = normalizeRelPath(filePath);
  const outLines = [`# ${relFile} — ${headerNote}`];
  let chars = outLines[0].length;
  let truncated = false;
  let renderedEndLine = from - 1;
  let nextStartLine = null;
  let longLineTruncated = false;
  let shownChars = null;
  let lineTotalChars = null;

  for (let ln = from; ln <= to; ln++) {
    const lineContent = lines[ln - 1];
    const prefix = `${ln}: `;
    const formatted = `${prefix}${lineContent}`;
    if (chars + formatted.length + 1 > maxChars) {
      if (renderedEndLine < from) {
        // Single line exceeds budget: show partial line, report exact shown/total chars,
        // give a working character-range command for the rest of this line, and ALWAYS
        // advance continuation to the NEXT line (`from + 1`) so callers never loop!
        longLineTruncated = true;
        lineTotalChars = lineContent.length;
        const contentAvail = Math.max(80, maxChars - chars - prefix.length - 260);
        shownChars = Math.min(lineTotalChars, contentAvail);
        outLines.push(`${prefix}${lineContent.slice(0, shownChars)}`);
        renderedEndLine = from;
        const charStart = shownChars + 1;
        const charEnd = Math.min(lineTotalChars, shownChars + 4000);
        const charCmd = `sed -n '${from}p' "${relFile}" | cut -c${charStart}-${charEnd}`;
        if (from < to) {
          nextStartLine = from + 1;
          outLines.push(
            `... [L${from} is ${lineTotalChars.toLocaleString()} chars; showed first ${shownChars.toLocaleString()}/${lineTotalChars.toLocaleString()} chars. ` +
              `The rest of L${from} needs a character-range command (e.g. ${charCmd}). ` +
              `Continue remaining lines with start_line=${nextStartLine}, end_line=${to}]`
          );
        } else {
          nextStartLine = null;
          outLines.push(
            `... [L${from} is ${lineTotalChars.toLocaleString()} chars; showed first ${shownChars.toLocaleString()}/${lineTotalChars.toLocaleString()} chars ` +
              `(last line of requested range L${from}-L${to}). ` +
              `The rest of L${from} needs a character-range command (e.g. ${charCmd})]`
          );
        }
      } else {
        nextStartLine = renderedEndLine + 1;
        outLines.push(`... [truncated after L${renderedEndLine}/${to}; continue with start_line=${nextStartLine}, end_line=${to}]`);
      }
      truncated = true;
      break;
    }
    outLines.push(formatted);
    chars += formatted.length + 1;
    renderedEndLine = ln;
  }

  return {
    found: true,
    startLine: from,
    endLine: to,
    renderedEndLine: truncated ? renderedEndLine : to,
    nextStartLine,
    longLineTruncated,
    shownChars,
    lineTotalChars,
    totalLines,
    truncated,
    text: outLines.join("\n"),
  };
}

function collectFiles(rootDir, { maxDepth = 4, maxFiles = 200 } = {}) {
  const isIgnored = loadGitignoreMatcher(rootDir);
  const cfg = loadConfig();
  const guardSecrets = cfg.secretGuard?.enabled !== false && cfg.secretGuard?.protectSensitiveFiles !== false;
  const files = [];
  let truncated = false;
  let totalDirs = 0;

  function walk(dir, relDir, depth) {
    if (depth > maxDepth || files.length >= maxFiles) {
      if (files.length >= maxFiles) truncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const ent of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);

      if (ent.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(ent.name) || isIgnored(rel, true)) continue;
        totalDirs++;
        walk(full, rel, depth + 1);
      } else if (ent.isFile()) {
        if (NOISY_FILE_NAMES.has(ent.name.toLowerCase()) || isIgnored(rel, false)) continue;
        if (guardSecrets && checkSensitiveFilePath(rel).sensitive) continue;
        files.push({ rel, full });
      }
    }
  }

  walk(rootDir, "", 0);
  return { files, truncated, totalDirs };
}

function getFileSummaryCached(absPath, relPath, includeSymbols) {
  const stat = fs.statSync(absPath);
  if (stat.size > 150_000) {
    return { sizeKb: Math.round(stat.size / 1024), lines: null, topSymbols: [], totalTopSymbols: 0 };
  }
  const cached = getCachedOutline(absPath, stat);
  if (cached) return cached;

  const raw = fs.readFileSync(absPath, "utf8");
  const lc = raw.split(/\r?\n/).length;
  let topSymbols = [];
  let totalTopSymbols = 0;

  if (includeSymbols && lc > 0) {
    const lang = detectLanguage(relPath);
    if (!["text", "json", "yaml", "toml", "css", "html"].includes(lang)) {
      const out = extractOutline(raw, relPath, { includeImports: false });
      const top = out.symbols.filter((s) => !s.parent);
      totalTopSymbols = top.length;
      topSymbols = top.slice(0, 6).map((s) => s.name);
    }
  }

  const summary = { sizeKb: null, lines: lc, topSymbols, totalTopSymbols };
  setCachedOutline(absPath, stat, summary);
  return summary;
}

export function buildRepoMap(rootDir, options = {}) {
  const {
    maxDepth = 4,
    maxFiles = 120,
    includeSymbols = true,
    maxChars = 7500,
  } = options;

  const absRoot = path.resolve(rootDir);
  const { files, truncated, totalDirs } = collectFiles(absRoot, { maxDepth, maxFiles });

  const lines = [
    `# Repo Map: ${path.basename(absRoot)} (${files.length}${truncated ? "+" : ""} files, ${totalDirs} dirs, depth<=${maxDepth})`,
  ];

  // Include learned verified commands & package scripts header so Claude Desktop also gets instant orientation
  const memLine = formatProjectMemoryLine(readProjectMemory(absRoot));
  if (memLine) lines.push(memLine);
  const pkgPath = path.join(absRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const sc = pkg?.scripts ? Object.keys(pkg.scripts).slice(0, 8) : [];
      if (sc.length > 0) lines.push(`Scripts: ${sc.join(", ")}`);
    } catch {
      // ignore
    }
  }

  const byDir = new Map();
  for (const f of files) {
    const dir = path.posix.dirname(f.rel);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(f);
  }

  let charCount = lines[0].length;
  let cutOff = false;

  for (const [dir, dirFiles] of byDir.entries()) {
    const dirHeader = dir === "." ? "./" : `${dir}/`;
    if (charCount + dirHeader.length + 2 > maxChars) {
      cutOff = true;
      break;
    }
    lines.push(dirHeader);
    charCount += dirHeader.length + 1;

    for (const f of dirFiles) {
      let info = `  ${path.posix.basename(f.rel)}`;
      try {
        const sum = getFileSummaryCached(f.full, f.rel, includeSymbols);
        if (sum.lines != null) {
          info += ` (${sum.lines}L)`;
          if (includeSymbols && sum.topSymbols.length > 0) {
            const more = sum.totalTopSymbols > 6 ? ",…" : "";
            info += ` — ${sum.topSymbols.join(", ")}${more}`;
          }
        } else if (sum.sizeKb != null) {
          info += ` (${sum.sizeKb}KB)`;
        }
      } catch {
        // ignore unreadable file
      }

      if (charCount + info.length + 1 > maxChars) {
        cutOff = true;
        break;
      }
      lines.push(info);
      charCount += info.length + 1;
    }
    if (cutOff) break;
  }

  flushOutlineCache();

  if (truncated || cutOff) {
    lines.push("... [map capped to preserve tokens; pass path or smaller max_depth to zoom in]");
  }

  return lines.join("\n");
}

function scoreFilePriority(relPath) {
  const lower = relPath.toLowerCase();
  if (/(^|\/)(test|tests|__tests__|spec|specs|fixtures|mocks)\//.test(lower) || /\.(test|spec)\.[^.]+$/.test(lower)) {
    return 2;
  }
  if (/\.(md|txt|json|yaml|yml|toml|lock)$/.test(lower)) {
    return 1;
  }
  return 0;
}

export function smartSearch(rootDir, options = {}) {
  const {
    query,
    regex = false,
    fileGlob = null,
    maxResults = 40,
    maxChars = 6000,
    caseSensitive = false,
  } = options;

  if (!query || !String(query).trim()) {
    return "Error: query is required.";
  }
  if (regex && String(query).length > 300) {
    return "Error: regex query too long (max 300 chars).";
  }

  let matcher;
  try {
    const flags = caseSensitive ? "" : "i";
    matcher = regex
      ? new RegExp(query, flags)
      : new RegExp(String(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  } catch (err) {
    return `Error: invalid regex "${query}": ${err.message}`;
  }

  const absRoot = path.resolve(rootDir);
  const { files } = collectFiles(absRoot, { maxDepth: 12, maxFiles: 4000 });
  files.sort((a, b) => scoreFilePriority(a.rel) - scoreFilePriority(b.rel) || a.rel.localeCompare(b.rel));

  const grouped = [];
  let totalMatches = 0;
  let shownMatches = 0;
  let filesWithMatches = 0;

  for (const f of files) {
    if (fileGlob && !matchesFileGlob(f.rel, fileGlob)) continue;
    let stat;
    try {
      stat = fs.statSync(f.full);
    } catch {
      continue;
    }
    if (stat.size > 512_000) continue;

    let raw;
    try {
      raw = fs.readFileSync(f.full, "utf8");
    } catch {
      continue;
    }
    if (raw.includes("\0")) continue;

    const lines = raw.split(/\r?\n/);
    const hits = [];
    const defRx = /^\s*(?:export\s+)?(?:default\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|def|func|struct|trait|impl|const|let|var)\s+/;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 600) continue;
      if (matcher.test(line)) {
        totalMatches++;
        if (shownMatches < maxResults) {
          const trimmed = line.trim();
          const snippet = trimmed.length > 140 ? trimmed.slice(0, 137) + "..." : trimmed;
          const isDef = defRx.test(line);
          hits.push({ isDef, text: `  L${i + 1}${isDef ? " [def]" : ""}: ${snippet}` });
          shownMatches++;
        }
      }
    }
    if (hits.length > 0) {
      // Surface symbol definitions before call sites inside each file
      hits.sort((a, b) => Number(b.isDef) - Number(a.isDef));
      filesWithMatches++;
      grouped.push({ file: f.rel, hasDef: hits.some((h) => h.isDef), hits: hits.map((h) => h.text) });
    }
  }

  // Rank files containing a definition ahead of pure call-site files
  grouped.sort((a, b) => Number(b.hasDef) - Number(a.hasDef));

  if (totalMatches === 0) {
    return `No matches for "${query}"${fileGlob ? ` (glob: ${fileGlob})` : ""}.`;
  }

  const out = [
    `# Search "${query}": ${totalMatches} match(es) across ${filesWithMatches} file(s) (showing ${shownMatches})`,
  ];
  let chars = out[0].length;
  let capped = false;

  for (const g of grouped) {
    const block = `${g.file}\n${g.hits.join("\n")}`;
    if (chars + block.length + 1 > maxChars) {
      capped = true;
      break;
    }
    out.push(block);
    chars += block.length + 1;
  }

  if (totalMatches > shownMatches || capped) {
    out.push(`... [${totalMatches - shownMatches} more matches omitted; narrow path or file_glob]`);
  }

  return out.join("\n");
}

// One-call compound speed tool: searches for a symbol/pattern AND returns the exact
// enclosing symbol bodies (or tight context slices) in ONE round-trip instead of 3.
export function findAndReadSymbols(rootDir, options = {}) {
  const {
    query,
    fileGlob = null,
    maxMatches = 3,
    maxChars = 9000,
    contextLines = 2,
  } = options;

  if (!query || !String(query).trim()) {
    return { text: "Error: query is required.", rawChars: 0, compressedChars: 0, matchCount: 0 };
  }

  const qStr = String(query).trim();
  const matcher = new RegExp(qStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const absRoot = path.resolve(rootDir);
  const { files } = collectFiles(absRoot, { maxDepth: 12, maxFiles: 3000 });
  files.sort((a, b) => scoreFilePriority(a.rel) - scoreFilePriority(b.rel) || a.rel.localeCompare(b.rel));

  const defRx =
    /^\s*(?:export\s+)?(?:default\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|def|func|struct|trait|impl|const|let|var)\s+/;

  const candidates = [];
  let sourceDefHits = 0;
  const earlyExitDefTarget = Math.max(2, Math.min(6, maxMatches)) * 2;
  for (const f of files) {
    if (fileGlob && !matchesFileGlob(f.rel, fileGlob)) continue;
    const prio = scoreFilePriority(f.rel);
    if (sourceDefHits >= earlyExitDefTarget && prio > 0) break;
    let stat;
    try {
      stat = fs.statSync(f.full);
      if (stat.size > 512_000) continue;
    } catch {
      continue;
    }

    let raw;
    try {
      raw = fs.readFileSync(f.full, "utf8");
    } catch {
      continue;
    }
    if (raw.includes("\0") || !matcher.test(raw)) continue;

    const lines = raw.split(/\r?\n/);
    let bestLine = -1;
    let bestIsDef = false;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 600) continue;
      if (matcher.test(lines[i])) {
        const isDef = defRx.test(lines[i]);
        if (bestLine === -1 || (isDef && !bestIsDef)) {
          bestLine = i + 1;
          bestIsDef = isDef;
          if (isDef) break;
        }
      }
    }
    if (bestLine !== -1) {
      if (bestIsDef && prio === 0) sourceDefHits++;
      candidates.push({
        rel: f.rel,
        full: f.full,
        raw,
        line: bestLine,
        isDef: bestIsDef,
        priority: prio,
      });
    }
  }

  if (candidates.length === 0) {
    const text = `No matches for "${qStr}"${fileGlob ? ` (glob: ${fileGlob})` : ""}.`;
    return { text, rawChars: 0, compressedChars: text.length, matchCount: 0 };
  }

  candidates.sort((a, b) => Number(b.isDef) - Number(a.isDef) || a.priority - b.priority || a.rel.localeCompare(b.rel));
  const picked = candidates.slice(0, Math.max(1, Math.min(6, maxMatches)));

  const blocks = [
    `# Find & Read "${qStr}" (${picked.length} of ${candidates.length} file(s) — 1-turn compound lookup)`,
  ];
  let totalRawChars = 0;
  let totalOutChars = blocks[0].length;
  let anyTruncated = false;
  const omittedPicked = [];

  for (let idx = 0; idx < picked.length; idx++) {
    const c = picked[idx];
    const outline = extractOutline(c.raw, c.rel, { includeImports: false });
    // Prefer exact symbol name match or narrowest enclosing symbol around matched line
    const exactSym = outline.symbols.find((s) => s.name.toLowerCase() === qStr.toLowerCase() || s.name.toLowerCase().endsWith("." + qStr.toLowerCase()));
    const enclosing = outline.symbols
      .filter((s) => s.startLine <= c.line && s.endLine >= c.line)
      .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
    const targetSym = exactSym || enclosing;

    const reqStart = targetSym ? targetSym.startLine : Math.max(1, c.line - 8);
    const reqEnd = targetSym ? targetSym.endLine : c.line + 14;

    if (totalOutChars >= maxChars) {
      anyTruncated = true;
      omittedPicked.push(`${c.rel}: start_line=${reqStart}, end_line=${reqEnd} (not returned)`);
      continue;
    }

    totalRawChars += c.raw.length;
    const remaining = Math.max(500, maxChars - totalOutChars);
    const slice = targetSym
      ? readSymbolSlice(c.raw, c.rel, {
          startLine: targetSym.startLine,
          endLine: targetSym.endLine,
          contextLines,
          maxChars: Math.min(3500, remaining),
        })
      : readSymbolSlice(c.raw, c.rel, {
          startLine: Math.max(1, c.line - 8),
          endLine: c.line + 14,
          contextLines: 0,
          maxChars: Math.min(2500, remaining),
        });

    if (slice.truncated) anyTruncated = true;
    const headerTag = targetSym ? `${targetSym.kind} ${targetSym.name}` : `around L${c.line}`;
    const block = `\n## ${c.rel} (${headerTag}${c.isDef ? " [def]" : ""})\n${slice.text}`;
    blocks.push(block);
    totalOutChars += block.length + 1;
  }

  if (omittedPicked.length > 0) {
    blocks.push(`\n[claude-turbo: INCOMPLETE find_and_read — not returned:\n- ${omittedPicked.join("\n- ")}]`);
  }

  if (candidates.length > picked.length) {
    const extra = candidates
      .slice(picked.length, picked.length + 6)
      .map((c) => `${c.rel}:L${c.line}`)
      .join(", ");
    blocks.push(`\nOther matching files: ${extra}${candidates.length > picked.length + 6 ? ", …" : ""}`);
  }

  const text = blocks.join("\n");
  return { text, rawChars: totalRawChars, compressedChars: text.length, matchCount: picked.length, truncated: anyTruncated };
}

function escapeRx(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Compute blast radius: direct importers, symbol callers, and related test files in 1 fast call.
export function buildImpactMap(rootDir, targetFilePath, options = {}) {
  const { symbol = null, maxChars = 6000 } = options;
  const absRoot = path.resolve(rootDir);
  const absTarget = path.isAbsolute(targetFilePath) ? path.resolve(targetFilePath) : path.resolve(absRoot, targetFilePath);
  const relTarget = normalizeRelPath(path.relative(absRoot, absTarget));
  const baseWithExt = path.basename(absTarget);
  const baseNoExt = path.basename(absTarget, path.extname(absTarget));

  const targetSymbols = [];
  if (symbol) {
    targetSymbols.push(symbol);
  } else if (fs.existsSync(absTarget)) {
    try {
      const content = fs.readFileSync(absTarget, "utf8");
      const out = extractOutline(content, absTarget, { includeImports: false });
      for (const s of out.symbols) {
        if (!s.parent && s.name.length >= 3) targetSymbols.push(s.name);
      }
    } catch {
      // ignore unreadable target
    }
  }

  const { files } = collectFiles(absRoot, { maxDepth: 12, maxFiles: 3000 });
  const importRx = new RegExp(
    `(?:from\\s+['"][^'"]*${escapeRx(baseNoExt)}(?:\\.[^'"]*)?['"]|require\\(\\s*['"][^'"]*${escapeRx(baseNoExt)}(?:\\.[^'"]*)?['"]\\s*\\)|\\bimport\\s+[^\\n]*\\b${escapeRx(baseNoExt)}\\b|#include\\s+["<][^">]*${escapeRx(baseWithExt)}[">])`,
    "i"
  );

  const symRx =
    targetSymbols.length > 0
      ? new RegExp(`\\b(?:${targetSymbols.slice(0, 12).map(escapeRx).join("|")})\\b`)
      : null;

  const sourceImporters = [];
  const testImporters = [];
  const symbolCallers = [];

  for (const f of files) {
    if (path.resolve(f.full) === absTarget) continue;
    let stat;
    try {
      stat = fs.statSync(f.full);
      if (stat.size > 400_000) continue;
    } catch {
      continue;
    }

    let raw;
    try {
      raw = fs.readFileSync(f.full, "utf8");
    } catch {
      continue;
    }
    if (raw.includes("\0")) continue;

    const isTest = scoreFilePriority(f.rel) === 2;
    const importsFile = importRx.test(raw);
    const lines = raw.split(/\r?\n/);

    const refLines = [];
    if (symRx && (importsFile || symbol)) {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > 500) continue;
        if (symRx.test(lines[i])) {
          const snip = lines[i].trim();
          refLines.push(`L${i + 1}: ${snip.length > 100 ? snip.slice(0, 97) + "..." : snip}`);
          if (refLines.length >= 5) break;
        }
      }
    }

    if (importsFile) {
      if (isTest) testImporters.push({ file: f.rel, refs: refLines });
      else sourceImporters.push({ file: f.rel, refs: refLines });
    } else if (symbol && refLines.length > 0) {
      symbolCallers.push({ file: f.rel, isTest, refs: refLines });
    }
  }

  const totalAffected = sourceImporters.length + testImporters.length + symbolCallers.length;
  const risk = totalAffected >= 8 ? "HIGH" : totalAffected >= 3 ? "MEDIUM" : "LOW";

  const out = [
    `# Impact Map: ${relTarget}${symbol ? ` (symbol: ${symbol})` : ""}`,
    `Blast Radius: ${risk} — ${sourceImporters.length} source importer(s), ${testImporters.length} test file(s), ${symbolCallers.length} extra reference file(s)`,
  ];

  if (sourceImporters.length > 0) {
    out.push("\nSource Importers:");
    for (const item of sourceImporters.slice(0, 20)) {
      out.push(`  ${item.file}`);
      for (const r of item.refs) out.push(`    ${r}`);
    }
  }

  if (testImporters.length > 0) {
    out.push("\nRelated Tests (run these first to verify changes):");
    for (const item of testImporters.slice(0, 15)) {
      out.push(`  ${item.file}`);
      for (const r of item.refs.slice(0, 2)) out.push(`    ${r}`);
    }
  }

  if (symbolCallers.length > 0) {
    out.push(`\nAdditional References to "${symbol}":`);
    for (const item of symbolCallers.slice(0, 15)) {
      out.push(`  ${item.file}${item.isTest ? " [test]" : ""}`);
      for (const r of item.refs) out.push(`    ${r}`);
    }
  }

  if (totalAffected === 0) {
    out.push("\nNo external importers or callers detected in this repository.");
  }

  let text = out.join("\n");
  if (text.length > maxChars) {
    text = text.slice(0, maxChars - 60) + "\n... [impact map capped; specify symbol to narrow]";
  }
  return text;
}

function describeTargetRange(item, slice = null) {
  if (slice && slice.found && slice.startLine != null && slice.endLine != null) {
    return `start_line=${slice.startLine}, end_line=${slice.endLine}`;
  }
  if (item.start_line != null && item.end_line != null) {
    return `start_line=${item.start_line}, end_line=${item.end_line}`;
  }
  if (item.start_line != null) {
    return `start_line=${item.start_line}`;
  }
  if (item.symbol) {
    return `symbol="${item.symbol}"`;
  }
  return "L1-L120";
}

// Batch-read up to 8 symbols/line ranges across multiple files in a SINGLE tool call,
// using a shared 16,000-char water-filling budget (matching shellReadGuard.maxChars) so small
// targets always take what they need whole and unused budget flows cleanly to larger ones.
export function readBatchSymbols(targets, resolvePathFn, options = {}) {
  const { maxTargets = 8, maxTotalChars = 16000, minUsableChars = 550 } = options;
  if (!Array.isArray(targets) || targets.length === 0) {
    return {
      text: "Error: targets array is required (1-8 items).",
      rawChars: 0,
      compressedChars: 0,
      truncated: false,
      symbolAvoidedChars: 0,
      explicitRangeOnly: true,
    };
  }

  const cfg = loadConfig();
  const guardSecrets = cfg.secretGuard?.enabled !== false && cfg.secretGuard?.protectSensitiveFiles !== false;
  const sliceList = targets.slice(0, maxTargets);
  const overflowTargets = targets.slice(maxTargets);

  const headerLine = `# Batch Read (${sliceList.length} target(s))`;
  const entries = [];
  let staticOverhead = headerLine.length + 2;

  for (let idx = 0; idx < sliceList.length; idx++) {
    const item = sliceList[idx];
    if (guardSecrets && item.path) {
      const sens = checkSensitiveFilePath(item.path);
      if (sens.sensitive) {
        const msg = `\n## ${item.path} — [claude-turbo secret guard] Skipped ${sens.reason}. Use built-in Read if you need explicit user confirmation.`;
        staticOverhead += msg.length + 1;
        entries.push({ idx, kind: "static", item, text: msg });
        continue;
      }
    }
    const targetPath = resolvePathFn(item.path);
    if (!targetPath || !fs.existsSync(targetPath)) {
      const msg = `\n## ${item.path || "(missing)"} — File not found`;
      staticOverhead += msg.length + 1;
      entries.push({ idx, kind: "static", item, text: msg });
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(targetPath, "utf8");
    } catch (err) {
      const msg = `\n## ${item.path} — Unreadable: ${err.message}`;
      staticOverhead += msg.length + 1;
      entries.push({ idx, kind: "static", item, text: msg });
      continue;
    }

    const fullSlice = readSymbolSlice(content, item.path, {
      symbol: item.symbol ?? null,
      startLine: item.start_line ?? null,
      endLine: item.end_line ?? null,
      contextLines: item.context_lines ?? 2,
      maxChars: Number.MAX_SAFE_INTEGER,
    });
    entries.push({
      idx,
      kind: "slice",
      item,
      content,
      fullSlice,
      fullLen: fullSlice.text.length + 2,
      isSymbolLookup: Boolean(item.symbol) && item.start_line == null && item.end_line == null,
      allocated: 0,
      omitted: false,
    });
  }

  const validEntries = entries.filter((e) => e.kind === "slice");
  const totalNeeded = validEntries.reduce((sum, e) => sum + e.fullLen, 0);
  const fitsWhole = totalNeeded + staticOverhead <= maxTotalChars;

  if (fitsWhole) {
    for (const e of validEntries) e.allocated = e.fullLen;
  } else {
    // Reserve space for the consolidated INCOMPLETE batch summary footer
    const footerReserve = Math.min(900, 120 + (validEntries.length + overflowTargets.length) * 90);
    const available = Math.max(minUsableChars, maxTotalChars - staticOverhead - footerReserve);

    // If too many targets to give every one a usable slice, keep small ones that fit plus
    // as many remaining targets (in requested order) as can receive >= minUsableChars.
    let active = [...validEntries];
    if (available < active.length * minUsableChars) {
      const maxFittable = Math.max(1, Math.floor(available / minUsableChars));
      const keepSet = new Set();
      // Always prioritize targets in caller order up to maxFittable, reserving room for small ones
      const small = active.filter((e) => e.fullLen <= minUsableChars);
      let budgetLeft = available;
      for (const s of small) {
        if (budgetLeft >= s.fullLen) {
          keepSet.add(s.idx);
          budgetLeft -= s.fullLen;
        }
      }
      for (const e of active) {
        if (keepSet.has(e.idx)) continue;
        if (keepSet.size < maxFittable && budgetLeft >= minUsableChars) {
          keepSet.add(e.idx);
          budgetLeft -= minUsableChars;
        }
      }
      for (const e of active) {
        if (!keepSet.has(e.idx)) e.omitted = true;
      }
      active = active.filter((e) => !e.omitted);
    }

    // Water-filling allocation: sort ascending by full size so small targets ALWAYS return whole
    // and every unused character flows evenly to larger targets!
    const bySize = [...active].sort((a, b) => a.fullLen - b.fullLen);
    let remBudget = available;
    let remCount = bySize.length;

    for (const e of bySize) {
      const fairShare = Math.floor(remBudget / remCount);
      if (e.fullLen <= fairShare) {
        e.allocated = e.fullLen;
        remBudget -= e.fullLen;
      } else {
        e.allocated = Math.max(250, fairShare);
        remBudget -= e.allocated;
      }
      remCount--;
    }
  }

  const blocks = [headerLine];
  const missingSummary = [];
  let totalRawChars = 0;
  let anyTruncatedOrOmitted = false;
  let symbolAvoidedChars = 0;
  let hasSymbolTarget = false;

  for (const e of entries) {
    if (e.kind === "static") {
      blocks.push(e.text);
      continue;
    }

    if (e.isSymbolLookup) hasSymbolTarget = true;

    if (e.omitted) {
      anyTruncatedOrOmitted = true;
      const pLabel = normalizeRelPath(e.item.path || "(missing)");
      missingSummary.push(`- ${pLabel}: ${describeTargetRange(e.item, e.fullSlice)} (not returned)`);
      continue;
    }

    totalRawChars += e.content.length;
    const rendered =
      e.allocated >= e.fullLen
        ? e.fullSlice
        : readSymbolSlice(e.content, e.item.path, {
            symbol: e.item.symbol ?? null,
            startLine: e.item.start_line ?? null,
            endLine: e.item.end_line ?? null,
            contextLines: e.item.context_lines ?? 2,
            maxChars: Math.max(220, e.allocated - 2),
          });

    blocks.push("\n" + rendered.text);
    if (rendered.truncated) {
      anyTruncatedOrOmitted = true;
      const pLabel = normalizeRelPath(e.item.path || "(missing)");
      if (rendered.nextStartLine != null && rendered.nextStartLine <= rendered.endLine) {
        missingSummary.push(
          `- ${pLabel}: start_line=${rendered.nextStartLine}, end_line=${rendered.endLine} (truncated after L${rendered.renderedEndLine})`
        );
      } else if (rendered.longLineTruncated) {
        const charStart = (rendered.shownChars || 0) + 1;
        const charEnd = Math.min(rendered.lineTotalChars || charStart, (rendered.shownChars || 0) + 4000);
        missingSummary.push(
          `- ${pLabel}: rest of L${rendered.renderedEndLine} (${(rendered.shownChars || 0).toLocaleString()}/${(rendered.lineTotalChars || 0).toLocaleString()} chars shown; use sed -n '${rendered.renderedEndLine}p' "${pLabel}" | cut -c${charStart}-${charEnd})`
        );
      }
    } else if (e.isSymbolLookup && rendered.found) {
      symbolAvoidedChars += Math.max(0, e.content.length - rendered.text.length);
    }
  }

  for (const extra of overflowTargets) {
    anyTruncatedOrOmitted = true;
    const pLabel = normalizeRelPath(extra?.path || "(missing)");
    missingSummary.push(`- ${pLabel}: ${describeTargetRange(extra)} (not returned — exceeds max ${maxTargets} targets)`);
  }

  if (missingSummary.length > 0) {
    blocks.push(`\n[claude-turbo: INCOMPLETE batch — missing ranges:\n${missingSummary.join("\n")}\nRequest missing ranges with read_batch.]`);
  }

  const text = blocks.join("\n");
  return {
    text,
    rawChars: totalRawChars,
    compressedChars: text.length,
    truncated: anyTruncatedOrOmitted,
    // Never credit truncated or missing batches!
    symbolAvoidedChars: anyTruncatedOrOmitted ? 0 : symbolAvoidedChars,
    explicitRangeOnly: !hasSymbolTarget,
  };
}

// One-call compact git working-tree brief (omits lockfiles & lists modified symbols per file).
export function buildGitBrief(rootDir, options = {}) {
  const { includeDiff = true, maxChars = 6500 } = options;
  const cwd = path.resolve(rootDir || process.cwd());
  const run = (cmd) => {
    try {
      return execSync(cmd, { cwd, encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return "";
    }
  };

  const branch = run("git rev-parse --abbrev-ref HEAD");
  if (!branch) return "Not a git repository (or git unavailable).";

  const statusRaw = run("git status --short");
  const recentCommits = run("git log -n 3 --oneline");
  const lines = [`# Git Brief: ${path.basename(cwd)} (branch: ${branch})`];
  if (recentCommits) lines.push(`Recent commits:\n${recentCommits.split(/\r?\n/).map((l) => `  ${l}`).join("\n")}`);

  if (!statusRaw) {
    lines.push("Working tree clean.");
    return lines.join("\n");
  }

  const changedFiles = statusRaw.split(/\r?\n/).filter(Boolean);
  lines.push(`\nChanged files (${changedFiles.length}):`);
  for (const l of changedFiles.slice(0, 30)) lines.push(`  ${l}`);
  if (changedFiles.length > 30) lines.push(`  ... (+${changedFiles.length - 30} more)`);

  if (includeDiff) {
    const rawDiff = [run("git diff --cached"), run("git diff")].filter(Boolean).join("\n");
    if (rawDiff) {
      const chunks = rawDiff.split(/(?=^diff --git )/m).filter((c) => c.trim());
      const noisyRx = /(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|poetry\.lock|go\.sum|\.min\.js|\.min\.css|\.map|\.svg)$/i;
      lines.push("\nDiff summary (lockfiles omitted):");
      for (const ch of chunks) {
        const m = ch.match(/^diff --git a\/(.+?) b\/(.+)$/m);
        const file = m ? m[2] : "unknown";
        const adds = (ch.match(/^\+[^+]/gm) || []).length;
        const dels = (ch.match(/^-[^-]/gm) || []).length;
        if (noisyRx.test(file)) {
          lines.push(`  ${file}: +${adds} -${dels} [lockfile/generated omitted]`);
        } else {
          const hunks = (ch.match(/^@@ .+ @@.*$/gm) || []).slice(0, 5).map((h) => h.trim());
          lines.push(`  ${file}: +${adds} -${dels}`);
          for (const h of hunks) lines.push(`    ${h}`);
        }
      }
    }
  }

  const memLine = formatProjectMemoryLine(readProjectMemory(cwd));
  if (memLine) lines.push(`\n${memLine}`);

  let out = lines.join("\n");
  if (out.length > maxChars) {
    out = out.slice(0, maxChars - 60) + "\n... [git brief capped; inspect specific files with read_symbol]";
  }
  return out;
}
