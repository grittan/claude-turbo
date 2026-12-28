$ErrorActionPreference = 'Stop'

$desktop = [Environment]::GetFolderPath('Desktop')
if ([string]::IsNullOrWhiteSpace($desktop)) {
  $desktop = Join-Path $env:USERPROFILE 'Desktop'
}
$root = Split-Path -Parent $PSScriptRoot
$shell = New-Object -ComObject WScript.Shell

# 1. Claude Turbo (Dashboard UI launcher)
$uiShortcutPath = Join-Path $desktop 'Claude Turbo.lnk'
$uiShortcut = $shell.CreateShortcut($uiShortcutPath)
$uiShortcut.TargetPath = Join-Path $root 'scripts\launch-ui.cmd'
$uiShortcut.WorkingDirectory = $root
$uiShortcut.Description = 'Launch Claude Turbo live Token Usage & Remaining Quota Dashboard'
$uiShortcut.IconLocation = "$env:SystemRoot\System32\shell32.dll,13"
$uiShortcut.Save()

# 2. uninstall (Global uninstaller with confirmation)
$unShortcutPath = Join-Path $desktop 'uninstall.lnk'
$unShortcut = $shell.CreateShortcut($unShortcutPath)
$unShortcut.TargetPath = Join-Path $root 'scripts\uninstall-turbo.cmd'
$unShortcut.WorkingDirectory = $root
$unShortcut.Description = 'Uninstall claude-turbo from Claude Code (global)'
$unShortcut.IconLocation = "$env:SystemRoot\System32\shell32.dll,131"
$unShortcut.Save()

Write-Output "Created: $uiShortcutPath"
Write-Output "Created: $unShortcutPath"
