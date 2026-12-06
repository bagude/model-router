// @ts-expect-error Node native TypeScript requires explicit .ts extensions
import { estimateSwitchCost, estimateTurnCost } from './pricing.ts';
// @ts-expect-error Node native TypeScript requires explicit .ts extensions
import { MODEL_BY_TIER, TIER_RANK } from './rubric.ts';
import type { Tier } from './rubric.ts';

export interface CostAwareInput {
  /** Tier the session is on now; null on turn 1 or after /clear. */
  previous: Tier | null;
  /** Tier the classifier chose for this prompt. */
  candidate: Tier;
  /** True when earlier turns carried thinking blocks. */
  hasThinkingHistory: boolean;
  /** True when the user allows a cross-model switch despite thinking history. */
  allowCrossModelSwitch: boolean;
  /** Estimated prompt tokens now in context (0 when unknown). */
  contextTokens: number;
}

export interface CostAwareDecision {
  tier: Tier;
  reason: string;
}

const EXPECTED_OUTPUT_TOKENS: Readonly<Record<Tier, number>> = {
  mechanical: 260,
  routine: 900,
  complex: 1850,
};

const BASE_REMAINING_TURNS: Readonly<Record<Tier, number>> = {
  mechanical: 1,
  routine: 3,
  complex: 5,
};

// A downward move must save more than this beyond the cache rebuild cost.
export const SAVINGS_THRESHOLD_USD = 0.0001;

/**
 * Pick the tier for the cost-aware strategy.
 *
 * Only a downward move is gated by cost. Going up is never blocked: under-routing
 * a complex task costs more than any cache rebuild.
 */
export function decideCostAwareTier(input: CostAwareInput): CostAwareDecision {
  const { previous, candidate } = input;

  if (previous === null) {
    return { tier: candidate, reason: 'classified' };
  }
  if (TIER_RANK[candidate] > TIER_RANK[previous]) {
    return { tier: candidate, reason: 'tier_escalated' };
  }
  if (TIER_RANK[candidate] === TIER_RANK[previous]) {
    return { tier: previous, reason: 'same_tier' };
  }

  // Downward: a cross-model switch after thinking blocks is unverified, so hold.
  if (input.hasThinkingHistory && !input.allowCrossModelSwitch) {
    return { tier: previous, reason: 'hold_thinking_history' };
  }

  const contextTokens = input.contextTokens > 0 ? input.contextTokens : 4000;
  const fromModel = MODEL_BY_TIER[previous];
  const toModel = MODEL_BY_TIER[candidate];
  const output = EXPECTED_OUTPUT_TOKENS[candidate];
  const contextAdjustment = contextTokens > 50_000 ? 0.5 : 1;
  const remainingTurns = Math.max(1, Math.round(BASE_REMAINING_TURNS[candidate] * contextAdjustment));

  const rebuild = estimateSwitchCost(fromModel, toModel, contextTokens);
  const stayTurn = estimateTurnCost(fromModel, contextTokens, output);
  const switchTurn = estimateTurnCost(toModel, contextTokens, output);
  if (rebuild === null || stayTurn === null || switchTurn === null) {
    return { tier: previous, reason: 'hold_pricing_unavailable' };
  }

  // Reasons are fixed codes: the telemetry collector redacts any string longer than
  // 36 characters, and a dollar figure in the code would make every value unique.
  const savings = (stayTurn - switchTurn) * remainingTurns - rebuild;
  if (savings > SAVINGS_THRESHOLD_USD) {
    return { tier: candidate, reason: 'downgrade_saves_cost' };
  }
  return { tier: previous, reason: 'hold_switch_too_costly' };
}
