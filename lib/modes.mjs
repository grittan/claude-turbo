// 1-Click Operating Modes so users can tune Claude Turbo effortlessly without
// tweaking 15 separate knobs (while still allowing individual overrides anytime).

export const OPERATING_MODES = {
  balanced: {
    id: "balanced",
    label: "Balanced",
    tagline: "Best all-around balance of token savings, safety, and smooth flow",
    patch: {
      mode: "balanced",
      readGuard: { enabled: true, blockNoisyFiles: true, outlineThresholdLines: 400, outlineThresholdBytes: 28000, previewLineLimit: 120 },
      duplicateReadGuard: { enabled: true, minLines: 80, previewLineLimit: 40 },
      grepGuard: { enabled: true, defaultHeadLimit: 50 },
      bashCompression: { enabled: true, maxOutputChars: 8000, maxOutputLines: 150 },
      secretGuard: { enabled: true, protectSensitiveFiles: true, scanWritesForSecrets: true, confirmDestructiveBash: true },
      contextMonitor: { enabled: true, largeOutputWarnChars: 14000, sessionWarnTokens: [65000, 115000] },
      sessionOrient: { enabled: true },
      autoWorkflows: {
        enabled: true,
        autoPlanFirst: true,
        autoSmartDebug: true,
        autoAuditDiff: true,
        autoHandoff: true,
        askBeforeClear: true,
        auditAfterFiles: 3,
        debugAfterFailures: 2,
        handoffContextPercent: 60,
      },
    },
  },
  "max-savings": {
    id: "max-savings",
    label: "Max Savings",
    tagline: "Tighter read/grep/output caps & earlier 50% handoffs to stretch Pro/5h limits",
    patch: {
      mode: "max-savings",
      readGuard: { enabled: true, blockNoisyFiles: true, outlineThresholdLines: 220, outlineThresholdBytes: 16000, previewLineLimit: 80 },
      duplicateReadGuard: { enabled: true, minLines: 50, previewLineLimit: 25 },
      grepGuard: { enabled: true, defaultHeadLimit: 30 },
      bashCompression: { enabled: true, maxOutputChars: 5000, maxOutputLines: 100 },
      secretGuard: { enabled: true, protectSensitiveFiles: true, scanWritesForSecrets: true, confirmDestructiveBash: true },
      contextMonitor: { enabled: true, largeOutputWarnChars: 10000, sessionWarnTokens: [45000, 85000] },
      sessionOrient: { enabled: true },
      autoWorkflows: {
        enabled: true,
        autoPlanFirst: true,
        autoSmartDebug: true,
        autoAuditDiff: true,
        autoHandoff: true,
        askBeforeClear: true,
        auditAfterFiles: 2,
        debugAfterFailures: 2,
        handoffContextPercent: 50,
      },
    },
  },
  gentle: {
    id: "gentle",
    label: "Gentle",
    tagline: "Minimal guardrails: keeps safety, junk blocking & huge-file outlines, turns off auto-workflow nudges",
    patch: {
      mode: "gentle",
      readGuard: { enabled: true, blockNoisyFiles: true, outlineThresholdLines: 750, outlineThresholdBytes: 55000, previewLineLimit: 180 },
      duplicateReadGuard: { enabled: false, minLines: 120, previewLineLimit: 60 },
      grepGuard: { enabled: true, defaultHeadLimit: 100 },
      bashCompression: { enabled: true, maxOutputChars: 12000, maxOutputLines: 220 },
      secretGuard: { enabled: true, protectSensitiveFiles: true, scanWritesForSecrets: true, confirmDestructiveBash: true },
      contextMonitor: { enabled: true, largeOutputWarnChars: 24000, sessionWarnTokens: [95000, 145000] },
      sessionOrient: { enabled: true },
      autoWorkflows: {
        enabled: false,
        autoPlanFirst: false,
        autoSmartDebug: false,
        autoAuditDiff: false,
        autoHandoff: false,
        askBeforeClear: true,
        auditAfterFiles: 5,
        debugAfterFailures: 3,
        handoffContextPercent: 75,
      },
    },
  },
};

export function getModePreset(modeId) {
  const key = String(modeId || "").toLowerCase().trim();
  return OPERATING_MODES[key] || null;
}
