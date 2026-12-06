#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { PRICE_SNAPSHOT, ROUTE_MODELS, priceModelId, tokenCostUsd } from './pricing.mjs';
import { generateDemoTelemetry } from './telemetry-export.mjs';

function parseArgs(argv) {
  const opts = {
    jsonl: null,
    output: null,
    watch: false,
    demo: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--jsonl') {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${arg}`);
      opts.jsonl = path.resolve(next);
    } else if (arg.startsWith('--jsonl=')) {
      opts.jsonl = path.resolve(arg.slice('--jsonl='.length));
    } else if (arg === '--output' || arg === '-o') {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${arg}`);
      opts.output = path.resolve(next);
    } else if (arg.startsWith('--output=')) {
      opts.output = path.resolve(arg.slice('--output='.length));
    } else if (arg === '--watch' || arg === '-w') {
      opts.watch = true;
    } else if (arg === '--demo') {
      opts.demo = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function readJsonlFile(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      console.warn(`Warning: Invalid JSON on line ${index + 1} of ${filePath}, skipping`);
      return null;
    }
  }).filter(Boolean);
}

function readJsonlWithRotation(basePath) {
  const records = readJsonlFile(basePath);
  const rotatedPath = `${basePath}.1`;
  if (fs.existsSync(rotatedPath)) {
    const rotatedRecords = readJsonlFile(rotatedPath);
    return [...rotatedRecords, ...records];
  }
  return records;
}

// Maps a tier name or model id to a bar in the charts. A model that is not one of the
// three routed tiers (for example a session whose base model is Fable) is 'other', not dropped.
function modelFamily(value) {
  const raw = String(value ?? '').toLowerCase().trim();
  if (!raw) return null;
  if (raw.includes('haiku') || raw === 'mechanical') return 'haiku';
  if (raw.includes('opus') || raw === 'complex') return 'opus';
  if (raw.includes('sonnet') || raw === 'routine') return 'sonnet';
  return 'other';
}

function normalizeModelTier(record) {
  return modelFamily(
    record.tier ??
      record.selectedTier ??
      record.selected_tier ??
      record.candidateTier ??
      record.modelUsed ??
      record.modelRequested ??
      record.candidateModel ??
      record.model ??
      record.selectedModel
  );
}

const DECISION_EVENTS = new Set(['route_decision', 'shadow_decision', 'effort_decision', 'turn_routed', 'route']);
const EFFORTS = new Set(['low', 'medium', 'high']);
const eventTypeOf = (rec) => String(rec.eventType ?? rec.event ?? rec.type ?? rec.kind ?? '').toLowerCase();
const effortOf = (rec) => rec.effort ?? rec.effortLevel ?? rec.effort_level;
// The model a finished turn ran on. The actual model wins over the tier label: under the
// balanced strategy the tier is null and the main thread keeps its base model.
const turnModelOf = (rec) => rec.modelUsed ?? rec.model_used ?? rec.model ?? rec.selectedModel ?? rec.tier;

function computeDashboardData(records) {
  const sessions = new Map();
  const events = [];
  const tierCounts = { haiku: 0, sonnet: 0, opus: 0, other: 0 };
  const proposedTierCounts = { mechanical: 0, routine: 0, complex: 0 };
  const otherModels = new Set();
  const effortCounts = { low: 0, medium: 0, high: 0 };
  const subagentTierCounts = { haiku: 0, sonnet: 0, opus: 0, other: 0 };
  let unpricedTurns = 0;
  
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalOutputTokens = 0;
  
  let classifierLatencies = [];
  let classifierTimeouts = 0;
  let classifierFailures = 0;
  
  let manualOverrides = 0;
  let pinCount = 0;
  let lockCount = 0;
  let haikuStruggles = 0;
  let thinkingBlocks = 0;
  
  let hygieNudges = {
    startupBloat: 0,
    contextRunaway: 0,
    haikuCeiling: 0,
  };
  
  let routedSpendUsd = 0;
  let baselineAllSonnetUsd = 0;
  
  // "Which model ran" comes from turn_complete records when the log has them. Decision
  // records are the fallback for logs that carry no finished turns.
  const hasTurnRecords = records.some((rec) => eventTypeOf(rec) === 'turn_complete' && modelFamily(turnModelOf(rec)) !== null);
  // A turn writes a decision record and a turn_complete record, and both carry the effort.
  // Count it from the decision when the log has decisions, so a turn is counted once.
  const hasDecisionEffort = records.some((rec) => DECISION_EVENTS.has(eventTypeOf(rec)) && EFFORTS.has(effortOf(rec)));

  for (const rec of records) {
    const sessionHash = rec.sessionHash ?? rec.session_hash ?? rec.sessionIdHash ?? rec.session_id_hash ?? 'unknown';
    const timestamp = rec.timestamp ?? rec.ts ?? new Date().toISOString();
    const eventType = String(rec.eventType ?? rec.event ?? rec.type ?? rec.kind ?? '').toLowerCase();
    const modelKey = normalizeModelTier(rec);
    
    if (!sessions.has(sessionHash)) {
      sessions.set(sessionHash, {
        hash: sessionHash,
        events: [],
        tierCounts: { haiku: 0, sonnet: 0, opus: 0, other: 0 },
        startTime: timestamp,
        endTime: timestamp,
      });
    }
    
    const session = sessions.get(sessionHash);
    session.endTime = timestamp;
    
    const latencyMs = rec.classifierLatencyMs ?? rec.classifier_latency_ms ?? rec.latencyMs ?? rec.latency_ms;
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) {
      classifierLatencies.push(latencyMs);
    }
    
    if (eventType.includes('classifier_fallback') || eventType.includes('classifier_error') || rec.reason?.includes('classifier_fallback')) {
      classifierFailures++;
    }
    
    if (eventType.includes('timeout')) {
      classifierTimeouts++;
    }
    
    if (eventType === 'manual_override' || rec.manualOverride === true || rec.manual_override === true) {
      manualOverrides++;
      lockCount++;
    }
    
    if (rec.reason === 'pinned' || rec.overrideType === 'inline_pin' || eventType === 'inline_pin') {
      pinCount++;
      lockCount++;
    }
    
    if (eventType === 'escalation_blocked_thinking') {
      thinkingBlocks++;
    }
    
    if (eventType === 'haiku_struggle') {
      haikuStruggles++;
    }
    
    if (eventType === 'startup_context_bloat') {
      hygieNudges.startupBloat++;
    }
    
    if (eventType === 'context_hygiene_nudge') {
      hygieNudges.contextRunaway++;
    }
    
    if (eventType === 'haiku_ceiling_nudge') {
      hygieNudges.haikuCeiling++;
    }
    
    const isSubagent = eventType.includes('subagent') || rec.isSubagent === true || rec.is_subagent === true || rec.scope === 'subagent';
    
    if (isSubagent && modelKey) {
      subagentTierCounts[modelKey]++;
    }
    
    const isDecision = DECISION_EVENTS.has(eventType);

    // Main turns by the model that ran.
    let ranOn = null;
    if (eventType === 'turn_complete') {
      ranOn = modelFamily(turnModelOf(rec));
      if (ranOn === 'other') otherModels.add(String(turnModelOf(rec)));
    } else if (!hasTurnRecords && !isSubagent && (isDecision || !eventType)) {
      ranOn = modelKey;
    }
    if (ranOn) {
      tierCounts[ranOn]++;
      session.tierCounts[ranOn]++;
    }

    // What the classifier proposed for the main thread, whether or not it was applied.
    if (isDecision && !isSubagent) {
      const proposed = rec.candidateTier ?? rec.candidate_tier ?? rec.tier;
      if (Object.hasOwn(proposedTierCounts, proposed)) proposedTierCounts[proposed]++;
    }

    const effort = effortOf(rec);
    if (EFFORTS.has(effort) && !isSubagent && (isDecision || !hasDecisionEffort)) {
      effortCounts[effort]++;
    }
    
    const inTok = Number(rec.inputTokens ?? rec.input_tokens ?? 0);
    const cacheReadTok = Number(rec.cacheReadTokens ?? rec.cacheReadInputTokens ?? rec.cache_read_input_tokens ?? 0);
    const cacheWriteTok = Number(rec.cacheWriteTokens ?? rec.cacheCreationInputTokens ?? rec.cache_creation_input_tokens ?? 0);
    const outTok = Number(rec.outputTokens ?? rec.output_tokens ?? 0);
    
    if (inTok + cacheReadTok + cacheWriteTok + outTok > 0) {
      totalInputTokens += inTok;
      totalCacheReadTokens += cacheReadTok;
      totalCacheWriteTokens += cacheWriteTok;
      totalOutputTokens += outTok;
      
      const model = rec.modelUsed ?? rec.model_used ?? rec.model ?? rec.selectedModel ?? rec.selected_model ?? rec.modelRequested ?? rec.model_requested ?? modelKey;
      const totalPrompt = inTok + cacheReadTok + cacheWriteTok;
      const steps = Number(rec.turnSteps ?? rec.steps ?? rec.stepCount ?? rec.step_count ?? 0);
      const ambiguousHaiku = priceModelId(model) === ROUTE_MODELS.haiku && totalPrompt > 100_000 && steps !== 1;
      const tokens = {
        input: inTok,
        cacheRead: cacheReadTok,
        cacheWrite: cacheWriteTok,
        output: outTok,
        promptTokens: ambiguousHaiku ? 100_000 : totalPrompt,
      };
      const cost = tokenCostUsd(model, tokens);
      if (cost === null) {
        unpricedTurns++;
      } else {
        routedSpendUsd += cost;
        baselineAllSonnetUsd += tokenCostUsd(ROUTE_MODELS.sonnet, tokens);
      }
    }
    
    events.push({
      timestamp,
      sessionHash,
      eventType,
      tier: rec.tier,
      effort,
      model: rec.modelUsed ?? rec.model,
      reason: rec.reason,
      classifierLatencyMs: latencyMs,
      inputTokens: inTok || undefined,
      cacheReadTokens: cacheReadTok || undefined,
      cacheWriteTokens: cacheWriteTok || undefined,
      outputTokens: outTok || undefined,
      isSubagent,
    });
    
    session.events.push(events[events.length - 1]);
  }
  
  const totalInputPool = totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens;
  const cacheReadPct = totalInputPool > 0 ? (totalCacheReadTokens / totalInputPool) * 100 : 0;
  
  return {
    sessions: Array.from(sessions.values()).sort((a, b) => a.startTime.localeCompare(b.startTime)),
    events,
    tierCounts,
    proposedTierCounts,
    otherModels: [...otherModels].sort(),
    effortCounts,
    subagentTierCounts,
    tokens: {
      input: totalInputTokens,
      cacheRead: totalCacheReadTokens,
      cacheWrite: totalCacheWriteTokens,
      output: totalOutputTokens,
      cacheReadPct,
    },
    classifier: {
      latencies: classifierLatencies,
      medianMs: classifierLatencies.length > 0 ? classifierLatencies.sort((a, b) => a - b)[Math.floor(classifierLatencies.length / 2)] : 0,
      p95Ms: classifierLatencies.length > 0 ? classifierLatencies.sort((a, b) => a - b)[Math.floor(classifierLatencies.length * 0.95)] : 0,
      timeouts: classifierTimeouts,
      failures: classifierFailures,
    },
    controls: {
      manualOverrides,
      pins: pinCount,
      locks: lockCount,
      thinkingBlocks,
    },
    quality: {
      haikuStruggles,
    },
    hygiene: hygieNudges,
    spend: {
      routed: routedSpendUsd,
      baselineSonnet: baselineAllSonnetUsd,
      unpricedTurns,
      savingsPct: baselineAllSonnetUsd > 0 ? ((baselineAllSonnetUsd - routedSpendUsd) / baselineAllSonnetUsd) * 100 : 0,
    },
  };
}

// Telemetry values are written into HTML. Records normally come from the router's own
// sanitized log, but the file is user-supplied, so every value is escaped before it
// reaches the page and nothing from a record can become markup or script.
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// A value used as a CSS class name: keep only characters that cannot end the attribute.
function classToken(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_');
}

function generateHtmlReport(data, metadata) {
  const esc = escapeHtml;
  const f1 = (n) => n.toFixed(1);
  const f2 = (n) => n.toFixed(2);
  const f4 = (n) => n.toFixed(4);
  
  const totalMainTurns = data.tierCounts.haiku + data.tierCounts.sonnet + data.tierCounts.opus + data.tierCounts.other;
  const share = (n, total) => (total > 0 ? (n / total) * 100 : 0);
  // One bar chart card. items: [{ label, count, cls }]. An empty chart shows 0%, never NaN.
  const barCard = (title, totalLabel, items, note = '') => {
    const total = items.reduce((sum, item) => sum + item.count, 0);
    return `
      <div class="card">
        <div class="card-title">${esc(title)}</div>
        <div class="stat">
          <span class="stat-label">${esc(totalLabel)}</span>
          <span class="stat-value">${total}</span>
        </div>
        <div class="bar-chart">${items.map((item) => `
          <div class="bar-item">
            <div class="bar-label">
              <span>${esc(item.label)}</span>
              <span>${item.count} (${f1(share(item.count, total))}%)</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill ${classToken(item.cls)}" style="width: ${share(item.count, total)}%"></div>
            </div>
          </div>`).join('')}
        </div>${note ? `
        <div class="card-note">${esc(note)}</div>` : ''}
      </div>`;
  };
  const modelItems = [
    { label: 'Haiku', count: data.tierCounts.haiku, cls: 'haiku' },
    { label: 'Sonnet', count: data.tierCounts.sonnet, cls: 'sonnet' },
    { label: 'Opus', count: data.tierCounts.opus, cls: 'opus' },
  ];
  if (data.tierCounts.other > 0) {
    modelItems.push({ label: `Other (${data.otherModels.join(', ')})`, count: data.tierCounts.other, cls: 'other' });
  }
  const modelCard = barCard('Model Distribution', 'Main turns, by the model that ran', modelItems);
  const proposedCard = barCard(
    'Proposed Tier',
    'Classifier decisions on the main thread',
    [
      { label: 'Mechanical', count: data.proposedTierCounts.mechanical, cls: 'haiku' },
      { label: 'Routine', count: data.proposedTierCounts.routine, cls: 'sonnet' },
      { label: 'Complex', count: data.proposedTierCounts.complex, cls: 'opus' },
    ],
    'What the classifier proposed. In shadow mode, and for the main thread under the balanced strategy, this is not the model that ran.'
  );
  const effortCard = barCard('Effort Distribution', 'Turns with an effort decision', [
    { label: 'Low effort', count: data.effortCounts.low, cls: 'low' },
    { label: 'Medium effort', count: data.effortCounts.medium, cls: 'medium' },
    { label: 'High effort', count: data.effortCounts.high, cls: 'high' },
  ]);
  const totalSubagents = data.subagentTierCounts.haiku + data.subagentTierCounts.sonnet + data.subagentTierCounts.opus;
  
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Model Router Telemetry Dashboard</title>
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }
    
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif;
      background: #0a0a0a;
      color: #e0e0e0;
      line-height: 1.6;
      padding: 20px;
    }
    
    .container {
      max-width: 1400px;
      margin: 0 auto;
    }
    
    header {
      background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
      padding: 30px;
      border-radius: 12px;
      margin-bottom: 30px;
      border: 1px solid #2a2a3e;
    }
    
    h1 {
      font-size: 32px;
      margin-bottom: 10px;
      color: #fff;
      font-weight: 700;
    }
    
    .subtitle {
      color: #a0a0a0;
      font-size: 14px;
    }
    
    .meta {
      margin-top: 15px;
      display: flex;
      gap: 20px;
      flex-wrap: wrap;
    }
    
    .meta-item {
      background: rgba(255, 255, 255, 0.05);
      padding: 8px 16px;
      border-radius: 6px;
      font-size: 13px;
    }
    
    .meta-label {
      color: #888;
      margin-right: 8px;
    }
    
    .meta-value {
      color: #fff;
      font-weight: 600;
    }
    
    .filters {
      background: #1a1a1a;
      padding: 20px;
      border-radius: 12px;
      margin-bottom: 30px;
      border: 1px solid #2a2a2a;
    }
    
    .filter-group {
      display: flex;
      align-items: center;
      gap: 15px;
      flex-wrap: wrap;
    }
    
    label {
      color: #ccc;
      font-size: 14px;
      font-weight: 500;
    }
    
    select, input {
      background: #0a0a0a;
      color: #fff;
      border: 1px solid #3a3a3a;
      padding: 8px 12px;
      border-radius: 6px;
      font-size: 14px;
      outline: none;
    }
    
    select:focus, input:focus {
      border-color: #4a9eff;
    }
    
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 20px;
      margin-bottom: 30px;
    }
    
    .card {
      background: #1a1a1a;
      border: 1px solid #2a2a2a;
      border-radius: 12px;
      padding: 25px;
      transition: transform 0.2s, border-color 0.2s;
    }
    
    .card:hover {
      transform: translateY(-2px);
      border-color: #3a3a3a;
    }
    
    .card-title {
      font-size: 16px;
      font-weight: 600;
      margin-bottom: 20px;
      color: #fff;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    
    .card-title::before {
      content: '';
      width: 4px;
      height: 20px;
      background: linear-gradient(180deg, #4a9eff 0%, #357abd 100%);
      border-radius: 2px;
    }
    
    .stat {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 10px 0;
      border-bottom: 1px solid #2a2a2a;
    }
    
    .stat:last-child {
      border-bottom: none;
    }
    
    .stat-label {
      color: #aaa;
      font-size: 14px;
    }
    
    .stat-value {
      color: #fff;
      font-size: 18px;
      font-weight: 600;
    }
    
    .stat-value.haiku {
      color: #4a9eff;
    }
    
    .stat-value.sonnet {
      color: #9b59b6;
    }
    
    .stat-value.opus {
      color: #e74c3c;
    }
    
    .stat-value.positive {
      color: #2ecc71;
    }
    
    .stat-value.negative {
      color: #e74c3c;
    }
    
    .stat-value.warning {
      color: #f39c12;
    }
    
    .bar-chart {
      margin-top: 15px;
    }
    
    .bar-item {
      margin-bottom: 15px;
    }
    
    .bar-label {
      display: flex;
      justify-content: space-between;
      margin-bottom: 6px;
      font-size: 13px;
    }
    
    .bar-track {
      background: #0a0a0a;
      height: 8px;
      border-radius: 4px;
      overflow: hidden;
    }
    
    .bar-fill {
      height: 100%;
      border-radius: 4px;
      transition: width 0.3s ease;
    }
    
    .bar-fill.haiku {
      background: linear-gradient(90deg, #4a9eff 0%, #357abd 100%);
    }
    
    .bar-fill.sonnet {
      background: linear-gradient(90deg, #9b59b6 0%, #8e44ad 100%);
    }
    
    .bar-fill.other {
      background: #8b949e;
    }
    
    .card-note {
      margin-top: 12px;
      font-size: 12px;
      opacity: 0.7;
    }
    
    .bar-fill.opus {
      background: linear-gradient(90deg, #e74c3c 0%, #c0392b 100%);
    }
    
    .bar-fill.low {
      background: linear-gradient(90deg, #2ecc71 0%, #27ae60 100%);
    }
    
    .bar-fill.medium {
      background: linear-gradient(90deg, #f39c12 0%, #e67e22 100%);
    }
    
    .bar-fill.high {
      background: linear-gradient(90deg, #e74c3c 0%, #c0392b 100%);
    }
    
    .timeline {
      background: #1a1a1a;
      border: 1px solid #2a2a2a;
      border-radius: 12px;
      padding: 25px;
      margin-bottom: 30px;
    }
    
    .timeline-title {
      font-size: 18px;
      font-weight: 600;
      margin-bottom: 20px;
      color: #fff;
    }
    
    .event-list {
      max-height: 500px;
      overflow-y: auto;
    }
    
    .event-item {
      background: #0a0a0a;
      border: 1px solid #2a2a2a;
      border-radius: 8px;
      padding: 15px;
      margin-bottom: 10px;
      display: none;
    }
    
    .event-item.visible {
      display: block;
    }
    
    .event-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 10px;
    }
    
    .event-type {
      font-weight: 600;
      font-size: 14px;
      color: #fff;
      padding: 4px 10px;
      border-radius: 4px;
      background: #2a2a2a;
    }
    
    .event-type.route {
      background: #4a9eff;
      color: #000;
    }
    
    .event-type.override {
      background: #e74c3c;
      color: #fff;
    }
    
    .event-type.nudge {
      background: #f39c12;
      color: #000;
    }
    
    .event-type.struggle {
      background: #9b59b6;
      color: #fff;
    }
    
    .event-timestamp {
      color: #888;
      font-size: 12px;
    }
    
    .event-details {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px;
      font-size: 13px;
    }
    
    .event-detail {
      color: #aaa;
    }
    
    .event-detail strong {
      color: #fff;
      font-weight: 600;
    }
    
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 4px;
      font-size: 12px;
      font-weight: 600;
      margin: 2px;
    }
    
    .badge.haiku {
      background: rgba(74, 158, 255, 0.2);
      color: #4a9eff;
    }
    
    .badge.sonnet {
      background: rgba(155, 89, 182, 0.2);
      color: #9b59b6;
    }
    
    .badge.opus {
      background: rgba(231, 76, 60, 0.2);
      color: #e74c3c;
    }
    
    .session-list {
      max-height: 300px;
      overflow-y: auto;
      margin-top: 15px;
    }
    
    .session-item {
      background: #0a0a0a;
      border: 1px solid #2a2a2a;
      border-radius: 6px;
      padding: 12px;
      margin-bottom: 8px;
      cursor: pointer;
      transition: background 0.2s;
    }
    
    .session-item:hover {
      background: #1a1a1a;
      border-color: #3a3a3a;
    }
    
    .session-hash {
      font-family: monospace;
      font-size: 12px;
      color: #888;
      margin-bottom: 6px;
    }
    
    .session-stats {
      display: flex;
      gap: 10px;
      font-size: 12px;
    }
    
    ::-webkit-scrollbar {
      width: 8px;
      height: 8px;
    }
    
    ::-webkit-scrollbar-track {
      background: #0a0a0a;
    }
    
    ::-webkit-scrollbar-thumb {
      background: #3a3a3a;
      border-radius: 4px;
    }
    
    ::-webkit-scrollbar-thumb:hover {
      background: #4a4a4a;
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>Model Router Telemetry Dashboard</h1>
      <div class="subtitle">Real-time routing decisions, model distribution, and cost analysis</div>
      <div class="meta">
        <div class="meta-item">
          <span class="meta-label">Source:</span>
          <span class="meta-value">${esc(metadata.source)}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Sessions:</span>
          <span class="meta-value">${data.sessions.length}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Events:</span>
          <span class="meta-value">${data.events.length}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Generated:</span>
          <span class="meta-value">${esc(metadata.generatedAt)}</span>
        </div>
        <div class="meta-item">
          <span class="meta-label">Pricing:</span>
          <span class="meta-value">${esc(PRICE_SNAPSHOT)}</span>
        </div>
      </div>
    </header>
    
    <div class="filters">
      <div class="filter-group">
        <label for="sessionFilter">Filter by session:</label>
        <select id="sessionFilter">
          <option value="all">All sessions</option>
          ${data.sessions.map(s => `<option value="${esc(s.hash)}">${esc(String(s.hash).slice(0, 24))}...</option>`).join('')}
        </select>
        
        <label for="eventTypeFilter">Event type:</label>
        <select id="eventTypeFilter">
          <option value="all">All types</option>
          <option value="route">Route decisions</option>
          <option value="override">Manual overrides</option>
          <option value="nudge">Hygiene nudges</option>
          <option value="struggle">Haiku struggles</option>
        </select>
      </div>
    </div>
    
    <div class="grid">
${modelCard}
${proposedCard}
${effortCard}
      
      <div class="card">
        <div class="card-title">Cost Analysis</div>
        <div class="stat">
          <span class="stat-label">Routed spend</span>
          <span class="stat-value">$${f4(data.spend.routed)}</span>
        </div>
        <div class="stat">
          <span class="stat-label">All-Sonnet baseline</span>
          <span class="stat-value">$${f4(data.spend.baselineSonnet)}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Turns left out (model has no price)</span>
          <span class="stat-value">${data.spend.unpricedTurns}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Net savings</span>
          <span class="stat-value ${data.spend.savingsPct >= 0 ? 'positive' : 'negative'}">${data.spend.savingsPct >= 0 ? '+' : ''}${f1(data.spend.savingsPct)}%</span>
        </div>
      </div>
      
      <div class="card">
        <div class="card-title">Cache Performance</div>
        <div class="stat">
          <span class="stat-label">Input tokens</span>
          <span class="stat-value">${data.tokens.input.toLocaleString()}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Cache read tokens</span>
          <span class="stat-value haiku">${data.tokens.cacheRead.toLocaleString()}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Cache write tokens</span>
          <span class="stat-value">${data.tokens.cacheWrite.toLocaleString()}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Cache read %</span>
          <span class="stat-value positive">${f1(data.tokens.cacheReadPct)}%</span>
        </div>
      </div>
      
      <div class="card">
        <div class="card-title">Classifier Performance</div>
        <div class="stat">
          <span class="stat-label">Median latency</span>
          <span class="stat-value">${data.classifier.medianMs}ms</span>
        </div>
        <div class="stat">
          <span class="stat-label">P95 latency</span>
          <span class="stat-value">${data.classifier.p95Ms}ms</span>
        </div>
        <div class="stat">
          <span class="stat-label">Timeouts</span>
          <span class="stat-value ${data.classifier.timeouts > 0 ? 'warning' : ''}">${data.classifier.timeouts}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Failures (fail-open)</span>
          <span class="stat-value ${data.classifier.failures > 0 ? 'warning' : ''}">${data.classifier.failures}</span>
        </div>
      </div>
      
      <div class="card">
        <div class="card-title">Control & Overrides</div>
        <div class="stat">
          <span class="stat-label">Manual overrides</span>
          <span class="stat-value">${data.controls.manualOverrides}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Inline pins (#haiku)</span>
          <span class="stat-value">${data.controls.pins}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Locked by user</span>
          <span class="stat-value">${data.controls.locks}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Thinking blocks</span>
          <span class="stat-value">${data.controls.thinkingBlocks}</span>
        </div>
      </div>
      
      <div class="card">
        <div class="card-title">Quality Signals</div>
        <div class="stat">
          <span class="stat-label">Haiku struggles</span>
          <span class="stat-value ${data.quality.haikuStruggles > 0 ? 'warning' : ''}">${data.quality.haikuStruggles}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Startup bloat nudges</span>
          <span class="stat-value">${data.hygiene.startupBloat}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Context hygiene nudges</span>
          <span class="stat-value">${data.hygiene.contextRunaway}</span>
        </div>
        <div class="stat">
          <span class="stat-label">Haiku ceiling nudges</span>
          <span class="stat-value">${data.hygiene.haikuCeiling}</span>
        </div>
      </div>
      
      <div class="card">
        <div class="card-title">Subagent Routing</div>
        <div class="stat">
          <span class="stat-label">Total subagent calls</span>
          <span class="stat-value">${totalSubagents}</span>
        </div>
        <div class="bar-chart">
          <div class="bar-item">
            <div class="bar-label">
              <span>Haiku</span>
              <span>${data.subagentTierCounts.haiku}</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill haiku" style="width: ${totalSubagents > 0 ? (data.subagentTierCounts.haiku / totalSubagents) * 100 : 0}%"></div>
            </div>
          </div>
          <div class="bar-item">
            <div class="bar-label">
              <span>Sonnet</span>
              <span>${data.subagentTierCounts.sonnet}</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill sonnet" style="width: ${totalSubagents > 0 ? (data.subagentTierCounts.sonnet / totalSubagents) * 100 : 0}%"></div>
            </div>
          </div>
          <div class="bar-item">
            <div class="bar-label">
              <span>Opus</span>
              <span>${data.subagentTierCounts.opus}</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill opus" style="width: ${totalSubagents > 0 ? (data.subagentTierCounts.opus / totalSubagents) * 100 : 0}%"></div>
            </div>
          </div>
        </div>
      </div>
    </div>
    
    <div class="timeline">
      <div class="timeline-title">Event Timeline</div>
      <div class="event-list" id="eventList">
        ${data.events.map(event => {
          let eventClass = 'event-item';
          let eventTypeClass = 'event-type';
          let eventTypeLabel = event.eventType || 'unknown';
          
          if (event.eventType.includes('route') || event.eventType.includes('decision')) {
            eventTypeClass += ' route';
            eventClass += ' type-route';
          } else if (event.eventType.includes('override') || event.eventType.includes('pin')) {
            eventTypeClass += ' override';
            eventClass += ' type-override';
          } else if (event.eventType.includes('nudge') || event.eventType.includes('bloat')) {
            eventTypeClass += ' nudge';
            eventClass += ' type-nudge';
          } else if (event.eventType.includes('struggle')) {
            eventTypeClass += ' struggle';
            eventClass += ' type-struggle';
          }
          
          eventClass += ` session-${classToken(event.sessionHash)}`;
          
          return `
            <div class="${eventClass}" data-session="${esc(event.sessionHash)}" data-type="${esc(event.eventType)}">
              <div class="event-header">
                <span class="${eventTypeClass}">${esc(eventTypeLabel)}</span>
                <span class="event-timestamp">${esc(new Date(event.timestamp).toLocaleString())}</span>
              </div>
              <div class="event-details">
                ${event.tier ? `<div class="event-detail"><strong>Tier:</strong> <span class="badge ${classToken(event.tier)}">${esc(event.tier)}</span></div>` : ''}
                ${event.effort ? `<div class="event-detail"><strong>Effort:</strong> ${esc(event.effort)}</div>` : ''}
                ${event.model ? `<div class="event-detail"><strong>Model:</strong> ${esc(event.model)}</div>` : ''}
                ${event.reason ? `<div class="event-detail"><strong>Reason:</strong> ${esc(event.reason)}</div>` : ''}
                ${event.classifierLatencyMs ? `<div class="event-detail"><strong>Classifier:</strong> ${esc(event.classifierLatencyMs)}ms</div>` : ''}
                ${event.inputTokens ? `<div class="event-detail"><strong>Input:</strong> ${esc(event.inputTokens.toLocaleString())}</div>` : ''}
                ${event.cacheReadTokens ? `<div class="event-detail"><strong>Cache read:</strong> ${esc(event.cacheReadTokens.toLocaleString())}</div>` : ''}
                ${event.outputTokens ? `<div class="event-detail"><strong>Output:</strong> ${esc(event.outputTokens.toLocaleString())}</div>` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  </div>
  
  <script>
    const sessionFilter = document.getElementById('sessionFilter');
    const eventTypeFilter = document.getElementById('eventTypeFilter');
    const eventItems = document.querySelectorAll('.event-item');
    
    function applyFilters() {
      const selectedSession = sessionFilter.value;
      const selectedType = eventTypeFilter.value;
      
      eventItems.forEach(item => {
        const matchesSession = selectedSession === 'all' || item.dataset.session === selectedSession;
        const matchesType = selectedType === 'all' || 
          (selectedType === 'route' && item.classList.contains('type-route')) ||
          (selectedType === 'override' && item.classList.contains('type-override')) ||
          (selectedType === 'nudge' && item.classList.contains('type-nudge')) ||
          (selectedType === 'struggle' && item.classList.contains('type-struggle'));
        
        if (matchesSession && matchesType) {
          item.classList.add('visible');
        } else {
          item.classList.remove('visible');
        }
      });
    }
    
    sessionFilter.addEventListener('change', applyFilters);
    eventTypeFilter.addEventListener('change', applyFilters);
    
    // Show all events initially
    applyFilters();
  </script>
</body>
</html>`;
}

function writeReport(data, metadata, outputPath) {
  const html = generateHtmlReport(data, metadata);
  fs.writeFileSync(outputPath, html, 'utf8');
  console.log(`Dashboard generated: ${outputPath}`);
}

function generateDashboard(opts) {
  let records;
  let sourceLabel;
  
  if (opts.demo) {
    records = generateDemoTelemetry();
    sourceLabel = 'Demo telemetry';
  } else if (opts.jsonl) {
    if (!fs.existsSync(opts.jsonl)) {
      throw new Error(`JSONL file not found: ${opts.jsonl}`);
    }
    records = readJsonlWithRotation(opts.jsonl);
    sourceLabel = path.basename(opts.jsonl);
  } else {
    throw new Error('Either --jsonl <path> or --demo is required');
  }
  
  if (records.length === 0) {
    console.warn('Warning: No records found in telemetry log');
  }
  
  const data = computeDashboardData(records);
  const metadata = {
    source: sourceLabel,
    generatedAt: new Date().toISOString(),
    recordCount: records.length,
  };
  
  const outputPath = opts.output || `dashboard-${Date.now()}.html`;
  writeReport(data, metadata, outputPath);
  
  return outputPath;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  
  if (opts.help) {
    console.log(`
Usage: node evals/dashboard.mjs [options]

Generate a self-contained HTML dashboard from model-router telemetry logs.

Options:
  --jsonl <path>    Path to JSONL telemetry log (reads .1 rotation too)
  --demo            Use synthetic demo data instead of real logs
  -o, --output <path>  Output HTML file path (default: dashboard-<timestamp>.html)
  -w, --watch       Watch the JSONL file and regenerate on changes
  -h, --help        Show this help message

Examples:
  node evals/dashboard.mjs --demo
  node evals/dashboard.mjs --jsonl ~/.claude/plugins/data/model-router-model-router/model-router-metrics.jsonl
  node evals/dashboard.mjs --jsonl logs/metrics.jsonl --output report.html --watch
`);
    return;
  }
  
  if (opts.watch) {
    if (!opts.jsonl) {
      throw new Error('--watch requires --jsonl <path>');
    }
    
    console.log(`Watching ${opts.jsonl} for changes...`);
    let debounceTimer;
    
    fs.watch(opts.jsonl, () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        console.log('Detected change, regenerating dashboard...');
        try {
          generateDashboard(opts);
        } catch (err) {
          console.error(`Error regenerating dashboard: ${err.message}`);
        }
      }, 500);
    });
    
    generateDashboard(opts);
  } else {
    generateDashboard(opts);
  }
}

export { computeDashboardData, generateHtmlReport };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`dashboard error: ${err.message}`);
    process.exit(1);
  });
}
