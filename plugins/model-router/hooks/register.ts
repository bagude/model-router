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
import type { MetricSink, RouterMetricEvent } from './telemetry.ts';

export interface RegisterOptions {
  mode?: RouterMode;
  allowCrossModelThinkingSwitch?: boolean;
  telemetry?: 'otel' | 'jsonl' | 'both' | 'none';
  jsonlPath?: string;
  jsonlSink?: MetricSink;
}

// `$.fs.read` answers at most 4 MiB, and an append is a read plus a whole-file
// write, so the JSONL file is rotated to `<path>.1` before it reaches that.
const JSONL_ROTATE_CHARS = 3_500_000;
const JSONL_DEFAULT_FILE = 'model-router-metrics.jsonl';
const JSONL_WRITE_ATTEMPTS = 3;

// Options come only from `userConfig` / `pluginConfigs`. A mod runs with no Node
// `process`, so environment variables (the old MODEL_ROUTER_MODE and
// MODEL_ROUTER_ALLOW_THINKING_SWITCH) can never be read here.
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

/**
 * Appends `text` to the file at `path` through `$.fs`, which has no append:
 * stat, read, then write the whole file back conditioned on the version read,
 * retrying when another session wrote in between.
 */
async function appendToFile($: any, path: string, text: string): Promise<void> {
  for (let attempt = 0; attempt < JSONL_WRITE_ATTEMPTS; attempt += 1) {
    let size = 0;
    let version: number | undefined = 0;
    try {
      const st = await $.fs.stat(path);
      if (st?.kind !== 'file') {
        return;
      }
      size = typeof st.size === 'number' ? st.size : 0;
      version = typeof st.version === 'number' ? st.version : undefined;
    } catch {
      // Missing: create it, only while it is still absent.
      size = 0;
      version = 0;
    }

    const existing = size > 0 ? String(await $.fs.read(path)) : '';
    let content: string;
    if (existing.length > 0 && existing.length + text.length > JSONL_ROTATE_CHARS) {
      // Rotate: the old lines move to `<path>.1` (replacing an older one).
      await $.fs.write(`${path}.1`, existing);
      content = text;
    } else {
      content =
        existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n${text}` : existing + text;
    }

    if (version === undefined) {
      await $.fs.write(path, content);
      return;
    }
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

// Without a configured path, metrics go to this plugin's data folder.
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

// One writer at a time; lines queued meanwhile go out in the same drain.
function flushJsonl($: any, sinks: TelemetrySinks): Promise<void> {
  if (!sinks.jsonlFlush) {
    sinks.jsonlFlush = drainJsonl($, sinks).finally(() => {
      sinks.jsonlFlush = null;
    });
  }
  return sinks.jsonlFlush;
}

// The one place a metric leaves the mod: the operator's collector and/or JSONL.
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
  const telemetryMode = resolveTelemetryMode(options?.telemetry);
  const allowCrossModelThinkingSwitch = options?.allowCrossModelThinkingSwitch === true;

  const state = createInitialState();
  let lastStepModel: string | undefined;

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
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'session_reset',
          sessionHash: state.sessionHash,
          mode,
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
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'manual_override',
          sessionHash: state.sessionHash,
          mode,
          tier: pinTier,
          modelRequested: MODEL_BY_TIER[pinTier],
          overrideType: 'inline_pin',
          promptCharLen: rawText.length,
        })
      );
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
      await emit(
        $,
        sinks,
        buildSafeMetric({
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
        })
      );
      return next(e);
    }

    state.tier = nextTier;
    state.source = classifierFailed ? 'fallback' : 'router';

    await emit(
      $,
      sinks,
      buildSafeMetric({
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
      })
    );
    if (mode === 'live') {
      try {
        await $.ui.log(`[model-router] ${MODEL_BY_TIER[nextTier]} (${nextTier})`);
      } catch {}
    }

    return next(e);
  });

  on('turn.step', async function* ($: any, e: any, next: any): AsyncGenerator<any, any, any> {
    // The model the engine resolved for this main-loop step; replaced below when
    // live routing rewrites it. turn.complete carries no model of its own.
    if (!e?.agentId && typeof e?.model === 'string') {
      lastStepModel = e.model;
    }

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
    lastStepModel = patched.model;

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

    // The model the turn actually ran on, never the router's pick: in shadow mode
    // the two differ. Undefined when no step reported one.
    const modelUsed = typeof e?.model === 'string' ? e.model : lastStepModel;
    lastStepModel = undefined;
    const ranOnHaiku = typeof modelUsed === 'string' && /haiku/i.test(modelUsed);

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
          tier: state.tier,
          modelUsed,
          inputTokens: state.lastInputTokens,
          turnSteps,
          isAborted,
          reason: isAborted ? 'aborted_on_haiku' : 'high_step_count_on_haiku',
        })
      );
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

    await emit(
      $,
      sinks,
      buildSafeMetric({
        eventType: 'turn_complete',
        sessionHash: state.sessionHash,
        mode,
        tier: state.tier,
        modelUsed,
        inputTokens: state.lastInputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        turnSteps,
        isAborted,
      })
    );

    return next(e);
  });

  on('tool.call', async ($: any, e: any, next: any) => {
    if (mode !== 'live' || (e?.tool !== 'Agent' && e?.name !== 'Agent')) {
      return next(e);
    }

    const decision = decideSubagentRoute(e?.input);

    if (decision.action === 'preserve') {
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'subagent_route',
          sessionHash: state.sessionHash,
          mode,
          modelRequested: typeof e?.input?.model === 'string' ? e.input.model : undefined,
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
          eventType: 'subagent_route',
          sessionHash: state.sessionHash,
          mode,
          tier: 'mechanical',
          modelRequested: decision.model,
          reason: decision.reason,
        })
      );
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
      await emit(
        $,
        sinks,
        buildSafeMetric({
          eventType: 'subagent_route',
          sessionHash: state.sessionHash,
          mode,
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
      charCount: subSanitized.charCount,
      rawText: subText,
      sanitized: subSanitized,
    });
    const subModel = MODEL_BY_TIER[subTier];

    await emit(
      $,
      sinks,
      buildSafeMetric({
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
      })
    );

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
