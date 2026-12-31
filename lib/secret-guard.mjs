// Lightweight, high-precision secret & sensitive-file protection (<0.5ms per check).
// Never breaks normal coding — uses `ask` on sensitive reads/writes so users stay in control.

import path from "node:path";

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.staging",
  ".env.test",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".credentials.json",
  "credentials",
  "credentials.json",
  "service-account.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "auth.json",
  "token.json",
  "cookies.sqlite",
  "master.key",
]);

const SENSITIVE_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"]);

const SAFE_TEMPLATE_RX = /(?:\.example|\.sample|\.template|\.dist|\.schema)\*?$/i;

function globBasenameToRegExp(globBase) {
  let rx = "^";
  for (let i = 0; i < globBase.length; i++) {
    const ch = globBase[i];
    if (ch === "*") rx += "[^/]*";
    else if (ch === "?") rx += "[^/]";
    else if (ch === "[") {
      const close = globBase.indexOf("]", i + 1);
      if (close > i + 1) {
        rx += globBase.slice(i, close + 1);
        i = close;
      } else {
        rx += "\\[";
      }
    } else if ("\\^$+?.()|{}".includes(ch)) {
      rx += "\\" + ch;
    } else {
      rx += ch;
    }
  }
  return new RegExp(rx + "$", "i");
}

function matchesSensitiveGlobBasename(base) {
  if (!/[*?[\]]/.test(base)) return false;
  if (SAFE_TEMPLATE_RX.test(base)) return false;

  // Inspect the non-extension stem so generic extension globs like `*.json`, `*.yml`, `*.yaml`
  // NEVER false-positive on `secrets.json` / `secrets.yaml`, while name-targeting globs like
  // `.en*`, `.env*`, `secret*.json`, `id_rsa*` DO match.
  const lastDot = base.lastIndexOf(".");
  const isPureDotfile = base.startsWith(".") && lastDot === 0;
  const stem = isPureDotfile || lastDot <= 0 ? base : base.slice(0, lastDot);
  const stemLiterals = stem.replace(/[*?]|\[[^\]]*\]/g, "");
  const stemAlnumCount = stemLiterals.replace(/[^a-z0-9]/gi, "").length;
  if (stemLiterals.length < 2 || stemAlnumCount < 2) return false;

  let rx;
  try {
    rx = globBasenameToRegExp(base);
  } catch {
    return false;
  }
  for (const sensName of SENSITIVE_BASENAMES) {
    // POSIX rule: a dotfile (.env, .npmrc, etc.) is only matched if the glob explicitly starts with '.'
    if (sensName.startsWith(".") && !base.startsWith(".")) continue;
    if (rx.test(sensName)) return true;
  }
  return false;
}

export function checkSensitiveFilePath(filePath) {
  const raw = String(filePath || "").replace(/\\/g, "/");
  const lower = raw.toLowerCase();
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(base);

  if (SAFE_TEMPLATE_RX.test(base)) {
    return { sensitive: false, reason: null };
  }
  if (SENSITIVE_BASENAMES.has(base) || /^\.env\.[a-z0-9._-]+$/.test(base)) {
    return { sensitive: true, reason: `sensitive credential/environment file (${base})` };
  }
  if (matchesSensitiveGlobBasename(base)) {
    return { sensitive: true, reason: `glob matching sensitive credential/environment file (${base})` };
  }
  if (SENSITIVE_EXTS.has(ext)) {
    return { sensitive: true, reason: `private key / certificate file (${base})` };
  }
  if (
    /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube)\//.test(lower) ||
    /(?:^|\/)(?:\.claude\/\.credentials\.json|\.docker\/config\.json|\.config\/gh\/hosts\.yml)$/.test(lower)
  ) {
    return { sensitive: true, reason: `system credentials directory (${raw})` };
  }
  return { sensitive: false, reason: null };
}

// High-confidence live secret patterns (tuned for near-zero false positives on normal code)
const SECRET_PATTERNS = [
  { name: "AWS Access Key", rx: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "Anthropic API Key", rx: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{24,}\b/g },
  { name: "OpenAI API Key", rx: /\bsk-(?:proj|live)-[A-Za-z0-9_-]{24,}\b/g },
  { name: "GitHub Personal Access Token", rx: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { name: "Stripe Live Secret Key", rx: /\bsk_live_[A-Za-z0-9]{24,}\b/g },
  { name: "Slack Token", rx: /\bxox[baprs]-[0-9]{10,}-[A-Za-z0-9-]{16,}\b/g },
  { name: "Google API Key", rx: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "Private Key Block", rx: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----|$)/g },
];

