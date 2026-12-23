/**
 * Public API model pricing catalog and token cost estimator (USD & CNY).
 *
 * All entries use strictly public model identifiers and reference list prices
 * expressed in USD per 1,000,000 tokens. Custom price overrides and exchange
 * rate adjustments can be layered at runtime without mutating defaults.
 */

export const DEFAULT_USD_TO_CNY = 7.2;

const TOKENS_PER_MILLION = 1_000_000;

function makeEntry(id, displayName, provider, inputPer1M, outputPer1M, cacheWritePer1M, cacheReadPer1M, reasoningPer1M) {
  return Object.freeze({
    id,
    displayName,
    provider,
    inputPer1M,
    outputPer1M,
    reasoningPer1M: reasoningPer1M ?? outputPer1M,
    cacheWritePer1M: cacheWritePer1M ?? inputPer1M,
    cacheReadPer1M: cacheReadPer1M ?? inputPer1M,
  });
}

/**
 * Reference public API list prices (USD per 1M tokens).
 */
export const PUBLIC_MODEL_PRICING = Object.freeze([
  // Anthropic Claude
  makeEntry("claude-opus-4-1", "Claude Opus 4.1", "claude", 15.0, 75.0, 18.75, 1.5),
  makeEntry("claude-opus-4", "Claude Opus 4", "claude", 15.0, 75.0, 18.75, 1.5),
  makeEntry("claude-sonnet-4-5", "Claude Sonnet 4.5", "claude", 3.0, 15.0, 3.75, 0.3),
  makeEntry("claude-sonnet-4", "Claude Sonnet 4", "claude", 3.0, 15.0, 3.75, 0.3),
  makeEntry("claude-3-7-sonnet", "Claude 3.7 Sonnet", "claude", 3.0, 15.0, 3.75, 0.3),
  makeEntry("claude-3-5-sonnet", "Claude 3.5 Sonnet", "claude", 3.0, 15.0, 3.75, 0.3),
  makeEntry("claude-haiku-4-5", "Claude Haiku 4.5", "claude", 1.0, 5.0, 1.25, 0.1),
  makeEntry("claude-3-5-haiku", "Claude 3.5 Haiku", "claude", 0.8, 4.0, 1.0, 0.08),
  // OpenAI GPT / o-series / Codex
  makeEntry("gpt-5-codex", "GPT-5 Codex", "codex", 1.25, 10.0, 1.25, 0.125),
  makeEntry("gpt-5", "GPT-5", "codex", 1.25, 10.0, 1.25, 0.125),
  makeEntry("gpt-5-mini", "GPT-5 Mini", "codex", 0.25, 2.0, 0.25, 0.025),
  makeEntry("gpt-5-nano", "GPT-5 Nano", "codex", 0.05, 0.4, 0.05, 0.005),
  makeEntry("gpt-4.1", "GPT-4.1", "codex", 2.0, 8.0, 2.0, 0.5),
  makeEntry("gpt-4.1-mini", "GPT-4.1 Mini", "codex", 0.4, 1.6, 0.4, 0.1),
  makeEntry("gpt-4.1-nano", "GPT-4.1 Nano", "codex", 0.1, 0.4, 0.1, 0.025),
  makeEntry("gpt-4o", "GPT-4o", "codex", 2.5, 10.0, 2.5, 1.25),
  makeEntry("gpt-4o-mini", "GPT-4o Mini", "codex", 0.15, 0.6, 0.15, 0.075),
  makeEntry("o3", "o3", "codex", 2.0, 8.0, 2.0, 0.5),
  makeEntry("o3-mini", "o3 Mini", "codex", 1.1, 4.4, 1.1, 0.55),
  makeEntry("o4-mini", "o4 Mini", "codex", 1.1, 4.4, 1.1, 0.275),
  // Google Gemini
  makeEntry("gemini-2.5-pro", "Gemini 2.5 Pro", "agy", 1.25, 10.0, 1.25, 0.3125),
  makeEntry("gemini-2.5-flash", "Gemini 2.5 Flash", "agy", 0.3, 2.5, 0.3, 0.075),
  makeEntry("gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite", "agy", 0.1, 0.4, 0.1, 0.025),
  makeEntry("gemini-2.0-flash", "Gemini 2.0 Flash", "agy", 0.1, 0.4, 0.1, 0.025),
  // DeepSeek
  makeEntry("deepseek-chat", "DeepSeek Chat", "deepseek", 0.27, 1.1, 0.27, 0.07),
  makeEntry("deepseek-reasoner", "DeepSeek Reasoner", "deepseek", 0.55, 2.19, 0.55, 0.14),
]);

