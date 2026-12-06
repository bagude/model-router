// @ts-expect-error Node native TypeScript requires explicit .ts extensions
import { EFFORT_BY_TIER, MODEL_BY_TIER, RUBRIC_PROMPT, TIER_RANK } from './rubric.ts';
import type { ClassifierJudgment, EffortLevel, RouterMode, RouterStrategy } from './rubric.ts';
// @ts-expect-error Node native TypeScript requires explicit .ts extensions
import { createInitialState, maxTier, resetRouteState } from './state.ts';
import {
  CONTEXT_NUDGE_TOKENS,
  CONTEXT_NUDGE_TURNS,
  HAIKU_STRUGGLE_STEP_THRESHOLD,
  MAX_HAIKU_CONTEXT_TOKENS,
  MAX_HAIKU_TURNS_IN_SESSION,
  STARTUP_BLOAT_CONTEXT_TOKENS,
  buildClassifierPayload,
  decideSubagentRoute,
  evaluateEffort,
  evaluateJudgment,
  extractPin,
  isControlCommand,
  isShortApproval,
  parseClassifierJson,
  // @ts-expect-error Node native TypeScript requires explicit .ts extensions
} from './policy.ts';
// @ts-expect-error Node native TypeScript requires explicit .ts extensions
import { appendLocalMetric, buildSafeMetric, retainLatestJsonl, toTelemetryLogPayload, utf8Bytes } from './telemetry.ts';
import type { MetricSink, RouterMetricEvent } from './telemetry.ts';
import {
  STRUGGLE_THRESHOLDS,
  detectFileEdit,
  detectStruggle,
  detectTestFailure,
  detectToolError,
  detectUserCorrection,
  shouldAllowEscalation,
  // @ts-expect-error Node native TypeScript requires explicit .ts extensions
} from './struggle-detection.ts';

export interface RegisterOptions {
  mode?: RouterMode;
  strategy?: RouterStrategy;
  allowCrossModelThinkingSwitch?: boolean;
  telemetry?: 'otel' | 'jsonl' | 'both' | 'none';
  jsonlPath?: string;
  jsonlSink?: MetricSink;
  enableStruggleEscalation?: boolean;
}

// `$.fs.read` answers at most 4 MiB, and an append is a read plus a whole-file
// write. Keep the newest complete records in a bounded active file.
const JSONL_MAX_BYTES = 3_500_000;
const JSONL_RETAIN_BYTES_AFTER_TRIM = 3_000_000;
const JSONL_DEFAULT_FILE = 'model-router-metrics.jsonl';
const JSONL_WRITE_ATTEMPTS = 3;

function resolveMode(raw?: string): RouterMode {
  if (raw === 'off' || raw === 'shadow' || raw === 'live') {
    return raw;
  }
  return 'live';
}

function resolveStrategy(raw?: string): RouterStrategy {
  if (raw === 'subagents-only' || raw === 'balanced' || raw === 'aggressive') {
    return raw;
  }
  return 'balanced';
}

function resolveTelemetryMode(raw?: string): 'otel' | 'jsonl' | 'both' | 'none' {
  if (raw === 'otel' || raw === 'jsonl' || raw === 'both' || raw === 'none') {
    return raw;
  }
  return 'otel';
}

function normalizeCommandName(raw?: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().replace(/^\/+/, '').split(/\s+/)[0]?.toLowerCase() ?? '';
}

function extractCompletionText(result: unknown): string {
  if (typeof result === 'string') {
    return result;
  }
  if (!result || typeof result !== 'object') {
    return '';
  }
  const obj = result as Record<string, unknown>;
  if (typeof obj.text === 'string') {
    return obj.text;
  }
  if (typeof obj.output === 'string') {
    return obj.output;
  }
  if (typeof obj.content === 'string') {
    return obj.content;
  }
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((part) => {
        if (typeof part === 'string') {
          return part;
        }
        if (
          part &&
          typeof part === 'object' &&
          typeof (part as Record<string, unknown>).text === 'string'
        ) {
          return (part as Record<string, unknown>).text as string;
        }
        return '';
      })
      .join('\n');
  }
  return '';
}

/**
 * Appends `text` to the file at `path` through `$.fs`, which has no append:
 * stat, read, then write the whole file back conditioned on the version read,
 * retrying when another session wrote in between.
 */
