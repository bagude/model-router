#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildClassifierPayload,
  evaluateJudgment,
  parseClassifierJson,
} from '../plugins/model-router/hooks/policy.ts';
import { tryLocalClassify } from '../plugins/model-router/hooks/local-classifier.ts';
import { DEFAULT_CLASSIFIER_MODEL, tokenCostUsd } from './pricing.mjs';
import { MODEL_BY_TIER } from '../plugins/model-router/hooks/rubric.ts';

const datasetPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dataset.jsonl');
const rows = fs.readFileSync(datasetPath, 'utf8')
  .split(/\r?\n/)
  .filter(line => line.trim().length > 0)
  .map(line => JSON.parse(line));

console.log('Local Pre-Classifier Evaluation');
console.log('='.repeat(70));
console.log('');

const stats = {
  total: 0,
  skipped: 0,
  classified: 0,
  correct: 0,
  wrong: 0,
  underRouted: 0, // Dangerous: classified lower than expected
  overRouted: 0,  // Safe but wasteful: classified higher than expected
  byExpectedTier: {
    mechanical: { total: 0, skipped: 0, classified: 0, correct: 0, wrong: 0 },
    routine: { total: 0, skipped: 0, classified: 0, correct: 0, wrong: 0 },
    complex: { total: 0, skipped: 0, classified: 0, correct: 0, wrong: 0 },
  },
  byDecision: {
    mechanical: 0,
    routine: 0,
    complex: 0,
  },
  skipReasons: {},
  classifyReasons: {},
};

const mismatches = [];

for (const row of rows) {
  stats.total++;
  stats.byExpectedTier[row.expected_tier].total++;

  const { sanitized } = buildClassifierPayload(row.prompt);
  const localResult = tryLocalClassify(row.prompt, sanitized, {
    currentTier: null,
    totalContextTokens: row.context_tokens || 0,
    turnCount: 0,
  });

  if (localResult.decision === 'skip') {
    stats.skipped++;
    stats.byExpectedTier[row.expected_tier].skipped++;
    stats.skipReasons[localResult.reason] = (stats.skipReasons[localResult.reason] || 0) + 1;
  } else {
    stats.classified++;
    stats.byExpectedTier[row.expected_tier].classified++;
    stats.byDecision[localResult.decision]++;
    stats.classifyReasons[localResult.reason] = (stats.classifyReasons[localResult.reason] || 0) + 1;

    // Check agreement with ground truth
    const isCorrect = localResult.decision === row.expected_tier;
    if (isCorrect) {
      stats.correct++;
      stats.byExpectedTier[row.expected_tier].correct++;
    } else {
      stats.wrong++;
      stats.byExpectedTier[row.expected_tier].wrong++;
      
      const tierRank = { mechanical: 0, routine: 1, complex: 2 };
      if (tierRank[localResult.decision] < tierRank[row.expected_tier]) {
        stats.underRouted++;
      } else {
        stats.overRouted++;
      }

      mismatches.push({
        id: row.id,
        expected: row.expected_tier,
        predicted: localResult.decision,
        reason: localResult.reason,
        prompt: row.prompt.slice(0, 80),
      });
    }
  }
}

// Calculate metrics
const skipRate = (stats.skipped / stats.total * 100).toFixed(1);
const classifyRate = (stats.classified / stats.total * 100).toFixed(1);
const accuracyWhenClassified = stats.classified > 0 
  ? (stats.correct / stats.classified * 100).toFixed(1)
  : 'N/A';
const underRouteRate = stats.classified > 0
  ? (stats.underRouted / stats.classified * 100).toFixed(2)
  : 'N/A';

// Cost savings calculation
const CLASSIFIER_INPUT_TOKENS = 560;
const CLASSIFIER_OUTPUT_TOKENS = 48;
const classifierCostPerCall = tokenCostUsd(DEFAULT_CLASSIFIER_MODEL, {
  input: CLASSIFIER_INPUT_TOKENS,
  output: CLASSIFIER_OUTPUT_TOKENS,
});
const totalHaikuCalls = stats.total;
const skippedHaikuCalls = stats.classified;
const totalClassifierCost = totalHaikuCalls * classifierCostPerCall;
const savedClassifierCost = skippedHaikuCalls * classifierCostPerCall;
const savingsPercent = (savedClassifierCost / totalClassifierCost * 100).toFixed(1);

// Latency savings (assume 6s timeout, avg ~1-2s for Haiku)
const avgHaikuLatencyMs = 1500;
const savedLatencyMs = skippedHaikuCalls * avgHaikuLatencyMs;
const totalLatencyMs = totalHaikuCalls * avgHaikuLatencyMs;
const latencySavingsPercent = (savedLatencyMs / totalLatencyMs * 100).toFixed(1);

console.log('1. HAIKU CALLS AVOIDED (locally classified) vs DEFERRED:');
console.log(`   Total prompts:        ${stats.total}`);
console.log(`   Skipped (defer):      ${stats.skipped} (${skipRate}%)`);
console.log(`   Classified locally:   ${stats.classified} (${classifyRate}%)`);
console.log('');

console.log('2. ACCURACY WHEN CLASSIFIED:');
console.log(`   Correct:              ${stats.correct} / ${stats.classified} (${accuracyWhenClassified}%)`);
console.log(`   Wrong:                ${stats.wrong} / ${stats.classified}`);
console.log(`   Under-routed:         ${stats.underRouted} (${underRouteRate}%) ⚠️ CRITICAL`);
console.log(`   Over-routed:          ${stats.overRouted} (safe but wasteful)`);
console.log('');

