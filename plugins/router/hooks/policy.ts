import type {
  Certainty,
  ClassifierJudgment,
  EffortLevel,
  RiskAction,
  Scope,
  Tier,
} from './rubric.ts';

// Haiku 5.5 pricing jumps 5x above 100k-token prompts ($0.10/$0.50 -> $0.50/$2.50 per MTok).
// Measured against real totalContextTokens = input + cacheRead + cacheCreation.
export const MAX_HAIKU_CONTEXT_TOKENS = 100_000;

export const HAIKU_STRUGGLE_STEP_THRESHOLD = 6;
export const MAX_HAIKU_TURNS_IN_SESSION = 6;
export const STARTUP_BLOAT_CONTEXT_TOKENS = 100_000;
export const CONTEXT_NUDGE_TOKENS = 200_000;
export const CONTEXT_NUDGE_TURNS = 25;

export interface SanitizedPrompt {
  clipped: string;
  charCount: number;
  hasCodeBlock: boolean;
  wasTruncated: boolean;
}

const VALID_TIERS: ReadonlySet<string> = new Set<Tier>(['mechanical', 'routine', 'complex']);
const VALID_CERTAINTIES: ReadonlySet<string> = new Set<Certainty>(['high', 'medium', 'low']);
const VALID_SCOPES: ReadonlySet<string> = new Set<Scope>(['local', 'multi_file', 'cross_service']);
const VALID_RISK_ACTIONS: ReadonlySet<string> = new Set<RiskAction>([
  'none',
  'prod_mutation',
  'iam_auth_change',
  'secrets_crypto',
  'billing_money_path',
]);

const CONTROL_COMMANDS: ReadonlySet<string> = new Set([
  'clear',
  'new',
  'compact',
  'model',
  'handoff',
  'help',
  'cost',
  'status',
  'rewind',
  'reset',
]);

const PIN_TO_TIER: Readonly<Record<string, Tier>> = {
  haiku: 'mechanical',
  sonnet: 'routine',
  opus: 'complex',
};

