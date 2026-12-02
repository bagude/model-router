import type { Certainty, RiskAction, RouterMode, Scope, Tier } from './rubric.ts';

export const FORBIDDEN_TELEMETRY_KEYS = [
  'prompt',
  'text',
  'rawText',
  'messages',
  'filePath',
  'code',
  'content',
  'description',
] as const;

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(
  FORBIDDEN_TELEMETRY_KEYS.map((key) => key.toLowerCase())
);

const MAX_BUFFERED_METRICS = 500;
const metricRingBuffer: RouterMetricEvent[] = [];

export interface RouterMetricEvent {
  timestamp: string;
  eventType: string;
  sessionHash: string;
  mode: RouterMode;
  tier?: Tier | null;
  candidateTier?: Tier | null;
  certainty?: Certainty;
  scope?: Scope;
  riskAction?: RiskAction;
  modelRequested?: string;
  modelUsed?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  classifierLatencyMs?: number;
  turnSteps?: number;
  isAborted?: boolean;
  overrideType?: string;
  promptCharLen?: number;
  reason?: string;
}

export type MetricSink = (line: string) => void;

function stripForbiddenDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenDeep(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY_SET.has(key.toLowerCase())) {
        continue;
      }
      if (entry === undefined) {
        continue;
      }
      out[key] = stripForbiddenDeep(entry);
    }
    return out;
  }
  return value;
}

export function buildSafeMetric(
  partial: Omit<RouterMetricEvent, 'timestamp'>
): RouterMetricEvent {
  const cleaned = stripForbiddenDeep(partial) as Record<string, unknown>;
  return {
    ...(cleaned as Omit<RouterMetricEvent, 'timestamp'>),
    timestamp: new Date().toISOString(),
  };
}

export function formatMetricJsonl(metric: RouterMetricEvent): string {
  const safeRecord = stripForbiddenDeep(metric);
  return `${JSON.stringify(safeRecord)}\n`;
}

export function toTelemetryLogPayload(metric: RouterMetricEvent): {
  event: string;
  attributes: Record<string, string | number | boolean>;
} {
  const safe = stripForbiddenDeep(metric) as Record<string, unknown>;
  const attributes: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(safe)) {
    if (key === 'eventType' || val === null || val === undefined) {
      continue;
    }
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      attributes[key] = val;
    }
  }
  return {
    event: `model_router.${String(safe.eventType ?? 'metric')}`,
    attributes,
  };
}

export function getBufferedMetrics(): readonly RouterMetricEvent[] {
  return metricRingBuffer.slice();
}

export function clearBufferedMetrics(): void {
  metricRingBuffer.length = 0;
}

export function appendLocalMetric(
  metric: RouterMetricEvent,
  sink?: MetricSink | string
): void {
  try {
    const safeMetric = stripForbiddenDeep(metric) as RouterMetricEvent;
    metricRingBuffer.push(safeMetric);
    if (metricRingBuffer.length > MAX_BUFFERED_METRICS) {
      metricRingBuffer.shift();
    }
    if (typeof sink === 'function') {
      sink(`${JSON.stringify(safeMetric)}\n`);
    }
  } catch {
    // Fail open: telemetry must never break the router mod.
  }
}
