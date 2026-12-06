/**
 * Centralized Claude API pricing for the model router and evaluation harness.
 * 
 * Standard first-party Claude API list prices in USD / million tokens.
 * Snapshot: https://platform.claude.com/docs/en/about-claude/pricing (2026-12-06)
 * No batch, Fast mode, geography adjustments, or contractual discounts.
 */

export const PRICE_SNAPSHOT = 'anthropic-standard-2026-12-06';
export const DEFAULT_CLASSIFIER_MODEL = 'claude-haiku-5-5';

export const ROUTE_MODELS = Object.freeze({
  haiku: DEFAULT_CLASSIFIER_MODEL,
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
});

export interface ModelPricing {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// Haiku pricing changes at 100k tokens
const shortHaiku: ModelPricing = { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 };
const longHaiku: ModelPricing = { input: 0.50, output: 2.50, cacheRead: 0.05, cacheWrite: 0.625 };

const haiku45: ModelPricing = { input: 1, output: 5, cacheRead: 0.10, cacheWrite: 1.25 };

const ratesByModel = new Map<string, ModelPricing>(Object.entries({
  [ROUTE_MODELS.haiku]: shortHaiku,
  [ROUTE_MODELS.sonnet]: { input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50 },
  [ROUTE_MODELS.opus]: { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 },
  'claude-haiku-4-5': haiku45,
  'claude-haiku-4-5-20251001': haiku45,
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.30, cacheWrite: 3.75 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25 },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.20, cacheWrite: 10 },
}));

/**
 * Resolve tier aliases (haiku, sonnet, opus) to stable model IDs.
 */
export function priceModelId(model: string | undefined): string {
  const value = typeof model === 'string' ? model.trim().toLowerCase() : '';
  return Object.hasOwn(ROUTE_MODELS, value) ? ROUTE_MODELS[value as keyof typeof ROUTE_MODELS] : value;
}

/**
 * Get pricing rates for a model, accounting for Haiku's 100k cliff.
 */
export function getModelPricing(model: string, promptTokens: number): ModelPricing | null {
  const id = priceModelId(model);
  if (id === ROUTE_MODELS.haiku && promptTokens > 100_000) {
    return longHaiku;
  }
  return ratesByModel.get(id) ?? null;
}

/**
 * Calculate the cost of a single API request in USD.
 */
export function tokenCostUsd(
  model: string,
  {
    input = 0,
    output = 0,
    cacheRead = 0,
    cacheWrite = 0,
    promptTokens = input + cacheRead + cacheWrite,
  }: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    promptTokens?: number;
  } = {}
): number | null {
  const rates = getModelPricing(model, promptTokens);
  if (!rates) return null;
  
  // Cache creation assumes the standard five-minute TTL. The telemetry does
  // not include the 5m/1h split.
  return (input * rates.input + output * rates.output +
    cacheRead * rates.cacheRead + cacheWrite * rates.cacheWrite) / 1_000_000;
}

/**
 * Estimate the cost of switching to a new model, including cache rebuild.
 * Returns the incremental cost of rebuilding the prompt cache on the new model.
 */
export function estimateSwitchCost(
  fromModel: string,
  toModel: string,
  contextTokens: number
): number | null {
  if (fromModel === toModel) return 0;
  
  const toPricing = getModelPricing(toModel, contextTokens);
  if (!toPricing) return null;
  
  // When switching models, we lose the prompt cache and must rebuild it.
  // The first request on the new model writes the entire context into cache.
  return (contextTokens * toPricing.cacheWrite) / 1_000_000;
}

/**
 * Estimate the cost of a single turn on a given model with existing cache.
 * Assumes 70% cache read, 30% fresh input, no cache write (steady state).
 */
export function estimateTurnCost(
  model: string,
  contextTokens: number,
  outputTokens: number
): number | null {
  const pricing = getModelPricing(model, contextTokens);
  if (!pricing) return null;
  
  const cacheRead = Math.round(contextTokens * 0.7);
  const freshInput = contextTokens - cacheRead;
  
  return (freshInput * pricing.input + cacheRead * pricing.cacheRead + outputTokens * pricing.output) / 1_000_000;
}
