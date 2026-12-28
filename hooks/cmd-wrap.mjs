#!/usr/bin/env node
// Executes a single whitelisted command (with optional --cwd), compresses noisy output cleanly,
// preserves exact exit code, and saves the full raw log to temp if truncated.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { compressOutput } from "../lib/cmd-compress.mjs";
import { getStateDir, loadConfig, recordMetric } from "../lib/config.mjs";

function savePrivateCommandLog(content) {
  const logsDir = path.join(getStateDir(), "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const logFile = path.join(logsDir, `cmd-${Date.now()}-${process.pid}.log`);
  fs.writeFileSync(logFile, content, { encoding: "utf8", mode: 0o600 });
  // Keep only the 10 most recent command logs so disk never fills up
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

function quoteForShell(arg) {
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(arg)) return arg;
  if (process.platform === "win32") {
    return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function parseArgs(argv) {
  let kind = "generic";
  let cwdDir = null;
  let sepIdx = -1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--kind" && argv[i + 1]) {
      kind = argv[i + 1];
      i++;
    } else if (argv[i] === "--cwd" && argv[i + 1]) {
      cwdDir = argv[i + 1];
      i++;
    } else if (argv[i] === "--") {
      sepIdx = i;
      break;
    }
  }
  const cmdParts = sepIdx >= 0 ? argv.slice(sepIdx + 1) : argv;
  return {
    kind,
    cwdDir,
    cmdParts,
    displayCommand: cmdParts.join(" ").trim(),
    shellCommand: cmdParts.map(quoteForShell).join(" ").trim(),
  };
}

function main() {
  const { kind, cwdDir, cmdParts, displayCommand, shellCommand } = parseArgs(process.argv.slice(2));
  if (!shellCommand) {
    process.stderr.write("[claude-turbo] cmd-wrap: no command specified\n");
    process.exit(1);
  }

  const cfg = loadConfig();
  const maxChars = cfg.bashCompression?.maxOutputChars ?? 8000;
  const maxLines = cfg.bashCompression?.maxOutputLines ?? 150;
  const saveFullLog = cfg.bashCompression?.saveFullLogOnTruncate ?? true;
  const execCwd = cwdDir ? path.resolve(process.cwd(), cwdDir) : process.cwd();

  let result = spawnSync(cmdParts[0], cmdParts.slice(1), {
    shell: false,
    cwd: execCwd,
    encoding: "utf8",
    maxBuffer: 25 * 1024 * 1024,
    env: process.env,
  });

  if (result.error && (result.error.code === "ENOENT" || result.error.code === "EINVAL")) {
    result = spawnSync(shellCommand, {
      shell: true,
      cwd: execCwd,
      encoding: "utf8",
      maxBuffer: 25 * 1024 * 1024,
      env: process.env,
    });
  }

  const exitCode = typeof result.status === "number" ? result.status : 1;
  const combined = [result.stdout || "", result.stderr || ""]
    .filter((s) => s.length > 0)
    .join(result.stdout && result.stderr && !result.stdout.endsWith("\n") ? "\n" : "");

  if (!combined.trim()) {
    process.exit(exitCode);
  }

  const compressed = compressOutput(combined, {
    kind,
    exitCode,
    maxChars,
    maxLines,
  });

  let finalOut = compressed.text;

  if ((compressed.truncated || compressed.savedTokensEst >= 150) && saveFullLog) {
    try {
      const logFile = savePrivateCommandLog(combined);
      if (compressed.truncated) {
        const logName = path.basename(logFile);
        finalOut += `\n[full output saved: ${logName} — use code-lens query_log(log_file="${logName}", mode="errors" or query="...") instead of reading raw log]`;
      }
    } catch {
      // ignore log failures
    }
  }

  if (compressed.savedTokensEst > 25) {
    recordMetric({
      kind: `bash_${kind}`,
      command: displayCommand.slice(0, 80),
      exitCode,
      rawTokens: Math.round(compressed.rawChars / 4),
      compressedTokens: Math.round(compressed.compressedChars / 4),
      savedTokens: compressed.savedTokensEst,
    });
  }

  process.stdout.write(finalOut + "\n", () => {
    process.exit(exitCode);
  });
}

main();