export function scanTextForSecrets(text) {
  const s = String(text || "");
  if (s.length < 16 || s.length > 500_000) return [];
  const findings = [];
  for (const pat of SECRET_PATTERNS) {
    pat.rx.lastIndex = 0;
    if (pat.rx.test(s)) {
      findings.push(pat.name);
    }
    pat.rx.lastIndex = 0;
  }
  return findings;
}

// Redacts live tokens, PEM blocks, Bearer headers, URL creds (http/https/postgres/mysql/mongodb/redis/amqp/etc.),
// JSON quoted keys ("password": "..."), and unquoted KEY=/TOKEN=/SECRET=/PASSWORD= values (including spaces)
// in guaranteed linear O(N) time even on 1MB+ single lines.
export function redactSecrets(text) {
  let out = String(text || "");
  if (!out) return out;

  for (const pat of SECRET_PATTERNS) {
    pat.rx.lastIndex = 0;
    out = out.replace(pat.rx, `[REDACTED:${pat.name}]`);
    pat.rx.lastIndex = 0;
  }

  // Linear-time bounded keyword redaction: anchored on token boundary (never restarts mid-hyphenated word!)
  // and bounded to {0,48} chars on each side of the keyword to prevent quadratic backtracking.
  out = out.replace(
    /(^|[\s,;{([\]])(["']?)([A-Za-z0-9_.-]{0,48}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|APIKEY|PRIVATE_KEY)[A-Za-z0-9_.-]{0,48})\2(\s*[=:]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'([^'\r\n]*)'|([^\r\n]+))/gim,
    (match, prefix, keyQuote, keyName, sep, dqVal, sqVal, unqVal, offset, fullStr) => {
      // Never over-redact exception names like `KeyError: 'name'` or parser messages like `Unexpected token: }`
      if (/error$/i.test(keyName)) return match;
      if (sep.includes(":") && keyName.toLowerCase() === "token") {
        const before = fullStr.slice(Math.max(0, offset - 20), offset + prefix.length);
        if (/\bunexpected\s+$/i.test(before)) return match;
      }

      if (dqVal !== undefined) {
        if (dqVal.startsWith("[REDACTED")) return match;
        return `${prefix}${keyQuote}${keyName}${keyQuote}${sep}"[REDACTED]"`;
      }
      if (sqVal !== undefined) {
        if (sqVal.startsWith("[REDACTED")) return match;
        return `${prefix}${keyQuote}${keyName}${keyQuote}${sep}'[REDACTED]'`;
      }
      const rawUnq = unqVal || "";
      if (rawUnq.trimStart().startsWith("[REDACTED")) return match;
      // For `:` (YAML/inline JSON), stop before closing `}`, `]`, or `,` if present; for `=`, redact to EOL (incl. spaces!)
      if (sep.includes(":")) {
        const mEnd = rawUnq.match(/^([^\r\n,}\]]+)(.*)$/);
        if (mEnd) {
          return `${prefix}${keyQuote}${keyName}${keyQuote}${sep}[REDACTED]${mEnd[2]}`;
        }
      }
      return `${prefix}${keyQuote}${keyName}${keyQuote}${sep}[REDACTED]`;
    }
  );

  // Redact secret URL query parameters (`?token=x`, `&api_key=x`, `&password=x`, `&client_secret=x`)
  out = out.replace(
    /([?&])([A-Za-z0-9_.-]{0,32}(?:key|token|secret|password|passwd|apikey|auth|credential)[A-Za-z0-9_.-]{0,32})=([^&#\s"'\r\n]+)/gi,
    (m, sep, name, val) => (val.startsWith("[REDACTED") ? m : `${sep}${name}=[REDACTED]`)
  );

  // Redact space-separated CLI secret flags (`--password x`, `--token "ab\"cd"`, `--api-key xyz`)
  out = out.replace(
    /(^|[\s;&|(])(--[A-Za-z0-9_-]{0,32}(?:password|passwd|token|secret|api-?key|private-?key|credential)[A-Za-z0-9_-]{0,32})(\s+)(?:"((?:\\.|[^"\\\r\n])*)"|'([^'\r\n]*)'|([^\s"'&|;\r\n]+))/gi,
    (m, prefix, flag, sp, dq, sq, unq) => {
      if (dq !== undefined) return dq.startsWith("[REDACTED") ? m : `${prefix}${flag}${sp}"[REDACTED]"`;
      if (sq !== undefined) return sq.startsWith("[REDACTED") ? m : `${prefix}${flag}${sp}'[REDACTED]'`;
      if (unq.startsWith("-") || unq.startsWith("[REDACTED")) return m;
      return `${prefix}${flag}${sp}[REDACTED]`;
    }
  );

  // Redact Authorization: Bearer/Basic/Token headers
  out = out.replace(/(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s"'\r\n]+/gi, "$1[REDACTED]");
  // Redact user:pass@host (and redis://:pass@host) credentials across http, https, postgres, mysql, mongodb, redis, amqp, etc.
  out = out.replace(
    /([a-z][a-z0-9+.-]{1,20}:\/\/[^:\s/@"'`]{0,64}:)(?!\[REDACTED\])[^@\s/"'`]{1,256}(@)/gi,
    "$1[REDACTED]$2"
  );
  return out;
}

const HEREDOC_SHELL_RX =
  /(?:^|[;&|]\s*)(?:sudo\s+|env\s+)?(?:bash|sh|zsh|dash|ash|ksh|fish|powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?|eval|source|\.)(?:\s|$)|\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash|ash|ksh|powershell(?:\.exe)?|pwsh(?:\.exe)?|iex|Invoke-Expression)\b/i;

// Strip non-shell heredoc bodies (e.g. `cat > notes.md <<'E'\nrm -rf /\nE`) so documentation text
// is never misread as executable shell commands, while KEEPING heredoc bodies fed to a shell (`bash <<E`).
function preprocessHeredocs(command) {
  const s = String(command || "");
  if (!s.includes("<<")) return s;
  const lines = s.split(/\r?\n/);
  const outLines = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    outLines.push(line);

    // Find heredoc markers `<<` or `<<-` (not `<<<` here-string) outside quotes on this line
    const markers = [];
    let inSingle = false;
    let inDouble = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (inSingle) { if (ch === "'") inSingle = false; continue; }
      if (inDouble) { if (ch === "\\" && line[j + 1]) { j++; continue; } if (ch === '"') inDouble = false; continue; }
      if (ch === "'") { inSingle = true; continue; }
      if (ch === '"') { inDouble = true; continue; }
      if (ch === "<" && line[j + 1] === "<" && line[j + 2] !== "<") {
        const rest = line.slice(j + 2);
        const m = rest.match(/^(-)?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z0-9_.-]+))/);
        if (m) {
          markers.push({ stripTabs: Boolean(m[1]), delim: m[2] || m[3] || m[4] });
          j += 1 + m[0].length;
        }
      }
    }
    if (markers.length === 0) continue;

    const feedsShell = HEREDOC_SHELL_RX.test(line);
    for (const mk of markers) {
      while (i + 1 < lines.length) {
        i++;
        const bodyLine = lines[i];
        const candidate = mk.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine;
        if (candidate === mk.delim || candidate.trim() === mk.delim) {
          break;
        }
        if (feedsShell) {
          outLines.push(bodyLine);
        }
      }
    }
  }
  return outLines.join("\n");
}

// Extract executable command substitutions: `$(...)` (outside single quotes) and backticks `` `...` ``
function extractCommandSubstitutions(command) {
  const s = String(command || "");
  const subs = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];

    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\\" && next) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "$" && next === "(") {
      // Find matching ')' respecting nested parens & quotes
      let depth = 1;
      let j = i + 2;
      let subSingle = false;
      let subDouble = false;
      while (j < s.length && depth > 0) {
        const c = s[j];
        if (subSingle) { if (c === "'") subSingle = false; j++; continue; }
        if (subDouble) { if (c === "\\" && s[j + 1]) { j += 2; continue; } if (c === '"') subDouble = false; j++; continue; }
        if (c === "\\" && s[j + 1]) { j += 2; continue; }
        if (c === "'") subSingle = true;
        else if (c === '"') subDouble = true;
        else if (c === "(") depth++;
        else if (c === ")") depth--;
        j++;
      }
      if (depth === 0) {
        const inner = s.slice(i + 2, j - 1).trim();
        if (inner) subs.push(inner);
        i = j - 1;
      }
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < s.length && s[j] !== "`") {
        if (s[j] === "\\" && s[j + 1]) j += 2;
        else j++;
      }
      if (j < s.length) {
        const inner = s.slice(i + 1, j).trim();
        if (inner) subs.push(inner);
        i = j;
      }
    }
  }
  return subs;
}

