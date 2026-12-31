// Resolve valid thinking levels per model — drives UI level picker (suffix "model(level)").
// Reuses capabilities.js (thinkingFormat/canDisable) so this file only maps format→levels (DRY).
import { AG_HELIUM_LEVELS } from "../config/models.js";
import { getCapabilitiesForModel } from "./capabilities.js";
import { matchPattern } from "./pricing.js";
import { resolveKiroEffortPath } from "../config/kiroConstants.js";
import { getProviderModels } from "../config/providerModels.js";
import REGISTRY from "../providers/registry/index.js";
import {
  getStaticCodeBuddyThinkingLevels,
  normalizeCodeBuddyProvider,
} from "./codebuddyCatalog.js";

// Inverse of the registry alias maps: alias ("ag"/"cgt"/"siwc"/…) → canonical id.
// Same derivation as services/model.js ALIAS_TO_PROVIDER_ID (id→id, alias→id, aliases[]→id).
const ALIAS_TO_ID = {};
for (const entry of REGISTRY) {
  ALIAS_TO_ID[entry.id] = entry.id;
  if (entry.alias) ALIAS_TO_ID[entry.alias] = entry.id;
  for (const a of entry.aliases || []) ALIAS_TO_ID[a] = entry.id;
}

// Live per-model effort sets (CodeBuddy product-config supportedEfforts) are
// pushed in from the server, mirroring capabilities.js's source hooks.
let providerThinkingLevelsSource = null;

export function setProviderThinkingLevelsSource(source) {
  providerThinkingLevelsSource = source;
  if (typeof globalThis !== "undefined") globalThis.__9rProviderThinkingLevelsSource = source;
}

function getProviderThinkingLevelsSource() {
  if (typeof globalThis === "undefined") return providerThinkingLevelsSource;
  return globalThis.__9rProviderThinkingLevelsSource || null;
}

// Shared level sets (deduped) — verified against provider docs + wire in thinkingUnified.applyFormat.
const L = {
  base: ["none", "low", "medium", "high"],                          // qwen, step, hunyuan, gemini-budget
  onOff: ["none", "thinking"],                                      // zai (binary), minimax (adaptive)
  openai: ["none", "minimal", "low", "medium", "high", "xhigh"],    // GPT-5.x / o-series (no "max")
  levelMax: ["none", "low", "medium", "high", "max"],               // kimi
  budgetX: ["none", "low", "medium", "high", "xhigh", "max"],       // claude-budget, claude-adaptive
  gemini: ["minimal", "low", "medium", "high"],                     // gemini-3 thinkingLevel (no disable)
  hiMax: ["none", "high", "max"],                                   // deepseek (low/med→high, xhigh→max)
};

// thinkingFormat → valid selectable levels (source of truth for UI options).
const FORMAT_LEVELS = {
  openai: L.openai,
  "claude-adaptive": L.budgetX,
  "claude-budget": L.budgetX,
  "gemini-level": L.gemini,
  "gemini-budget": L.base,
  zai: L.onOff,
  qwen: L.base,
  kimi: L.levelMax,
  deepseek: L.hiMax,
  commandcode: ["none", "low", "medium", "high", "xhigh", "max"],
  minimax: L.onOff,
  hunyuan: L.base,
  step: L.base,
  nous: L.base,
};

const CODEX_GPT_5_6_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
// ChatGPT Plan's Responses endpoint accepts none/low/medium/high/xhigh/max;
// unlike the generic OpenAI ladder it rejects "minimal".
const CHATGPT_PLAN_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

// Opus/Sonnet 4.6 lack xhigh (Anthropic + Kiro docs) — keep the 4-level+max set.
const CLAUDE_NO_XHIGH = ["none", "low", "medium", "high", "max"];

