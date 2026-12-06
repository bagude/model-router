import type { Tier } from './rubric.ts';
import type { SanitizedPrompt } from './policy.ts';

export interface LocalClassifierResult {
  /**
   * 'skip' means defer to Haiku classifier.
   * Tier means confidently classify without calling Haiku.
   */
  decision: 'skip' | Tier;
  reason: string;
}

/**
 * Conservative local pre-classifier that handles obvious cases without calling Haiku.
 * 
 * Design principles:
 * - Never under-route: when uncertain, defer to Haiku
 * - High precision, low recall: only classify mechanical when very confident
 * - Fast: simple regex and length checks
 * - Session-aware: respect current tier ratchet and context size
 */

// Risk keywords that require complex handling or Haiku judgment
const RISK_KEYWORDS_RE = /\b(?:iam|auth(?:entication|orization)?|oauth|oidc|jwt|secret|kms|encrypt(?:ion|ed)?|decrypt|crypto|vault|billing|invoice|charge|payment|refund|ledger|settlement|prod(?:uction)?|canary|rollout|rollback|deploy(?:ment)?)\b/i;

// Distributed system complexity indicators
const DISTRIBUTED_KEYWORDS_RE = /\b(?:distributed|cross[- ]service|multi[- ]service|microservices?|deadlock|race\s+condition|migration|migrate|schema|architect(?:ure)?|redesign|saga|orchestrat(?:or|ion))\b/i;

// Positive evidence for "mechanical": the WHOLE prompt must be one small action
// from this list, plus nothing but locators (a file path, a line number, a
// quoted string, "<name> function"). A keyword or a matching fragment inside a
// larger request is not evidence; leftover words mean we do not know what the
// rest of the request asks for, so we defer to Haiku.
const WORD = String.raw`[A-Za-z_$][\w$]*`;
const MECHANICAL_ACTIONS: RegExp[] = [
  // Typo fixes
  /^(?:fix|correct)\s+(?:the\s+|a\s+)?typos?\b/i,
  // Simple renames of one named symbol
  new RegExp(String.raw`^rename\s+(?:the\s+)?(?:(?:helper|local)\s+)?(?:function|variable|const(?:ant)?)\s+${WORD}\s+to\s+${WORD}\b`, 'i'),
  // Formatting and sorting
  /^sort\s+(?:the\s+)?imports?\b(?:\s+alphabetically)?/i,
  /^(?:format|prettify)\s+(?=(?:this\s+file|the\s+file|\S+\.\w{1,5})\b)/i,
  /^add\s+(?:a\s+)?(?:semicolon|trailing\s+comma|(?:final\s+)?newline)\b/i,
  /^fix\s+(?:the\s+)?trailing\s+comma\b/i,
  /^change\s+const\s+to\s+let\b/i,
  /^replace\s+(?:the\s+)?(?:double|single)\s+quotes\s+with\s+(?:double|single)\s+quotes\b/i,
  // Comments and docs on one named thing
  new RegExp(String.raw`^add\s+(?:a\s+)?(?:jsdoc|todo)(?:\s+comments?)?(?:\s+(?:to|for)\s+${WORD})?(?![\w$])`, 'i'),
  /^add\s+(?:explicit\s+)?(?:typescript\s+)?(?:return\s+)?type\s+annotations?\b/i,
  // Extract one named constant
  new RegExp(String.raw`^extract\s+(?:the\s+)?(?:magic\s+)?number\s+\d+\s+(?:in)?to\s+(?:a\s+)?(?:constant\s+)?${WORD}(?:\s+constant)?\b`, 'i'),
  // Read-only lookups about one named thing
  new RegExp(String.raw`^where\s+is\s+${WORD}\s+(?:defined|declared)\b`, 'i'),
  /^list\s+(?:all\s+)?(?:the\s+)?exported\s+(?:functions|constants|types)\b/i,
];

