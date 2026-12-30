// Ensures the local claude-turbo HTTP dashboard (http://127.0.0.1:4319) is running
// in the background so Claude Desktop's built-in Browser / Preview pane can open it
// immediately on demand without requiring the user to launch a separate terminal first.

import { spawn } from "node:child_process";
import path from "node:path";
import { PLUGIN_ROOT } from "./config.mjs";

async function probeHealth(port, timeoutMs = 700) {
  const url = `http://127.0.0.1:${port}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}/api/health`, { signal: ac.signal });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.ok && data?.service === "claude-turbo-ui") {
      return { running: true, url, port, version: data.version || null };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function ensureDashboardRunning(options = {}) {
  const port = Number(options.port || process.env.PORT || 4319);
  const url = `http://127.0.0.1:${port}`;

  const existing = await probeHealth(port, 700);
  if (existing) {
    return { ok: true, started: false, alreadyRunning: true, url, port, version: existing.version };
  }

  if (options.noSpawn || process.env.CLAUDE_TURBO_NO_AUTOSTART === "1") {
    return { ok: false, started: false, alreadyRunning: false, url, port, error: "Dashboard server not running (auto-start disabled)." };
  }

  const cliPath = path.join(PLUGIN_ROOT, "cli", "turbo.mjs");
  try {
    const child = spawn(process.execPath, [cliPath, "ui", "--port", String(port)], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env },
    });
    child.unref();
  } catch (err) {
    return { ok: false, started: false, alreadyRunning: false, url, port, error: err.message };
  }

  const deadline = Date.now() + Number(options.waitMs || 3500);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const live = await probeHealth(port, 500);
    if (live) {
      return { ok: true, started: true, alreadyRunning: false, url, port, version: live.version };
    }
  }

  return { ok: false, started: false, alreadyRunning: false, url, port, error: `Timed out waiting for dashboard on ${url}.` };
}
