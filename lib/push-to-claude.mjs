// Secure, allowlisted Push-to-Claude-App bridge (v1.5).
// Pushes ONLY the 7 known safe Claude slash commands directly into the running
// Claude Desktop app window (bringing it to foreground + pasting, with optional
// auto-submit for non-/clear commands). Never accepts arbitrary text or shell commands.

import { spawnSync } from "node:child_process";

export const ALLOWED_CLAUDE_COMMANDS = new Set([
  "/clear",
  "/compact",
  "/plan-first",
  "/smart-debug",
  "/audit-diff",
  "/handoff",
  "/turbo-stats",
  "/turbo-browser",
]);

export function isAllowedClaudeCommand(cmd) {
  return typeof cmd === "string" && ALLOWED_CLAUDE_COMMANDS.has(cmd.trim());
}

const WIN_PUSH_PS = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$cmd = $env:CLAUDE_TURBO_PUSH_CMD
$submit = $env:CLAUDE_TURBO_PUSH_SUBMIT -eq '1'
if ([string]::IsNullOrWhiteSpace($cmd)) { Write-Output 'ERR:EMPTY'; exit 1 }

# Always place command on clipboard first so even if Claude isn't open it's ready to paste
[System.Windows.Forms.Clipboard]::SetText($cmd)

$proc = Get-Process -Name 'Claude' -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
  Sort-Object StartTime -Descending |
  Select-Object -First 1

if (-not $proc) {
  Write-Output 'NOT_FOUND'
  exit 0
}

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ClaudeTurboWin32 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
}
"@

$hwnd = $proc.MainWindowHandle
$fg = [ClaudeTurboWin32]::GetForegroundWindow()
$dummyPid = [uint32]0
$fgThread = [ClaudeTurboWin32]::GetWindowThreadProcessId($fg, [ref]$dummyPid)
$curThread = [ClaudeTurboWin32]::GetCurrentThreadId()
$attached = $false

try {
  if ($fgThread -ne 0 -and $fgThread -ne $curThread) {
    $attached = [ClaudeTurboWin32]::AttachThreadInput($curThread, $fgThread, $true)
  }
  if ([ClaudeTurboWin32]::IsIconic($hwnd)) {
    [void][ClaudeTurboWin32]::ShowWindow($hwnd, 9)
  }
  [void][ClaudeTurboWin32]::BringWindowToTop($hwnd)
  [void][ClaudeTurboWin32]::SetForegroundWindow($hwnd)
} finally {
  if ($attached) {
    [void][ClaudeTurboWin32]::AttachThreadInput($curThread, $fgThread, $false)
  }
}