const DEFAULT_PRICING_MAP = new Map(PUBLIC_MODEL_PRICING.map((entry) => [entry.id, entry]));

const MODEL_ALIASES = Object.freeze({
  sonnet: "claude-sonnet-4-5",
  opus: "claude-opus-4-1",
  haiku: "claude-haiku-4-5",
  "claude-sonnet": "claude-sonnet-4-5",
  "claude-opus": "claude-opus-4-1",
  "claude-haiku": "claude-haiku-4-5",
  "deepseek-v3": "deepseek-chat",
  "deepseek-r1": "deepseek-reasoner",
});

function toNonNegNum(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function roundNum(val, digits = 6) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

/**
 * Normalize raw model identifier by stripping provider/region prefixes,
 * context tags, version/date suffixes, and unifying Claude dot notation.
 */
export function normalizeModelId(rawModel) {
  let id = String(rawModel || "").trim().toLowerCase();
  if (!id) return "unknown";

  const slashIdx = id.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx < id.length - 1) id = id.slice(slashIdx + 1);
  id = id.replace(/^(?:us|eu|apac|global)\./, "").replace(/^(?:anthropic|openai|google|deepseek)\./, "");
  id = id.replace(/\[[^\]]*\]|\([^)]*\)/g, "").trim();
  id = id.replace(/@\d{6,8}$/, "").replace(/:\d+$/, "");
  id = id.replace(/-v\d+$/, "").replace(/-latest$/, "");
  id = id.replace(/-(?:preview|exp)-\d{2}-\d{2}$/, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
  id = id.replace(/-\d{8}$/, "").replace(/-preview$/, "");
  if (id.startsWith("claude-")) id = id.replace(/(\d)\.(\d)/g, "$1-$2");

  return MODEL_ALIASES[id] || id || "unknown";
}

function titleCaseModel(normalized) {
  if (!normalized || normalized === "unknown") return "Unknown";
  return normalized
    .split("-")
    .filter(Boolean)
    .map((part) => (part === "gpt" ? "GPT" : /^o\d/.test(part) ? part : part[0].toUpperCase() + part.slice(1)))
    .join(" ");
}

export function inferProviderFromModel(rawModel) {
  const id = normalizeModelId(rawModel);
  const direct = DEFAULT_PRICING_MAP.get(id);
  if (direct) return direct.provider;
  if (id.includes("claude")) return "claude";
  if (id.includes("gemini")) return "agy";
  if (id.includes("deepseek")) return "deepseek";
  if (id.includes("gpt") || id.includes("codex") || /^o[134](?:$|-)/.test(id)) return "codex";
  return "custom";
}

export function getModelDisplayName(rawModel, overridesMap = null) {
  const id = normalizeModelId(rawModel);
  return overridesMap?.get?.(id)?.displayName || DEFAULT_PRICING_MAP.get(id)?.displayName || titleCaseModel(id);
}

function buildOverridesMap(overrides) {
  const map = new Map();
  if (!overrides || typeof overrides !== "object") return map;
  for (const [rawKey, rawVal] of Object.entries(overrides)) {
    if (!rawVal || typeof rawVal !== "object") continue;
    const id = normalizeModelId(rawKey);
    const base = DEFAULT_PRICING_MAP.get(id);
    const input = toNonNegNum(rawVal.inputPer1M ?? rawVal.input, base?.inputPer1M ?? 0);
    const output = toNonNegNum(rawVal.outputPer1M ?? rawVal.output, base?.outputPer1M ?? 0);
    const reasoning = toNonNegNum(rawVal.reasoningPer1M ?? rawVal.reasoning, base?.reasoningPer1M ?? output);
    const cacheWrite = toNonNegNum(rawVal.cacheWritePer1M ?? rawVal.cacheWrite, base?.cacheWritePer1M ?? input);
    const cacheRead = toNonNegNum(rawVal.cacheReadPer1M ?? rawVal.cacheRead, base?.cacheReadPer1M ?? input);
    map.set(
      id,
      makeEntry(
        id,
        String(rawVal.displayName || base?.displayName || titleCaseModel(id)),
        String(rawVal.provider || base?.provider || inferProviderFromModel(id)),
        input,
        output,
        cacheWrite,
        cacheRead,
        reasoning,
      ),
    );
  }
  return map;
}

/**
 * Match uncataloged model identifiers to public model-family reference prices.
 * Uses strictly public keywords; genuinely unknown custom models return null.
 */
