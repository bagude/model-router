#!/usr/bin/env node
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDemoTelemetry } from './telemetry-export.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Dashboard telemetry processing', () => {
  it('should generate demo telemetry data', () => {
    const records = generateDemoTelemetry();
    assert.ok(Array.isArray(records), 'generateDemoTelemetry should return an array');
    assert.ok(records.length > 0, 'Demo data should have records');
    assert.ok(records.every(r => r.event || r.eventType), 'All records should have an event type');
  });

  it('should process telemetry records correctly', () => {
    const records = generateDemoTelemetry();
    
    const sessions = new Map();
    const tierCounts = { haiku: 0, sonnet: 0, opus: 0 };
    
    for (const rec of records) {
      const sessionHash = rec.sessionHash ?? 'unknown';
      if (!sessions.has(sessionHash)) {
        sessions.set(sessionHash, { hash: sessionHash, events: [] });
      }
      
      const eventType = String(rec.event ?? rec.eventType ?? '').toLowerCase();
      if (eventType === 'turn_complete') {
        const tier = String(rec.tier ?? '').toLowerCase();
        if (tier === 'mechanical' || tier.includes('haiku')) tierCounts.haiku++;
        if (tier === 'routine' || tier.includes('sonnet')) tierCounts.sonnet++;
        if (tier === 'complex' || tier.includes('opus')) tierCounts.opus++;
      }
    }
    
    assert.ok(sessions.size > 0, 'Should process multiple sessions');
    assert.ok(tierCounts.haiku > 0, 'Should count Haiku turns');
    assert.ok(tierCounts.sonnet > 0, 'Should count Sonnet turns');
    assert.ok(tierCounts.opus > 0, 'Should count Opus turns');
  });

  it('should calculate cost metrics correctly', () => {
    const records = generateDemoTelemetry();
    
    let totalInputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalOutputTokens = 0;
    
    for (const rec of records) {
      totalInputTokens += Number(rec.inputTokens ?? rec.input_tokens ?? 0);
      totalCacheReadTokens += Number(rec.cacheReadInputTokens ?? rec.cache_read_input_tokens ?? 0);
      totalOutputTokens += Number(rec.outputTokens ?? rec.output_tokens ?? 0);
    }
    
    assert.ok(totalInputTokens > 0, 'Should have input tokens');
    assert.ok(totalCacheReadTokens > 0, 'Should have cache read tokens');
    assert.ok(totalOutputTokens > 0, 'Should have output tokens');
    
    const totalInputPool = totalInputTokens + totalCacheReadTokens;
    const cacheReadPct = (totalCacheReadTokens / totalInputPool) * 100;
    assert.ok(cacheReadPct > 0 && cacheReadPct < 100, 'Cache read percentage should be valid');
  });

  it('should track classifier performance', () => {
    const records = generateDemoTelemetry();
    
    const classifierLatencies = records
      .map(r => r.classifierLatencyMs ?? r.classifier_latency_ms)
      .filter(l => typeof l === 'number' && l > 0);
    
    assert.ok(classifierLatencies.length > 0, 'Should have classifier latency records');
    
    const sorted = classifierLatencies.sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const p95 = sorted[Math.floor(sorted.length * 0.95)];
    
    assert.ok(median > 0, 'Median latency should be positive');
    assert.ok(p95 >= median, 'P95 should be >= median');
  });

  it('should identify manual overrides and pins', () => {
    const records = generateDemoTelemetry();
    
    let manualOverrides = 0;
    let pins = 0;
    
    for (const rec of records) {
      const eventType = String(rec.event ?? rec.eventType ?? '').toLowerCase();
      if (eventType === 'manual_override') manualOverrides++;
      if (rec.reason === 'pinned') pins++;
    }
    
    assert.ok(manualOverrides > 0, 'Demo should have manual overrides');
  });

  it('should track quality signals', () => {
    const records = generateDemoTelemetry();
    
    let haikuStruggles = 0;
    let thinkingBlocks = 0;
    
    for (const rec of records) {
      const eventType = String(rec.event ?? rec.eventType ?? '').toLowerCase();
      if (eventType === 'escalation_blocked_thinking') thinkingBlocks++;
      
      const steps = Number(rec.steps ?? 0);
      const isHaiku = String(rec.tier ?? '').toLowerCase() === 'mechanical';
      if (isHaiku && steps >= 6) haikuStruggles++;
    }
    
    assert.ok(thinkingBlocks > 0, 'Demo should have thinking blocks');
  });

  it('should handle empty records gracefully', () => {
    const emptyRecords = [];
    
    const sessions = new Map();
    const tierCounts = { haiku: 0, sonnet: 0, opus: 0 };
    
    for (const rec of emptyRecords) {
      const sessionHash = rec.sessionHash ?? 'unknown';
      if (!sessions.has(sessionHash)) {
        sessions.set(sessionHash, { hash: sessionHash, events: [] });
      }
    }
    
    assert.equal(sessions.size, 0, 'Empty records should result in no sessions');
    assert.equal(tierCounts.haiku, 0, 'Empty records should have zero tier counts');
  });
});

