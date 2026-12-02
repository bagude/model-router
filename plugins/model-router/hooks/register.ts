// @ts-expect-error Node 26 native TypeScript requires explicit .ts extensions
import { MODEL_BY_TIER, RUBRIC_PROMPT, TIER_RANK } from './rubric.ts';
import type { ClassifierJudgment, RouterMode } from './rubric.ts';
// @ts-expect-error Node 26 native TypeScript requires explicit .ts extensions
import { createInitialState, maxTier, resetRouteState } from './state.ts';
import {
  HAIKU_STRUGGLE_STEP_THRESHOLD,
  buildClassifierPayload,
  decideSubagentRoute,
  evaluateJudgment,
  extractPin,
  isControlCommand,
  isShortApproval,
  parseClassifierJson,
  // @ts-expect-error Node 26 native TypeScript requires explicit .ts extensions
} from './policy.ts';
// @ts-expect-error Node 26 native TypeScript requires explicit .ts extensions
import { appendLocalMetric, buildSafeMetric, toTelemetryLogPayload } from './telemetry.ts';
import type { MetricSink } from './telemetry.ts';

export interface RegisterOptions {
  mode?: RouterMode;
  allowCrossModelThinkingSwitch?: boolean;
  telemetry?: 'otel' | 'jsonl' | 'both' | 'none';
  jsonlPath?: string;
  jsonlSink?: MetricSink;
}

function readEnvRouterMode(): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.MODEL_ROUTER_MODE;
}

function readEnvAllowThinkingSwitch(): boolean {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const val = proc?.env?.MODEL_ROUTER_ALLOW_THINKING_SWITCH;
  return val === '1' || val === 'true';
}