export function resolveFamilyFallbackPricing(id) {
  const clean = normalizeModelId(id);
  if (!clean || clean === "unknown") return null;
  if (clean.includes("gemini")) {
    if (clean.includes("lite")) return DEFAULT_PRICING_MAP.get("gemini-2.5-flash-lite") || null;
    if (clean.includes("flash")) return DEFAULT_PRICING_MAP.get("gemini-2.5-flash") || null;
    return DEFAULT_PRICING_MAP.get("gemini-2.5-pro") || null;
  }
  if (clean.includes("claude")) {
    if (clean.includes("opus")) return DEFAULT_PRICING_MAP.get("claude-opus-4-1") || null;
    if (clean.includes("haiku")) return DEFAULT_PRICING_MAP.get("claude-haiku-4-5") || null;
    return DEFAULT_PRICING_MAP.get("claude-sonnet-4-5") || null;
  }
  if (clean.includes("gpt") || clean.includes("codex") || /^o[134](?:$|-)/.test(clean)) {
    if (clean.includes("nano")) return DEFAULT_PRICING_MAP.get("gpt-5-nano") || null;
    if (clean.includes("mini")) return DEFAULT_PRICING_MAP.get("gpt-5-mini") || null;
    return DEFAULT_PRICING_MAP.get("gpt-5-codex") || null;
  }
  if (clean.includes("deepseek")) {
    if (clean.includes("reason") || clean.includes("r1")) return DEFAULT_PRICING_MAP.get("deepseek-reasoner") || null;
    return DEFAULT_PRICING_MAP.get("deepseek-chat") || null;
  }
  return null;
}

/**
 * Resolve pricing rates for a model with optional overrides and FX rate.
 */
export function resolveModelPricing(rawModel, { overrides = null, usdToCny = DEFAULT_USD_TO_CNY } = {}) {
  const id = normalizeModelId(rawModel);
  const fx = toNonNegNum(usdToCny, DEFAULT_USD_TO_CNY) || DEFAULT_USD_TO_CNY;
  const overridesMap = overrides instanceof Map ? overrides : buildOverridesMap(overrides);

  const override = overridesMap.get(id);
  if (override) return { ...override, priced: true, usdToCny: fx };

  const exact = DEFAULT_PRICING_MAP.get(id);
  if (exact) return { ...exact, priced: true, usdToCny: fx };

  let bestMatch = null;
  for (const entry of PUBLIC_MODEL_PRICING) {
    if (id.startsWith(`${entry.id}-`) && (!bestMatch || entry.id.length > bestMatch.id.length)) {
      bestMatch = entry;
    }
  }
  if (bestMatch) return { ...bestMatch, id, displayName: titleCaseModel(id), priced: true, usdToCny: fx };

  const familyFallback = resolveFamilyFallbackPricing(id);
  if (familyFallback) {
    return { ...familyFallback, id, displayName: titleCaseModel(id), priced: true, fallbackPriced: true, usdToCny: fx };
  }

  return {
    ...makeEntry(id, titleCaseModel(id), inferProviderFromModel(id), 0, 0, 0, 0, 0),
    priced: false,
    usdToCny: fx,
  };
}

export function convertUsdToCny(usd, usdToCny = DEFAULT_USD_TO_CNY) {
  const fx = toNonNegNum(usdToCny, DEFAULT_USD_TO_CNY) || DEFAULT_USD_TO_CNY;
  return roundNum(toNonNegNum(usd, 0) * fx, 6);
}

/**
 * Compute extra USD cost incurred when an expired cache prefix must be rewritten.
 */
export function computeRecacheCostUsd({ recached = false, cacheWriteTokens = 0, inputTokens = 0, rates } = {}) {
  if (!recached || !rates) return 0;
  const cw = toNonNegNum(cacheWriteTokens, 0);
  const inp = toNonNegNum(inputTokens, 0);
  const readRate = toNonNegNum(rates.cacheReadPer1M, 0);
  if (cw > 0) {
    const writeRate = toNonNegNum(rates.cacheWritePer1M, rates.inputPer1M);
    return (cw / TOKENS_PER_MILLION) * Math.max(0, writeRate - readRate);
  }
  if (inp > 0) {
    const inputRate = toNonNegNum(rates.inputPer1M, 0);
    return (inp / TOKENS_PER_MILLION) * Math.max(0, inputRate - readRate);
  }
  return 0;
}

/**
 * Estimate API-equivalent USD & CNY cost for the 5 token categories.
 */
