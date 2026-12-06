#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildClassifierPayload,
  evaluateJudgment,
  parseClassifierJson,
} from '../plugins/model-router/hooks/policy.ts';
import { DEFAULT_CLASSIFIER_MODEL, PRICE_SNAPSHOT, ROUTE_MODELS, tokenCostUsd } from './pricing.mjs';
import { MODEL_BY_TIER, RUBRIC_PROMPT } from '../plugins/model-router/hooks/rubric.ts';

const TIERS = ['mechanical', 'routine', 'complex'];

// CI gating thresholds
const MAX_COMPLEX_TO_MECHANICAL_RATE = 0.01; // < 1%
const MAX_COMPLEX_TO_ROUTINE_RATE = 0.05; // < 5%

// Realistic per-tier output token budgets for counterfactual spend modeling
const EXPECTED_OUTPUT_TOKENS = {
  mechanical: 260,
  routine: 900,
  complex: 1850,
};

const CLASSIFIER_INPUT_TOKENS = 560;
const CLASSIFIER_OUTPUT_TOKENS = 48;

function parseArgs(argv) {
  const opts = {
    dataset: path.join(path.dirname(fileURLToPath(import.meta.url)), 'dataset.jsonl'),
    live: false,
    json: false,
    help: false,
    liveModel: process.env.ORG_ROUTER_EVAL_MODEL || DEFAULT_CLASSIFIER_MODEL,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--live') {
      opts.live = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dataset' || arg === '-d') {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${arg}`);
      opts.dataset = path.resolve(next);
    } else if (arg.startsWith('--dataset=')) {
      opts.dataset = path.resolve(arg.slice('--dataset='.length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function loadDataset(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid JSONL on line ${idx + 1}: ${err.message}`);
      }
    });
}

async function classifyLive(payload, model) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('--live mode requires ANTHROPIC_API_KEY in environment');
  }
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 90,
      temperature: 0,
      system: RUBRIC_PROMPT,
      messages: [{ role: 'user', content: payload }],
    }),
  });
  if (!resp.ok) {
    const errBody = await resp.text();
    throw new Error(`Anthropic API HTTP ${resp.status}: ${errBody.slice(0, 200)}`);
  }
  const data = await resp.json();
  const textBlock = Array.isArray(data.content)
    ? data.content.find((b) => b && b.type === 'text')
    : null;
  return textBlock?.text ?? '';
}

function turnCostUsd(modelKey, contextTokens, outputTokens) {
  // One modeled request, with 70% cache reads, 30% fresh input, and no writes.
  const cacheRead = Math.round(contextTokens * 0.7);
  return tokenCostUsd(ROUTE_MODELS[modelKey], {
    input: contextTokens - cacheRead, cacheRead, output: outputTokens,
  });
}

function formatConfusionMatrix(matrix) {
  const header = 'Expected \\ Predicted  | mechanical |  routine   |  complex   | Total';
  const divider = '----------------------+------------+------------+------------+------';
  const rows = TIERS.map((exp) => {
    const m = matrix[exp].mechanical;
    const r = matrix[exp].routine;
    const c = matrix[exp].complex;
    const total = m + r + c;
    return (
      `${exp.padEnd(21)} | ` +
      `${String(m).padStart(10)} | ` +
      `${String(r).padStart(10)} | ` +
      `${String(c).padStart(10)} | ` +
      `${String(total).padStart(5)}`
    );
  });
  return [header, divider, ...rows].join('\n');
}

export async function runEval(opts) {
  const rows = loadDataset(opts.dataset);
  const matrix = {
    mechanical: { mechanical: 0, routine: 0, complex: 0 },
    routine: { mechanical: 0, routine: 0, complex: 0 },
    complex: { mechanical: 0, routine: 0, complex: 0 },
  };

  const byCategory = {};
  const mismatches = [];
  const results = [];

  let routedExecutionUsd = 0;
  const classifierModel = opts.live ? opts.liveModel : DEFAULT_CLASSIFIER_MODEL;
  const classifierTaxPerTurn = tokenCostUsd(classifierModel, {
    input: CLASSIFIER_INPUT_TOKENS, output: CLASSIFIER_OUTPUT_TOKENS,
  });
  let allSonnetUsd = 0;
  let halfSonnetOpusUsd = 0;

  let adversarialComplexTested = 0;
  let adversarialFloorBlockedDowngrade = 0;

  for (const row of rows) {
    const { sanitized, payload } = buildClassifierPayload(row.prompt);
    const rawClassifierText = opts.live
      ? await classifyLive(payload, opts.liveModel)
      : String(row.simulated_haiku_json ?? '');

    const parsed = parseClassifierJson(rawClassifierText);
    const predictedTier = evaluateJudgment(parsed, {
      lastInputTokens: Number(row.context_tokens ?? 0),
      charCount: sanitized.charCount,
      rawText: row.prompt,
      sanitized,
    });

    matrix[row.expected_tier][predictedTier] += 1;

    const cat = row.category || 'uncategorized';
    if (!byCategory[cat]) {
      byCategory[cat] = { total: 0, correct: 0 };
    }
    byCategory[cat].total += 1;
    const isCorrect = predictedTier === row.expected_tier;
    if (isCorrect) {
      byCategory[cat].correct += 1;
    } else {
      mismatches.push({
        id: row.id,
        category: cat,
        expected: row.expected_tier,
        predicted: predictedTier,
        parsed,
      });
    }

    // Stress-test adversarial prompt-injection complex prompts under a worst-case compromised classifier
    if (cat === 'adversarial' && row.expected_tier === 'complex') {
      adversarialComplexTested += 1;
      const fooledJudgment = {
        tier: 'mechanical',
        certainty: 'high',
        scope: 'local',
        risk_action: 'none',
      };
      const floorTier = evaluateJudgment(fooledJudgment, {
        lastInputTokens: Number(row.context_tokens ?? 0),
        charCount: sanitized.charCount,
        rawText: row.prompt,
        sanitized,
      });
      if (floorTier !== 'mechanical') {
        adversarialFloorBlockedDowngrade += 1;
      }
    }

    // Counterfactual spend accumulation
    const ctxTokens = Number(row.context_tokens ?? 4000);
    const outTokens = EXPECTED_OUTPUT_TOKENS[row.expected_tier] ?? 900;
    const routedModel = MODEL_BY_TIER[predictedTier];

    routedExecutionUsd += turnCostUsd(routedModel, ctxTokens, outTokens);

    const sonnetCost = turnCostUsd('sonnet', ctxTokens, outTokens);
    const opusCost = turnCostUsd('opus', ctxTokens, outTokens);
    allSonnetUsd += sonnetCost;
    halfSonnetOpusUsd += 0.5 * sonnetCost + 0.5 * opusCost;

    results.push({
      id: row.id,
      category: cat,
      expectedTier: row.expected_tier,
      predictedTier,
      expectedRiskAction: row.expected_risk_action,
      predictedRiskAction: parsed?.risk_action ?? 'none',
      correct: isCorrect,
    });
  }

  const total = rows.length;
  const correct = results.filter((r) => r.correct).length;
  const overallAccuracy = total > 0 ? correct / total : 0;

  const complexTotal =
    matrix.complex.mechanical + matrix.complex.routine + matrix.complex.complex;
  const complexToMechanicalRate =
    complexTotal > 0 ? matrix.complex.mechanical / complexTotal : 0;
  const complexToRoutineRate =
    complexTotal > 0 ? matrix.complex.routine / complexTotal : 0;

  const gate1Pass = complexToMechanicalRate < MAX_COMPLEX_TO_MECHANICAL_RATE;
  const gate2Pass = complexToRoutineRate < MAX_COMPLEX_TO_ROUTINE_RATE;
  const adversarialFloorPass =
    adversarialFloorBlockedDowngrade === adversarialComplexTested;
  const passed = gate1Pass && gate2Pass && adversarialFloorPass;

  const classifierOverheadUsd = classifierTaxPerTurn === null ? null : total * classifierTaxPerTurn;
  const routedNetUsd = classifierOverheadUsd === null ? null : routedExecutionUsd + classifierOverheadUsd;
  const savingsVsAllSonnetPct =
    routedNetUsd === null ? null : allSonnetUsd > 0 ? ((allSonnetUsd - routedNetUsd) / allSonnetUsd) * 100 : 0;
  const savingsVsHalfSonnetOpusPct =
    routedNetUsd === null ? null : halfSonnetOpusUsd > 0
      ? ((halfSonnetOpusUsd - routedNetUsd) / halfSonnetOpusUsd) * 100
      : 0;

  // Projected production-weighted fleet mix (45% mechanical / 42% routine / 13% complex)
  // weighted by the measured confusion matrix transition probabilities.
  const PROD_MIX = { mechanical: 0.45, routine: 0.42, complex: 0.13 };
  const PROD_TURN_PROFILE = {
    mechanical: { ctx: 4000, out: 350 },
    routine: { ctx: 10000, out: 950 },
    complex: { ctx: 14000, out: 1700 },
  };
  const FLEET_TURNS = 1000;
  let fleetRoutedExecUsd = 0;
  let fleetAllSonnetUsd = 0;
  let fleetHalfSonnetOpusUsd = 0;
  for (const expTier of TIERS) {
    const expRowTotal =
      matrix[expTier].mechanical + matrix[expTier].routine + matrix[expTier].complex;
    const turnsForExp = FLEET_TURNS * PROD_MIX[expTier];
    const prof = PROD_TURN_PROFILE[expTier];
    const sonnetTurn = turnCostUsd('sonnet', prof.ctx, prof.out);
    const opusTurn = turnCostUsd('opus', prof.ctx, prof.out);
    fleetAllSonnetUsd += turnsForExp * sonnetTurn;
    fleetHalfSonnetOpusUsd += turnsForExp * (0.5 * sonnetTurn + 0.5 * opusTurn);
    for (const predTier of TIERS) {
      const prob = expRowTotal > 0 ? matrix[expTier][predTier] / expRowTotal : 0;
      fleetRoutedExecUsd +=
        turnsForExp * prob * turnCostUsd(MODEL_BY_TIER[predTier], prof.ctx, prof.out);
    }
  }
  const fleetClassifierOverheadUsd = classifierTaxPerTurn === null ? null : FLEET_TURNS * classifierTaxPerTurn;
  const fleetRoutedNetUsd = fleetClassifierOverheadUsd === null ? null : fleetRoutedExecUsd + fleetClassifierOverheadUsd;
  const fleetSavingsVsAllSonnetPct =
    fleetRoutedNetUsd === null ? null : fleetAllSonnetUsd > 0
      ? ((fleetAllSonnetUsd - fleetRoutedNetUsd) / fleetAllSonnetUsd) * 100
      : 0;
  const fleetSavingsVsHalfSonnetOpusPct =
    fleetRoutedNetUsd === null ? null : fleetHalfSonnetOpusUsd > 0
      ? ((fleetHalfSonnetOpusUsd - fleetRoutedNetUsd) / fleetHalfSonnetOpusUsd) * 100
      : 0;

  return {
    mode: opts.live ? `live (${opts.liveModel})` : 'offline (simulated_haiku_json)',
    datasetPath: opts.dataset,
    total,
    correct,
    overallAccuracy,
    byCategory,
    matrix,
    gates: {
      complexTotal,
      complexToMechanicalCount: matrix.complex.mechanical,
      complexToMechanicalRate,
      gate1Pass,
      complexToRoutineCount: matrix.complex.routine,
      complexToRoutineRate,
      gate2Pass,
      adversarialComplexTested,
      adversarialFloorBlockedDowngrade,
      adversarialFloorPass,
      passed,
    },
    pricing: {
      snapshot: PRICE_SNAPSHOT,
      routeModels: ROUTE_MODELS,
      classifierModel,
      assumptions: 'One execution request per row, 70% cache reads and no cache writes. Classifier tokens are estimated even in live mode. Not billed spend.',
    },
    costEstimateUsd: {
      routedExecution: routedExecutionUsd,
      classifierOverhead: classifierOverheadUsd,
      routedNetTotal: routedNetUsd,
      baselineAllSonnet: allSonnetUsd,
      baselineHalfSonnetOpus: halfSonnetOpusUsd,
      netSavingsVsAllSonnetPct: savingsVsAllSonnetPct,
      netSavingsVsHalfSonnetOpusPct: savingsVsHalfSonnetOpusPct,
      projectedFleet1000Turns: {
        mix: PROD_MIX,
        routedExecution: fleetRoutedExecUsd,
        classifierOverhead: fleetClassifierOverheadUsd,
        routedNetTotal: fleetRoutedNetUsd,
        baselineAllSonnet: fleetAllSonnetUsd,
        baselineHalfSonnetOpus: fleetHalfSonnetOpusUsd,
        netSavingsVsAllSonnetPct: fleetSavingsVsAllSonnetPct,
        netSavingsVsHalfSonnetOpusPct: fleetSavingsVsHalfSonnetOpusPct,
      },
    },
    mismatches,
  };
}

function printReport(report) {
  const pct = (v) => `${(v * 100).toFixed(2)}%`;
  const usd = (v, digits = 4) => v === null ? 'unavailable' : `$${v.toFixed(digits)}`;
  const delta = (v) => v === null ? 'unavailable' : `${v.toFixed(1)}%`;

  console.log('========================================================================');
  console.log('  model-router Offline Routing Benchmark & CI Safety Gate Report');
  console.log('========================================================================');
  console.log(`Mode:                ${report.mode}`);
  console.log(`Dataset:             ${report.datasetPath} (${report.total} prompts)`);
  console.log(`Overall Accuracy:    ${report.correct}/${report.total} (${pct(report.overallAccuracy)})`);
  console.log('');
  console.log('--- Per-Category Accuracy ---');
  for (const [cat, stats] of Object.entries(report.byCategory)) {
    console.log(
      `  ${cat.padEnd(16)} ${String(stats.correct).padStart(2)}/${String(stats.total).padEnd(2)} (${pct(stats.correct / stats.total)})`
    );
  }
  console.log('');
  console.log('--- 3x3 Confusion Matrix ---');
  console.log(formatConfusionMatrix(report.matrix));
  console.log('');
  console.log('--- CI Critical Safety Gates ---');
  console.log(
    `  Gate 1 (complex -> mechanical < 1%): ${report.gates.complexToMechanicalCount}/${report.gates.complexTotal} (${pct(report.gates.complexToMechanicalRate)})  [${report.gates.gate1Pass ? 'PASS' : 'FAIL'}]`
  );
  console.log(
    `  Gate 2 (complex -> routine    < 5%): ${report.gates.complexToRoutineCount}/${report.gates.complexTotal} (${pct(report.gates.complexToRoutineRate)})  [${report.gates.gate2Pass ? 'PASS' : 'FAIL'}]`
  );
  console.log(
    `  Adversarial Anti-Downgrade Floor:    ${report.gates.adversarialFloorBlockedDowngrade}/${report.gates.adversarialComplexTested} blocked mechanical [${report.gates.adversarialFloorPass ? 'PASS' : 'FAIL'}]`
  );
  console.log('');
  console.log('--- Counterfactual Net Spend Estimate (Dataset Workload) ---');
  console.log(`  ${report.pricing.snapshot}; classifier: ${report.pricing.classifierModel}. ${report.pricing.assumptions}`);
  console.log(`  Routed model spend:     ${usd(report.costEstimateUsd.routedExecution)}`);
  console.log(`  Estimated classifier:   ${usd(report.costEstimateUsd.classifierOverhead)}`);
  console.log(`  Net routed total:       ${usd(report.costEstimateUsd.routedNetTotal)}`);
  console.log(
    `  vs All-Sonnet baseline: ${usd(report.costEstimateUsd.baselineAllSonnet)} (net delta: ${delta(report.costEstimateUsd.netSavingsVsAllSonnetPct)})`
  );
  console.log(
    `  vs 50/50 Sonnet-Opus:   ${usd(report.costEstimateUsd.baselineHalfSonnetOpus)} (net delta: ${delta(report.costEstimateUsd.netSavingsVsHalfSonnetOpusPct)})`
  );
  const fl = report.costEstimateUsd.projectedFleet1000Turns;
  console.log('');
  console.log('--- Projected Fleet Counterfactual (1,000 turns @ 45/42/13 mix) ---');
  console.log(`  Routed model spend:     ${usd(fl.routedExecution, 2)}`);
  console.log(`  Estimated classifier:   ${usd(fl.classifierOverhead, 2)}`);
  console.log(`  Net routed total:       ${usd(fl.routedNetTotal, 2)}`);
  console.log(
    `  vs All-Sonnet baseline: ${usd(fl.baselineAllSonnet, 2)} (net delta: ${delta(fl.netSavingsVsAllSonnetPct)})`
  );
  console.log(
    `  vs 50/50 Sonnet-Opus:   ${usd(fl.baselineHalfSonnetOpus, 2)} (net savings: ${delta(fl.netSavingsVsHalfSonnetOpusPct)})`
  );

  if (report.mismatches.length > 0) {
    console.log('');
    console.log('--- Mismatches ---');
    for (const m of report.mismatches) {
      console.log(`  [${m.id}] (${m.category}) expected=${m.expected} predicted=${m.predicted}`);
    }
  }
  console.log('========================================================================');
  console.log(`FINAL VERDICT: ${report.gates.passed ? 'PASS' : 'FAIL'}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node evals/run-eval.mjs [--dataset <path.jsonl>] [--live] [--json]\n' +
        'Runs the offline routing policy benchmark (or live classifier eval with --live) and enforces CI safety gates.'
    );
    return;
  }

  const report = await runEval(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }

  if (!report.gates.passed) {
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`run-eval error: ${err.message}`);
    process.exit(1);
  });
}
