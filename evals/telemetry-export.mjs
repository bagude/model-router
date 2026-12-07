#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { DEFAULT_CLASSIFIER_MODEL, PRICE_SNAPSHOT, ROUTE_MODELS, priceModelId, tokenCostUsd } from './pricing.mjs';

// Default fallback list merged with FORBIDDEN_TELEMETRY_KEYS from telemetry.ts when present.
const BASE_FORBIDDEN_KEYS = [
  'prompt',
  'rawPrompt',
  'raw_prompt',
  'userPrompt',
  'user_prompt',
  'promptText',
  'prompt_text',
  'sanitizedPrompt',
  'sanitized_prompt',
  'text',
  'content',
  'message',
  'messages',
  'input',
  'body',
  'code',
  'diff',
  'snippet',
  'stdout',
  'stderr',
  'fileContent',
  'file_content',
];

const HAIKU_STRUGGLE_STEP_THRESHOLD = 6;

async function loadForbiddenKeys() {
  const merged = new Set(BASE_FORBIDDEN_KEYS.map((k) => k.toLowerCase()));
  try {
    const telemetryUrl = new URL('../plugins/router/hooks/telemetry.ts', import.meta.url);
    const mod = await import(telemetryUrl.href);
    if (mod.FORBIDDEN_TELEMETRY_KEYS) {
      for (const k of mod.FORBIDDEN_TELEMETRY_KEYS) {
        merged.add(String(k).toLowerCase());
      }
    }
  } catch {
    // Fallback to BASE_FORBIDDEN_KEYS if telemetry.ts is not yet present.
  }
  return merged;
}