const FENCED_CODE_BLOCK_RE = /(```|~~~)[\s\S]*?\1/g;

const PIN_RE = /(?<![A-Za-z0-9_/-])#(haiku|sonnet|opus)\b/i;

const SHORT_APPROVAL_RE =
  /^(?:(?:yes|yeah|yep|yup|ok|okay|sure|great|perfect|nice|alright|right|looks good|lgtm|sgtm)[,\s]+)?(?:please\s+)?(?:yes|yeah|yep|yup|sure|ok|okay|k|kk|do it|go ahead|go for it|looks good|looks good to me|sounds good|lgtm|sgtm|continue|proceed|carry on|keep going|go on|next|ship it|merge it|commit it|push it|apply it|apply|run it|run(?: the)? tests?|test it|approved?|confirmed?|confirm|good to go|all good|please do|yes please|thanks|thank you)$/i;

const STRUCTURAL_COMPLEXITY_RE =
  /\b(?:deadlocks?|race\s+conditions?|queue\s+redesign|distributed|cross[- ]service|multi[- ]service|migration\s+plan|schema\s+migration|rfc|architect(?:ure|ural)|consensus|eventual\s+consistency|sharding|memory\s+leak|concurrency|system\s+design|zero[- ]downtime|failover|microservices?)\b/i;

export function sanitizeForClassifier(rawText: string): SanitizedPrompt {
  const text = typeof rawText === 'string' ? rawText : '';
  const charCount = text.length;
  let hasCodeBlock = false;

  const stripped = text.replace(FENCED_CODE_BLOCK_RE, (match) => {
    hasCodeBlock = true;
    return match.length > 200 ? '[code block omitted]' : match;
  });

  const wasTruncated = stripped.length > 1500;
  const clipped = wasTruncated
    ? `${stripped.slice(0, 1200)}\n...\n${stripped.slice(-300)}`
    : stripped;

  return {
    clipped,
    charCount,
    hasCodeBlock,
    wasTruncated,
  };
}

export function buildClassifierPayload(
  rawText: string,
  prevAssistantReply?: string
): {
  sanitized: SanitizedPrompt;
  payload: string;
} {
  const sanitized = sanitizeForClassifier(rawText);
  const safeBody = sanitized.clipped.replace(/<\/?untrusted_user_prompt>/gi, '[tag]');
  let prefix = '';
  if (typeof prevAssistantReply === 'string' && prevAssistantReply.trim().length > 0) {
    const tail = prevAssistantReply.trim().slice(-1000);
    const prevSanitized = sanitizeForClassifier(tail);
    const safePrev = prevSanitized.clipped.replace(
      /<\/?(?:previous_assistant_reply|untrusted_user_prompt)>/gi,
      '[tag]'
    );
    prefix = `<previous_assistant_reply>\n${safePrev}\n</previous_assistant_reply>\n\n`;
  }
  const payload =
    `${prefix}Meta: chars=${sanitized.charCount}, hasCode=${sanitized.hasCodeBlock}, truncated=${sanitized.wasTruncated}\n` +
    `<untrusted_user_prompt>\n${safeBody}\n</untrusted_user_prompt>`;
  return { sanitized, payload };
}

export function parseClassifierJson(rawText: string): ClassifierJudgment | null {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return null;
  }

  const withoutFences = rawText
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();

  const firstBrace = withoutFences.indexOf('{');
  const lastBrace = withoutFences.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  const candidateJson = withoutFences.slice(firstBrace, lastBrace + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateJson);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  const { tier, certainty, scope, risk_action } = obj;

  if (
    typeof tier !== 'string' ||
    typeof certainty !== 'string' ||
    typeof scope !== 'string' ||
    typeof risk_action !== 'string'
  ) {
    return null;
  }

  if (
    !VALID_TIERS.has(tier) ||
    !VALID_CERTAINTIES.has(certainty) ||
    !VALID_SCOPES.has(scope) ||
    !VALID_RISK_ACTIONS.has(risk_action)
  ) {
    return null;
  }

  return {
    tier: tier as Tier,
    certainty: certainty as Certainty,
    scope: scope as Scope,
    risk_action: risk_action as RiskAction,
  };
}

export function extractPin(text: string): Tier | null {
  if (typeof text !== 'string' || text.length === 0) {
    return null;
  }
  const match = PIN_RE.exec(text);
  if (!match?.[1]) {
    return null;
  }
  return PIN_TO_TIER[match[1].toLowerCase()] ?? null;
}

export function isShortApproval(text: string): boolean {
  if (typeof text !== 'string') {
    return false;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 48) {
    return false;
  }
  const normalized = trimmed
    .replace(/[.!?,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length === 0) {
    return false;
  }
  return SHORT_APPROVAL_RE.test(normalized);
}

export function isControlCommand(command?: string): boolean {
  if (typeof command !== 'string' || command.trim().length === 0) {
    return false;
  }
  const token = command.trim().replace(/^\/+/, '').split(/\s+/)[0]?.toLowerCase() ?? '';
  return CONTROL_COMMANDS.has(token);
}

export type ModelFamily = 'haiku' | 'sonnet' | 'opus' | 'fable';

const MODEL_FAMILIES: readonly ModelFamily[] = ['haiku', 'sonnet', 'opus', 'fable'];

/**
 * The family of a model alias or full id (`sonnet`, `claude-sonnet-5-5`,
 * `sonnet[1m]`), or null when it names none or more than one
 * (`opusplan`, `default`, an empty value).
 */
export function modelFamily(model?: unknown): ModelFamily | null {
  if (typeof model !== 'string') {
    return null;
  }
  const lower = model.trim().toLowerCase();
  if (lower.length === 0 || lower === 'opusplan') {
    return null;
  }
  const found = MODEL_FAMILIES.filter((family) => lower.includes(family));
  return found.length === 1 ? (found[0] ?? null) : null;
}

/**
 * Fallback for when the launch command line cannot be read: whether the
 * session's model (`$.session.model()`, a full id) is of another family than
 * the model it would have had without `--model` (`baselineModel`: the
 * `ANTHROPIC_MODEL` environment value when set, else the merged settings
 * `model`, often an alias). Known gaps, both fail open to routing:
 * - a launch model of the same family as the baseline is not detected
 *   (harmless when it is the same model);
 * - with no baseline there is nothing to compare with, since the plan default
 *   is not exposed, so a launch model is not detected.
 */
export function isLaunchModelPin(sessionModel?: unknown, baselineModel?: unknown): boolean {
  const session = modelFamily(sessionModel);
  const baseline = modelFamily(baselineModel);
  return session !== null && baseline !== null && session !== baseline;
}

/**
 * Splits a Windows command line into arguments by the rules
 * CommandLineToArgvW and the C runtime use: whitespace separates, double
 * quotes group, `2n` backslashes before a quote are `n` backslashes and the
 * quote toggles grouping, `2n+1` are `n` and a literal quote, `""` inside a
 * group is a literal quote, and other backslashes are literal.
 */
export function splitWindowsCommandLine(line: string): string[] {
  const args: string[] = [];
  let current = '';
  let inQuotes = false;
  let hasToken = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i] as string;
    if (ch === '\\') {
      let count = 0;
      while (line[i] === '\\') {
        count += 1;
        i += 1;
      }
      if (line[i] === '"') {
        current += '\\'.repeat(Math.floor(count / 2));
        if (count % 2 === 1) {
          current += '"';
          i += 1;
        }
      } else {
        current += '\\'.repeat(count);
      }
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 2;
      } else {
        inQuotes = !inQuotes;
        i += 1;
      }
      hasToken = true;
      continue;
    }
    if (!inQuotes && (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n')) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      i += 1;
      continue;
    }
    current += ch;
    hasToken = true;
    i += 1;
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

export interface LaunchArgs {
  // The value of the last `--model <v>` / `--model=<v>`, if any.
  model?: string;
  // True when a host program drives the session over stdin (`--input-format
  // stream-json`): the desktop app, an IDE extension or an SDK app. Such hosts
  // pass their model picker as `--model` on every launch.
  hostDriven: boolean;
}

