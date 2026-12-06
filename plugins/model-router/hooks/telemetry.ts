import type {
  Certainty,
  EffortLevel,
  RiskAction,
  RouterMode,
  RouterStrategy,
  Scope,
  Tier,
} from './rubric.ts';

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
  strategy?: RouterStrategy;
  tier?: Tier | null;
  candidateTier?: Tier | null;
  effort?: EffortLevel | null;
  certainty?: Certainty;
  scope?: Scope;
  riskAction?: RiskAction;
  modelRequested?: string;
  candidateModel?: string;
  modelUsed?: string;
  inputTokens?: number;
  totalContextTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  classifierLatencyMs?: number;
  turnSteps?: number;
  isAborted?: boolean;
  overrideType?: string;
  promptCharLen?: number;
  reason?: string;
  struggleScore?: number;
  signalTypeCount?: number;
  toolErrorCount?: number;
  consecutiveToolErrors?: number;
  testFailureCount?: number;
  userCorrectionCount?: number;
  fileChurnCount?: number;
  abortCount?: number;
  fromTier?: Tier | null;
  toTier?: Tier | null;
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

// Hooks modules have no Node Buffer. Count UTF-8 bytes without splitting surrogate pairs.
export function utf8Bytes(value: string): number {
  if (!/[^\x00-\x7f]/.test(value)) return value.length;
  let bytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

// Drop oldest complete records until the active log fits. Operate on one file so its
// caller can publish the append and retention decision with a single versioned write.
export function retainLatestJsonl(content: string, maxBytes: number): string {
  // UTF-8 needs at most 3 bytes per UTF-16 code unit.
  if (content.length * 3 <= maxBytes) return content;
  let bytes = utf8Bytes(content);
  let start = 0;
  while (bytes > maxBytes) {
    const end = content.indexOf('\n', start);
    if (end === -1) return '';
    bytes -= utf8Bytes(content.slice(start, end + 1));
    start = end + 1;
  }
  return content.slice(start);
}

// Collector record bounds (TelemetryRecordArgs in the engine's claude-code types):
// the event name and every attribute key are at most 64 lowercase letters, digits
// and `_`, a letter first; at most 32 attributes; a string longer than 36 chars or
// holding anything but letters, digits, `_` and `-` is sent as <REDACTED>.
const COLLECTOR_NAME_MAX = 64;
const COLLECTOR_MAX_ATTRIBUTES = 32;
const COLLECTOR_SAFE_STRING = /^[A-Za-z0-9_-]{0,36}$/;

function toCollectorName(raw: string): string {
  const snake = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^[^a-z]+/, '');
  return snake.slice(0, COLLECTOR_NAME_MAX);
}

export interface TelemetryCollectorRecord {
  to: 'collector';
  event: string;
  attributes: Record<string, string | number | boolean>;
}

/**
 * Converts a metric into a record for the operator's telemetry collector.
 *
 * `to: 'collector'` is required: a record without it is read as an Anthropic
 * first-party row, which third-party plugins cannot send. The engine stamps the
 * time itself, so `timestamp` is left out (its `:` and `.` would be redacted).
 */
export function toTelemetryLogPayload(metric: RouterMetricEvent): TelemetryCollectorRecord {
  const safe = stripForbiddenDeep(metric) as Record<string, unknown>;
  const attributes: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [key, val] of Object.entries(safe)) {
    if (key === 'eventType' || key === 'timestamp' || val === null || val === undefined) {
      continue;
    }
    if (count >= COLLECTOR_MAX_ATTRIBUTES) {
      break;
    }
    const name = toCollectorName(key);
    if (!name) {
      continue;
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        continue;
      }
      attributes[name] = val;
    } else if (typeof val === 'boolean') {
      attributes[name] = val;
    } else if (typeof val === 'string') {
      if (!COLLECTOR_SAFE_STRING.test(val)) {
        continue;
      }
      attributes[name] = val;
    } else {
      continue;
    }
    count += 1;
  }
  return {
    to: 'collector',
    event: toCollectorName(`model_router_${String(safe.eventType ?? 'metric')}`),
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
