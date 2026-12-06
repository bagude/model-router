import type { Tier } from './rubric.ts';
import type { RouteState, StruggleSignals } from './state.ts';

export const STRUGGLE_THRESHOLDS = {
  TOOL_ERROR_THRESHOLD: 3,
  CONSECUTIVE_TOOL_ERROR_THRESHOLD: 2,
  TEST_FAILURE_THRESHOLD: 2,
  USER_CORRECTION_THRESHOLD: 2,
  FILE_CHURN_THRESHOLD: 3,
  ABORT_THRESHOLD: 1,
  ESCALATION_COOLDOWN_TURNS: 3,
  WEIGHTED_SCORE_THRESHOLD: 5,
} as const;

const STRUGGLE_WEIGHTS = {
  toolError: 1.0,
  consecutiveToolError: 2.0,
  testFailure: 1.5,
  userCorrection: 2.0,
  fileChurn: 1.0,
  abort: 3.0,
} as const;

export interface StruggleDetectionResult {
  shouldEscalate: boolean;
  score: number;
  signals: {
    toolErrorCount: number;
    consecutiveToolErrors: number;
    testFailureCount: number;
    userCorrectionCount: number;
    fileChurnCount: number;
    abortCount: number;
  };
  reasons: string[];
}

export function computeStruggleScore(signals: StruggleSignals): number {
  const fileChurnCount = Array.from(signals.fileEditMap.values()).filter(
    (count) => count >= STRUGGLE_THRESHOLDS.FILE_CHURN_THRESHOLD
  ).length;

  return (
    signals.toolErrorCount * STRUGGLE_WEIGHTS.toolError +
    signals.consecutiveToolErrors * STRUGGLE_WEIGHTS.consecutiveToolError +
    signals.testFailureCount * STRUGGLE_WEIGHTS.testFailure +
    signals.userCorrectionCount * STRUGGLE_WEIGHTS.userCorrection +
    fileChurnCount * STRUGGLE_WEIGHTS.fileChurn +
    signals.abortCount * STRUGGLE_WEIGHTS.abort
  );
}

export function detectStruggle(state: RouteState): StruggleDetectionResult {
  const signals = state.struggleSignals;
  const fileChurnCount = Array.from(signals.fileEditMap.values()).filter(
    (count) => count >= STRUGGLE_THRESHOLDS.FILE_CHURN_THRESHOLD
  ).length;

  const score = computeStruggleScore(signals);
  const reasons: string[] = [];

  if (signals.abortCount >= STRUGGLE_THRESHOLDS.ABORT_THRESHOLD) {
    reasons.push('abort');
  }
  if (signals.consecutiveToolErrors >= STRUGGLE_THRESHOLDS.CONSECUTIVE_TOOL_ERROR_THRESHOLD) {
    reasons.push('consecutive_errors');
  }
  if (signals.userCorrectionCount >= STRUGGLE_THRESHOLDS.USER_CORRECTION_THRESHOLD) {
    reasons.push('user_corrections');
  }
  if (signals.testFailureCount >= STRUGGLE_THRESHOLDS.TEST_FAILURE_THRESHOLD) {
    reasons.push('test_failures');
  }
  if (signals.toolErrorCount >= STRUGGLE_THRESHOLDS.TOOL_ERROR_THRESHOLD) {
    reasons.push('tool_errors');
  }
  if (fileChurnCount > 0) {
    reasons.push('file_churn');
  }

  const turnsSinceLastEscalation = state.turnCount - signals.lastEscalationTurn;
  const cooldownActive = turnsSinceLastEscalation < STRUGGLE_THRESHOLDS.ESCALATION_COOLDOWN_TURNS;

  const shouldEscalate =
    !cooldownActive &&
    (score >= STRUGGLE_THRESHOLDS.WEIGHTED_SCORE_THRESHOLD || reasons.length >= 3);

  return {
    shouldEscalate,
    score,
    signals: {
      toolErrorCount: signals.toolErrorCount,
      consecutiveToolErrors: signals.consecutiveToolErrors,
      testFailureCount: signals.testFailureCount,
      userCorrectionCount: signals.userCorrectionCount,
      fileChurnCount,
      abortCount: signals.abortCount,
    },
    reasons,
  };
}

export function shouldAllowEscalation(state: RouteState, currentModel: string): boolean {
  if (state.lockedByUser && state.source !== 'struggle_escalation') {
    return false;
  }

  if (state.tier === 'complex') {
    return false;
  }

  const ranOnHaiku = typeof currentModel === 'string' && /haiku/i.test(currentModel);
  if (!ranOnHaiku) {
    return false;
  }

  return true;
}

export function detectToolError(result: unknown): boolean {
  if (typeof result === 'object' && result !== null) {
    const obj = result as Record<string, unknown>;
    if (obj.error || obj.isError || obj.failed) {
      return true;
    }
    if (typeof obj.status === 'string' && /error|fail/i.test(obj.status)) {
      return true;
    }
  }
  return false;
}

export function detectTestFailure(toolName: string, result: unknown): boolean {
  if (!/test|spec|check/i.test(toolName)) {
    return false;
  }

  if (typeof result === 'object' && result !== null) {
    const obj = result as Record<string, unknown>;
    if (
      typeof obj.passed === 'boolean' && !obj.passed ||
      typeof obj.success === 'boolean' && !obj.success ||
      typeof obj.failed === 'number' && obj.failed > 0
    ) {
      return true;
    }
  }

  if (typeof result === 'string' && /fail|error|✗|✘|❌/i.test(result)) {
    return true;
  }

  return false;
}

export function detectUserCorrection(promptText: string, lastReply?: string): boolean {
  if (!promptText || typeof promptText !== 'string') {
    return false;
  }

  const correctionPatterns = [
    /\b(?:no|nope|wrong|incorrect|actually|fix|correct|redo|retry|try again|that'?s not)\b/i,
    /\b(?:you (?:made|got|have) (?:a|an)? (?:mistake|error|bug)|that didn'?t work)\b/i,
    /\b(?:instead|rather|not like that|different(?:ly)?)\b/i,
  ];

  const hasCorrection = correctionPatterns.some((pattern) => pattern.test(promptText));

  if (hasCorrection && lastReply && lastReply.length > 50) {
    return true;
  }

  return false;
}

export function detectFileEdit(toolName: string, args: unknown): string | null {
  if (!/edit|write|replace|update|modify|change/i.test(toolName)) {
    return null;
  }

  if (typeof args === 'object' && args !== null) {
    const obj = args as Record<string, unknown>;
    const path = obj.path || obj.file || obj.filePath || obj.filename;
    if (typeof path === 'string' && path.length > 0 && /\.[a-z]{1,4}$/i.test(path)) {
      return path;
    }
  }

  return null;
}