async function appendToFile($: any, path: string, text: string): Promise<void> {
  const batchBytes = utf8Bytes(text);
  for (let attempt = 0; attempt < JSONL_WRITE_ATTEMPTS; attempt += 1) {
    let size = 0;
    let version = 0;
    try {
      const st = await $.fs.stat(path);
      // Never fall back to an unconditional overwrite of an existing log.
      if (st?.kind !== 'file' || !Number.isSafeInteger(st.version)) return;
      size = typeof st.size === 'number' ? st.size : 0;
      version = st.version;
    } catch {
      size = 0;
      version = 0;
    }

    const existing = size > 0 ? String(await $.fs.read(path)) : '';
    const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    const appended = existing + separator + text;
    // stat.size includes UTF-8 bytes. If another process changed the file after the
    // stat, its stale version will fail the write and force a fresh trim decision.
    const content = size + separator.length + batchBytes > JSONL_MAX_BYTES
      ? retainLatestJsonl(
          appended,
          Math.min(JSONL_MAX_BYTES, Math.max(JSONL_RETAIN_BYTES_AFTER_TRIM, batchBytes))
        )
      : appended;
    if (!content) return;
    const result = await $.fs.write(path, content, { ifVersion: version });
    if (!result || result.isSet !== false) {
      return;
    }
  }
}

interface TelemetrySinks {
  useOtel: boolean;
  useJsonl: boolean;
  jsonlSink?: MetricSink;
  configuredJsonlPath?: string;
  pendingJsonl: string[];
  jsonlPath: Promise<string | undefined> | null;
  jsonlFlush: Promise<void> | null;
}

async function resolveJsonlPath($: any, sinks: TelemetrySinks): Promise<string | undefined> {
  if (sinks.configuredJsonlPath) {
    return sinks.configuredJsonlPath;
  }
  try {
    const env = await $.process.hookEnv();
    const dir = typeof env?.CLAUDE_PLUGIN_DATA === 'string' ? env.CLAUDE_PLUGIN_DATA : '';
    return dir ? `${dir.replace(/[\\/]+$/, '')}/${JSONL_DEFAULT_FILE}` : undefined;
  } catch {
    return undefined;
  }
}

async function drainJsonl($: any, sinks: TelemetrySinks): Promise<void> {
  while (sinks.pendingJsonl.length > 0) {
    sinks.jsonlPath ??= resolveJsonlPath($, sinks);
    const path = await sinks.jsonlPath;
    const batch = sinks.pendingJsonl.splice(0).join('');
    if (!path) {
      return;
    }
    try {
      await appendToFile($, path, batch);
    } catch {
      // Fail open: telemetry must never break the router mod.
    }
  }
}

function flushJsonl($: any, sinks: TelemetrySinks): Promise<void> {
  if (!sinks.jsonlFlush) {
    sinks.jsonlFlush = drainJsonl($, sinks).finally(() => {
      sinks.jsonlFlush = null;
    });
  }
  return sinks.jsonlFlush;
}

async function emit($: any, sinks: TelemetrySinks, metric: RouterMetricEvent): Promise<void> {
  if (sinks.useOtel) {
    try {
      await $.telemetry.log(toTelemetryLogPayload(metric));
    } catch {}
  }
  if (sinks.useJsonl) {
    if (sinks.jsonlSink) {
      appendLocalMetric(metric, sinks.jsonlSink);
    } else {
      appendLocalMetric(metric, (line: string) => {
        sinks.pendingJsonl.push(line);
      });
      try {
        await flushJsonl($, sinks);
      } catch {}
    }
  }
}