Start-Sleep -Milliseconds 220
[System.Windows.Forms.SendKeys]::SendWait('^v')
if ($submit) {
  Start-Sleep -Milliseconds 100
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Write-Output 'PUSHED_SUBMIT'
} else {
  Write-Output 'PUSHED_PASTE'
}
`;

export function pushCommandToClaudeApp(rawCommand, options = {}) {
  const command = String(rawCommand || "").trim();
  if (!isAllowedClaudeCommand(command)) {
    return {
      ok: false,
      statusCode: 400,
      error: `Command not in allowlist. Allowed: ${Array.from(ALLOWED_CLAUDE_COMMANDS).join(", ")}`,
    };
  }

  // Safety lock: /clear NEVER auto-submits unless confirmClear is explicitly true
  const shouldSubmit = Boolean(options.autoSubmit) && (command !== "/clear" || Boolean(options.confirmClear));

  if (options.dryRun || process.env.CLAUDE_TURBO_PUSH_DRY_RUN === "1") {
    return {
      ok: true,
      pushed: true,
      submitted: shouldSubmit,
      copiedOnly: false,
      dryRun: true,
      command,
      platform: process.platform,
      message: shouldSubmit
        ? `Dry-run: would push & submit ${command} to Claude App`
        : `Dry-run: would push & paste ${command} into Claude App`,
    };
  }

  if (process.platform === "win32") {
    const res = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-Command", WIN_PUSH_PS], {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
      env: {
        ...process.env,
        CLAUDE_TURBO_PUSH_CMD: command,
        CLAUDE_TURBO_PUSH_SUBMIT: shouldSubmit ? "1" : "0",
      },
    });

    const out = String(res.stdout || "").trim();
    if (out.includes("PUSHED_SUBMIT")) {
      return {
        ok: true,
        pushed: true,
        submitted: true,
        copiedOnly: false,
        command,
        message: `Sent ${command} to Claude App!`,
      };
    }
    if (out.includes("PUSHED_PASTE")) {
      return {
        ok: true,
        pushed: true,
        submitted: false,
        copiedOnly: false,
        command,
        message: `Pasted ${command} into Claude App — press Enter to run`,
      };
    }
    if (out.includes("NOT_FOUND")) {
      return {
        ok: true,
        pushed: false,
        submitted: false,
        copiedOnly: true,
        command,
        message: `Claude Desktop isn't open — copied ${command} to clipboard`,
      };
    }
    return {
      ok: false,
      pushed: false,
      submitted: false,
      copiedOnly: false,
      command,
      error: (res.stderr || out || "Could not focus Claude Desktop window").trim().slice(0, 200),
    };
  }

  if (process.platform === "darwin") {
    spawnSync("pbcopy", [], { input: command, encoding: "utf8", timeout: 3000 });
    const script = [
      'tell application "System Events"',
      '  if not (exists process "Claude") then return "NOT_FOUND"',
      'end tell',
      'tell application "Claude" to activate',
      'delay 0.22',
      'tell application "System Events"',
      '  keystroke "v" using command down',
      ...(shouldSubmit ? ['  delay 0.1', '  key code 36'] : []),
      'end tell',
      shouldSubmit ? 'return "PUSHED_SUBMIT"' : 'return "PUSHED_PASTE"',
    ].join("\n");
    const res = spawnSync("osascript", ["-e", script], { encoding: "utf8", timeout: 6000 });
    const out = String(res.stdout || "").trim();
    if (out === "PUSHED_SUBMIT") {
      return { ok: true, pushed: true, submitted: true, copiedOnly: false, command, message: `Sent ${command} to Claude App!` };
    }
    if (out === "PUSHED_PASTE") {
      return { ok: true, pushed: true, submitted: false, copiedOnly: false, command, message: `Pasted ${command} into Claude App — press Enter to run` };
    }
    return { ok: true, pushed: false, submitted: false, copiedOnly: true, command, message: `Copied ${command} to clipboard (open Claude Desktop to paste)` };
  }

  // Linux best-effort (clipboard + xdotool if available)
  const clip = spawnSync("wl-copy", [], { input: command, encoding: "utf8", timeout: 2000 });
  if (clip.error) {
    spawnSync("xclip", ["-selection", "clipboard"], { input: command, encoding: "utf8", timeout: 2000 });
  }
  const xdo = spawnSync("xdotool", ["search", "--onlyvisible", "--name", "Claude"], { encoding: "utf8", timeout: 2000 });
  const winId = String(xdo.stdout || "").trim().split(/\r?\n/)[0];
  if (!xdo.error && winId) {
    spawnSync("xdotool", ["windowactivate", "--sync", winId], { timeout: 2000 });
    spawnSync("xdotool", ["key", "--clearmodifiers", "ctrl+v"], { timeout: 2000 });
    if (shouldSubmit) {
      spawnSync("xdotool", ["key", "Return"], { timeout: 2000 });
      return { ok: true, pushed: true, submitted: true, copiedOnly: false, command, message: `Sent ${command} to Claude App!` };
    }
    return { ok: true, pushed: true, submitted: false, copiedOnly: false, command, message: `Pasted ${command} into Claude App — press Enter to run` };
  }
  return {
    ok: true,
    pushed: false,
    submitted: false,
    copiedOnly: true,
    command,
    message: `Copied ${command} to clipboard (paste into Claude)`,
  };
}
