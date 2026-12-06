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
  DISTINCT_SIGNAL_TYPES_THRESHOLD: 3,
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

  // One entry per signal family. Consecutive errors are a sharper form of tool errors, not a
  // separate family, so they do not count as a second distinct type.
  if (signals.abortCount >= STRUGGLE_THRESHOLDS.ABORT_THRESHOLD) {
    reasons.push('abort');
  }
  if (
    signals.toolErrorCount >= STRUGGLE_THRESHOLDS.TOOL_ERROR_THRESHOLD ||
    signals.consecutiveToolErrors >= STRUGGLE_THRESHOLDS.CONSECUTIVE_TOOL_ERROR_THRESHOLD
  ) {
    reasons.push('tool_errors');
  }
  if (signals.userCorrectionCount >= STRUGGLE_THRESHOLDS.USER_CORRECTION_THRESHOLD) {
    reasons.push('user_corrections');
  }
  if (signals.testFailureCount >= STRUGGLE_THRESHOLDS.TEST_FAILURE_THRESHOLD) {
    reasons.push('test_failures');
  }
  if (fileChurnCount > 0) {
    reasons.push('file_churn');
  }

  const turnsSinceLastEscalation = state.turnCount - signals.lastEscalationTurn;
  const cooldownActive = turnsSinceLastEscalation < STRUGGLE_THRESHOLDS.ESCALATION_COOLDOWN_TURNS;

  const shouldEscalate =
    !cooldownActive &&
    (score >= STRUGGLE_THRESHOLDS.WEIGHTED_SCORE_THRESHOLD || reasons.length >= STRUGGLE_THRESHOLDS.DISTINCT_SIGNAL_TYPES_THRESHOLD);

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

const SHELL_TOOL_NAMES: readonly string[] = ['Bash', 'PowerShell'];
const EDIT_TOOL_NAMES: readonly string[] = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

// A command that runs a test suite. The command text identifies a test run; the tool name
// (Bash / PowerShell) never does.
const TEST_COMMAND_PATTERNS: readonly RegExp[] = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::\S+)?(?:\s|$)/i,
  /\bnode\s+(?:\S+\s+)*--test\b/i,
  /\b(?:py\.?test|pytest)\b/i,
  /\bpython\d?(?:\.\d+)?\s+-m\s+(?:pytest|unittest)\b/i,
  /\bgo\s+test\b/i,
  /\bcargo\s+(?:test|nextest)\b/i,
  /\b(?:jest|vitest|mocha|rspec|phpunit)\b/i,
  /\b(?:dotnet|mvn|deno|gradlew?|claude\s+plugin)\s+(?:\S+\s+)?test\b/i,
];

export interface ToolCallView {
  toolName: string;
  params: Record<string, unknown>;
}

/**
 * Claude Code 2.1.333+ passes tool parameters flat on the event (e.command, e.file_path);
 * older and mock harnesses nest them under e.input. Same convention as the Agent handling in
 * register.ts and extractToolParams in app-builder-guard/hooks/guard.ts.
 */
export function viewToolCall(e: unknown): ToolCallView {
  if (typeof e !== 'object' || e === null) {
    return { toolName: '', params: {} };
  }
  const event = e as Record<string, unknown>;
  const toolName = String(event.tool ?? event.name ?? '');
  const nested = event.input;
  const params =
    typeof nested === 'object' && nested !== null
      ? (nested as Record<string, unknown>)
      : event;
  return { toolName, params };
}

/**
 * Reads the OUTCOME of `await next(e)` in a tool.call handler: { result, deny?, isError? }.
 * For the shell tool, `result` is an object with stdout, interrupted and optionally exitCode,
 * isError / is_error, returnCodeInterpretation, backgroundTaskId and timedOutAfterMs.
 */
export function detectToolError(outcome: unknown): boolean {
  if (typeof outcome !== 'object' || outcome === null) {
    return false;
  }
  const o = outcome as Record<string, unknown>;
  if (o.deny !== undefined && o.deny !== false && o.deny !== null) {
    return true;
  }
  if (o.isError === true) {
    return true;
  }
  const result = o.result;
  if (typeof result !== 'object' || result === null) {
    return false;
  }
  const r = result as Record<string, unknown>;
  if (r.isError === true || r.is_error === true || r.interrupted === true) {
    return true;
  }
  if (typeof r.timedOutAfterMs === 'number') {
    return true;
  }
  if (r.backgroundTaskId != null) {
    return false;
  }
  if (typeof r.exitCode === 'number' && r.exitCode !== 0) {
    // A nonzero exit the tool already interpreted (grep: "No matches found") is an answer.
    return !r.returnCodeInterpretation;
  }
  return false;
}

export function isTestCommand(command: string): boolean {
  return TEST_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

/** A shell call whose command is a test run and whose outcome is an error. */
export function detectTestFailure(e: unknown, outcome: unknown): boolean {
  const { toolName, params } = viewToolCall(e);
  if (!SHELL_TOOL_NAMES.includes(toolName)) {
    return false;
  }
  const command = typeof params.command === 'string' ? params.command : '';
  return isTestCommand(command) && detectToolError(outcome);
}

// A correction REJECTS the previous result, so it opens with a rejection. A new request that
// merely contains an imperative ("fix", "retry", "instead") is not one.
const REJECTION_OPENERS: readonly RegExp[] = [
  /^(?:no|nope|nah)(?:\s*[,.!;:\u2014-]|\s*$|\s+(?:that|this|it|you|wait|stop|don'?t|not|still|the (?:test|build|output|fix|code|result)s?\b))/,
  /^(?:wrong|incorrect|not quite|not what i|not right)\b/,
  /^(?:that|this|it)(?:'?s|\s+is)\s+(?:not\s+(?:right|correct|what)|wrong|incorrect|still\s+(?:wrong|broken|failing))/,
  /^(?:that|this|it)\s+(?:didn'?t|did not|doesn'?t|does not|isn'?t|is not|still\s+(?:doesn'?t|does not|isn'?t|fails?|failing|broken|errors?))\b/,
  /^still\s+(?:failing|fails?|broken|wrong|erroring|not\b|doesn'?t|the same|happening|getting)/,
  /^(?:undo|revert)\s+(?:that|this|it|those|the last)\b/,
  /^try\s+(?:it\s+)?again\b/,
  /^(?:redo|retry)\s+(?:that|it|this)\b/,
  /^you\s+(?:broke|missed|forgot|got (?:it|that|this) wrong|made a mistake)\b/,
  /^i\s+(?:said|asked for|meant)\b/,
];

export function detectUserCorrection(promptText: string, lastReply?: string): boolean {
  if (typeof promptText !== 'string' || !lastReply || lastReply.length <= 50) {
    return false;
  }
  const opening = promptText
    .trim()
    .replace(/^[\s"'`*_>(\[]+/, '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'");
  // A hyphenated compound is a different word, not a rejection: "No-op the logger",
  // "Wrong-password attempts should be rate limited".
  if (/^[a-z']+-[a-z]/.test(opening)) {
    return false;
  }
  return REJECTION_OPENERS.some((pattern) => pattern.test(opening));
}

/** The path an edit tool writes, from a flat or nested tool.call event; null for other tools. */
export function detectFileEdit(e: unknown): string | null {
  const { toolName, params } = viewToolCall(e);
  if (!EDIT_TOOL_NAMES.includes(toolName)) {
    return null;
  }
  const path = toolName === 'NotebookEdit' ? params.notebook_path : params.file_path;
  return typeof path === 'string' && path.length > 0 ? path : null;
}
