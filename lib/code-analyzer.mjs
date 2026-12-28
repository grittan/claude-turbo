import fs from "node:fs";
import path from "node:path";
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
  let seenOpen = false;
  let inBlockComment = false;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;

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

      if (inSingle) {
        if (ch === "\\") { j++; continue; }
        if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        if (ch === "\\") { j++; continue; }
        if (ch === '"') inDouble = false;
        continue;
      }
      if (inBacktick) {
        if (ch === "\\") { j++; continue; }
        if (ch === "`") inBacktick = false;
        continue;
      }

      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        j++;
        continue;
      }
      if (ch === "'") { inSingle = true; continue; }
      if (ch === '"') { inDouble = true; continue; }
      if (ch === "`") { inBacktick = true; continue; }

      if (ch === "{") {
        depth++;
        seenOpen = true;
      } else if (ch === "}") {
        depth--;
        if (seenOpen && depth <= 0) {
          return i + 1; // 1-indexed
        }
      }
    }

    // Single-line statement without braces (e.g., arrow expression or type alias)
    if (!seenOpen && i > startIdx + 2) {
      return startIdx + 1;
    }
    if (!seenOpen && line.trimEnd().endsWith(";")) {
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
      return lastNonEmpty + 1; // 1-indexed
    }
    lastNonEmpty = i;
  }
  return lastNonEmpty + 1;
}

function cleanSig(line, maxLen = 110) {
  const s = line.trim().replace(/\s*\{\s*$/, "").replace(/\s+/g, " ");
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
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
        symbols.push({ kind: "class", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
        currentClass = m[1];
        currentClassEnd = endLine;
        continue;
      }
      if ((m = trimmed.match(/^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: "interface", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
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
      if ((m = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({ kind: "fn", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
        continue;
      }
      if (
        (m = trimmed.match(
          /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/
        ))
      ) {
        const endLine = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : lineNo;
        symbols.push({ kind: "fn", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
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
          symbols.push({
            kind: "method",
            name: `${currentClass}.${name}`,
            signature: cleanSig(trimmed),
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
        symbols.push({ kind: "class", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
        currentClass = m[1];
        currentClassEnd = endLine;
        continue;
      }
      if ((m = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/))) {
        const endLine = findIndentBlockEnd(lines, i);
        const indent = line.length - line.trimStart().length;
        const isMethod = currentClass && indent > 0 && lineNo <= currentClassEnd;
        symbols.push({
          kind: isMethod ? "method" : "fn",
          name: isMethod ? `${currentClass}.${m[1]}` : m[1],
          signature: cleanSig(trimmed),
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
          signature: cleanSig(trimmed),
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
        symbols.push({ kind: "fn", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
      } else if ((m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod)\s+([A-Za-z_]\w*)/))) {
        const endLine = trimmed.includes("{") ? findBraceBlockEnd(lines, i) : lineNo;
        symbols.push({ kind: m[1], name: m[2], signature: cleanSig(trimmed), startLine: lineNo, endLine });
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
          symbols.push({ kind: "fn", name: m[1], signature: cleanSig(trimmed), startLine: lineNo, endLine });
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

export function formatOutline(outline, maxChars = 6000) {
  const parts = [];
  parts.push(
    `# Outline: ${outline.filePath} (${outline.language}, ${outline.totalLines} lines, ${Math.round(outline.totalBytes / 1024 * 10) / 10} KB)`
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
    parts.push("Symbols: (none detected — use read_symbol with start_line/end_line or Read with offset/limit)");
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

  const outLines = [`# ${normalizeRelPath(filePath)} — ${headerNote}`];
  let chars = outLines[0].length;
  let truncated = false;

  for (let ln = from; ln <= to; ln++) {
    const formatted = `${ln}: ${lines[ln - 1]}`;
    if (chars + formatted.length + 1 > maxChars) {
      outLines.push(`... [truncated at L${ln - 1}/${to}; request narrower range]`);
      truncated = true;
      break;
    }
    outLines.push(formatted);
    chars += formatted.length + 1;
  }

  return {
    found: true,
    startLine: from,
    endLine: to,
    totalLines,
    truncated,
    text: outLines.join("\n"),
  };
}

function collectFiles(rootDir, { maxDepth = 4, maxFiles = 200 } = {}) {
  const isIgnored = loadGitignoreMatcher(rootDir);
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
        files.push({ rel, full });
      }
    }
  }

  walk(rootDir, "", 0);
  return { files, truncated, totalDirs };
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

  // Group by directory for compact, readable structure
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
        const stat = fs.statSync(f.full);
        if (stat.size <= 150_000) {
          const raw = fs.readFileSync(f.full, "utf8");
          const lc = raw.split(/\r?\n/).length;
          info += ` (${lc}L)`;
          if (includeSymbols && lc > 0) {
            const lang = detectLanguage(f.rel);
            if (!["text", "json", "yaml", "toml", "css", "html"].includes(lang)) {
              const out = extractOutline(raw, f.rel, { includeImports: false });
              const topSyms = out.symbols
                .filter((s) => !s.parent)
                .slice(0, 6)
                .map((s) => s.name);
              if (topSyms.length > 0) {
                const more = out.symbols.filter((s) => !s.parent).length > 6 ? ",…" : "";
                info += ` — ${topSyms.join(", ")}${more}`;
              }
            }
          }
        } else {
          info += ` (${Math.round(stat.size / 1024)}KB)`;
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
  return 0; // source code highest priority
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
    if (raw.includes("\0")) continue; // binary safeguard

    const lines = raw.split(/\r?\n/);
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 600) continue; // skip minified/generated mega-lines
      if (matcher.test(line)) {
        totalMatches++;
        if (shownMatches < maxResults) {
          const trimmed = line.trim();
          const snippet = trimmed.length > 140 ? trimmed.slice(0, 137) + "..." : trimmed;
          hits.push(`  L${i + 1}: ${snippet}`);
          shownMatches++;
        }
      }
    }
    if (hits.length > 0) {
      filesWithMatches++;
      grouped.push({ file: f.rel, hits });
    }
  }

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