function stripOuterGroupings(seg) {
  let s = String(seg || "").trim();
  while (s.length >= 2) {
    if (s.startsWith("(") && s.endsWith(")")) {
      // Verify the leading '(' matches the trailing ')'
      let depth = 0;
      let inS = false;
      let inD = false;
      let matchesEnd = true;
      for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inS) { if (c === "'") inS = false; continue; }
        if (inD) { if (c === "\\" && s[i + 1]) { i++; continue; } if (c === '"') inD = false; continue; }
        if (c === "'") inS = true;
        else if (c === '"') inD = true;
        else if (c === "(") depth++;
        else if (c === ")") {
          depth--;
          if (depth === 0 && i < s.length - 1) { matchesEnd = false; break; }
        }
      }
      if (matchesEnd && depth === 0) {
        s = s.slice(1, -1).trim();
        continue;
      }
    }
    if (s.startsWith("{") && s.endsWith("}")) {
      s = s.slice(1, -1).trim();
      continue;
    }
    break;
  }
  // Also strip unbalanced leading '(' or trailing ')' left after splitting `(a && b)` on `&&`
  while (/^\(\s*/.test(s) && !s.includes(")")) s = s.replace(/^\(\s*/, "");
  while (/\s*\)$/.test(s) && !s.includes("(")) s = s.replace(/\s*\)$/, "");
  while (/^\{\s+/.test(s) && !s.includes("}")) s = s.replace(/^\{\s+/, "");
  while (/\s*\}$/.test(s) && !s.includes("{")) s = s.replace(/\s*\}$/, "");
  return s.trim();
}

