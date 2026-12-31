import fs from "node:fs";
import path from "node:path";

export const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".vite",
  "coverage",
  ".nyc_output",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  "env",
  "target",
  "vendor",
  "bin",
  "obj",
  ".idea",
  ".vs",
  ".gradle",
  "Pods",
  ".terraform",
]);

export const NOISY_FILE_NAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "cargo.lock",
  "poetry.lock",
  "pipfile.lock",
  "composer.lock",
  "gemfile.lock",
  "go.sum",
  "flake.lock",
]);

// Media files Claude natively views via Read (images & PDFs) — skipped by text-search walkers, NEVER blocked on Read!
export const VIEWABLE_MEDIA_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".pdf",
]);

export const BINARY_OR_GENERATED_EXTS = new Set([
  ".ico", ".psd",
  ".mp4", ".mov", ".avi", ".mkv", ".webm", ".mp3", ".wav", ".ogg", ".flac",
  ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".obj", ".o", ".a", ".lib", ".pdb",
  ".class", ".jar", ".war", ".pyc", ".pyo", ".wasm",
  ".sqlite", ".sqlite3", ".db",
  ".map", ".tsbuildinfo",
]);

export function normalizeRelPath(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

const PROJECT_BUILD_DIRS = new Set(["dist", "build", "target"]);
const ALWAYS_NOISY_DIRS = new Set(["node_modules", ".git", ".next", "coverage", "__pycache__"]);

export function isNoisyFile(filePath, cwd = null) {
  const norm = normalizeRelPath(filePath);
  const lower = norm.toLowerCase();
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(lower);

  if (VIEWABLE_MEDIA_EXTS.has(ext)) {
    return { noisy: false, reason: null, isText: false };
  }
  if (NOISY_FILE_NAMES.has(base)) {
    return { noisy: true, reason: `lockfile (${base})`, isText: true };
  }
  if (lower.endsWith(".min.js") || lower.endsWith(".min.css") || lower.endsWith(".bundle.js")) {
    return { noisy: true, reason: `minified bundle (${base})`, isText: true };
  }
  if (BINARY_OR_GENERATED_EXTS.has(ext)) {
    return { noisy: true, reason: `binary or generated file (${ext})`, isText: false };
  }

  // Determine project-relative segments so build/dist/target only match INSIDE the project root
  // (never matching an ancestor directory like /workspace/build/myproject/src/app.js).
  const isAbs = path.isAbsolute(filePath) || /^[a-z]:\//i.test(norm) || norm.startsWith("/");
  let relDirSegments = null;
  if (cwd) {
    try {
      const resolvedCwd = path.resolve(cwd);
      const resolvedFile = isAbs ? path.resolve(filePath) : path.resolve(resolvedCwd, filePath);
      const rel = path.relative(resolvedCwd, resolvedFile);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        relDirSegments = normalizeRelPath(rel).toLowerCase().split("/").slice(0, -1);
      }
    } catch {
      relDirSegments = null;
    }
  } else if (!isAbs) {
    relDirSegments = lower.split("/").slice(0, -1);
  }

  if (relDirSegments) {
    for (const seg of relDirSegments) {
      if (PROJECT_BUILD_DIRS.has(seg)) {
        return { noisy: true, reason: `build/generated directory (${seg}/)`, isText: true };
      }
      if (ALWAYS_NOISY_DIRS.has(seg)) {
        return { noisy: true, reason: `dependency/internal directory (${seg}/)`, isText: true };
      }
    }
    return { noisy: false, reason: null, isText: true };
  }

  const allDirSegments = lower.split("/").slice(0, -1);
  for (const seg of allDirSegments) {
    if (ALWAYS_NOISY_DIRS.has(seg)) {
      return { noisy: true, reason: `dependency/internal directory (${seg}/)`, isText: true };
    }
  }
  return { noisy: false, reason: null, isText: true };
}

function globToRegExp(pattern) {
  let anchored = false;
  let dirOnly = false;
  let p = pattern.trim();

  if (p.endsWith("/")) {
    dirOnly = true;
    p = p.slice(0, -1);
  }
  if (p.startsWith("/")) {
    anchored = true;
    p = p.slice(1);
  } else if (p.includes("/")) {
    anchored = true;
  }

  let rx = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "*") {
      if (p[i + 1] === "*") {
        if (p[i + 2] === "/") {
          rx += "(?:.*/)?";
          i += 2;
        } else {
          rx += ".*";
          i += 1;
        }
      } else {
        rx += "[^/]*";
      }
    } else if (ch === "?") {
      rx += "[^/]";
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      rx += "\\" + ch;
    } else {
      rx += ch;
    }
  }

  const prefix = anchored ? "^" : "(?:^|/)";
  return {
    dirOnly,
    regex: new RegExp(prefix + rx + "(?:/.*)?$", "i"),
    childRegex: dirOnly ? new RegExp(prefix + rx + "/.*$", "i") : null,
  };
}

export function loadGitignoreMatcher(rootDir) {
  const rules = [];
  const giPath = path.join(rootDir, ".gitignore");
  if (fs.existsSync(giPath)) {
    try {
      const raw = fs.readFileSync(giPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const negated = trimmed.startsWith("!");
        const pattern = negated ? trimmed.slice(1) : trimmed;
        if (!pattern) continue;
        try {
          const compiled = globToRegExp(pattern);
          rules.push({ negated, ...compiled });
        } catch {
          // ignore unparseable pattern
        }
      }
    } catch {
      // ignore unreadable .gitignore
    }
  }

  return function isIgnored(relPath, isDir = false) {
    const norm = normalizeRelPath(relPath);
    if (!norm) return false;
    const parts = norm.split("/");
    for (const part of parts) {
      if (DEFAULT_IGNORE_DIRS.has(part)) return true;
    }
    if (!isDir) {
      const base = parts[parts.length - 1].toLowerCase();
      const ext = path.posix.extname(base);
      if (BINARY_OR_GENERATED_EXTS.has(ext) || VIEWABLE_MEDIA_EXTS.has(ext)) return true;
      if (base.endsWith(".min.js") || base.endsWith(".min.css")) return true;
    }

    let ignored = false;
    for (const rule of rules) {
      const matched = rule.dirOnly
        ? isDir
          ? rule.regex.test(norm)
          : rule.childRegex.test(norm)
        : rule.regex.test(norm);
      if (matched) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  };
}

export function matchesFileGlob(relPath, globPattern) {
  if (!globPattern) return true;
  const norm = normalizeRelPath(relPath);
  const patterns = String(globPattern)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (patterns.length === 0) return true;
  return patterns.some((pat) => {
    const { regex } = globToRegExp(pat);
    return regex.test(norm) || regex.test(path.posix.basename(norm));
  });
}
