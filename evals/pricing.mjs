// Re-export centralized pricing from the router hooks module to maintain
// compatibility with existing eval scripts while ensuring a single source of truth.
export {
  PRICE_SNAPSHOT,
  DEFAULT_CLASSIFIER_MODEL,
  ROUTE_MODELS,
  priceModelId,
  tokenCostUsd,
  estimateSwitchCost,
  estimateTurnCost,
  getModelPricing,
} from '../plugins/model-router/hooks/pricing.ts';