function parseArgs(argv) {
  const opts = {
    input: null,
    demo: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--demo') {
      opts.demo = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--input' || arg === '-i') {
      const next = argv[++i];
      if (!next) {
        throw new Error(`Missing value for ${arg}`);
      }
      opts.input = next;
    } else if (arg.startsWith('--input=')) {
      opts.input = arg.slice('--input='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function normalizeModelTier(record) {
  const raw = String(
    record.tier ??
      record.selectedTier ??
      record.selected_tier ??
      record.modelUsed ??
      record.modelRequested ??
      record.model ??
      record.selectedModel ??
      ''
  ).toLowerCase();
  if (raw.includes('haiku') || raw === 'mechanical') return 'haiku';
  if (raw.includes('opus') || raw === 'complex') return 'opus';
  if (raw.includes('sonnet') || raw === 'routine') return 'sonnet';
  return null;
}

function collectForbiddenHits(value, forbiddenSet, prefix = '', hits = []) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return hits;
  }
  if (Array.isArray(value)) {
    for (let idx = 0; idx < value.length; idx++) {
      collectForbiddenHits(value[idx], forbiddenSet, `${prefix}[${idx}]`, hits);
    }
    return hits;
  }
  for (const [key, val] of Object.entries(value)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (forbiddenSet.has(key.toLowerCase())) {
      hits.push(fullPath);
    }
    collectForbiddenHits(val, forbiddenSet, fullPath, hits);
  }
  return hits;
}

export function auditTelemetryRecords(records, forbiddenSet) {
  const violations = [];
  for (let i = 0; i < records.length; i++) {
    const hits = collectForbiddenHits(records[i], forbiddenSet);
    if (hits.length > 0) {
      violations.push({ line: i + 1, keys: hits });
    }
  }
  return violations;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function computeTelemetrySummary(records) {
  const sessions = new Set();
  const tierCounts = { haiku: 0, sonnet: 0, opus: 0 };
  const subagentTierCounts = { haiku: 0, sonnet: 0, opus: 0 };
  let subagentPreservedExplicit = 0;
  const shadowWorkerCandidates = { haiku: 0, sonnet: 0, opus: 0 };
  let shadowWorkerDecisions = 0;
  let shadowWorkerPreservedExplicit = 0;
  let totalMainTurns = 0;
  let totalSubagentCalls = 0;
  let manualOverrides = 0;
  let blockedThinkingEscalations = 0;

  let haikuTurnsCompleted = 0;
  let haikuStruggles = 0;

  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalOutputTokens = 0;

  let classifierLatencies = [];
  let classifierOverheadUsd = 0;
  let unpricedClassifierCalls = 0;
  let unpricedExecutionTurns = 0;
  let ambiguousHaikuTurns = 0;

  let routedSpendUsd = 0;
  let baselineAllSonnetUsd = 0;
  let baselineHalfSonnetOpusUsd = 0;

  const hasExplicitRouteEvents = records.some((rec) => {
    const ev = String(rec.eventType ?? rec.event ?? rec.type ?? rec.kind ?? '').toLowerCase();
    return ev === 'route_decision' || ev === 'shadow_decision' || ev === 'turn_routed' || ev === 'route';
  });

  for (const rec of records) {
    const sessionHash = rec.sessionHash ?? rec.session_hash ?? rec.sessionIdHash ?? rec.session_id_hash;
    if (sessionHash) sessions.add(String(sessionHash));

    const eventType = String(rec.eventType ?? rec.event ?? rec.type ?? rec.kind ?? '').toLowerCase();
    const modelKey = normalizeModelTier(rec);

    const latencyMs =
      rec.classifierLatencyMs ?? rec.classifier_latency_ms ?? rec.latencyMs ?? rec.latency_ms;
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) {
      classifierLatencies.push(latencyMs);
      const clsIn = Number(rec.classifierInputTokens ?? rec.classifier_input_tokens ?? 550);
      const clsOut = Number(rec.classifierOutputTokens ?? rec.classifier_output_tokens ?? 45);
      const classifierModel = rec.classifierModel ?? rec.classifier_model ?? DEFAULT_CLASSIFIER_MODEL;
      const cost = tokenCostUsd(classifierModel, { input: clsIn, output: clsOut });
      if (cost === null) unpricedClassifierCalls++;
      else classifierOverheadUsd += cost;
    }

    if (eventType === 'manual_override' || rec.manualOverride === true || rec.manual_override === true) {
      manualOverrides++;
    }
    if (eventType === 'escalation_blocked_thinking') {
      blockedThinkingEscalations++;
    }

    if (
      eventType === 'subagent_shadow_decision' ||
      eventType === 'router_subagent_shadow_decision' ||
      eventType === 'model_router_subagent_shadow_decision'
    ) {
      shadowWorkerDecisions++;
      const candidate = normalizeModelTier({ model: rec.candidateModel ?? rec.candidate_model });
      if (candidate) shadowWorkerCandidates[candidate]++;
      if (rec.reason === 'explicit_model') shadowWorkerPreservedExplicit++;
      continue;
    }

    const isSubagent =
      eventType.includes('subagent') ||
      rec.isSubagent === true ||
      rec.is_subagent === true ||
      rec.scope === 'subagent';

    if (isSubagent) {
      totalSubagentCalls++;
      if (modelKey) subagentTierCounts[modelKey]++;
      if (rec.preservedExplicit === true || rec.preserved_explicit === true || rec.reason === 'explicit_model') {
        subagentPreservedExplicit++;
      }
      continue;
    }

    const isRouteEvent =
      eventType === 'route_decision' ||
      eventType === 'shadow_decision' ||
      eventType === 'turn_routed' ||
      eventType === 'route' ||
      (!hasExplicitRouteEvents && (eventType === 'turn_complete' || (!eventType && modelKey !== null)));

    if (isRouteEvent && modelKey) {
      totalMainTurns++;
      tierCounts[modelKey]++;
    }

    // Usage / turn-completion fields (supports both RouterMetricEvent and legacy snake_case)
    const inTok = Number(rec.inputTokens ?? rec.input_tokens ?? 0);
    const cacheReadTok = Number(
      rec.cacheReadTokens ?? rec.cacheReadInputTokens ?? rec.cache_read_input_tokens ?? 0
    );
    const cacheWriteTok = Number(
      rec.cacheWriteTokens ?? rec.cacheCreationInputTokens ?? rec.cache_creation_input_tokens ?? 0
    );
    const outTok = Number(rec.outputTokens ?? rec.output_tokens ?? 0);
    const steps = Number(rec.turnSteps ?? rec.steps ?? rec.stepCount ?? rec.step_count ?? 0);
    const aborted = Boolean(rec.isAborted ?? rec.aborted ?? rec.failed ?? false);

    if (inTok + cacheReadTok + cacheWriteTok + outTok > 0) {
      totalInputTokens += inTok;
      totalCacheReadTokens += cacheReadTok;
      totalCacheWriteTokens += cacheWriteTok;
      totalOutputTokens += outTok;

      const model = rec.modelUsed ?? rec.model_used ?? rec.model ?? rec.selectedModel ??
        rec.selected_model ?? rec.modelRequested ?? rec.model_requested ?? modelKey;
      const totalPrompt = inTok + cacheReadTok + cacheWriteTok;
      // A turn can sum many API requests. Without request-level usage, only
      // a known single-request turn establishes that it crossed the price cliff.
      const ambiguousHaiku = priceModelId(model) === ROUTE_MODELS.haiku &&
        totalPrompt > 100_000 && steps !== 1;
      if (ambiguousHaiku) ambiguousHaikuTurns++;
      const tokens = {
        input: inTok, cacheRead: cacheReadTok, cacheWrite: cacheWriteTok, output: outTok,
        promptTokens: ambiguousHaiku ? 100_000 : totalPrompt,
      };
      const cost = tokenCostUsd(model, tokens);
      if (cost === null) unpricedExecutionTurns++;
      else routedSpendUsd += cost;

      const sonnetCost = tokenCostUsd(ROUTE_MODELS.sonnet, tokens);
      const opusCost = tokenCostUsd(ROUTE_MODELS.opus, tokens);
      baselineAllSonnetUsd += sonnetCost;
      baselineHalfSonnetOpusUsd += 0.5 * sonnetCost + 0.5 * opusCost;
    }

    const isCompletion =
      eventType === 'turn_complete' || steps > 0 || aborted || rec.haikuStruggle !== undefined;
    if (isCompletion && modelKey === 'haiku') {
      haikuTurnsCompleted++;
      if (
        steps >= HAIKU_STRUGGLE_STEP_THRESHOLD ||
        aborted ||
        rec.haikuStruggle === true ||
        rec.haiku_struggle === true
      ) {
        haikuStruggles++;
      }
    }
  }

  const totalRoutedWithClassifierUsd = unpricedExecutionTurns || unpricedClassifierCalls
    ? null : routedSpendUsd + classifierOverheadUsd;
  const totalInputPool = totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens;
  const pct = (num, den) => (den > 0 ? (num / den) * 100 : 0);

  return {
    recordCount: records.length,
    sessionCount: sessions.size,
    totalMainTurns,
    tierSharePct: {
      haiku: pct(tierCounts.haiku, totalMainTurns),
      sonnet: pct(tierCounts.sonnet, totalMainTurns),
      opus: pct(tierCounts.opus, totalMainTurns),
    },
    tierCounts,
    totalSubagentCalls,
    subagentPreservedExplicit,
    subagentTierSharePct: {
      haiku: pct(subagentTierCounts.haiku, totalSubagentCalls),
      sonnet: pct(subagentTierCounts.sonnet, totalSubagentCalls),
      opus: pct(subagentTierCounts.opus, totalSubagentCalls),
    },
    subagentTierCounts,
    shadowWorkerDecisions,
    shadowWorkerCandidates,
    shadowWorkerPreservedExplicit,
    cacheReadInputPct: pct(totalCacheReadTokens, totalInputPool),
    tokens: {
      input: totalInputTokens,
      cacheRead: totalCacheReadTokens,
      cacheWrite: totalCacheWriteTokens,
      output: totalOutputTokens,
    },
    manualOverrides,
    manualOverrideRatePct: pct(manualOverrides, totalMainTurns),
    blockedThinkingEscalations,
    haikuTurnsCompleted,
    haikuStruggles,
    haikuStruggleRatePct: pct(haikuStruggles, haikuTurnsCompleted),
    classifierLatencyMs: {
      count: classifierLatencies.length,
      median: percentile(classifierLatencies, 50),
      p95: percentile(classifierLatencies, 95),
    },
    pricing: {
      snapshot: PRICE_SNAPSHOT,
      routeModels: ROUTE_MODELS,
      defaultClassifierModel: DEFAULT_CLASSIFIER_MODEL,
      unpricedExecutionTurns,
      unpricedClassifierCalls,
      ambiguousHaikuTurns,
      assumptions: 'Main-turn execution and observed classifier calls only. Bare aliases use snapshot models; cache writes assume 5 minutes. Ambiguous multi-request Haiku turns use base rates. Not billed spend.',
    },
    spendUsd: {
      routedExecution: unpricedExecutionTurns ? null : routedSpendUsd,
      classifierOverhead: unpricedClassifierCalls ? null : classifierOverheadUsd,
      routedNetTotal: totalRoutedWithClassifierUsd,
      baselineAllSonnet: baselineAllSonnetUsd,
      baselineHalfSonnetOpus: baselineHalfSonnetOpusUsd,
      netSavingsVsAllSonnetPct:
        totalRoutedWithClassifierUsd === null ? null : baselineAllSonnetUsd > 0
          ? ((baselineAllSonnetUsd - totalRoutedWithClassifierUsd) / baselineAllSonnetUsd) * 100
          : 0,
      netSavingsVsHalfSonnetOpusPct:
        totalRoutedWithClassifierUsd === null ? null : baselineHalfSonnetOpusUsd > 0
          ? ((baselineHalfSonnetOpusUsd - totalRoutedWithClassifierUsd) / baselineHalfSonnetOpusUsd) * 100
          : 0,
    },
  };
}

export function generateDemoTelemetry() {
  const records = [];
  const sessions = Array.from({ length: 12 }, (_, i) => `sha256:demo-session-${String(i + 1).padStart(2, '0')}`);

  // 20 Haiku mechanical turns (1 struggle at 6 steps, 19 smooth)
  for (let i = 0; i < 20; i++) {
    const sessionHash = sessions[i % sessions.length];
    records.push({
      ts: `2026-06-01T10:${String(i).padStart(2, '0')}:00Z`,
      event: 'turn_complete',
      sessionHash,
      mode: 'live',
      tier: 'mechanical',
      model: 'claude-haiku-4-5',
      reason: 'classified',
      classifierLatencyMs: 145 + (i % 7) * 14,
      classifierModel: 'claude-haiku-4-5',
      classifierInputTokens: 520,
      classifierOutputTokens: 42,
      inputTokens: 1400 + i * 35,
      cacheReadInputTokens: 4200 + i * 60,
      cacheCreationInputTokens: 300,
      outputTokens: 280 + i * 10,
      steps: i === 13 ? 6 : 2,
      aborted: false,
    });
  }

  // 22 Sonnet routine turns (with 2 manual overrides)
  for (let i = 0; i < 22; i++) {
    const sessionHash = sessions[(i + 3) % sessions.length];
    records.push({
      ts: `2026-06-01T11:${String(i).padStart(2, '0')}:00Z`,
      event: 'turn_complete',
      sessionHash,
      mode: 'live',
      tier: 'routine',
      model: 'claude-sonnet-4-6',
      reason: i % 5 === 0 ? 'short_approval' : 'classified',
      classifierLatencyMs: i % 5 === 0 ? undefined : 165 + (i % 6) * 18,
      classifierModel: 'claude-haiku-4-5',
      classifierInputTokens: i % 5 === 0 ? 0 : 580,
      classifierOutputTokens: i % 5 === 0 ? 0 : 48,
      inputTokens: 2900 + i * 50,
      cacheReadInputTokens: 14500 + i * 200,
      cacheCreationInputTokens: 900,
      outputTokens: 950 + i * 20,
      steps: 4,
      aborted: false,
    });
  }

  // 8 Opus complex turns
  for (let i = 0; i < 8; i++) {
    const sessionHash = sessions[(i + 7) % sessions.length];
    records.push({
      ts: `2026-06-01T12:${String(i).padStart(2, '0')}:00Z`,
      event: 'turn_complete',
      sessionHash,
      mode: 'live',
      tier: 'complex',
      model: 'claude-opus-4-6',
      reason: i === 0 ? 'pinned' : 'classified',
      classifierLatencyMs: i === 0 ? undefined : 190 + i * 11,
      classifierModel: 'claude-haiku-4-5',
      classifierInputTokens: i === 0 ? 0 : 610,
      classifierOutputTokens: i === 0 ? 0 : 52,
      inputTokens: 4100 + i * 120,
      cacheReadInputTokens: 22000 + i * 400,
      cacheCreationInputTokens: 1600,
      outputTokens: 1950 + i * 60,
      steps: 5,
      aborted: false,
    });
  }

  // 2 manual /model overrides
  records.push(
    {
      ts: '2026-06-01T12:40:00Z',
      event: 'manual_override',
      sessionHash: sessions[1],
      mode: 'live',
      model: 'claude-opus-4-6',
      reason: 'user_command_model',
    },
    {
      ts: '2026-06-01T12:45:00Z',
      event: 'manual_override',
      sessionHash: sessions[4],
      mode: 'live',
      model: 'claude-sonnet-4-6',
      reason: 'user_config_set',
    }
  );

  // 1 thinking-signature safety gate block
  records.push({
    ts: '2026-06-01T12:50:00Z',
    event: 'escalation_blocked_thinking',
    sessionHash: sessions[5],
    mode: 'live',
    model: 'claude-sonnet-4-6',
    reason: 'cross_model_thinking_disabled',
  });

  // 12 subagent routing events (8 Explore -> Haiku, 3 classified -> Sonnet, 1 explicit -> Opus)
  for (let i = 0; i < 8; i++) {
    records.push({
      ts: `2026-06-01T13:0${i}:00Z`,
      event: 'subagent_route',
      sessionHash: sessions[i % sessions.length],
      isSubagent: true,
      tier: 'mechanical',
      model: 'claude-haiku-4-5',
      reason: 'readonly_explore',
    });
  }
  for (let i = 0; i < 3; i++) {
    records.push({
      ts: `2026-06-01T13:1${i}:00Z`,
      event: 'subagent_route',
      sessionHash: sessions[(i + 2) % sessions.length],
      isSubagent: true,
      tier: 'routine',
      model: 'claude-sonnet-4-6',
      reason: 'classified',
      classifierLatencyMs: 155 + i * 12,
    });
  }
  records.push({
    ts: '2026-06-01T13:20:00Z',
    event: 'subagent_route',
    sessionHash: sessions[0],
    isSubagent: true,
    tier: 'complex',
    model: 'claude-opus-4-6',
    reason: 'explicit_model',
    preservedExplicit: true,
  });

  return records;
}

export function formatReport(summary, sourceLabel, recordCount) {
  const f1 = (n) => n.toFixed(1);
  const f4 = (n) => n === null ? 'unavailable' : `$${n.toFixed(4)}`;
  const delta = (n) => n === null ? 'unavailable' : `${f1(n)}%`;

  const lines = [
    '========================================================================',
    '  model-router Pilot Telemetry & Privacy Audit Report',
    '========================================================================',
    `Source:                   ${sourceLabel}`,
    `Records audited:          ${recordCount} (${summary.sessionCount} hashed sessions)`,
    `Privacy audit:            PASS (0 forbidden prompt-text keys detected)`,
    '',
    '--- Main Turn Tier Share ---',
    `  Haiku  (mechanical):    ${String(summary.tierCounts.haiku).padStart(4)} turns (${f1(summary.tierSharePct.haiku)}%)`,
    `  Sonnet (routine):       ${String(summary.tierCounts.sonnet).padStart(4)} turns (${f1(summary.tierSharePct.sonnet)}%)`,
    `  Opus   (complex):       ${String(summary.tierCounts.opus).padStart(4)} turns (${f1(summary.tierSharePct.opus)}%)`,
    '',
    '--- Subagent Tier Share ---',
    `  Haiku  (Explore/RO):    ${String(summary.subagentTierCounts.haiku).padStart(4)} calls (${f1(summary.subagentTierSharePct.haiku)}%)`,
    `  Sonnet (routine):       ${String(summary.subagentTierCounts.sonnet).padStart(4)} calls (${f1(summary.subagentTierSharePct.sonnet)}%)`,
    `  Opus   (complex):       ${String(summary.subagentTierCounts.opus).padStart(4)} calls (${f1(summary.subagentTierSharePct.opus)}%)`,
    `  Explicit models kept:   ${summary.subagentPreservedExplicit}`,
    '',
    ...(summary.shadowWorkerDecisions ? [
      '--- Shadow Worker Candidates (not applied) ---',
      `  Evaluated:             ${summary.shadowWorkerDecisions}`,
      `  Haiku / Sonnet / Opus: ${summary.shadowWorkerCandidates.haiku} / ${summary.shadowWorkerCandidates.sonnet} / ${summary.shadowWorkerCandidates.opus}`,
      `  Explicit models kept:  ${summary.shadowWorkerPreservedExplicit}`,
      '',
    ] : []),
    '--- Quality, Cache & Safety Signals ---',
    `  Cache-read input share: ${f1(summary.cacheReadInputPct)}%`,
    `  Manual /model override: ${f1(summary.manualOverrideRatePct)}% (${summary.manualOverrides}/${summary.totalMainTurns})`,
    `  Haiku struggle rate:    ${f1(summary.haikuStruggleRatePct)}% (${summary.haikuStruggles}/${summary.haikuTurnsCompleted} with >=${HAIKU_STRUGGLE_STEP_THRESHOLD} steps or abort)`,
    `  Thinking-gate blocks:   ${summary.blockedThinkingEscalations}`,
    `  Classifier latency p50: ${summary.classifierLatencyMs.median} ms (p95: ${summary.classifierLatencyMs.p95} ms, n=${summary.classifierLatencyMs.count})`,
    '',
    '--- Estimated Net Spend & Counterfactual Savings ---',
    `  ${summary.pricing.snapshot}. ${summary.pricing.assumptions}`,
    ...(summary.pricing.unpricedExecutionTurns || summary.pricing.unpricedClassifierCalls ? [
      `  Missing prices: ${summary.pricing.unpricedExecutionTurns} execution turns, ${summary.pricing.unpricedClassifierCalls} classifier calls.`,
    ] : []),
    ...(summary.pricing.ambiguousHaikuTurns ? [
      `  Haiku turns with unknown request boundaries: ${summary.pricing.ambiguousHaikuTurns}.`,
    ] : []),
    `  Routed execution spend: ${f4(summary.spendUsd.routedExecution)}`,
    `  Classifier estimate:   ${f4(summary.spendUsd.classifierOverhead)}`,
    `  Net routed total:       ${f4(summary.spendUsd.routedNetTotal)}`,
    `  vs All-Sonnet baseline: ${f4(summary.spendUsd.baselineAllSonnet)} (net delta: ${delta(summary.spendUsd.netSavingsVsAllSonnetPct)})`,
    `  vs 50/50 Sonnet-Opus:   ${f4(summary.spendUsd.baselineHalfSonnetOpus)} (net savings: ${delta(summary.spendUsd.netSavingsVsHalfSonnetOpusPct)})`,
    '========================================================================',
  ];
  return lines.join('\n');
}

function readJsonlFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(`Invalid JSON on line ${index + 1} of ${filePath}: ${err.message}`);
    }
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node evals/telemetry-export.mjs [--input <path.jsonl>] [--demo] [--json]\n' +
        'Audits model-router telemetry JSONL for zero prompt-text leakage and prints pilot KPIs.'
    );
    return;
  }

  const forbiddenSet = await loadForbiddenKeys();
  const defaultPath =
    process.env.ORG_ROUTER_TELEMETRY_PATH ||
    path.join(os.homedir(), '.claude', 'router-metrics.jsonl');

  let records;
  let sourceLabel;

  if (opts.demo) {
    records = generateDemoTelemetry();
    sourceLabel = 'synthetic pilot telemetry (--demo)';
  } else if (opts.input) {
    const resolved = path.resolve(opts.input);
    if (!fs.existsSync(resolved)) {
      console.error(`ERROR: Telemetry file not found: ${resolved}`);
      process.exit(1);
    }
    records = readJsonlFile(resolved);
    sourceLabel = resolved;
  } else if (fs.existsSync(defaultPath)) {
    records = readJsonlFile(defaultPath);
    sourceLabel = defaultPath;
  } else {
    records = generateDemoTelemetry();
    sourceLabel = `synthetic pilot telemetry (no local log at ${defaultPath}; pass --input <path> to audit a file)`;
  }

  const violations = auditTelemetryRecords(records, forbiddenSet);
  if (violations.length > 0) {
    console.error('PRIVACY AUDIT FAILED: Forbidden prompt-text keys detected in telemetry log!');
    for (const v of violations.slice(0, 20)) {
      console.error(`  Line ${v.line}: ${v.keys.join(', ')}`);
    }
    if (violations.length > 20) {
      console.error(`  ... and ${violations.length - 20} more violating records.`);
    }
    process.exit(1);
  }

  const summary = computeTelemetrySummary(records);
  if (opts.json) {
    console.log(JSON.stringify({ source: sourceLabel, privacyAudit: 'PASS', summary }, null, 2));
  } else {
    console.log(formatReport(summary, sourceLabel, records.length));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`telemetry-export error: ${err.message}`);
    process.exit(1);
  });
}