// Quote-aware command splitter (splits on &&, ||, ;, |, newlines outside quotes)
function splitShellSegments(command) {
  const s = String(command || "");
  const segments = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;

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

    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      const cleaned = stripOuterGroupings(cur);
      if (cleaned) segments.push(cleaned);
      cur = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      const cleaned = stripOuterGroupings(cur);
      if (cleaned) segments.push(cleaned);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const cleaned = stripOuterGroupings(cur);
  if (cleaned) segments.push(cleaned);
  return segments;
}

// Quote-aware tokenizer that preserves Windows backslashes (e.g. C:\, $env:USERPROFILE\Documents)
export function tokenizeShellCommand(segment) {
  const s = String(segment || "");
  const tokens = [];
  let cur = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];

    if (inSingle) {
      if (ch === "'") { inSingle = false; continue; }
      cur += ch;
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && next === '"') { cur += '"'; i++; hasToken = true; continue; }
      if (ch === '"') { inDouble = false; continue; }
      cur += ch;
      hasToken = true;
      continue;
    }

    if (ch === "'") { inSingle = true; hasToken = true; continue; }
    if (ch === '"') { inDouble = true; hasToken = true; continue; }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

const SUBSHELL_CMDS = new Set([
  "bash", "sh", "zsh", "dash", "ash", "ksh", "fish",
  "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
]);

function extractSubshellPayload(tokens, cmdIdx) {
  const cmd = (tokens[cmdIdx] || "").toLowerCase().replace(/^.*[\\/]/, "");
  if (!SUBSHELL_CMDS.has(cmd)) return null;
  for (let i = cmdIdx + 1; i < tokens.length; i++) {
    const t = tokens[i].toLowerCase();
    if (
      t === "-c" ||
      t === "/c" ||
      t === "-command" ||
      t === "-com" ||
      (t.startsWith("-") && !t.startsWith("--") && /^-[a-z]*c$/i.test(t))
    ) {
      const rest = tokens.slice(i + 1).join(" ").trim();
      return rest || null;
    }
  }
  return null;
}

function skipCommandPrefixes(tokens) {
  let idx = 0;
  while (
    idx < tokens.length &&
    (/^(?:sudo|env|command|time|nice|nohup|exec)$/i.test(tokens[idx]) ||
      /^[A-Za-z_]\w*=/.test(tokens[idx]) ||
      tokens[idx] === "&")
  ) {
    idx++;
  }
  return idx;
}

const DELETE_CMDS = new Set(["rm", "remove-item", "ri", "del", "erase", "rmdir", "rd"]);

const ROOT_OR_HOME_DELETE_RX =
  /^(?:\/+\*?|\*|\\+\*?|[a-z]:[\\/]*\*?|\/[a-z](?:\/\*?)?|~(?:[\\/]\*?)?|\$home(?:[\\/]\*?)?|\$\{home\}(?:[\\/]\*?)?|\$env:(?:userprofile|home)(?:[\\/]\*?)?|%userprofile%(?:[\\/]\*?)?|[a-z]:[\\/]users[\\/]?|\/[a-z]\/users\/?|\/(?:users|home)\/?)$/i;

const HOME_SUBFOLDER_DELETE_RX =
  /^(?:~[\\/].+|\$home[\\/].+|\$\{home\}[\\/].+|\$env:(?:userprofile|home)[\\/].+|%userprofile%[\\/].+|[a-z]:[\\/]users[\\/].+|\/[a-z]\/users\/.+|\/mnt\/[a-z]\/users\/.+|\/(?:users|home)\/.+)$/i;

