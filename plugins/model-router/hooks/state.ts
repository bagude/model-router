import type { EffortLevel, Tier } from './rubric.ts';

const TIER_ORDER: Readonly<Record<Tier, number>> = {
  mechanical: 0,
  routine: 1,
  complex: 2,
};

export type RouteSource =
  | 'router'
  | 'pin'
  | 'manual_model'
  | 'cli_flag'
  | 'resumed_default'
  | 'fallback'
  | 'struggle_escalation';

export interface StruggleSignals {
  toolErrorCount: number;
  consecutiveToolErrors: number;
  testFailureCount: number;
  userCorrectionCount: number;
  fileEditMap: Map<string, number>;
  abortCount: number;
  lastEscalationTurn: number;
  // Turn count at which an escalation was deferred by thinking history; the next turn's steps run
  // at effort high (prompt.submit would otherwise reset the effort before that step).
  effortBoostTurn: number;
}

export interface RouteState {
  tier: Tier | null;
  effort: EffortLevel | null;
  source: RouteSource;
  lockedByUser: boolean;
  lastInputTokens: number;
  totalContextTokens: number;
  hasThinkingHistory: boolean;
  turnCount: number;
  haikuTurnCount: number;
  haikuStruggleCount: number;
  lastAssistantTail: string;
  nudgedStartupBloat: boolean;
  nudgedContextRunaway: boolean;
  nudgedHaikuCeiling: boolean;
  sessionHash: string;
  struggleSignals: StruggleSignals;
  escalatedByStruggle: boolean;
}

const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

function fnv1a64Hex12(input: string): string {
  let hash = FNV_OFFSET_BASIS_64;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * FNV_PRIME_64) & MASK_64;
  }
  return hash.toString(16).padStart(16, '0').slice(0, 12);
}

export function hashSessionId(sessionId?: string): string {
  if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
    return fnv1a64Hex12(sessionId);
  }
  const seed = `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  return fnv1a64Hex12(seed);
}

function createInitialStruggleSignals(): StruggleSignals {
  return {
    toolErrorCount: 0,
    consecutiveToolErrors: 0,
    testFailureCount: 0,
    userCorrectionCount: 0,
    fileEditMap: new Map(),
    abortCount: 0,
    lastEscalationTurn: -999,
    effortBoostTurn: -1,
  };
}

export function createInitialState(sessionId?: string): RouteState {
  return {
    tier: null,
    effort: null,
    source: 'router',
    lockedByUser: false,
    lastInputTokens: 0,
    totalContextTokens: 0,
    hasThinkingHistory: false,
    turnCount: 0,
    haikuTurnCount: 0,
    haikuStruggleCount: 0,
    lastAssistantTail: '',
    nudgedStartupBloat: false,
    nudgedContextRunaway: false,
    nudgedHaikuCeiling: false,
    sessionHash: hashSessionId(sessionId),
    struggleSignals: createInitialStruggleSignals(),
    escalatedByStruggle: false,
  };
}

export function resetRouteState(state: RouteState, sessionId?: string): void {
  state.tier = null;
  state.effort = null;
  state.source = 'router';
  state.lockedByUser = false;
  state.lastInputTokens = 0;
  state.totalContextTokens = 0;
  state.hasThinkingHistory = false;
  state.turnCount = 0;
  state.haikuTurnCount = 0;
  state.haikuStruggleCount = 0;
  state.lastAssistantTail = '';
  state.nudgedStartupBloat = false;
  state.nudgedContextRunaway = false;
  state.nudgedHaikuCeiling = false;
  state.sessionHash = hashSessionId(sessionId);
  state.struggleSignals = createInitialStruggleSignals();
  state.escalatedByStruggle = false;
}

export function maxTier(a: Tier | null, b: Tier): Tier {
  if (a === null) {
    return b;
  }
  return TIER_ORDER[a] >= TIER_ORDER[b] ? a : b;
}