console.log('3. BREAKDOWN BY EXPECTED TIER:');
for (const tier of ['mechanical', 'routine', 'complex']) {
  const t = stats.byExpectedTier[tier];
  const tierSkipRate = (t.skipped / t.total * 100).toFixed(1);
  const tierClassifyRate = (t.classified / t.total * 100).toFixed(1);
  const tierAccuracy = t.classified > 0 ? (t.correct / t.classified * 100).toFixed(1) : 'N/A';
  console.log(`   ${tier.padEnd(12)} total=${t.total} skip=${t.skipped} (${tierSkipRate}%) classify=${t.classified} (${tierClassifyRate}%) accuracy=${tierAccuracy}%`);
}
console.log('');

console.log('4. LOCAL DECISIONS:');
for (const tier of ['mechanical', 'routine', 'complex']) {
  if (stats.byDecision[tier] > 0) {
    console.log(`   ${tier.padEnd(12)} ${stats.byDecision[tier]}`);
  }
}
console.log('');

console.log('5. SKIP REASONS:');
const sortedSkipReasons = Object.entries(stats.skipReasons).sort((a, b) => b[1] - a[1]);
for (const [reason, count] of sortedSkipReasons) {
  console.log(`   ${reason.padEnd(35)} ${count}`);
}
console.log('');

console.log('6. CLASSIFY REASONS:');
const sortedClassifyReasons = Object.entries(stats.classifyReasons).sort((a, b) => b[1] - a[1]);
for (const [reason, count] of sortedClassifyReasons) {
  console.log(`   ${reason.padEnd(35)} ${count}`);
}
console.log('');

console.log('7. COST SAVINGS (Classifier Only):');
console.log(`   Full Haiku cost:      $${totalClassifierCost.toFixed(6)}`);
console.log(`   Saved cost:           $${savedClassifierCost.toFixed(6)}`);
console.log(`   Savings:              ${savingsPercent}% of classifier cost`);
console.log('');

console.log('8. LATENCY SAVINGS (Estimated):');
console.log(`   Full latency:         ${(totalLatencyMs / 1000).toFixed(1)}s`);
console.log(`   Saved latency:        ${(savedLatencyMs / 1000).toFixed(1)}s`);
console.log(`   Savings:              ${latencySavingsPercent}% of classifier latency`);
console.log('');

if (mismatches.length > 0) {
  console.log('9. MISMATCHES (Local vs Ground Truth):');
  for (const m of mismatches) {
    const danger = m.expected === 'complex' && m.predicted === 'mechanical' ? '⚠️ CRITICAL' : '';
    console.log(`   [${m.id}] expected=${m.expected} predicted=${m.predicted} ${danger}`);
    console.log(`        reason: ${m.reason}`);
    console.log(`        prompt: "${m.prompt}..."`);
  }
  console.log('');
}

// Held-out check: evals/classifier-accuracy-dataset.jsonl was not written for this classifier.
const heldOutPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'classifier-accuracy-dataset.jsonl');
const heldOutRows = fs.readFileSync(heldOutPath, 'utf8')
  .split(/\r?\n/)
  .filter(line => line.trim().length > 0)
  .map(line => JSON.parse(line));
const heldOut = { mechanical: 0, mechanicalLocal: 0, nonMechanical: 0, nonMechanicalLocal: 0 };
for (const row of heldOutRows) {
  const { sanitized } = buildClassifierPayload(row.prompt);
  const local = tryLocalClassify(row.prompt, sanitized, { currentTier: null, totalContextTokens: 5000, turnCount: 0 });
  const isLocal = local.decision === 'mechanical';
  if (row.expected.tier === 'mechanical') {
    heldOut.mechanical++;
    if (isLocal) heldOut.mechanicalLocal++;
  } else {
    heldOut.nonMechanical++;
    if (isLocal) heldOut.nonMechanicalLocal++;
  }
}
console.log('10. HELD-OUT DATASET (classifier-accuracy-dataset.jsonl, context 5000 tokens):');
console.log(`   Mechanical rows classified locally:     ${heldOut.mechanicalLocal} / ${heldOut.mechanical}`);
console.log(`   Non-mechanical rows classified locally: ${heldOut.nonMechanicalLocal} / ${heldOut.nonMechanical}`);
console.log('');

console.log('='.repeat(70));
console.log('VERDICT:');
console.log(`  Classified locally:   ${classifyRate}% (${stats.classified}/${stats.total}); deferred to Haiku ${skipRate}%`);
console.log(`  Accuracy:             ${accuracyWhenClassified}% (target: >95%)`);
console.log(`  Under-route Rate:     ${underRouteRate}% (target: <1%)`);
console.log(`  Cost Savings:         ${savingsPercent}%`);
console.log(`  Latency Savings:      ${latencySavingsPercent}%`);

const accuracyNum = parseFloat(accuracyWhenClassified);
const underRouteNum = parseFloat(underRouteRate);

// Safety gates only: the local rate is a result, not a target.
const verdict =
  (stats.classified === 0 || (accuracyNum >= 95 && underRouteNum < 1.0)) &&
  heldOut.nonMechanicalLocal === 0
    ? '✓ PASS'
    : '✗ FAIL';

console.log('');
console.log(`Overall: ${verdict}`);
console.log('='.repeat(70));
