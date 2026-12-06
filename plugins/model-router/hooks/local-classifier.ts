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

// High-confidence mechanical indicators (simple, single-file operations)
const MECHANICAL_PATTERNS = [
  // Typo fixes
  /\b(?:fix|correct)\s+(?:the\s+)?typo/i,
  // Simple formatting/sorting
  /\b(?:format|prettier|sort)\s+(?:the\s+)?(?:imports?|scripts|keys)\b/i,
  // Simple renames (various forms)
  /\brename\s+(?:the\s+)?(?:helper\s+)?(?:function|variable|const(?:ant)?|local\s+variable)\s+\w+\s+to\s+\w+/i,
  // Update string/label (simple value changes)
  /\bupdate\s+(?:the\s+)?(?:string|label|value)\s+.*?\s+to\s+/i,
  // Documentation updates
  /\b(?:add|update|fix)\s+(?:a\s+)?(?:jsdoc|comment|changelog|readme|bullet\s+point|markdown)\b/i,
  // List/lookup queries
  /\b(?:where\s+is|list\s+all|show\s+me)\s+(?:the\s+)?\w+/i,
  // Extract constant
  /\bextract\s+(?:the\s+)?(?:magic\s+)?number\s+\d+\s+into\s+a\s+\w+\s+constant/i,
  // Add type annotations
  /\badd\s+(?:explicit\s+)?(?:typescript\s+)?(?:return\s+)?type\s+annotations?\b/i,
  // Fix formatting issues (trailing comma, etc.)
  /\bfix\s+(?:the\s+)?trailing\s+comma/i,
];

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
  sanitized: SanitizedPrompt,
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

  // 6. Very short prompts (<80 chars) without clear mechanical pattern: defer
  // These might be ambiguous follow-ups or unclear questions
  if (sanitized.charCount < 80 && !MECHANICAL_PATTERNS.some(re => re.test(rawText))) {
    return { decision: 'skip', reason: 'short_ambiguous' };
  }

  // 7. High-confidence mechanical: simple, single-file operations
  // Relaxed constraints for better skip rate
  if (
    sanitized.charCount < 250 &&
    sessionContext.totalContextTokens < 25_000 &&
    MECHANICAL_PATTERNS.some(re => re.test(rawText))
  ) {
    return { decision: 'mechanical', reason: 'high_confidence_mechanical' };
  }

  // 8. Longer prompts with clear mechanical pattern
  if (
    sanitized.charCount >= 250 &&
    sanitized.charCount < 450 &&
    sessionContext.totalContextTokens < 10_000 &&
    MECHANICAL_PATTERNS.slice(0, 5).some(re => re.test(rawText))
  ) {
    return { decision: 'mechanical', reason: 'mechanical_with_constraints' };
  }

  // 9. Very short and simple operations (under 120 chars) with mechanical keywords
  // Examples: "Fix typo", "Sort imports", "Add JSDoc"
  if (
    sanitized.charCount < 120 &&
    /\b(?:fix|sort|add|update|rename|format|list|where|extract)\b/i.test(rawText) &&
    !VAGUE_PATTERNS.some(re => re.test(rawText))
  ) {
    return { decision: 'mechanical', reason: 'short_simple_mechanical' };
  }

  // 10. Default: defer to Haiku for safety
  return { decision: 'skip', reason: 'default_defer_to_haiku' };
}