export function register(on: any, options?: RegisterOptions): void {
  const mode = resolveMode(options?.mode);
  const strategy = resolveStrategy(options?.strategy);
  const telemetryMode = resolveTelemetryMode(options?.telemetry);
  const allowCrossModelThinkingSwitch = options?.allowCrossModelThinkingSwitch ?? false;
  const enableStruggleEscalation = options?.enableStruggleEscalation ?? false;

  const state = createInitialState();
  let lastStepModel: string | undefined;
  // Full context size (input + cacheRead + cacheWrite) of the last main-thread step. turn.complete
  // usage is the sum over every step of the turn, so adding cache reads across steps would count
  // the same cached context once per API call.
  let lastStepContextTokens: number | undefined;
  let lastToolSucceeded = true; // struggle tracking: was the previous tool call free of errors

  const contextFromUsage = (usage: any): number | undefined => {
    if (!usage || typeof usage !== 'object') return undefined;
    const pick = (a: string, b: string): number | undefined =>
      typeof usage[a] === 'number' ? usage[a] : typeof usage[b] === 'number' ? usage[b] : undefined;
    const input = pick('input_tokens', 'inputTokens');
    const read = pick('cache_read_input_tokens', 'cacheReadTokens');
    const write = pick('cache_creation_input_tokens', 'cacheWriteTokens');
    if (input === undefined && read === undefined && write === undefined) return undefined;
    return (input ?? 0) + (read ?? 0) + (write ?? 0);
  };

  // Forwards a turn.step generator unchanged and records the step's own context size.
  async function* forwardStep(
    next: any,
    input: any,
    trackThinking: boolean
  ): AsyncGenerator<any, any, any> {
    const gen = next(input);
    let step = await gen.next();
    while (!step.done) {
      const chunk = step.value;
      if (trackThinking && chunk && typeof chunk === 'object' && chunk.kind === 'thinking') {
        state.hasThinkingHistory = true;
      }
      const sent: any = yield chunk;
      step = await gen.next(sent);
    }
    if (!input?.agentId) {
      const ctx = contextFromUsage(step.value?.usage);
      if (ctx !== undefined && ctx > 0) lastStepContextTokens = ctx;
    }
    return step.value;
  }

  const sinks: TelemetrySinks = {
    useOtel: telemetryMode === 'otel' || telemetryMode === 'both',
    useJsonl: telemetryMode === 'jsonl' || telemetryMode === 'both',
    jsonlSink: options?.jsonlSink,
    configuredJsonlPath:
      typeof options?.jsonlPath === 'string' && options.jsonlPath.trim().length > 0
        ? options.jsonlPath.trim()
        : undefined,
    pendingJsonl: [],
    jsonlPath: null,
    jsonlFlush: null,
  };

  on('command.run', async ($: any, e: any, next: any) => {
    const cmd = normalizeCommandName(e?.command ?? e?.name);
    if (cmd === 'clear' || cmd === 'new' || cmd === 'reset') {
      resetRouteState(state, typeof e?.sessionId === 'string' ? e.sessionId : undefined);
      lastStepModel = undefined;
      lastStepContextTokens = undefined;
      lastToolSucceeded = true;
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'session_reset',
          sessionHash: state.sessionHash,
          mode,
          strategy,
          reason: cmd,
        })
      );
    } else if (cmd === 'model') {
      state.lockedByUser = true;
      state.source = 'manual_model';
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'manual_override',
          sessionHash: state.sessionHash,
          mode,
          strategy,
          tier: state.tier,
          overrideType: 'command_model',
          modelRequested: typeof e?.args === 'string' ? e.args : undefined,
        })
      );
    }
    return next(e);
  });

  on('classic.PostModelSwitch', async ($: any, e: any, next: any) => {
    state.lockedByUser = true;
    state.source = 'manual_model';
    await emit(
      $,
      sinks,
      buildSafeMetric({
        eventType: 'manual_override',
        sessionHash: state.sessionHash,
        mode,
        strategy,
        tier: state.tier,
        overrideType: 'post_model_switch',
        modelRequested:
          typeof e?.model === 'string'
            ? e.model
            : typeof e?.to === 'string'
              ? e.to
              : undefined,
      })
    );
    return next(e);
  });

  on('config.set', async ($: any, e: any, next: any) => {
    const changesModel =
      e?.key === 'model' ||
      e?.path === 'model' ||
      (typeof e?.model === 'string' && e.model.trim().length > 0);
    if (changesModel) {
      state.lockedByUser = true;
      state.source = 'manual_model';
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'manual_override',
          sessionHash: state.sessionHash,
          mode,
          strategy,
          tier: state.tier,
          overrideType: 'config_set',
          modelRequested:
            typeof e?.value === 'string'
              ? e.value
              : typeof e?.model === 'string'
                ? e.model
                : undefined,
        })
      );
    }
    return next(e);
  });

  on('session.start', async ($: any, e: any, next: any) => {
    resetRouteState(state, typeof e?.sessionId === 'string' ? e.sessionId : undefined);
    lastStepModel = undefined;
    lastStepContextTokens = undefined;
    lastToolSucceeded = true;
    if (e?.isResumed || (e?.messageCount ?? 0) > 0) {
      state.lockedByUser = true;
      state.source = 'resumed_default';
    }
    if (typeof e?.cliModel === 'string' && e.cliModel.trim().length > 0) {
      state.lockedByUser = true;
      state.source = 'cli_flag';
    }
    return next(e);
  });

  on('prompt.submit', async ($: any, e: any, next: any) => {
    if (mode === 'off' || e?.isAutomated === true || isControlCommand(e?.command)) {
      return next(e);
    }

    const rawText = typeof e?.text === 'string' ? e.text : '';
    if (/^\s*\//.test(rawText) && isControlCommand(rawText)) {
      return next(e);
    }

    // Detect user corrections when struggle escalation is enabled
    if (enableStruggleEscalation && detectUserCorrection(rawText, state.lastAssistantTail)) {
      state.struggleSignals.userCorrectionCount += 1;
    }

    // Inline pins (#haiku, #sonnet, #opus) always win across every strategy.
    const pinTier = extractPin(rawText);
    if (pinTier !== null) {
      state.tier = pinTier;
      state.effort = EFFORT_BY_TIER[pinTier];
      state.lockedByUser = true;
      state.source = 'pin';
      try {
        await $.ui.log(`[model-router] pinned to ${MODEL_BY_TIER[pinTier]} (${pinTier})`);
      } catch {}
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'manual_override',
          sessionHash: state.sessionHash,
          mode,
          strategy,
          tier: pinTier,
          effort: state.effort,
          modelRequested: MODEL_BY_TIER[pinTier],
          overrideType: 'inline_pin',
          promptCharLen: rawText.length,
        })
      );
      return next(e);
    }

    if (strategy === 'subagents-only' || state.lockedByUser) {
      return next(e);
    }

    // --- STRATEGY: BALANCED (default) ---
    // Holds main thread on active baseline model (zero cache rebuilds), modulates
    // cache-safe per-step effort (low/medium/high), and only escalates model to
    // Opus on a fresh Turn-1 / post-clear mutating risk_action.
    if (strategy === 'balanced') {
      if (isShortApproval(rawText)) {
        state.effort = 'low';
        await emit(
          $,
          sinks,
          buildSafeMetric({
            eventType: mode === 'shadow' ? 'shadow_decision' : 'effort_decision',
            sessionHash: state.sessionHash,
            mode,
            strategy,
            tier: state.tier,
            effort: 'low',
            promptCharLen: rawText.length,
            reason: 'short_approval',
          })
        );
        return next(e);
      }

      const { sanitized, payload } = buildClassifierPayload(
        rawText,
        state.lastAssistantTail || undefined
      );
      const startMs = Date.now();
      let judgment: ClassifierJudgment | null = null;
      let classifierFailed = false;

      try {
        const response = await $.model.complete({
          model: 'haiku',
          effort: 'low',
          prompt: [{ text: RUBRIC_PROMPT }, { text: payload }],
          maxTokens: 90,
          timeoutMs: 6000,
        });
        judgment = parseClassifierJson(extractCompletionText(response));
        if (!judgment) {
          classifierFailed = true;
        }
      } catch {
        classifierFailed = true;
        judgment = null;
      }

      const classifierLatencyMs = Date.now() - startMs;
      const nextEffort: EffortLevel = evaluateEffort(judgment, rawText, sanitized);
      state.effort = nextEffort;

      // Only promote main-thread model to Opus at a zero-cache-penalty boundary
      // when an explicit mutating high-blast-radius risk_action is detected.
      const escalatedOpus =
        state.turnCount === 0 &&
        !state.hasThinkingHistory &&
        judgment !== null &&
        judgment.risk_action !== 'none';
      if (escalatedOpus) {
        state.tier = 'complex';
        state.source = 'router';
      }

      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType:
            mode === 'shadow'
              ? 'shadow_decision'
              : escalatedOpus
                ? 'route_decision'
                : 'effort_decision',
          sessionHash: state.sessionHash,
          mode,
          strategy,
          tier: state.tier,
          candidateTier: judgment?.tier,
          effort: nextEffort,
          certainty: judgment?.certainty,
          scope: judgment?.scope,
          riskAction: judgment?.risk_action,
          modelRequested: escalatedOpus ? MODEL_BY_TIER.complex : undefined,
          classifierLatencyMs,
          promptCharLen: sanitized.charCount,
          reason: classifierFailed
            ? 'classifier_fallback'
            : escalatedOpus
              ? 'risk_action_opus'
              : 'effort_modulated',
        })
      );

      if (mode === 'live') {
        try {
          if (escalatedOpus) {
            await $.ui.log(`[model-router] opus (risk: ${judgment?.risk_action}, effort=high)`);
          } else {
            await $.ui.log(`[model-router] effort=${nextEffort} (${judgment?.tier ?? 'routine'})`);
          }
        } catch {}
      }

      return next(e);
    }

    // --- STRATEGY: AGGRESSIVE ---
    // Turn-1 / post-clear Haiku/Sonnet/Opus main-thread routing with real
    // totalContextTokens < 100k ceiling, monotonic upward ratchet, effort
    // matching, and thinking-signature safety gate.
    if (state.tier === 'complex') {
      state.effort = isShortApproval(rawText) ? 'low' : 'high';
      return next(e);
    }

    if (state.tier && isShortApproval(rawText)) {
      state.effort = 'low';
      return next(e);
    }

    const { sanitized, payload } = buildClassifierPayload(
      rawText,
      state.lastAssistantTail || undefined
    );
    const startMs = Date.now();
    let judgment: ClassifierJudgment | null = null;
    let classifierFailed = false;

    try {
      const response = await $.model.complete({
        model: 'haiku',
        effort: 'low',
        prompt: [{ text: RUBRIC_PROMPT }, { text: payload }],
        maxTokens: 90,
        timeoutMs: 6000,
      });
      judgment = parseClassifierJson(extractCompletionText(response));
      if (!judgment) {
        classifierFailed = true;
      }
    } catch {
      classifierFailed = true;
      judgment = null;
    }

    const classifierLatencyMs = Date.now() - startMs;
    const candidate = evaluateJudgment(judgment, {
      lastInputTokens: state.lastInputTokens,
      totalContextTokens: state.totalContextTokens,
      allowMediumHaiku: state.turnCount === 0,
      charCount: sanitized.charCount,
      rawText,
      sanitized,
    });
    const prevTier = state.tier;
    const nextTier = maxTier(prevTier, candidate);
    const switchingUp = prevTier !== null && TIER_RANK[nextTier] > TIER_RANK[prevTier];

    if (switchingUp && state.hasThinkingHistory && !allowCrossModelThinkingSwitch) {
      state.effort = 'high';
      try {
        await $.ui.log(
          `[model-router] Escalation to ${MODEL_BY_TIER[nextTier]} deferred due to active thinking history (effort raised to high). Run /handoff + /clear to switch models cleanly.`
        );
      } catch {}
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'escalation_blocked_thinking',
          sessionHash: state.sessionHash,
          mode,
          strategy,
          tier: prevTier,
          candidateTier: nextTier,
          effort: state.effort,
          certainty: judgment?.certainty,
          scope: judgment?.scope,
          riskAction: judgment?.risk_action,
          modelRequested: MODEL_BY_TIER[nextTier],
          modelUsed: MODEL_BY_TIER[prevTier],
          classifierLatencyMs,
          promptCharLen: sanitized.charCount,
          reason: 'thinking_history_lock',
        })
      );
      return next(e);
    }

    state.tier = nextTier;
    state.effort = EFFORT_BY_TIER[nextTier];
    state.source = classifierFailed ? 'fallback' : 'router';

    await emit(
      $,
      sinks,
      buildSafeMetric({
        eventType: mode === 'shadow' ? 'shadow_decision' : 'route_decision',
        sessionHash: state.sessionHash,
        mode,
        strategy,
        tier: nextTier,
        candidateTier: candidate,
        effort: state.effort,
        certainty: judgment?.certainty,
        scope: judgment?.scope,
        riskAction: judgment?.risk_action,
        modelRequested: MODEL_BY_TIER[nextTier],
        classifierLatencyMs,
        promptCharLen: sanitized.charCount,
        reason: classifierFailed
          ? 'classifier_fallback'
          : switchingUp
            ? 'tier_escalated'
            : 'classified',
      })
    );
    if (mode === 'live') {
      try {
        await $.ui.log(
          `[model-router] ${MODEL_BY_TIER[nextTier]} (${nextTier}, effort=${state.effort})`
        );
      } catch {}
    }

    return next(e);
  });

  on('turn.step', async function* ($: any, e: any, next: any): AsyncGenerator<any, any, any> {
    if (!e?.agentId && typeof e?.model === 'string') {
      lastStepModel = e.model;
    }

    if (
      mode !== 'live' ||
      e?.agentId ||
      (state.lockedByUser && state.source !== 'pin') ||
      (!state.tier && !state.effort)
    ) {
      return yield* forwardStep(next, e, false);
    }

    if (
      state.turnCount === 0 &&
      (e?.messageCount ?? 0) > 2 &&
      state.source !== 'router' &&
      state.source !== 'pin'
    ) {
      state.lockedByUser = true;
      state.source = 'resumed_default';
      return yield* forwardStep(next, e, false);
    }

    const patched: Record<string, unknown> = { ...e };
    if (state.tier) {
      patched.model = MODEL_BY_TIER[state.tier];
      lastStepModel = MODEL_BY_TIER[state.tier];
    }
    if (state.effort) {
      patched.effort = state.effort;
    }
    if (enableStruggleEscalation && state.struggleSignals.effortBoostTurn === state.turnCount) {
      patched.effort = 'high';
    }

    return yield* forwardStep(next, patched, true);
  });

  on('turn.complete', async ($: any, e: any, next: any) => {
    state.turnCount += 1;

    if (typeof e?.answer === 'string' && e.answer.trim().length > 0) {
      state.lastAssistantTail = e.answer.slice(-1000);
    }

    const inputTokens =
      typeof e?.usage?.input_tokens === 'number'
        ? e.usage.input_tokens
        : typeof e?.usage?.inputTokens === 'number'
          ? e.usage.inputTokens
          : undefined;
    const cacheReadTokens =
      typeof e?.usage?.cache_read_input_tokens === 'number'
        ? e.usage.cache_read_input_tokens
        : typeof e?.usage?.cacheReadTokens === 'number'
          ? e.usage.cacheReadTokens
          : undefined;
    const cacheWriteTokens =
      typeof e?.usage?.cache_creation_input_tokens === 'number'
        ? e.usage.cache_creation_input_tokens
        : typeof e?.usage?.cacheWriteTokens === 'number'
          ? e.usage.cacheWriteTokens
          : undefined;
    const outputTokens =
      typeof e?.usage?.output_tokens === 'number'
        ? e.usage.output_tokens
        : typeof e?.usage?.outputTokens === 'number'
          ? e.usage.outputTokens
          : undefined;

    if (typeof inputTokens === 'number') {
      state.lastInputTokens = inputTokens;
    }

    if (
      typeof inputTokens === 'number' ||
      typeof cacheReadTokens === 'number' ||
      typeof cacheWriteTokens === 'number'
    ) {
      // turn.complete usage sums every API call of the turn, and each call re-reads the cached
      // context, so the sum overstates context size by roughly the number of steps. Use the last
      // main-thread step's own usage (the engine returns it from turn.step; Claude Code 2.1.325
      // does not send stepCount at turn.complete). If no step reported usage, average the sum
      // over stepCount when it is present.
      const aggregate = (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
      const stepsInTurn = typeof e?.stepCount === 'number' && e.stepCount > 1 ? e.stepCount : 1;
      state.totalContextTokens =
        typeof lastStepContextTokens === 'number' && lastStepContextTokens > 0
          ? lastStepContextTokens
          : Math.round(aggregate / stepsInTurn);
    }
    lastStepContextTokens = undefined;

    if (e?.hasThinkingBlocks) {
      state.hasThinkingHistory = true;
    }

    const turnSteps = typeof e?.stepCount === 'number' ? e.stepCount : undefined;
    const isAborted = Boolean(e?.isAborted);

    const modelUsed = typeof e?.model === 'string' ? e.model : lastStepModel;
    lastStepModel = undefined;
    const ranOnHaiku = typeof modelUsed === 'string' && /haiku/i.test(modelUsed);
    if (ranOnHaiku) {
      state.haikuTurnCount += 1;
    }

    // Track abort for struggle detection
    if (enableStruggleEscalation && isAborted) {
      state.struggleSignals.abortCount += 1;
    }

    if (
      ranOnHaiku &&
      ((typeof turnSteps === 'number' && turnSteps >= HAIKU_STRUGGLE_STEP_THRESHOLD) ||
        isAborted)
    ) {
      state.haikuStruggleCount += 1;
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'haiku_struggle',
          sessionHash: state.sessionHash,
          mode,
          strategy,
          tier: state.tier,
          effort: state.effort,
          modelUsed,
          inputTokens: state.lastInputTokens,
          totalContextTokens: state.totalContextTokens,
          turnSteps,
          isAborted,
          reason: isAborted ? 'aborted_on_haiku' : 'high_step_count_on_haiku',
        })
      );
    }

    // Struggle escalation (opt-in experiment). Acts only after a turn that ran on Haiku.
    if (
      enableStruggleEscalation &&
      mode !== 'off' &&
      ranOnHaiku &&
      shouldAllowEscalation(state, modelUsed as string)
    ) {
      const detection = detectStruggle(state);
      const signalFields = {
        struggleScore: detection.score,
        signalTypeCount: detection.reasons.length,
        toolErrorCount: detection.signals.toolErrorCount,
        consecutiveToolErrors: detection.signals.consecutiveToolErrors,
        testFailureCount: detection.signals.testFailureCount,
        userCorrectionCount: detection.signals.userCorrectionCount,
        fileChurnCount: detection.signals.fileChurnCount,
        abortCount: detection.signals.abortCount,
      };

      if (detection.shouldEscalate) {
        const prevTier = state.tier;
        // Same gate as every other upward model move: with thinking history in the
        // conversation, defer the switch and raise effort instead.
        if (state.hasThinkingHistory && !allowCrossModelThinkingSwitch) {
          state.effort = 'high';
          // The deferral uses the cooldown too, so the notice repeats at most every few turns.
          state.struggleSignals.lastEscalationTurn = state.turnCount;
          state.struggleSignals.effortBoostTurn = state.turnCount;
          try {
            await $.ui.log(
              `[model-router] Struggle escalation to ${MODEL_BY_TIER.routine} deferred due to active thinking history (effort raised to high). Run /handoff + /clear to switch models cleanly.`
            );
          } catch {}
          await emit(
            $,
            sinks,
            buildSafeMetric({
              eventType: 'escalation_blocked_thinking',
              sessionHash: state.sessionHash,
              mode,
              strategy,
              tier: prevTier,
              candidateTier: 'routine',
              effort: state.effort,
              modelRequested: MODEL_BY_TIER.routine,
              modelUsed: modelUsed as string,
              reason: 'struggle_thinking_lock',
              ...signalFields,
            })
          );
        } else {
          state.tier = 'routine';
          state.effort = EFFORT_BY_TIER.routine;
          state.source = 'struggle_escalation';
          state.escalatedByStruggle = true;
          state.struggleSignals.lastEscalationTurn = state.turnCount;

          await emit(
            $,
            sinks,
            buildSafeMetric({
              eventType: 'struggle_escalation',
              sessionHash: state.sessionHash,
              mode,
              strategy,
              fromTier: prevTier,
              toTier: 'routine',
              modelRequested: MODEL_BY_TIER.routine,
              reason:
                detection.score >= STRUGGLE_THRESHOLDS.WEIGHTED_SCORE_THRESHOLD
                  ? 'score_threshold'
                  : 'signal_types',
              ...signalFields,
            })
          );

          if (mode === 'live') {
            try {
              await $.ui.log(
                `[model-router] Escalating to ${MODEL_BY_TIER.routine} due to struggle signals (score ${detection.score.toFixed(1)}: ${detection.reasons.join(', ')})`
              );
            } catch {}
          }
        }
      } else if (detection.score > 0) {
        await emit(
          $,
          sinks,
          buildSafeMetric({
            eventType: 'struggle_detected_no_escalation',
            sessionHash: state.sessionHash,
            mode,
            strategy,
            tier: state.tier,
            reason: 'below_threshold',
            ...signalFields,
          })
        );
      }
    }

    // Active context-hygiene nudges (non-blocking, once per window, reset on /clear).
    if (mode !== 'off') {
      if (
        state.turnCount === 1 &&
        state.totalContextTokens > STARTUP_BLOAT_CONTEXT_TOKENS &&
        !state.nudgedStartupBloat
      ) {
        state.nudgedStartupBloat = true;
        if (mode === 'live') {
          try {
            await $.ui.log(
              `[model-router] Startup context is ~${Math.round(state.totalContextTokens / 1000)}k tokens. Scoping unused global MCP servers/plugins per project cuts Turn-1 cache-write spend.`
            );
          } catch {}
        }
        await emit(
          $,
          sinks,
          buildSafeMetric({
            eventType: 'startup_context_bloat',
            sessionHash: state.sessionHash,
            mode,
            strategy,
            totalContextTokens: state.totalContextTokens,
            reason: 'turn1_above_100k',
          })
        );
      }

      if (
        (state.totalContextTokens >= CONTEXT_NUDGE_TOKENS ||
          state.turnCount >= CONTEXT_NUDGE_TURNS) &&
        !state.nudgedContextRunaway
      ) {
        state.nudgedContextRunaway = true;
        if (mode === 'live') {
          try {
            await $.ui.log(
              `[model-router] Session reached ~${Math.round(state.totalContextTokens / 1000)}k context tokens (${state.turnCount} turns). Consider /handoff + /clear before starting a new task.`
            );
          } catch {}
        }
        await emit(
          $,
          sinks,
          buildSafeMetric({
            eventType: 'context_hygiene_nudge',
            sessionHash: state.sessionHash,
            mode,
            strategy,
            totalContextTokens: state.totalContextTokens,
            turnSteps: state.turnCount,
            reason:
              state.totalContextTokens >= CONTEXT_NUDGE_TOKENS ? 'context_200k' : 'turns_25',
          })
        );
      }

      if (
        ranOnHaiku &&
        (state.totalContextTokens >= MAX_HAIKU_CONTEXT_TOKENS ||
          state.haikuTurnCount >= MAX_HAIKU_TURNS_IN_SESSION) &&
        !state.nudgedHaikuCeiling
      ) {
        state.nudgedHaikuCeiling = true;
        if (mode === 'live') {
          try {
            await $.ui.log(
              `[model-router] Haiku session crossed ${Math.round(state.totalContextTokens / 1000)}k tokens (${state.haikuTurnCount} Haiku turns). Run /handoff + /clear to avoid long-context Haiku rates.`
            );
          } catch {}
        }
        await emit(
          $,
          sinks,
          buildSafeMetric({
            eventType: 'haiku_ceiling_nudge',
            sessionHash: state.sessionHash,
            mode,
            strategy,
            tier: state.tier,
            totalContextTokens: state.totalContextTokens,
            reason:
              state.totalContextTokens >= MAX_HAIKU_CONTEXT_TOKENS
                ? 'haiku_100k_cliff'
                : 'haiku_turn_cap',
          })
        );
      }
    }

    await emit(
      $,
      sinks,
      buildSafeMetric({
        eventType: 'turn_complete',
        sessionHash: state.sessionHash,
        mode,
        strategy,
        tier: state.tier,
        effort: state.effort,
        modelUsed,
        inputTokens: state.lastInputTokens,
        totalContextTokens: state.totalContextTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        turnSteps,
        isAborted,
      })
    );

    return next(e);
  });

  // Struggle signals from non-Agent tool calls. `await next(e)` returns the OUTCOME
  // { result, deny?, isError? }; the detectors read that, and read parameters flat or nested.
  const observeToolCall = async (e: any, next: any): Promise<any> => {
    const outcome = await next(e);
    const failedTest = detectTestFailure(e, outcome);
    const failed = failedTest || detectToolError(outcome);
    const signals = state.struggleSignals;

    if (failedTest) {
      signals.testFailureCount += 1;
    } else if (failed) {
      signals.toolErrorCount += 1;
    }
    if (failed) {
      if (!lastToolSucceeded) {
        signals.consecutiveToolErrors += 1;
      }
      lastToolSucceeded = false;
    } else {
      lastToolSucceeded = true;
      signals.consecutiveToolErrors = 0;
      const editedPath = detectFileEdit(e);
      if (editedPath) {
        signals.fileEditMap.set(editedPath, (signals.fileEditMap.get(editedPath) ?? 0) + 1);
      }
    }
    return outcome;
  };

  on('tool.call', async ($: any, e: any, next: any) => {
    const shadow = mode === 'shadow';
    const isAgentTool = e?.tool === 'Agent' || e?.name === 'Agent';

    if (mode === 'off') {
      return next(e);
    }
    if (!isAgentTool) {
      return enableStruggleEscalation ? observeToolCall(e, next) : next(e);
    }
    if (shadow && !sinks.useOtel && !sinks.useJsonl) {
      return next(e);
    }

    // Claude Code 2.1.333 passes Agent parameters flat on `e` (e.subagent_type, e.description,
    // e.prompt, e.model), while older/mock harnesses nest them under `e.input`. Support both.
    const hasNestedInput = Boolean(e?.input && typeof e.input === 'object');
    const toolParams = hasNestedInput ? e.input : e;
    const withModel = (model: string) =>
      hasNestedInput ? { ...e, input: { ...e.input, model } } : { ...e, model };

    const decision = decideSubagentRoute(toolParams);
    const eventType = shadow ? 'subagent_shadow_decision' : 'subagent_route';
    const proposedModel = (model: string) => shadow
      ? { candidateModel: model }
      : { modelRequested: model };
    const forward = (model: string) => next(shadow ? e : withModel(model));

    if (decision.action === 'preserve') {
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType,
          sessionHash: state.sessionHash,
          mode,
          strategy,
          modelRequested: typeof toolParams?.model === 'string' ? toolParams.model : undefined,
          reason: decision.reason,
        })
      );
      return next(e);
    }

    if (decision.action === 'assign' && decision.model) {
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType,
          sessionHash: state.sessionHash,
          mode,
          strategy,
          tier: 'mechanical',
          ...proposedModel(decision.model),
          reason: decision.reason,
        })
      );
      return forward(decision.model);
    }

    const subText = decision.promptText ?? '';
    const { sanitized: subSanitized, payload: subPayload } = buildClassifierPayload(subText);
    const startMs = Date.now();
    let subJudgment: ClassifierJudgment | null = null;

    try {
      const response = await $.model.complete({
        model: 'haiku',
        effort: 'low',
        prompt: [{ text: RUBRIC_PROMPT }, { text: subPayload }],
        maxTokens: 90,
        timeoutMs: 4000,
      });
      subJudgment = parseClassifierJson(extractCompletionText(response));
    } catch {
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType,
          sessionHash: state.sessionHash,
          mode,
          strategy,
          classifierLatencyMs: Date.now() - startMs,
          promptCharLen: subSanitized.charCount,
          reason: 'subagent_classifier_error',
        })
      );
      return next(e);
    }

    const classifierLatencyMs = Date.now() - startMs;
    const subTier = evaluateJudgment(subJudgment, {
      lastInputTokens: 0,
      totalContextTokens: 0,
      allowMediumHaiku: true,
      charCount: subSanitized.charCount,
      rawText: subText,
      sanitized: subSanitized,
    });
    const subModel = MODEL_BY_TIER[subTier];

    await emit(
      $,
      sinks,
      buildSafeMetric({
        eventType,
        sessionHash: state.sessionHash,
        mode,
        strategy,
        tier: subTier,
        certainty: subJudgment?.certainty,
        scope: subJudgment?.scope,
        riskAction: subJudgment?.risk_action,
        ...proposedModel(subModel),
        classifierLatencyMs,
        promptCharLen: subSanitized.charCount,
        reason: subJudgment ? 'classified_subagent' : 'subagent_classifier_fallback',
      })
    );

    return forward(subModel);
  });
}

export default register;
