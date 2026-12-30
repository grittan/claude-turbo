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

export function checkDangerousBashCommand(command) {
  const trimmed = String(command || "").trim();
  if (!trimmed) return { action: "pass", reason: null };

  // Hard deny only truly catastrophic filesystem wipes (handles rm -rf / rm -fr / rm -r -f / sudo rm)
  if (
    /(?:^|[;&|]\s*)(?:sudo\s+)?rm\s+(?:-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*|-r\s+-f|-f\s+-r)\s+(?:--no-preserve-root\s+)?(?:\/\*?|~(?:\/\*)?|\$HOME(?:\/\*)?|%USERPROFILE%(?:\\\*)?)(?:\s+--no-preserve-root)?\s*(?:$|[;&|])/i.test(
      trimmed
    ) ||
    /(?:^|[;&|]\s*)(?:Remove-Item|del|rmdir|rd)\s+.*(?:-Recurse|\/s).*\s+(?:C:\\\*?|\/\*?|~)\s*(?:$|[;&|])/i.test(trimmed)
  ) {
    return { action: "deny", reason: "Blocked catastrophic recursive delete of root/home directory." };
  }

  // Polite confirmation (`ask`) for irreversible git, database, or remote-pipe-to-shell commands
  if (
    /(?:^|[;&|]\s*)git\s+push\s+(?:[^;&|]*(?:--force(?!-with-lease)|-f\b)[^;&|]*\b(?:main|master)\b|[^;&|]*\b(?:main|master)\b[^;&|]*(?:--force(?!-with-lease)|-f\b))/i.test(
      trimmed
    )
  ) {
    return { action: "ask", reason: "Force-push to main/master detected (tip: prefer --force-with-lease)." };
  }
  if (
    /(?:^|[;&|]\s*)git\s+(?:reset\s+--hard\b|clean\s+-[a-z]*(?:f[a-z]*d|d[a-z]*f)|checkout\s+--\s+\.\s*(?:$|[;&|]))/i.test(
      trimmed
    )
  ) {
    return { action: "ask", reason: "Destructive git working-tree discard detected — confirm before wiping uncommitted changes." };
  }
  if (/(?:curl|wget)\s+[^|]+\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/i.test(trimmed) || /(?:iwr|Invoke-WebRequest|Invoke-RestMethod)[^|]+\|\s*(?:iex|Invoke-Expression)\b/i.test(trimmed)) {
    return { action: "ask", reason: "Piping a remote script directly into a shell detected — confirm before executing." };
  }
  if (/\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i.test(trimmed)) {
    return { action: "ask", reason: "Destructive SQL DROP/TRUNCATE statement detected — confirm before executing." };
  }

  return { action: "pass", reason: null };
}