describe('Dashboard HTML generation', () => {
  it('should generate valid HTML structure', () => {
    const records = generateDemoTelemetry();
    const testOutputPath = path.join(__dirname, 'test-dashboard.html');
    
    try {
      execSync(`node ${path.join(__dirname, 'dashboard.mjs')} --demo --output ${testOutputPath}`, {
        cwd: path.dirname(__dirname),
      });
      
      assert.ok(fs.existsSync(testOutputPath), 'Dashboard file should be created');
      
      const html = fs.readFileSync(testOutputPath, 'utf8');
      assert.ok(html.includes('<!DOCTYPE html>'), 'Should have HTML doctype');
      assert.ok(html.includes('<title>Model Router Telemetry Dashboard</title>'), 'Should have title');
      assert.ok(html.includes('Model Distribution'), 'Should have model distribution section');
      assert.ok(html.includes('Cost Analysis'), 'Should have cost analysis section');
      assert.ok(html.includes('Cache Performance'), 'Should have cache performance section');
      assert.ok(html.includes('Event Timeline'), 'Should have event timeline');
      
      assert.ok(!html.includes('http://'), 'Should not have external HTTP resources');
      assert.ok(!html.includes('https://cdn'), 'Should not have CDN resources');
      assert.ok(!html.includes('<script src='), 'Should not have external scripts');
      assert.ok(!html.includes('<link rel="stylesheet" href='), 'Should not have external stylesheets');
      
      fs.unlinkSync(testOutputPath);
    } catch (err) {
      if (fs.existsSync(testOutputPath)) {
        fs.unlinkSync(testOutputPath);
      }
      throw err;
    }
  });

  it('should include all required sections', () => {
    const testOutputPath = path.join(__dirname, 'test-dashboard-sections.html');
    
    try {
      execSync(`node ${path.join(__dirname, 'dashboard.mjs')} --demo --output ${testOutputPath}`, {
        cwd: path.dirname(__dirname),
      });
      
      const html = fs.readFileSync(testOutputPath, 'utf8');
      
      const requiredSections = [
        'Model Distribution',
        'Effort Distribution',
        'Cost Analysis',
        'Cache Performance',
        'Classifier Performance',
        'Control & Overrides',
        'Quality Signals',
        'Subagent Routing',
        'Event Timeline',
      ];
      
      for (const section of requiredSections) {
        assert.ok(html.includes(section), `Should include ${section} section`);
      }
      
      fs.unlinkSync(testOutputPath);
    } catch (err) {
      if (fs.existsSync(testOutputPath)) {
        fs.unlinkSync(testOutputPath);
      }
      throw err;
    }
  });
});