export function estimateTokenCost(usage = {}, rawModel = "", options = {}) {
  const rates = resolveModelPricing(rawModel || usage?.model || "", options);
  const inputTokens = toNonNegNum(usage?.inputTokens, 0);
  const outputTokens = toNonNegNum(usage?.outputTokens, 0);
  const reasoningTokens = toNonNegNum(usage?.reasoningTokens, 0);
  const cacheWriteTokens = toNonNegNum(usage?.cacheWriteTokens, 0);
  const cacheReadTokens = toNonNegNum(usage?.cacheReadTokens, 0);
  const recached = Boolean(options?.recached ?? usage?.recached ?? false);

  const inputUsd = (inputTokens / TOKENS_PER_MILLION) * rates.inputPer1M;
  const outputUsd = (outputTokens / TOKENS_PER_MILLION) * rates.outputPer1M;
  const reasoningUsd = (reasoningTokens / TOKENS_PER_MILLION) * rates.reasoningPer1M;
  const cacheWriteUsd = (cacheWriteTokens / TOKENS_PER_MILLION) * rates.cacheWritePer1M;
  const cacheReadUsd = (cacheReadTokens / TOKENS_PER_MILLION) * rates.cacheReadPer1M;
  const totalUsdRaw = inputUsd + outputUsd + reasoningUsd + cacheWriteUsd + cacheReadUsd;
  const recacheUsdRaw = computeRecacheCostUsd({ recached, cacheWriteTokens, inputTokens, rates });
  const cacheSavingsRaw = (cacheReadTokens / TOKENS_PER_MILLION) * Math.max(0, rates.inputPer1M - rates.cacheReadPer1M);
  const fx = rates.usdToCny;

  return {
    model: rates.id,
    displayName: rates.displayName,
    provider: rates.provider,
    priced: rates.priced,
    usdToCny: fx,
    rates: {
      inputPer1M: rates.inputPer1M,
      outputPer1M: rates.outputPer1M,
      reasoningPer1M: rates.reasoningPer1M,
      cacheWritePer1M: rates.cacheWritePer1M,
      cacheReadPer1M: rates.cacheReadPer1M,
    },
    breakdownUsd: {
      input: roundNum(inputUsd),
      output: roundNum(outputUsd),
      reasoning: roundNum(reasoningUsd),
      cacheWrite: roundNum(cacheWriteUsd),
      cacheRead: roundNum(cacheReadUsd),
    },
    breakdownCny: {
      input: roundNum(inputUsd * fx),
      output: roundNum(outputUsd * fx),
      reasoning: roundNum(reasoningUsd * fx),
      cacheWrite: roundNum(cacheWriteUsd * fx),
      cacheRead: roundNum(cacheReadUsd * fx),
    },
    totalUsd: roundNum(totalUsdRaw),
    totalCny: roundNum(totalUsdRaw * fx),
    recacheCostUsd: roundNum(recacheUsdRaw),
    recacheCostCny: roundNum(recacheUsdRaw * fx),
    cacheSavingsUsd: roundNum(cacheSavingsRaw),
    rawTotalUsd: totalUsdRaw,
    rawRecacheCostUsd: recacheUsdRaw,
  };
}

/**
 * Create a mutable pricing catalog instance supporting custom overrides and FX rate updates.
 */
export function createPricingCatalog({ overrides = null, usdToCny = DEFAULT_USD_TO_CNY } = {}) {
  let overridesMap = buildOverridesMap(overrides);
  let fxRate = toNonNegNum(usdToCny, DEFAULT_USD_TO_CNY) || DEFAULT_USD_TO_CNY;

  return {
    normalizeModelId,
    getDisplayName: (rawModel) => getModelDisplayName(rawModel, overridesMap),
    inferProvider: inferProviderFromModel,
    getUsdToCny: () => fxRate,
    setUsdToCny(nextRate) {
      const n = Number(nextRate);
      if (Number.isFinite(n) && n > 0) fxRate = n;
      return fxRate;
    },
    setOverrides(nextOverrides) {
      overridesMap = buildOverridesMap(nextOverrides);
    },
    resolve: (rawModel) => resolveModelPricing(rawModel, { overrides: overridesMap, usdToCny: fxRate }),
    estimateCost: (usage, rawModel, opts = {}) =>
      estimateTokenCost(usage, rawModel, { ...opts, overrides: overridesMap, usdToCny: opts?.usdToCny ?? fxRate }),
    listModels() {
      const merged = new Map(DEFAULT_PRICING_MAP);
      for (const [id, entry] of overridesMap.entries()) merged.set(id, entry);
      return [...merged.values()].map((entry) => ({ ...entry }));
    },
  };
}
