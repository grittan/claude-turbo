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

const SAFE_TEMPLATE_RX = /(?:\.example|\.sample|\.template|\.dist|\.schema)$/i;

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
  { name: "AWS Access Key", rx: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Anthropic API Key", rx: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: "OpenAI API Key", rx: /\bsk-(?:proj|live)-[A-Za-z0-9_-]{24,}\b/ },
  { name: "GitHub Personal Access Token", rx: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: "Stripe Live Secret Key", rx: /\bsk_live_[A-Za-z0-9]{24,}\b/ },
  { name: "Slack Token", rx: /\bxox[baprs]-[0-9]{10,}-[A-Za-z0-9-]{16,}\b/ },
  { name: "Google API Key", rx: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Private Key Block", rx: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
];

export function scanTextForSecrets(text) {
  const s = String(text || "");
  if (s.length < 16 || s.length > 500_000) return [];
  const findings = [];
  for (const pat of SECRET_PATTERNS) {
    if (pat.rx.test(s)) {
      findings.push(pat.name);
    }
  }
  return findings;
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
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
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
      // Windows cmd-style switches (/s, /q, /f) — exact 2-char switch so Unix paths like /c/Users aren't matched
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
          i++; // skip flag argument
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
        // Bundled Unix short flags (e.g. -rf, -fr, -rvf, -iR)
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
    for (const a of subArgs) {
      if (a === "--") break;
      const lower = a.toLowerCase();
      if (lower === "--force-with-lease" || lower.startsWith("--force-with-lease=") || lower === "--force-if-includes") {
        continue;
      }
      if (lower === "--force" || lower === "-f" || (/^-[a-z]+$/i.test(a) && a.includes("f"))) {
        return { action: "ask", reason: "Force-push detected (tip: prefer --force-with-lease)." };
      }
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
  const trimmed = String(command || "").trim();
  if (!trimmed || depth > 3) return { action: "pass", reason: null };

  // Pipe-to-shell remote execution & destructive SQL
  if (
    /(?:curl|wget)\s+[^|]+\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i.test(trimmed) ||
    /(?:iwr|Invoke-WebRequest|Invoke-RestMethod)[^|]+\|\s*(?:iex|Invoke-Expression)\b/i.test(trimmed)
  ) {
    return { action: "ask", reason: "Piping a remote script directly into a shell detected — confirm before executing." };
  }
  if (/\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i.test(trimmed)) {
    return { action: "ask", reason: "Destructive SQL DROP/TRUNCATE statement detected — confirm before executing." };
  }

  let pendingAsk = null;
  const segments = splitShellSegments(trimmed);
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

    const gitRes = evaluateGitTokens(tokens, cmdIdx);
    if (gitRes?.action === "deny") return gitRes;
    if (gitRes?.action === "ask" && !pendingAsk) pendingAsk = gitRes;
  }

  return pendingAsk || { action: "pass", reason: null };
}

const SHELL_SENSITIVE_ACCESS_CMDS = new Set([
  "cat", "type", "get-content", "gc", "head", "tail", "more", "less",
  "bat", "nl", "awk", "sed", "grep", "egrep", "fgrep", "rg", "ag",
  "select-string", "sls", "findstr", "base64", "strings", "xxd", "od",
  "cut", "sort", "uniq", "tr", "wc", "jq", "yq",
  "cp", "copy", "copy-item", "cpi", "mv", "move", "move-item", "mi",
  "scp", "rsync", "dd", "tee", "source", ".", "export",
  "python", "python3", "node", "ruby", "perl", "php",
]);

function scanInlineCodeFileReads(command) {
  // Catch .NET `[IO.File]::ReadAllText('.env')`, `[System.IO.File]::ReadAllLines(".env")`,
  // Node `readFileSync('.env')`, Python `open('.env')`, etc.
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
  const trimmed = String(command || "").trim();
  if (!trimmed || depth > 3) return null;

  // 1. Check inline .NET / Node / Python file-read expressions (e.g. `[IO.File]::ReadAllText('.env')`)
  const inlineHit = scanInlineCodeFileReads(trimmed);
  if (inlineHit) return inlineHit;

  // 2. Check shell input redirection `< .env` anywhere in the command
  const redirRx = /<\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&><]+))/g;
  let rm;
  while ((rm = redirRx.exec(trimmed)) !== null) {
    const target = (rm[1] || rm[2] || rm[3] || "").trim();
    const sens = checkSensitiveFilePath(target);
    if (sens.sensitive) return sens;
  }

  // 3. Inspect every quote-aware piped/chained segment & unwrap nested subshells (`bash -c 'cat .env'`)
  const segments = splitShellSegments(trimmed);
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
      for (let i = cmdIdx + 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!tok) continue;
        // Handle key=value args like `dd if=.env` or `--file=.env` or `-Path:.env`
        const kvMatch = tok.match(/^(?:if|of|-+path|-+literalpath|-+file)[=:](.+)$/i);
        if (kvMatch) {
          const sens = checkSensitiveFilePath(kvMatch[1]);
          if (sens.sensitive) return sens;
          continue;
        }
        if (tok.startsWith("-")) continue;
        const sens = checkSensitiveFilePath(tok);
        if (sens.sensitive) return sens;
      }
    }
  }
  return null;
}
