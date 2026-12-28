#!/usr/bin/env node
// Packages claude-turbo into a clean, privacy-verified release archive (dist/claude-turbo-v<ver>.zip)
// plus SHA-256 checksum ready for GitHub Releases.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const VERSION = PKG.version || "1.0.0";

const EXCLUDE_DIRS = new Set([".git", "dist", "node_modules", ".vscode", ".idea"]);
const EXCLUDE_FILE_RX = /(?:\.zip|\.tgz|\.log|\.bak-.*|^\.claude-turbo-handoff\.md|^Thumbs\.db|^\.DS_Store)$/i;
const PERSONAL_PATH_RX = /(?:C:\\Users\\(?!<your|<user|YourUsername)[A-Za-z0-9._-]+|\/Users\/(?!<your|<user)[A-Za-z0-9._-]+)/i;

function copyTree(src, dest, textFiles = []) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (EXCLUDE_DIRS.has(ent.name)) continue;
      copyTree(path.join(src, ent.name), path.join(dest, ent.name), textFiles);
    } else if (ent.isFile()) {
      if (EXCLUDE_FILE_RX.test(ent.name)) continue;
      const s = path.join(src, ent.name);
      const d = path.join(dest, ent.name);
      fs.copyFileSync(s, d);
      if (!/\.(png|jpg|jpeg|webp|ico|woff2?)$/i.test(ent.name)) {
        textFiles.push(d);
      }
    }
  }
  return textFiles;
}

function main() {
  const distDir = path.join(ROOT, "dist");
  const stageDir = path.join(distDir, "claude-turbo");
  const zipName = `claude-turbo-v${VERSION}.zip`;
  const zipPath = path.join(distDir, zipName);

  if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  fs.mkdirSync(distDir, { recursive: true });

  const textFiles = copyTree(ROOT, stageDir);

  // Privacy guard: reject any hardcoded personal user paths in staged files (except test fixtures using fake names)
  const leaks = [];
  for (const f of textFiles) {
    const rel = path.relative(stageDir, f).replace(/\\/g, "/");
    if (rel.startsWith("test/")) continue;
    const raw = fs.readFileSync(f, "utf8");
    const m = raw.match(PERSONAL_PATH_RX);
    if (m) leaks.push(`${rel}: ${m[0]}`);
  }
  if (leaks.length > 0) {
    console.error("[ERROR] Refusing to package — detected hardcoded user path(s):");
    for (const l of leaks) console.error("  -", l);
    process.exit(1);
  }

  let res;
  if (process.platform === "win32") {
    res = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
      ],
      { encoding: "utf8" }
    );
  } else {
    res = spawnSync("zip", ["-rq", zipPath, "claude-turbo"], { cwd: distDir, encoding: "utf8" });
  }

  if (res.status !== 0) {
    console.error("Failed to create zip:", res.stderr || res.stdout);
    process.exit(1);
  }

  const zipBytes = fs.readFileSync(zipPath);
  const sha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");
  const shaPath = `${zipPath}.sha256`;
  fs.writeFileSync(shaPath, `${sha256}  ${zipName}\n`, "utf8");

  // Clean up temporary staging folder so dist/ contains only the release artifacts
  fs.rmSync(stageDir, { recursive: true, force: true });

  console.log(`✓ Packaged ${zipPath} (${(zipBytes.length / 1024).toFixed(1)} KB)`);
  console.log(`✓ SHA-256 : ${sha256}`);
  console.log(`✓ Privacy : 0 personal paths found across ${textFiles.length} staged files`);
}

main();
