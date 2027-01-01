// Picks the fast or the smart local model for an offload job. Active only when localLlm.smartModel is set.
// Limits come from measurements on a 6 GB card with 32 GB RAM: the smart model (26B MoE) reads ~280 tokens/s and
// writes ~20, the fast one ~1440 and ~62. Loading takes up to 77 s (smart) and 7 s (fast); one fits at a time.

// Reading + answering + a cold load of the smart model has to stay inside the 180 s timeout.
export const SMART_MAX_CHARS = 45_000;
// Up to this size the smart model answers an easy question sooner than the fast one can be swapped in.
export const STAY_ON_SMART_CHARS = 6_000;

const HARD_RX =
  /\b(bugs?|debug\w*|why|wrong|broken|incorrect|crash\w*|race|deadlock|leak\w*|root[- ]?cause|diagnos\w*|review\w*|audit\w*|fix(es|ing)?|refactor\w*|optimi[sz]\w*|edge[- ]?cases?|correct(ness)?|secur\w*|vulnerab\w*|regress\w*|implement\w*|rewrite|algorithm\w*|prove|compare|trade-?offs?|design|write (a|an|the)\b.{0,40}\b(function|script|test|class|module|query|regex))\b/i;

export function isHardJob(text) {
  return HARD_RX.test(String(text || ""));
}

/** Returns { model, smart, reason }. loadedModels: names now in memory, or [] when unknown. */
export function chooseModel({ task, instruction = "", inputChars = 0, cfg = {}, explicitModel, loadedModels = [] }) {
  const fast = cfg.model;
  const smart = cfg.smartModel;
  if (explicitModel) return { model: explicitModel, smart: false, reason: "" };
  if (!smart || smart === fast || cfg.autoRoute === false) return { model: fast, smart: false, reason: "" };
  const hard = task === "draft" || isHardJob(instruction);
  if (hard && inputChars <= SMART_MAX_CHARS) return { model: smart, smart: true, reason: "auto: harder job" };
  if (hard) return { model: fast, smart: false, reason: "auto: too long for the smart model" };
  const smartLoaded = loadedModels.some((n) => n === smart || n === `${smart}:latest`);
  if (smartLoaded && inputChars <= STAY_ON_SMART_CHARS) return { model: smart, smart: true, reason: "auto: already loaded" };
  return { model: fast, smart: false, reason: "auto: quick job" };
}