// Locators that may follow the action. Nothing else may remain.
const LOCATOR_TOKEN_RE = new RegExp(
  String.raw`^\s*(?:` +
    [
      String.raw`'[^'\n]{1,60}'`,
      String.raw`"[^"\n]{1,60}"`,
      String.raw`(?:[\w.-]+[\\/])*[\w.-]+\.[A-Za-z]{1,5}(?::\d+)?(?![\w.])`,
      String.raw`lines?\s+\d+(?:\s*(?:-|to)\s*\d+)?`,
      String.raw`[\w$]+\s+(?:function|method)\b`,
      String.raw`(?:the|this|a|an|file|function|helper|method|in|on|at|of|to|from|for|above|below|with|top|end|beginning|bottom|should|be|instead|comment|alphabetically|prettier|single|double|quotes|tabs|spaces)\b`,
      '->',
      '=>',
      '[:,]',
    ].join('|') +
    ')',
  'i'
);

const MAX_MECHANICAL_CHARS = 160;

/** True when the whole prompt is one small mechanical action plus locators only. */
function isSingleMechanicalAction(rawText: string): boolean {
  const text = rawText.trim().replace(/[.!]+$/, '');
  if (text.length === 0 || text.length > MAX_MECHANICAL_CHARS) return false;
  if (/[\n`?]/.test(text)) return false;
  const body = text.replace(/^please\s+/i, '');
  const action = MECHANICAL_ACTIONS.map((re) => re.exec(body)).find((m) => m !== null);
  if (!action) return false;
  let rest = body.slice(action[0].length);
  while (rest.trim().length > 0) {
    const token = LOCATOR_TOKEN_RE.exec(rest);
    if (!token) return false;
    rest = rest.slice(token[0].length);
  }
  return true;
}

// Vague or ambiguous prompts that need Haiku judgment
const VAGUE_PATTERNS = [
  /^\s*(?:can\s+you\s+)?(?:look\s+at|check|review|help|fix)\s+(?:this|that)\s*[.?]*\s*$/i,
  /^\s*(?:make|improve|optimize)\s+(?:this|that|it)\s+(?:better|faster|work)/i,
];

/**
 * Attempt to classify the prompt locally without calling Haiku.
 * Returns 'skip' to defer to Haiku, or a Tier when confident.
 */
export function tryLocalClassify(
  rawText: string,
  _sanitized: SanitizedPrompt,
  sessionContext: {
    currentTier: Tier | null;
    totalContextTokens: number;
    turnCount: number;
  }
): LocalClassifierResult {
  // 1. Respect existing tier ratchet: never downgrade
  if (sessionContext.currentTier === 'complex') {
    return { decision: 'skip', reason: 'session_locked_complex' };
  }
  if (sessionContext.currentTier === 'routine' && sessionContext.turnCount > 0) {
    return { decision: 'skip', reason: 'session_locked_routine' };
  }

  // 2. Large context (>100k tokens) needs Haiku judgment for tier/effort
  if (sessionContext.totalContextTokens > 100_000) {
    return { decision: 'skip', reason: 'large_context_needs_judgment' };
  }

  // 3. Vague or ambiguous prompts: defer to Haiku
  if (VAGUE_PATTERNS.some(re => re.test(rawText))) {
    return { decision: 'skip', reason: 'vague_prompt' };
  }

  // 4. Any risk keywords: defer to Haiku (conservative)
  if (RISK_KEYWORDS_RE.test(rawText)) {
    return { decision: 'skip', reason: 'risk_keywords_detected' };
  }

  // 5. Distributed/architectural complexity: defer to Haiku
  if (DISTRIBUTED_KEYWORDS_RE.test(rawText)) {
    return { decision: 'skip', reason: 'complexity_keywords_detected' };
  }

  // 6. Mechanical only on positive evidence: the whole prompt is one small
  // mechanical action (see isSingleMechanicalAction) and the context is small.
  if (
    sessionContext.totalContextTokens < 25_000 &&
    isSingleMechanicalAction(rawText)
  ) {
    return { decision: 'mechanical', reason: 'single_mechanical_action' };
  }

  // 7. Default: defer to Haiku for safety
  return { decision: 'skip', reason: 'default_defer_to_haiku' };
}
