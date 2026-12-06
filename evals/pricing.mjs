// Standard first-party Claude API list prices in USD / million tokens.
// Snapshot: https://platform.claude.com/docs/en/about-claude/pricing (2026-12-06)
// No batch, Fast mode, geography adjustments, or contractual discounts.
export const PRICE_SNAPSHOT = 'anthropic-standard-2026-12-06';
export const DEFAULT_CLASSIFIER_MODEL = 'claude-haiku-5-5';

export const ROUTE_MODELS = Object.freeze({
  haiku: DEFAULT_CLASSIFIER_MODEL,
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
});

const shortHaiku = { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 };
const longHaiku = { input: 0.50, output: 2.50, cacheRead: 0.05, cacheWrite: 0.625 };
const haiku45 = { input: 1, output: 5, cacheRead: 0.10, cacheWrite: 1.25 };
const ratesByModel = new Map(Object.entries({
  [ROUTE_MODELS.haiku]: shortHaiku,
  [ROUTE_MODELS.sonnet]: { input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50 },
  [ROUTE_MODELS.opus]: { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 },
  'claude-haiku-4-5': haiku45,
  'claude-haiku-4-5-20251001': haiku45,
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.30, cacheWrite: 3.75 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25 },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.20, cacheWrite: 10 },
}));

// Claude Code's tier aliases are not stable model IDs. Resolve bare aliases
// against this snapshot, but never coerce an unknown version to a known one.
export function priceModelId(model) {
  const value = typeof model === 'string' ? model.trim().toLowerCase() : '';
  return Object.hasOwn(ROUTE_MODELS, value) ? ROUTE_MODELS[value] : value;
}

export function tokenCostUsd(model, {
  input = 0, output = 0, cacheRead = 0, cacheWrite = 0,
  promptTokens = input + cacheRead + cacheWrite,
} = {}) {
  const id = priceModelId(model);
  const rates = id === ROUTE_MODELS.haiku && promptTokens > 100_000 ? longHaiku : ratesByModel.get(id);
  if (!rates) return null;
  // Cache creation assumes the standard five-minute TTL. The telemetry does
  // not include the 5m/1h split.
  return (input * rates.input + output * rates.output +
    cacheRead * rates.cacheRead + cacheWrite * rates.cacheWrite) / 1_000_000;
}
