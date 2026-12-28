// Persistent incremental mtime-keyed cache for file outlines and line counts.
// Keeps repeat repo_map, file_outline, and impact_map calls fast on large repos.

import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync, getStateDir } from "./config.mjs";

const MAX_ENTRIES = 4000;
let memCache = null;
let memCachePath = null;
let dirty = false;

function getCachePath() {
  return path.join(getStateDir(), "cache", "outline-cache.json");
}

function loadCache() {
  const fp = getCachePath();
  if (memCache && memCachePath === fp) return memCache;
  memCache = new Map();
  memCachePath = fp;
  dirty = false;
  if (fs.existsSync(fp)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          memCache.set(k, v);
        }
      }
    } catch {
      // ignore corrupted cache
    }
  }
  return memCache;
}

export function getCachedOutline(absPath, stat) {
  const cache = loadCache();
  const entry = cache.get(absPath);
  if (entry && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size) {
    return entry.data;
  }
  return null;
}

export function setCachedOutline(absPath, stat, data) {
  const cache = loadCache();
  if (cache.size >= MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(absPath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
  dirty = true;
}

export function flushOutlineCache() {
  if (!dirty || !memCache) return;
  try {
    const fp = getCachePath();
    const obj = Object.fromEntries(memCache.entries());
    atomicWriteFileSync(fp, JSON.stringify(obj));
    dirty = false;
  } catch {
    // Cache writes must never disrupt tools
  }
}