function evaluateDeleteTokens(tokens, cmdIdx) {
  const cmd = (tokens[cmdIdx] || "").toLowerCase().replace(/\.exe$/, "");
  if (!DELETE_CMDS.has(cmd)) return null;

  let hasRecursive = false;
  let hasForce = false;
  const targets = [];
  let afterDashDash = false;
  const skipValueFlags = new Set(["-include", "-exclude", "-filter", "-erroraction", "-ea", "-warningaction", "-wa"]);

  for (let i = cmdIdx + 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (!afterDashDash && tok === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash) {
      if (/^\/[sfq]$/i.test(tok)) {
        if (tok.toLowerCase() === "/s") hasRecursive = true;
        else hasForce = true;
        continue;
      }
      if (tok.startsWith("--")) {
        const lower = tok.toLowerCase();
        if (lower === "--recursive") hasRecursive = true;
        else if (lower === "--force") hasForce = true;
        continue;
      }
      if (tok.startsWith("-") && tok.length > 1) {
        const lower = tok.toLowerCase();
        if (skipValueFlags.has(lower)) {
          i++;
          continue;
        }
        const [flagRaw, valRaw] = lower.slice(1).split(":");
        const isExplicitFalse = valRaw === "$false" || valRaw === "false" || valRaw === "0";
        if (flagRaw === "path" || flagRaw === "literalpath" || flagRaw === "lp" || flagRaw === "p") {
          if (valRaw) targets.push(tok.slice(tok.indexOf(":") + 1).replace(/^["']|["']$/g, ""));
          continue;
        }
        if (flagRaw === "confirm" || flagRaw === "whatif" || flagRaw === "verbose" || flagRaw === "debug") {
          continue;
        }
        if (flagRaw === "r" || /^rec(?:u(?:r(?:s(?:e|ive)?)?)?)?$/.test(flagRaw)) {
          if (!isExplicitFalse) hasRecursive = true;
          continue;
        }
        if (flagRaw === "f" || /^fo(?:r(?:c(?:e)?)?)?$/.test(flagRaw)) {
          if (!isExplicitFalse) hasForce = true;
          continue;
        }
        if (/^[a-z]+$/i.test(flagRaw)) {
          if (flagRaw.includes("r")) hasRecursive = true;
          if (flagRaw.includes("f")) hasForce = true;
          continue;
        }
        continue;
      }
    }
    targets.push(tok.replace(/^["']|["']$/g, ""));
  }

  if (!hasRecursive) return null;

  for (const t of targets) {
    if (ROOT_OR_HOME_DELETE_RX.test(t)) {
      return { action: "deny", reason: `Blocked catastrophic recursive delete of root/home directory (${t}).` };
    }
  }
  for (const t of targets) {
    if (HOME_SUBFOLDER_DELETE_RX.test(t)) {
      return {
        action: "ask",
        reason: `Recursive ${hasForce ? "forced " : ""}delete inside home/user directory (${t}) — confirm before deleting.`,
      };
    }
  }
  return null;
}

function evaluateFindTokens(tokens, cmdIdx) {
  const cmd = (tokens[cmdIdx] || "").toLowerCase().replace(/\.exe$/, "");
  if (cmd !== "find") return null;

  const paths = [];
  let i = cmdIdx + 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "-H" || t === "-L" || t === "-P") { i++; continue; }
    if (t.startsWith("-") || t === "!" || t === "(" || t === ",") break;
    paths.push(t.replace(/^["']|["']$/g, ""));
    i++;
  }
  const exprTokens = tokens.slice(i);
  let hasDestructiveAction = exprTokens.some((t) => t === "-delete");
  if (!hasDestructiveAction) {
    for (let k = 0; k < exprTokens.length - 1; k++) {
      if ((exprTokens[k] === "-exec" || exprTokens[k] === "-execdir") && /^(?:rm|unlink|shred)$/i.test(exprTokens[k + 1])) {
        hasDestructiveAction = true;
        break;
      }
    }
  }
  if (!hasDestructiveAction) return null;

  for (const p of paths) {
    if (ROOT_OR_HOME_DELETE_RX.test(p)) {
      return { action: "deny", reason: `Blocked catastrophic find -delete on root/home directory (${p}).` };
    }
  }
  for (const p of paths) {
    if (HOME_SUBFOLDER_DELETE_RX.test(p)) {
      return { action: "ask", reason: `Destructive find -delete inside home/user directory (${p}) — confirm before deleting.` };
    }
  }
  return null;
}

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--exec-path", "--list-cmds",
]);

function evaluateGitTokens(tokens, cmdIdx) {
  const cmd = (tokens[cmdIdx] || "").toLowerCase().replace(/\.exe$/, "");
  if (cmd !== "git") return null;

  let i = cmdIdx + 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!t.startsWith("-")) break;
    const lower = t.toLowerCase();
    if (!t.includes("=") && (t === "-C" || GIT_GLOBAL_VALUE_FLAGS.has(lower))) {
      i += 2;
      continue;
    }
    i++;
  }
  const subcmd = (tokens[i] || "").toLowerCase();
  const subArgs = tokens.slice(i + 1);

  if (subcmd === "push") {
    let hasLease = false;
    let forceRefspec = null;
    for (const a of subArgs) {
      if (a === "--") break;
      const lower = a.toLowerCase();
      if (lower === "--force-with-lease" || lower.startsWith("--force-with-lease=") || lower === "--force-if-includes") {
        hasLease = true;
        continue;
      }
      if (lower === "--force" || lower === "-f" || (/^-[a-z]+$/i.test(a) && a.includes("f"))) {
        return { action: "ask", reason: "Force-push detected (tip: prefer --force-with-lease)." };
      }
      // Catch forced refspec syntax: `git push origin +main` or `git push origin +HEAD:main`
      if (!a.startsWith("-") && /^\+\S+/.test(a)) {
        forceRefspec = a;
      }
    }
    if (forceRefspec && !hasLease) {
      return { action: "ask", reason: `Force-push via '+' refspec detected (${forceRefspec}) — tip: prefer --force-with-lease.` };
    }
  } else if (subcmd === "reset") {
    if (subArgs.some((a) => a === "--hard")) {
      return { action: "ask", reason: "Destructive git reset --hard detected — confirm before wiping uncommitted changes." };
    }
  } else if (subcmd === "clean") {
    let hasF = false;
    let hasD = false;
    for (const a of subArgs) {
      if (a === "--") break;
      if (a === "--force") hasF = true;
      else if (a.startsWith("-") && !a.startsWith("--")) {
        if (a.includes("f")) hasF = true;
        if (a.includes("d")) hasD = true;
      }
    }
    if (hasF && hasD) {
      return { action: "ask", reason: "Destructive git clean -fd detected — confirm before deleting untracked files." };
    }
  } else if (subcmd === "checkout") {
    const ddIdx = subArgs.indexOf("--");
    if (ddIdx >= 0 && subArgs.slice(ddIdx + 1).includes(".")) {
      return { action: "ask", reason: "Destructive git checkout -- . detected — confirm before discarding uncommitted changes." };
    }
  }
  return null;
}

export function checkDangerousBashCommand(command, depth = 0) {
  const cleanedCmd = preprocessHeredocs(command).trim();
  if (!cleanedCmd || depth > 3) return { action: "pass", reason: null };

  // Pipe-to-shell remote execution & destructive SQL
  if (
    /(?:curl|wget)\s+[^|]+\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i.test(cleanedCmd) ||
    /(?:iwr|Invoke-WebRequest|Invoke-RestMethod)[^|]+\|\s*(?:iex|Invoke-Expression)\b/i.test(cleanedCmd)
  ) {
    return { action: "ask", reason: "Piping a remote script directly into a shell detected — confirm before executing." };
  }
  if (/\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i.test(cleanedCmd)) {
    return { action: "ask", reason: "Destructive SQL DROP/TRUNCATE statement detected — confirm before executing." };
  }

  let pendingAsk = null;

  // Check executable command substitutions `$(...)` and backticks `` `...` ``
  for (const sub of extractCommandSubstitutions(cleanedCmd)) {
    const subRes = checkDangerousBashCommand(sub, depth + 1);
    if (subRes.action === "deny") return subRes;
    if (subRes.action === "ask" && !pendingAsk) pendingAsk = subRes;
  }

  const segments = splitShellSegments(cleanedCmd);
  for (const seg of segments) {
    const tokens = tokenizeShellCommand(seg);
    if (tokens.length === 0) continue;
    const cmdIdx = skipCommandPrefixes(tokens);
    if (cmdIdx >= tokens.length) continue;

    // Unwrap nested subshells (`bash -c '...'`, `powershell -c "..."`, `cmd /c ...`)
    const nested = extractSubshellPayload(tokens, cmdIdx);
    if (nested) {
      const subRes = checkDangerousBashCommand(nested, depth + 1);
      if (subRes.action === "deny") return subRes;
      if (subRes.action === "ask" && !pendingAsk) pendingAsk = subRes;
    }

    const delRes = evaluateDeleteTokens(tokens, cmdIdx);
    if (delRes?.action === "deny") return delRes;
    if (delRes?.action === "ask" && !pendingAsk) pendingAsk = delRes;

    const findRes = evaluateFindTokens(tokens, cmdIdx);
    if (findRes?.action === "deny") return findRes;
    if (findRes?.action === "ask" && !pendingAsk) pendingAsk = findRes;

    const gitRes = evaluateGitTokens(tokens, cmdIdx);
    if (gitRes?.action === "deny") return gitRes;
    if (gitRes?.action === "ask" && !pendingAsk) pendingAsk = gitRes;
  }

  return pendingAsk || { action: "pass", reason: null };
}

const SHELL_SENSITIVE_ACCESS_CMDS = new Set([
  "cat", "type", "get-content", "gc", "head", "tail", "more", "less",
  "bat", "nl", "awk", "gawk", "mawk", "sed", "grep", "egrep", "fgrep", "rg", "ag",
  "select-string", "sls", "findstr", "base64", "strings", "xxd", "od",
  "cut", "sort", "uniq", "tr", "wc", "jq", "yq",
  "cp", "copy", "copy-item", "cpi", "mv", "move", "move-item", "mi",
  "scp", "rsync", "dd", "tee", "source", ".", "export",
  "python", "python3", "node", "ruby", "perl", "php",
]);

// Commands whose FIRST positional argument is a filter/program/pattern expression, NOT a file path
// (prevents false positives like `jq .data.key x.json` or `grep '.key' app.js`).
const EXPRESSION_FIRST_CMDS = new Set([
  "jq", "yq", "awk", "gawk", "mawk", "sed", "grep", "egrep", "fgrep", "rg", "ag", "select-string", "sls", "findstr",
]);

const EXPR_CMD_SKIP_1_LONG_FLAGS = new Set([
  "--regexp", "--expression", "-pattern", "--max-count", "--glob", "--iglob",
  "--type", "--type-not", "--assign", "--indent", "--output-format",
  "--after-context", "--before-context", "--context",
]);

// Strictly per-command short value-taking flags (e.g. `awk -v` takes a value, `grep -v` does NOT;
// `rg -t` takes a value, `grep -t` does NOT).
const CMD_SHORT_VALUE_FLAGS = {
  grep: new Set(["-A", "-B", "-C", "-e", "-m", "-d", "-D"]),
  egrep: new Set(["-A", "-B", "-C", "-e", "-m", "-d", "-D"]),
  fgrep: new Set(["-A", "-B", "-C", "-e", "-m", "-d", "-D"]),
  rg: new Set(["-A", "-B", "-C", "-e", "-m", "-g", "-t", "-T", "-M", "-E", "-j", "-d"]),
  ag: new Set(["-A", "-B", "-C", "-G", "-m", "-W"]),
  awk: new Set(["-F", "-v"]),
  gawk: new Set(["-F", "-v"]),
  mawk: new Set(["-F", "-v"]),
  sed: new Set(["-e"]),
  jq: new Set([]),
  yq: new Set(["-o", "-p"]),
  findstr: new Set(["/c", "/g", "/f", "/d"]),
  "select-string": new Set([]),
  sls: new Set([]),
};

const EXPR_CMD_FILE_VALUE_FLAGS = new Set(["-f", "--from-file", "--file", "-path", "-literalpath"]);

const EXPR_CMD_SKIP_2_FLAGS = new Set([
  "--arg", "--argjson", "--slurpfile", "--rawfile", "--argfile",
]);

const EXPR_CMD_SPECIFIES_EXPR_FLAGS = new Set([
  "-e", "--regexp", "--expression", "-pattern", "-f", "--from-file", "--file",
]);

function extractCandidateFileArgs(cmd, tokens, cmdIdx) {
  const args = tokens.slice(cmdIdx + 1);
  if (!EXPRESSION_FIRST_CMDS.has(cmd)) {
    const out = [];
    for (const tok of args) {
      if (!tok) continue;
      const kvMatch = tok.match(/^(?:if|of|-+path|-+literalpath|-+file)[=:](.+)$/i);
      if (kvMatch) { out.push(kvMatch[1]); continue; }
      if (tok.startsWith("-")) continue;
      out.push(tok);
    }
    return out;
  }

  let exprAlreadySupplied = false;
  let afterDashDash = false;
  const positional = [];
  const fileFlagArgs = [];
  const shortValFlags = CMD_SHORT_VALUE_FLAGS[cmd] || new Set();

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === undefined || tok === null) continue;
    if (!afterDashDash && tok === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      const rawFlag = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
      const flagName = rawFlag.toLowerCase();
      const flagVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : null;

      if (EXPR_CMD_SPECIFIES_EXPR_FLAGS.has(flagName)) exprAlreadySupplied = true;

      // Flags whose argument is itself a file path (`-f .env`, `-Path .env`, `--from-file .env`)
      if (EXPR_CMD_FILE_VALUE_FLAGS.has(flagName)) {
        if (flagVal) fileFlagArgs.push(flagVal);
        else if (args[i + 1]) { fileFlagArgs.push(args[i + 1]); i++; }
        continue;
      }
      if (EXPR_CMD_SKIP_2_FLAGS.has(flagName)) {
        if (flagName === "--slurpfile" || flagName === "--rawfile" || flagName === "--argfile") {
          if (args[i + 2]) fileFlagArgs.push(args[i + 2]);
        }
        i += 2;
        continue;
      }
      if (EXPR_CMD_SKIP_1_LONG_FLAGS.has(flagName)) {
        if (flagVal === null && args[i + 1] !== undefined) i++;
        continue;
      }
      // Strictly per-command short value flags (case-sensitive!)
      if (shortValFlags.has(rawFlag)) {
        if (flagVal === null && args[i + 1] !== undefined) i++;
        continue;
      }
      continue;
    }
    // Preserve empty string tokens (`""` / `''`) so `grep '' .env` counts `""` as the pattern, not `.env`!
    positional.push(tok);
  }

  // First positional arg is the jq/awk/sed/grep expression when not supplied via -e/-f/-Pattern
  const filePositionals = (exprAlreadySupplied ? positional : positional.slice(1)).filter(Boolean);
  return [...fileFlagArgs, ...filePositionals];
}

function scanInlineCodeFileReads(command) {
  const callRx =
    /(?:\[(?:System\.)?IO\.(?:File|FileInfo|StreamReader)\]::\w+|\b(?:readFileSync|readFile|createReadStream|open|read_text|read_bytes|Get-Content)\b)\s*\(([^)]*)\)/gi;
  let m;
  while ((m = callRx.exec(command)) !== null) {
    const argBlock = m[1] || "";
    const litRx = /'([^']+)'|"([^"]+)"|([^\s,)]+)/g;
    let lm;
    while ((lm = litRx.exec(argBlock)) !== null) {
      const candidate = (lm[1] || lm[2] || lm[3] || "").trim();
      if (!candidate) continue;
      const sens = checkSensitiveFilePath(candidate);
      if (sens.sensitive) return sens;
    }
  }
  return null;
}