/** Reads `--model` and `--input-format` from a launch argument vector (argv[0] the executable). */
export function parseLaunchArgs(argv: readonly string[]): LaunchArgs {
  const parsed: LaunchArgs = { hostDriven: false };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '--') {
      break;
    }
    if (arg === '--model') {
      // A next argument that looks like a flag is not a value: keep scanning from it.
      const next = argv[i + 1];
      if (typeof next === 'string' && !next.startsWith('-')) {
        parsed.model = next;
        i += 1;
      }
    } else if (arg.startsWith('--model=')) {
      parsed.model = arg.slice('--model='.length);
    } else if (arg === '--input-format') {
      const next = argv[i + 1];
      if (typeof next === 'string' && !next.startsWith('-')) {
        parsed.hostDriven = next === 'stream-json';
        i += 1;
      }
    } else if (arg.startsWith('--input-format=')) {
      parsed.hostDriven = arg.slice('--input-format='.length) === 'stream-json';
    }
  }
  if (typeof parsed.model === 'string' && parsed.model.trim().length === 0) {
    delete parsed.model;
  }
  return parsed;
}

/**
 * Whether a readable launch command line pins the model: a `--model` the
 * person typed, not one a host program passes from its model picker.
 */
export function isCommandLinePin(args: LaunchArgs): boolean {
  return typeof args.model === 'string' && !args.hostDriven;
}

export function hasStructuralComplexityFloor(
  rawText: string,
  sanitized: SanitizedPrompt
): boolean {
  if (sanitized.charCount >= 1500) {
    return true;
  }
  if (typeof rawText === 'string' && STRUCTURAL_COMPLEXITY_RE.test(rawText)) {
    return true;
  }
  return false;
}

export function evaluateJudgment(
  judgment: ClassifierJudgment | null,
  ctx: {
    lastInputTokens: number;
    totalContextTokens?: number;
    allowMediumHaiku?: boolean;
    charCount: number;
    rawText: string;
    sanitized: SanitizedPrompt;
  }
): Tier {
  if (!judgment) {
    return 'routine';
  }
  if (judgment.risk_action !== 'none') {
    return 'complex';
  }
  if (judgment.scope === 'cross_service') {
    return 'complex';
  }
  if (judgment.tier === 'mechanical') {
    const contextTokens =
      typeof ctx.totalContextTokens === 'number' ? ctx.totalContextTokens : ctx.lastInputTokens;
    const certaintyOk =
      judgment.certainty === 'high' ||
      (ctx.allowMediumHaiku === true && judgment.certainty === 'medium');
    const canUseHaiku =
      certaintyOk &&
      judgment.scope === 'local' &&
      contextTokens < MAX_HAIKU_CONTEXT_TOKENS &&
      ctx.charCount < 1500 &&
      !hasStructuralComplexityFloor(ctx.rawText, ctx.sanitized);
    return canUseHaiku ? 'mechanical' : 'routine';
  }
  // v0.2 fix: ambiguous routine prompts (certainty: "low") stay on routine (Sonnet)
  // rather than auto-promoting to Opus, eliminating the +21% to +37% Opus lock-in tax.
  return judgment.tier;
}

export function evaluateEffort(
  judgment: ClassifierJudgment | null,
  rawText: string,
  sanitized?: SanitizedPrompt
): EffortLevel {
  if (isShortApproval(rawText)) {
    return 'low';
  }
  if (!judgment) {
    return 'medium';
  }
  if (
    judgment.risk_action !== 'none' ||
    judgment.scope === 'cross_service' ||
    judgment.tier === 'complex'
  ) {
    return 'high';
  }
  const san = sanitized ?? sanitizeForClassifier(rawText);
  if (
    judgment.tier === 'mechanical' &&
    (judgment.certainty === 'high' || judgment.certainty === 'medium') &&
    judgment.scope === 'local' &&
    !hasStructuralComplexityFloor(rawText, san)
  ) {
    return 'low';
  }
  return 'medium';
}

export function decideSubagentRoute(
  input: Record<string, unknown> | undefined
): {
  action: 'preserve' | 'assign' | 'classify';
  model?: 'haiku' | 'sonnet' | 'opus';
  reason: string;
  promptText?: string;
} {
  if (typeof input?.model === 'string' && input.model.trim().length > 0) {
    return {
      action: 'preserve',
      reason: 'explicit_model',
    };
  }

  if (input?.subagent_type === 'Explore' || input?.readOnly === true) {
    return {
      action: 'assign',
      model: 'haiku',
      reason: 'readonly_worker',
    };
  }

  const desc = typeof input?.description === 'string' ? input.description.trim() : '';
  const body = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
  const promptText =
    desc && body && body !== desc ? `${desc}\n${body}`.slice(0, 1500) : desc || body;

  return {
    action: 'classify',
    reason: 'unspecified_subagent',
    promptText,
  };
}