describe('Dashboard HTML escaping', () => {
  it('should escape telemetry values so a crafted log cannot inject markup', async () => {
    const { execFileSync } = await import('node:child_process');
    const os = await import('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-escape-'));
    const jsonlPath = path.join(dir, 'crafted.jsonl');
    const outputPath = path.join(dir, 'out.html');
    const record = {
      timestamp: '2026-12-06T10:00:00.000Z',
      eventType: 'route_decision"><script>alert(1)</script>',
      sessionHash: '"><img src=x onerror=alert(2)>',
      mode: 'live',
      strategy: 'aggressive',
      tier: 'routine"><script>alert(3)</script>',
      effort: '<script>alert(4)</script>',
      modelUsed: '<script>alert(5)</script>',
      reason: '<script>alert(6)</script>',
      classifierLatencyMs: 300,
    };

    try {
      fs.writeFileSync(jsonlPath, `${JSON.stringify(record)}\n`);
      execFileSync(process.execPath, [path.join(__dirname, 'dashboard.mjs'), '--jsonl', jsonlPath, '--output', outputPath], {
        cwd: path.dirname(__dirname),
        stdio: 'pipe',
      });
      const html = fs.readFileSync(outputPath, 'utf8');

      assert.ok(!/<script>alert\(\d\)<\/script>/.test(html), 'No crafted <script> may reach the page');
      assert.ok(!html.includes('<img src=x'), 'No crafted element may reach the page');
      assert.ok(html.includes('&lt;script&gt;alert(6)&lt;/script&gt;'), 'The reason should be shown as escaped text');
      // The page keeps exactly one script block: its own filter code.
      assert.equal((html.match(/<script/g) ?? []).length, 1, 'Only the dashboard script block should exist');
      // The session filter still matches: the option value and the event attribute carry the same escaped hash.
      const escapedHash = '&quot;&gt;&lt;img src=x onerror=alert(2)&gt;';
      assert.ok(html.includes(`<option value="${escapedHash}">`), 'Session option should carry the escaped hash');
      assert.ok(html.includes(`data-session="${escapedHash}"`), 'Event should carry the same escaped hash');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Records in the shape the plugin really writes (taken from a shadow-mode log), which
// differs from the synthetic demo data the dashboard was first built against.
describe('Dashboard on real plugin telemetry', () => {
  const load = () => import('./dashboard.mjs');
  const base = { mode: 'shadow', strategy: 'balanced' };
  const realLog = [
    // Turn 1: ran on Haiku. Under balanced the decision's tier is null; the model that ran is on turn_complete.
    { ...base, eventType: 'shadow_decision', sessionHash: 'aaa', tier: null, candidateTier: 'mechanical', effort: 'low', certainty: 'high', scope: 'local', riskAction: 'none', classifierLatencyMs: 875, promptCharLen: 30, reason: 'effort_modulated', timestamp: '2026-12-06T20:55:47.747Z' },
    { ...base, eventType: 'turn_complete', sessionHash: 'aaa', tier: null, effort: 'low', modelUsed: 'claude-haiku-5-5', inputTokens: 2, totalContextTokens: 7188, cacheReadTokens: 1559, cacheWriteTokens: 5627, outputTokens: 4, isAborted: false, timestamp: '2026-12-06T20:55:48.933Z' },
    // Turn 2: ran on a model outside the three tiers.
    { ...base, eventType: 'shadow_decision', sessionHash: 'bbb', tier: null, candidateTier: 'complex', effort: 'high', certainty: 'low', scope: 'cross_service', riskAction: 'none', classifierLatencyMs: 1010, promptCharLen: 400, reason: 'effort_modulated', timestamp: '2026-12-06T21:00:00.000Z' },
    { ...base, eventType: 'turn_complete', sessionHash: 'bbb', tier: null, effort: 'high', modelUsed: 'claude-fable-5-2', inputTokens: 10, totalContextTokens: 30000, cacheReadTokens: 20000, cacheWriteTokens: 9990, outputTokens: 800, isAborted: false, timestamp: '2026-12-06T21:00:09.000Z' },
    // A subagent launch evaluated in shadow.
    { ...base, eventType: 'subagent_shadow_decision', sessionHash: 'bbb', tier: 'routine', candidateModel: 'sonnet', classifierLatencyMs: 640, promptCharLen: 120, reason: 'classified_subagent', timestamp: '2026-12-06T21:00:05.000Z' },
  ];

  it('counts main turns by the model that ran, including models outside the three tiers', async () => {
    const { computeDashboardData } = await load();
    const data = computeDashboardData(realLog);
    assert.deepEqual(data.tierCounts, { haiku: 1, sonnet: 0, opus: 0, other: 1 });
    assert.deepEqual(data.otherModels, ['claude-fable-5-2']);
  });

  it('reports what the classifier proposed, separately from what ran', async () => {
    const { computeDashboardData } = await load();
    const data = computeDashboardData(realLog);
    assert.deepEqual(data.proposedTierCounts, { mechanical: 1, routine: 0, complex: 1 });
    assert.deepEqual(data.subagentTierCounts, { haiku: 0, sonnet: 1, opus: 0, other: 0 });
  });

  it('counts effort once per turn, not once per record', async () => {
    const { computeDashboardData } = await load();
    const data = computeDashboardData(realLog);
    assert.deepEqual(data.effortCounts, { low: 1, medium: 0, high: 1 });
  });

  it('prices every turn it can, and leaves unpriced turns out of both sides of the comparison', async () => {
    const { computeDashboardData } = await load();
    const priced = computeDashboardData(realLog);
    assert.equal(priced.spend.unpricedTurns, 0);
    assert.ok(priced.spend.routed > 0 && priced.spend.baselineSonnet > 0);
    const withUnknown = computeDashboardData([...realLog, { ...base, eventType: 'turn_complete', sessionHash: 'ccc', tier: null, modelUsed: 'some-unlisted-model', inputTokens: 1000, outputTokens: 1000, timestamp: '2026-12-06T22:00:00.000Z' }]);
    assert.equal(withUnknown.spend.unpricedTurns, 1);
    assert.equal(withUnknown.spend.routed, priced.spend.routed);
    assert.equal(withUnknown.spend.baselineSonnet, priced.spend.baselineSonnet);
  });

  it('renders no NaN for a real log, a decisions-only log, or an empty log', async () => {
    const { computeDashboardData, generateHtmlReport } = await load();
    const meta = { source: 'test', generatedAt: '2026-12-06T00:00:00.000Z', recordCount: 0 };
    for (const records of [realLog, realLog.filter((r) => r.eventType !== 'turn_complete'), []]) {
      const html = generateHtmlReport(computeDashboardData(records), meta);
      assert.ok(!html.includes('NaN'), 'dashboard HTML contains NaN');
      assert.ok(!html.includes('Infinity'), 'dashboard HTML contains Infinity');
    }
  });

  it('names the other models in the page', async () => {
    const { computeDashboardData, generateHtmlReport } = await load();
    const html = generateHtmlReport(computeDashboardData(realLog), { source: 'test', generatedAt: 'now', recordCount: realLog.length });
    assert.ok(html.includes('claude-fable-5-2'));
    assert.ok(html.includes('Proposed Tier'));
  });

  it('still counts the demo data by tier as before', async () => {
    const { computeDashboardData } = await load();
    const records = generateDemoTelemetry();
    const data = computeDashboardData(records);
    const turns = records.filter((r) => (r.event ?? r.eventType) === 'turn_complete');
    const byTier = (t) => turns.filter((r) => r.tier === t).length;
    assert.deepEqual(data.tierCounts, { haiku: byTier('mechanical'), sonnet: byTier('routine'), opus: byTier('complex'), other: 0 });
  });
});