export function detectSensitiveShellAccess(command, depth = 0) {
  const cleanedCmd = preprocessHeredocs(command).trim();
  if (!cleanedCmd || depth > 3) return null;

  // 1. Check executable command substitutions `$(cat .env)` and backticks `` `cat .env` ``
  for (const sub of extractCommandSubstitutions(cleanedCmd)) {
    const subHit = detectSensitiveShellAccess(sub, depth + 1);
    if (subHit) return subHit;
  }

  // 2. Check inline .NET / Node / Python file-read expressions (e.g. `[IO.File]::ReadAllText('.env')`)
  const inlineHit = scanInlineCodeFileReads(cleanedCmd);
  if (inlineHit) return inlineHit;

  // 3. Check shell input redirection `< .env` anywhere in the command (skip `<<` heredocs!)
  const redirRx = /(?<!<)<(?!<)\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&><]+))/g;
  let rm;
  while ((rm = redirRx.exec(cleanedCmd)) !== null) {
    const target = (rm[1] || rm[2] || rm[3] || "").trim();
    const sens = checkSensitiveFilePath(target);
    if (sens.sensitive) return sens;
  }

  // 4. Inspect every quote-aware piped/chained segment & unwrap nested subshells (`bash -c 'cat .env'`)
  const segments = splitShellSegments(cleanedCmd);
  for (const seg of segments) {
    const tokens = tokenizeShellCommand(seg);
    if (tokens.length === 0) continue;
    const cmdIdx = skipCommandPrefixes(tokens);
    if (cmdIdx >= tokens.length) continue;

    const nested = extractSubshellPayload(tokens, cmdIdx);
    if (nested) {
      const subHit = detectSensitiveShellAccess(nested, depth + 1);
      if (subHit) return subHit;
    }

    const cmd = (tokens[cmdIdx] || "").toLowerCase().replace(/\.exe$/, "");

    // Catch curl / wget / Invoke-RestMethod / Invoke-WebRequest uploading or reading a sensitive file
    if (cmd === "curl" || cmd === "wget" || cmd === "iwr" || cmd === "irm" || cmd === "invoke-webrequest" || cmd === "invoke-restmethod") {
      for (let i = cmdIdx + 1; i < tokens.length; i++) {
        const tok = tokens[i];
        const atIdx = tok.indexOf("@");
        if (atIdx >= 0) {
          const candidate = tok.slice(atIdx + 1).replace(/^["']|["']$/g, "");
          const sens = checkSensitiveFilePath(candidate);
          if (sens.sensitive) return sens;
        }
        const eqIdx = tok.indexOf("=");
        if (eqIdx > 0 && /^--?(?:post-file|infile|body|data|config)/i.test(tok.slice(0, eqIdx))) {
          const sens = checkSensitiveFilePath(tok.slice(eqIdx + 1));
          if (sens.sensitive) return sens;
        }
        if (/^(?:-infile|--post-file)$/i.test(tok) && tokens[i + 1]) {
          const sens = checkSensitiveFilePath(tokens[i + 1]);
          if (sens.sensitive) return sens;
        }
      }
      continue;
    }

    if (SHELL_SENSITIVE_ACCESS_CMDS.has(cmd)) {
      const candidates = extractCandidateFileArgs(cmd, tokens, cmdIdx);
      for (const tok of candidates) {
        const sens = checkSensitiveFilePath(tok);
        if (sens.sensitive) return sens;
      }
    }
  }
  return null;
}