function resolveMode(raw?: string): RouterMode {
  if (raw === 'off' || raw === 'shadow' || raw === 'live') {
    return raw;
  }
  return 'live';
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

export function register(on: any, options?: RegisterOptions): void {
  const mode = resolveMode(options?.mode ?? readEnvRouterMode());
  const telemetryMode = resolveTelemetryMode(options?.telemetry);
  const useOtel = telemetryMode === 'otel' || telemetryMode === 'both';
  const useJsonl = telemetryMode === 'jsonl' || telemetryMode === 'both';
  const allowCrossModelThinkingSwitch =
    options?.allowCrossModelThinkingSwitch ?? readEnvAllowThinkingSwitch();
  const jsonlTarget = options?.jsonlSink ?? options?.jsonlPath;

  const state = createInitialState();

  on('command.run', async ($: any, e: any, next: any) => {
    const cmd = normalizeCommandName(e?.command ?? e?.name);
    if (cmd === 'clear' || cmd === 'new' || cmd === 'reset') {
      resetRouteState(state, typeof e?.sessionId === 'string' ? e.sessionId : undefined);
      const metric = buildSafeMetric({
        eventType: 'session_reset',
        sessionHash: state.sessionHash,
        mode,
        reason: cmd,
      });
      if (useOtel) {
        try {
          await $.telemetry.log(toTelemetryLogPayload(metric));
        } catch {}
      }
      if (useJsonl) {
        appendLocalMetric(metric, jsonlTarget);
      }
    } else if (cmd === 'model') {
      state.lockedByUser = true;
      state.source = 'manual_model';
      const metric = buildSafeMetric({
        eventType: 'manual_override',
        sessionHash: state.sessionHash,
        mode,
        tier: state.tier,
        overrideType: 'command_model',
        modelRequested: typeof e?.args === 'string' ? e.args : undefined,
      });
      if (useOtel) {
        try {
          await $.telemetry.log(toTelemetryLogPayload(metric));
        } catch {}
      }
      if (useJsonl) {
        appendLocalMetric(metric, jsonlTarget);
      }
    }
    return next(e);
  });

  on('classic.PostModelSwitch', async ($: any, e: any, next: any) => {
    state.lockedByUser = true;
    state.source = 'manual_model';
    const metric = buildSafeMetric({
      eventType: 'manual_override',
      sessionHash: state.sessionHash,
      mode,
      tier: state.tier,
      overrideType: 'post_model_switch',
      modelRequested:
        typeof e?.model === 'string'
          ? e.model
          : typeof e?.to === 'string'
            ? e.to
            : undefined,
    });
    if (useOtel) {
      try {
        await $.telemetry.log(metric);
      } catch {}
    }
    if (useJsonl) {
      appendLocalMetric(metric, jsonlTarget);
    }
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
      const metric = buildSafeMetric({
        eventType: 'manual_override',
        sessionHash: state.sessionHash,
        mode,
        tier: state.tier,
        overrideType: 'config_set',
        modelRequested:
          typeof e?.value === 'string'
            ? e.value
            : typeof e?.model === 'string'
              ? e.model
              : undefined,
      });
      if (useOtel) {
        try {
          await $.telemetry.log(toTelemetryLogPayload(metric));
        } catch {}
      }
      if (useJsonl) {
        appendLocalMetric(metric, jsonlTarget);
      }
    }
    return next(e);
  });

  on('session.start', async ($: any, e: any, next: any) => {
    resetRouteState(state, typeof e?.sessionId === 'string' ? e.sessionId : undefined);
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

    const pinTier = extractPin(rawText);
    if (pinTier !== null) {
      state.tier = pinTier;
      state.lockedByUser = true;
      state.source = 'pin';
      try {
        await $.ui.log(`[model-router] pinned to ${MODEL_BY_TIER[pinTier]} (${pinTier})`);
      } catch {}
      const pinMetric = buildSafeMetric({
        eventType: 'manual_override',
        sessionHash: state.sessionHash,
        mode,
        tier: pinTier,
        modelRequested: MODEL_BY_TIER[pinTier],
        overrideType: 'inline_pin',
        promptCharLen: rawText.length,
      });
      if (useOtel) {
        try {
          await $.telemetry.log(toTelemetryLogPayload(pinMetric));
        } catch {}
      }
      if (useJsonl) {
        appendLocalMetric(pinMetric, jsonlTarget);
      }
      return next(e);
    }

    if (state.lockedByUser || state.tier === 'complex') {
      return next(e);
    }

    if (state.tier && isShortApproval(rawText)) {
      return next(e);
    }

    const { sanitized, payload } = buildClassifierPayload(rawText);
    const startMs = Date.now();
    let judgment: ClassifierJudgment | null = null;
    let classifierFailed = false;

    try {
      const response = await $.model.complete({
        model: 'haiku',
        prompt: [{ text: RUBRIC_PROMPT }, { text: payload }],
        maxTokens: 90,
        timeoutMs: 3500,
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
      charCount: sanitized.charCount,
      rawText,
      sanitized,
    });
    const prevTier = state.tier;
    const nextTier = maxTier(prevTier, candidate);
    const switchingUp = prevTier !== null && TIER_RANK[nextTier] > TIER_RANK[prevTier];

    if (switchingUp && state.hasThinkingHistory && !allowCrossModelThinkingSwitch) {
      try {
        await $.ui.log(
          `[model-router] Escalation to ${MODEL_BY_TIER[nextTier]} deferred due to active thinking history. Run /handoff + /clear to switch models cleanly.`
        );
      } catch {}
      const blockedMetric = buildSafeMetric({
        eventType: 'escalation_blocked_thinking',
        sessionHash: state.sessionHash,
        mode,
        tier: prevTier,
        candidateTier: nextTier,
        certainty: judgment?.certainty,
        scope: judgment?.scope,
        riskAction: judgment?.risk_action,
        modelRequested: MODEL_BY_TIER[nextTier],
        modelUsed: MODEL_BY_TIER[prevTier],
        classifierLatencyMs,
        promptCharLen: sanitized.charCount,
        reason: 'thinking_history_lock',
      });
      if (useOtel) {
        try {
          await $.telemetry.log(toTelemetryLogPayload(blockedMetric));
        } catch {}
      }
      if (useJsonl) {
        appendLocalMetric(blockedMetric, jsonlTarget);
      }
      return next(e);
    }

    state.tier = nextTier;
    state.source = classifierFailed ? 'fallback' : 'router';

    const decisionMetric = buildSafeMetric({
      eventType: mode === 'shadow' ? 'shadow_decision' : 'route_decision',
      sessionHash: state.sessionHash,
      mode,
      tier: nextTier,
      candidateTier: candidate,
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
    });

    if (useOtel) {
      try {
        await $.telemetry.log(toTelemetryLogPayload(decisionMetric));
      } catch {}
    }
    if (useJsonl) {
      appendLocalMetric(decisionMetric, jsonlTarget);
    }
    if (mode === 'live') {
      try {
        await $.ui.log(`[model-router] ${MODEL_BY_TIER[nextTier]} (${nextTier})`);
      } catch {}
    }

    return next(e);
  });

  on('turn.step', async function* ($: any, e: any, next: any): AsyncGenerator<any, any, any> {
    if (
      mode !== 'live' ||
      e?.agentId ||
      (state.lockedByUser && state.source !== 'pin') ||
      !state.tier
    ) {
      return yield* next(e);
    }

    if (
      state.turnCount === 0 &&
      (e?.messageCount ?? 0) > 2 &&
      state.source !== 'router' &&
      state.source !== 'pin'
    ) {
      state.lockedByUser = true;
      state.source = 'resumed_default';
      return yield* next(e);
    }

    const patched = {
      ...e,
      model: MODEL_BY_TIER[state.tier],
      ...(state.tier === 'mechanical' ? { thinking: false } : {}),
    };

    const gen = next(patched);
    let step = await gen.next();
    while (!step.done) {
      const chunk = step.value;
      if (chunk && typeof chunk === 'object' && chunk.kind === 'thinking') {
        state.hasThinkingHistory = true;
      }
      const sent: any = yield chunk;
      step = await gen.next(sent);
    }
    return step.value;
  });

  on('turn.complete', async ($: any, e: any, next: any) => {
    state.turnCount += 1;

    const inputTokens =
      typeof e?.usage?.input_tokens === 'number'
        ? e.usage.input_tokens
        : typeof e?.usage?.inputTokens === 'number'
          ? e.usage.inputTokens
          : undefined;
    if (typeof inputTokens === 'number') {
      state.lastInputTokens = inputTokens;
    }

    if (e?.hasThinkingBlocks) {
      state.hasThinkingHistory = true;
    }

    const turnSteps = typeof e?.stepCount === 'number' ? e.stepCount : undefined;
    const isAborted = Boolean(e?.isAborted);

    if (
      state.tier === 'mechanical' &&
      ((typeof turnSteps === 'number' && turnSteps >= HAIKU_STRUGGLE_STEP_THRESHOLD) ||
        isAborted)
    ) {
      state.haikuStruggleCount += 1;
      const struggleMetric = buildSafeMetric({
        eventType: 'haiku_struggle',
        sessionHash: state.sessionHash,
        mode,
        tier: state.tier,
        modelUsed: typeof e?.model === 'string' ? e.model : MODEL_BY_TIER.mechanical,
        inputTokens: state.lastInputTokens,
        turnSteps,
        isAborted,
        reason: isAborted ? 'aborted_on_haiku' : 'high_step_count_on_haiku',
      });
      if (useOtel) {
        try {
          await $.telemetry.log(toTelemetryLogPayload(struggleMetric));
        } catch {}
      }
      if (useJsonl) {
        appendLocalMetric(struggleMetric, jsonlTarget);
      }
    }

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

    const completeMetric = buildSafeMetric({
      eventType: 'turn_complete',
      sessionHash: state.sessionHash,
      mode,
      tier: state.tier,
      modelUsed:
        typeof e?.model === 'string'
          ? e.model
          : state.tier
            ? MODEL_BY_TIER[state.tier]
            : undefined,
      inputTokens: state.lastInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      turnSteps,
      isAborted,
    });

    if (useOtel) {
      try {
        await $.telemetry.log(toTelemetryLogPayload(completeMetric));
      } catch {}
    }
    if (useJsonl) {
      appendLocalMetric(completeMetric, jsonlTarget);
    }

    return next(e);
  });

  on('tool.call', async ($: any, e: any, next: any) => {
    if (mode !== 'live' || (e?.tool !== 'Agent' && e?.name !== 'Agent')) {
      return next(e);
    }

    const decision = decideSubagentRoute(e?.input);

    if (decision.action === 'preserve') {
      const metric = buildSafeMetric({
        eventType: 'subagent_route',
        sessionHash: state.sessionHash,
        mode,
        modelRequested: typeof e?.input?.model === 'string' ? e.input.model : undefined,
        reason: decision.reason,
      });
      if (useOtel) {
        try {
          await $.telemetry.log(toTelemetryLogPayload(metric));
        } catch {}
      }
      if (useJsonl) {
        appendLocalMetric(metric, jsonlTarget);
      }
      return next(e);
    }

    if (decision.action === 'assign' && decision.model) {
      const metric = buildSafeMetric({
        eventType: 'subagent_route',
        sessionHash: state.sessionHash,
        mode,
        tier: 'mechanical',
        modelRequested: decision.model,
        reason: decision.reason,
      });
      if (useOtel) {
        try {
          await $.telemetry.log(toTelemetryLogPayload(metric));
        } catch {}
      }
      if (useJsonl) {
        appendLocalMetric(metric, jsonlTarget);
      }
      return next({
        ...e,
        input: {
          ...(e?.input ?? {}),
          model: decision.model,
        },
      });
    }

    const subText = decision.promptText ?? '';
    const { sanitized: subSanitized, payload: subPayload } = buildClassifierPayload(subText);
    const startMs = Date.now();
    let subJudgment: ClassifierJudgment | null = null;

    try {
      const response = await $.model.complete({
        model: 'haiku',
        prompt: [{ text: RUBRIC_PROMPT }, { text: subPayload }],
        maxTokens: 90,
        timeoutMs: 2000,
      });
      subJudgment = parseClassifierJson(extractCompletionText(response));
    } catch {
      const fallbackMetric = buildSafeMetric({
        eventType: 'subagent_route',
        sessionHash: state.sessionHash,
        mode,
        classifierLatencyMs: Date.now() - startMs,
        promptCharLen: subSanitized.charCount,
        reason: 'subagent_classifier_error',
      });
      if (useOtel) {
        try {
          await $.telemetry.log(toTelemetryLogPayload(fallbackMetric));
        } catch {}
      }
      if (useJsonl) {
        appendLocalMetric(fallbackMetric, jsonlTarget);
      }
      return next(e);
    }

    const classifierLatencyMs = Date.now() - startMs;
    const subTier = evaluateJudgment(subJudgment, {
      lastInputTokens: 0,
      charCount: subSanitized.charCount,
      rawText: subText,
      sanitized: subSanitized,
    });
    const subModel = MODEL_BY_TIER[subTier];

    const metric = buildSafeMetric({
      eventType: 'subagent_route',
      sessionHash: state.sessionHash,
      mode,
      tier: subTier,
      certainty: subJudgment?.certainty,
      scope: subJudgment?.scope,
      riskAction: subJudgment?.risk_action,
      modelRequested: subModel,
      classifierLatencyMs,
      promptCharLen: subSanitized.charCount,
      reason: subJudgment ? 'classified_subagent' : 'subagent_classifier_fallback',
    });
    if (useOtel) {
      try {
        await $.telemetry.log(metric);
      } catch {}
    }
    if (useJsonl) {
      appendLocalMetric(metric, jsonlTarget);
    }

    return next({
      ...e,
      input: {
        ...(e?.input ?? {}),
        model: subModel,
      },
    });
  });
}

export default register;