const AG_CLAUDE_5_5_LEVELS = ["low", "medium", "high", "max"];
// Model-name pattern overrides (glob, first match wins) — more precise than format default.
const PATTERN_THINKING = [
  { provider: "antigravity", pattern: "*gemini-helium*", levels: AG_HELIUM_LEVELS },
  { pattern: "*gemini-helium*", levels: [...L.gemini, "xhigh"] },
  // Gemini 4 Neon & Hydrogen support xhigh in addition to low/medium/high (no minimal/none).
  { pattern: "*gemini-4-neon*", levels: ["low", "medium", "high", "xhigh"] },
  { pattern: "*gemini-4-hydrogen*", levels: ["low", "medium", "high", "xhigh"] },
  // Gemini 4 (Argon, Carbon) rejects "minimal" with 400 — LOW is the floor; cannot disable thinking.
  { pattern: "*gemini-4*", levels: ["low", "medium", "high"] },
  // Antigravity Claude 5.5 supports low, medium, high, max (no xhigh, no none).
  { provider: "antigravity", pattern: "*claude*sonnet-5-5*", levels: AG_CLAUDE_5_5_LEVELS },
  { provider: "antigravity", pattern: "*claude*sonnet-5.5*", levels: AG_CLAUDE_5_5_LEVELS },
  { provider: "antigravity", pattern: "*claude*opus-5-5*", levels: AG_CLAUDE_5_5_LEVELS },
  { provider: "antigravity", pattern: "*claude*opus-5.5*", levels: AG_CLAUDE_5_5_LEVELS },
  { pattern: "*claude*4.6*", levels: CLAUDE_NO_XHIGH },
  { pattern: "*claude*4-6*", levels: CLAUDE_NO_XHIGH },
  { provider: "codex", pattern: "*gpt-6*", levels: CODEX_GPT_5_6_LEVELS },
  { provider: "codex", pattern: "*gpt-5.6-sol*", levels: [...CODEX_GPT_5_6_LEVELS, "ultra"] },
  { provider: "codex", pattern: "*gpt-5.6-terra*", levels: [...CODEX_GPT_5_6_LEVELS, "ultra"] },
  { provider: "codex", pattern: "*gpt-5.6-luna*", levels: CODEX_GPT_5_6_LEVELS },
  { provider: "chatgpt", pattern: "*gpt-*", levels: CHATGPT_PLAN_EFFORT_LEVELS },
  { pattern: "*codex*", levels: ["low", "medium", "high", "xhigh"] }, // codex cannot disable thinking
  // The HTTP free lane (the default transport) takes the whole OpenAI enum on this
  // id — probed live: none|minimal|low|medium|high|xhigh|max all 200. The one
  // transport that refuses them is `opencode run`, which answered "Variant
  // unavailable for opencode/mimo-v2.6-flash-free: high [provider.no-route]"
  // (live, 2026-10-16, production log). Levels are resolved before transport
  // selection, so instead of hiding the whole ladder we advertise it and list the
  // id in CLI_VARIANTLESS_MODELS — the CLI then sends the model with no variant
  // (which works) rather than forwarding a variant it rejects.
  { provider: "opencode", pattern: "*mimo*v2.6*", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  { pattern: "*mimo*v2.6*", levels: ["none", "low", "medium", "high", "xhigh"] },
  // Muse Ember lists minimal/low/medium/high/xhigh/max in both lanes that serve it:
  // OpenCode Go (console API reasoning.effort) and OpenRouter (models.dev). Provider-qualified
  // rows first — first-match-wins means the unqualified row below must not shadow them.
  { provider: "opencode-go", pattern: "*muse-ember*", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  { provider: "openrouter", pattern: "*muse-ember*", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  { pattern: "*muse-ember*", levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  // mimo-v2.5-pro on opencode-go rejects reasoning_effort "max" (probed live); v2.5 accepts it.
  { pattern: "*mimo*v2.5-pro*", levels: ["none", "low", "medium", "high", "xhigh"] },
  // DeepSeek v4.* (Alibaba MaaS, probed live): effort low|medium|high|xhigh|max
  // all 200 via output_config.effort; "none" is a 400 on the anthropic route
  // (disable thinking instead). none kept for the picker = disable.
  // ⚠️ The codebuddy-cn exact ids below MUST stay above this unqualified glob —
  // PATTERN_THINKING is first-match-wins, so a later provider-qualified entry
  // would never fire for dotted ids like deepseek-v4.1-flash.
  { provider: "codebuddy-cn", pattern: "deepseek-v4-pro",     levels: ["low", "high", "xhigh"] },
  { provider: "codebuddy-cn", pattern: "deepseek-v4.1-flash", levels: ["low", "high", "max"] },
  // OpenCode Zen free tier (oc / ocz) — the free id of the same v4.1-flash model
  // publishes low|high|max as well, and unlike DeepSeek's own API the upstream
  // forwards the level verbatim (no low→high collapse). The generic
  // *deepseek-v4.* glob below would advertise medium/xhigh, which the model does
  // not serve, so this entry MUST stay above it.
  { pattern: "*deepseek-v4.1-flash-free*", levels: ["low", "high", "max"] },
  { pattern: "*deepseek-v4.*", levels: ["none", "low", "medium", "high", "xhigh", "max"] },
  // codebuddy-cn per-model effort sets — the server's product-config payload
  // publishes `reasoning.supportedEfforts` per model. The static snapshot in
  // codebuddyModelData.js (and the live refresh) supplies these per model ahead
  // of this table; the rows below remain for legacy ids and as a pattern-level
  // fallback. Models that publish no supportedEfforts (glm-5.1 / kimi-k3-1 /
  // minimax-m3) fall through to the openai format default.
  { provider: "codebuddy-cn", pattern: "glm-5.3",      levels: ["low", "high", "max"] },
  { provider: "codebuddy-cn", pattern: "glm-5.3-flash", levels: ["low", "high", "max"] },
  { provider: "codebuddy-cn", pattern: "glm-5.2",      levels: ["high", "xhigh"] },
  { provider: "codebuddy-cn", pattern: "kimi-k2.8-preview",  levels: ["low", "high", "max"] },
  { provider: "codebuddy-cn", pattern: "hy3",          levels: ["low", "high"] },
  { provider: "codebuddy-cn", pattern: "hy4-preview",  levels: ["high"] },
  // codebuddy-intl rides the same gateway catalog, so its deepseek levels match.
  { provider: "codebuddy-intl", pattern: "deepseek-v4*", levels: ["low", "high", "xhigh"] },
  // SenseNova intl accepts none|low|medium|high|max (its registry thinkingConfig
  // lists exactly that). The "openai" format would also offer minimal/xhigh, which
  // it rejects — narrow the offered levels only; the wire shape stays "openai".
  { provider: "sensenova-intl", pattern: "*sensenova*", levels: ["none", "low", "medium", "high", "max"] },
  // MiniMax Code (mcode) — adaptive effort via output_config.effort. M3.1
  // always thinks (no none); M3 is switchable with none/high only, per the
  // magpie static catalog. M2.7 pair falls through to the claude-adaptive
  // set minus none (canDisable: false).
  { provider: "minimax-code", pattern: "MiniMax-M3.1*", levels: ["low", "medium", "high", "xhigh", "max"] },
  { provider: "minimax-code", pattern: "MiniMax-M3", levels: ["none", "high"] },
  { provider: "minimax-code-global", pattern: "MiniMax-M3.1*", levels: ["low", "medium", "high", "xhigh", "max"] },
  { provider: "minimax-code-global", pattern: "MiniMax-M3", levels: ["none", "high"] },
];

// OpenAI documents reasoning.effort "max" for GPT-5.6 and GPT-6 (#5186). The codex rows
// above already carry it; an OpenAI Compatible node serving the same ids gets the same
// set, otherwise the "openai" format list (no max) clamps max to xhigh on the wire.
const OPENAI_MAX_EFFORT_MODEL = /(?:^|\/)gpt-(?:5\.6|6)(?:[.-]|$)/i;
const isOpenAICompatibleNode = (provider) => String(provider || "").startsWith("openai-compatible-");

// Returns valid thinking levels for a model, or null when the model has no reasoning.
export function getThinkingLevels(provider, model, precomputedCaps = null) {
  // PATTERN_THINKING entries are keyed by canonical registry id; callers may pass
  // any alias (ag, cgt, siwc, …), so normalize through the registry alias map.
  const normalizedProvider = normalizeCodeBuddyProvider(provider) || ALIAS_TO_ID[provider] || provider;
  const baseId = String(model || "").replace(/\([^()]+\)\s*$/, "");
  if (normalizedProvider === "kiro" && resolveKiroEffortPath(model) === null) return null;
  const caps = precomputedCaps || getCapabilitiesForModel(normalizedProvider, baseId);
  if (!caps.reasoning) return null;
  const modelLevels = normalizedProvider === "codex"
    ? getProviderModels("cx").find((entry) => entry.id === baseId)?.thinkingLevels
    : null;
  const isCodeBuddy = Boolean(normalizeCodeBuddyProvider(normalizedProvider));
  const rawSourceLevels = isCodeBuddy
    ? (getProviderThinkingLevelsSource()?.getLevels(normalizedProvider, model)
      || getProviderThinkingLevelsSource()?.getLevels(normalizedProvider, baseId))
    : null;
  // A live row may expose an empty effort list; `[]` is truthy and would shadow the
  // static/caps/pattern fallbacks below, so only a non-empty set wins.
  const sourceLevels = Array.isArray(rawSourceLevels) && rawSourceLevels.length ? rawSourceLevels : null;
  const staticLevels = isCodeBuddy
    ? getStaticCodeBuddyThinkingLevels(normalizedProvider, baseId)
    : null;
  // A live catalog's reasoning.effort is the upstream's exact accepted set; it
  // beats static guesses (e.g. gpt-5.6-luna rejects "minimal" and accepts "max").
  const capsLevels = Array.isArray(caps.thinkingLevels) && caps.thinkingLevels.length > 0
    ? caps.thinkingLevels
    : null;
  const hit = PATTERN_THINKING.find((entry) =>
    (
      !entry.provider
      || entry.provider === normalizedProvider
      || (entry.provider === "codebuddy-cn" && normalizedProvider === "codebuddy-intl")
      || (entry.provider === "codebuddy-intl" && normalizedProvider === "codebuddy-cn")
    )
    && matchPattern(entry.pattern, model)
  );
  let levels = modelLevels
    || sourceLevels
    || staticLevels
    || capsLevels
    || hit?.levels
    || (isOpenAICompatibleNode(normalizedProvider) && OPENAI_MAX_EFFORT_MODEL.test(baseId) ? CODEX_GPT_5_6_LEVELS : null)
    || FORMAT_LEVELS[caps.thinkingFormat] || L.base;
  if (caps.thinkingCanDisable === false) levels = levels.filter((l) => l !== "none");
  return levels;
}
