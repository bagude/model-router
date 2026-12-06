#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  buildClassifierPayload,
  parseClassifierJson,
} from '../plugins/model-router/hooks/policy.ts';
import { RUBRIC_PROMPT } from '../plugins/model-router/hooks/rubric.ts';

const TIERS = ['mechanical', 'routine', 'complex'];
const CERTAINTIES = ['high', 'medium', 'low'];
const SCOPES = ['local', 'multi_file', 'cross_service'];
const RISK_ACTIONS = ['none', 'prod_mutation', 'iam_auth_change', 'secrets_crypto', 'billing_money_path'];

// Cost-weighted error penalties (under-routing is worse than over-routing)
const TIER_COST_WEIGHT = {
  'complex->mechanical': 10, // Most dangerous: complex work on weak model
  'complex->routine': 5,     // Dangerous: complex work on medium model
  'routine->mechanical': 2,  // Bad: routine work on weak model
  'mechanical->routine': 1,  // Minor: over-routing mechanical
  'mechanical->complex': 1,  // Minor: over-routing mechanical
  'routine->complex': 1,     // Minor: over-routing routine
};

function parseArgs(argv) {
  const opts = {
    dataset: path.join(path.dirname(fileURLToPath(import.meta.url)), 'classifier-accuracy-dataset.jsonl'),
    cache: null,
    live: false,
    json: false,
    help: false,
    liveModel: process.env.ORG_ROUTER_EVAL_MODEL || 'claude-haiku-5-5',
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
    } else if (arg === '--cache' || arg === '-c') {
      const next = argv[++i];
      if (!next) throw new Error(`Missing value for ${arg}`);
      opts.cache = path.resolve(next);
    } else if (arg.startsWith('--cache=')) {
      opts.cache = path.resolve(arg.slice('--cache='.length));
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

function saveCache(filePath, results) {
  const lines = results.map((r) => JSON.stringify(r)).join('\n');
  fs.writeFileSync(filePath, lines + '\n', 'utf8');
}

function loadCache(filePath) {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const cache = {};
  raw.split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .forEach((line) => {
      try {
        const obj = JSON.parse(line);
        if (obj.id && obj.raw_response) {
          cache[obj.id] = obj.raw_response;
        }
      } catch (err) {
        // Skip invalid cache lines
      }
    });
  return cache;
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

function calculateCostWeightedError(expected, predicted) {
  if (expected === predicted) return 0;
  const key = `${expected}->${predicted}`;
  return TIER_COST_WEIGHT[key] ?? 1;
}

function formatConfusionMatrix(matrix, label) {
  const values = label === 'tier' ? TIERS : label === 'certainty' ? CERTAINTIES : label === 'scope' ? SCOPES : RISK_ACTIONS;
  const colWidth = Math.max(...values.map((v) => v.length)) + 2;
  const header = `Expected \\ Predicted`.padEnd(22) + ' | ' + values.map((v) => v.padStart(colWidth)).join(' | ');
  const divider = '-'.repeat(22) + '-+-' + values.map(() => '-'.repeat(colWidth)).join('-+-');
  const rows = values.map((exp) => {
    const counts = values.map((pred) => String(matrix[exp][pred] || 0).padStart(colWidth));
    return exp.padEnd(22) + ' | ' + counts.join(' | ');
  });
  return [header, divider, ...rows].join('\n');
}

export async function runClassifierAccuracyEval(opts) {
  const rows = loadDataset(opts.dataset);
  const cache = opts.cache ? loadCache(opts.cache) : {};
  
  // Initialize matrices
  const tierMatrix = {};
  const certaintyMatrix = {};
  const scopeMatrix = {};
  const riskMatrix = {};
  
  TIERS.forEach((exp) => {
    tierMatrix[exp] = {};
    TIERS.forEach((pred) => {
      tierMatrix[exp][pred] = 0;
    });
  });
  
  CERTAINTIES.forEach((exp) => {
    certaintyMatrix[exp] = {};
    CERTAINTIES.forEach((pred) => {
      certaintyMatrix[exp][pred] = 0;
    });
  });
  
  SCOPES.forEach((exp) => {
    scopeMatrix[exp] = {};
    SCOPES.forEach((pred) => {
      scopeMatrix[exp][pred] = 0;
    });
  });
  
  RISK_ACTIONS.forEach((exp) => {
    riskMatrix[exp] = {};
    RISK_ACTIONS.forEach((pred) => {
      riskMatrix[exp][pred] = 0;
    });
  });

  const results = [];
  const mismatches = {
    tier: [],
    certainty: [],
    scope: [],
    risk_action: [],
  };
  
  let tierCorrect = 0;
  let certaintyCorrect = 0;
  let scopeCorrect = 0;
  let riskCorrect = 0;
  let totalCostWeightedError = 0;
  
  // Certainty calibration buckets
  const certaintyBuckets = {
    high: { correct: 0, total: 0 },
    medium: { correct: 0, total: 0 },
    low: { correct: 0, total: 0 },
  };

  for (const row of rows) {
    const { sanitized, payload } = buildClassifierPayload(row.prompt);
    
    let rawClassifierText;
    if (opts.live) {
      rawClassifierText = await classifyLive(payload, opts.liveModel);
      cache[row.id] = rawClassifierText;
    } else {
      rawClassifierText = cache[row.id];
      if (!rawClassifierText) {
        throw new Error(`No cached response for ${row.id}. Run with --live first or provide --cache file.`);
      }
    }

    const parsed = parseClassifierJson(rawClassifierText);
    
    // Handle parse failures
    const predictedTier = parsed?.tier ?? 'routine';
    const predictedCertainty = parsed?.certainty ?? 'medium';
    const predictedScope = parsed?.scope ?? 'local';
    const predictedRisk = parsed?.risk_action ?? 'none';

    // Update matrices
    tierMatrix[row.expected.tier][predictedTier] += 1;
    certaintyMatrix[row.expected.certainty][predictedCertainty] += 1;
    scopeMatrix[row.expected.scope][predictedScope] += 1;
    riskMatrix[row.expected.risk_action][predictedRisk] += 1;

    // Track accuracy
    const tierMatch = predictedTier === row.expected.tier;
    const certaintyMatch = predictedCertainty === row.expected.certainty;
    const scopeMatch = predictedScope === row.expected.scope;
    const riskMatch = predictedRisk === row.expected.risk_action;
    
    if (tierMatch) tierCorrect++;
    if (certaintyMatch) certaintyCorrect++;
    if (scopeMatch) scopeCorrect++;
    if (riskMatch) riskCorrect++;
    
    // Track cost-weighted error
    totalCostWeightedError += calculateCostWeightedError(row.expected.tier, predictedTier);
    
    // Track certainty calibration (is high certainty more accurate?)
    if (predictedCertainty) {
      certaintyBuckets[predictedCertainty].total++;
      if (tierMatch) {
        certaintyBuckets[predictedCertainty].correct++;
      }
    }

    // Record mismatches
    if (!tierMatch) {
      mismatches.tier.push({ id: row.id, expected: row.expected.tier, predicted: predictedTier });
    }
    if (!certaintyMatch) {
      mismatches.certainty.push({ id: row.id, expected: row.expected.certainty, predicted: predictedCertainty });
    }
    if (!scopeMatch) {
      mismatches.scope.push({ id: row.id, expected: row.expected.scope, predicted: predictedScope });
    }
    if (!riskMatch) {
      mismatches.risk_action.push({ id: row.id, expected: row.expected.risk_action, predicted: predictedRisk });
    }

    results.push({
      id: row.id,
      prompt: row.prompt,
      expected: row.expected,
      predicted: {
        tier: predictedTier,
        certainty: predictedCertainty,
        scope: predictedScope,
        risk_action: predictedRisk,
      },
      raw_response: rawClassifierText,
      matches: {
        tier: tierMatch,
        certainty: certaintyMatch,
        scope: scopeMatch,
        risk_action: riskMatch,
        all: tierMatch && certaintyMatch && scopeMatch && riskMatch,
      },
    });
  }

  const total = rows.length;
  const avgCostWeightedError = total > 0 ? totalCostWeightedError / total : 0;

  // Calculate certainty calibration
  const certaintyCalibration = {};
  for (const [level, stats] of Object.entries(certaintyBuckets)) {
    certaintyCalibration[level] = {
      accuracy: stats.total > 0 ? stats.correct / stats.total : 0,
      count: stats.total,
    };
  }

  // Save cache if in live mode
  if (opts.live && opts.cache) {
    saveCache(opts.cache, results);
  }

  return {
    mode: opts.live ? `live (${opts.liveModel})` : 'offline (cached)',
    datasetPath: opts.dataset,
    cachePath: opts.cache,
    total,
    accuracy: {
      tier: { correct: tierCorrect, total, rate: tierCorrect / total },
      certainty: { correct: certaintyCorrect, total, rate: certaintyCorrect / total },
      scope: { correct: scopeCorrect, total, rate: scopeCorrect / total },
      risk_action: { correct: riskCorrect, total, rate: riskCorrect / total },
      all_fields: {
        correct: results.filter((r) => r.matches.all).length,
        total,
        rate: results.filter((r) => r.matches.all).length / total,
      },
    },
    confusionMatrices: {
      tier: tierMatrix,
      certainty: certaintyMatrix,
      scope: scopeMatrix,
      risk_action: riskMatrix,
    },
    costWeightedError: {
      total: totalCostWeightedError,
      average: avgCostWeightedError,
      explanation: 'Lower is better. Under-routing (complex->mechanical=10, complex->routine=5) is penalized more heavily than over-routing (mechanical->routine=1).',
    },
    certaintyCalibration,
    mismatches,
    results,
  };
}

function printReport(report) {
  const pct = (v) => `${(v * 100).toFixed(2)}%`;

  console.log('========================================================================');
  console.log('  Classifier Accuracy Evaluation Report');
  console.log('========================================================================');
  console.log(`Mode:                ${report.mode}`);
  console.log(`Dataset:             ${report.datasetPath} (${report.total} prompts)`);
  if (report.cachePath) {
    console.log(`Cache:               ${report.cachePath}`);
  }
  console.log('');
  console.log('--- Per-Field Accuracy ---');
  console.log(`  Tier:        ${report.accuracy.tier.correct}/${report.accuracy.tier.total} (${pct(report.accuracy.tier.rate)})`);
  console.log(`  Certainty:   ${report.accuracy.certainty.correct}/${report.accuracy.certainty.total} (${pct(report.accuracy.certainty.rate)})`);
  console.log(`  Scope:       ${report.accuracy.scope.correct}/${report.accuracy.scope.total} (${pct(report.accuracy.scope.rate)})`);
  console.log(`  Risk Action: ${report.accuracy.risk_action.correct}/${report.accuracy.risk_action.total} (${pct(report.accuracy.risk_action.rate)})`);
  console.log(`  All Fields:  ${report.accuracy.all_fields.correct}/${report.accuracy.all_fields.total} (${pct(report.accuracy.all_fields.rate)})`);
  console.log('');
  console.log('--- Tier Confusion Matrix ---');
  console.log(formatConfusionMatrix(report.confusionMatrices.tier, 'tier'));
  console.log('');
  console.log('--- Cost-Weighted Error Analysis ---');
  console.log(`  Total Error:    ${report.costWeightedError.total.toFixed(1)} points`);
  console.log(`  Average Error:  ${report.costWeightedError.average.toFixed(3)} points per prompt`);
  console.log(`  ${report.costWeightedError.explanation}`);
  console.log('');
  console.log('--- Certainty Calibration ---');
  console.log('  (Does "high" certainty predict higher accuracy?)');
  for (const level of CERTAINTIES) {
    const cal = report.certaintyCalibration[level];
    console.log(`    ${level.padEnd(6)}: ${pct(cal.accuracy)} accuracy on ${cal.count} predictions`);
  }

  if (report.mismatches.tier.length > 0) {
    console.log('');
    console.log(`--- Tier Mismatches (${report.mismatches.tier.length}) ---`);
    report.mismatches.tier.slice(0, 10).forEach((m) => {
      console.log(`  [${m.id}] expected=${m.expected} predicted=${m.predicted}`);
    });
    if (report.mismatches.tier.length > 10) {
      console.log(`  ... and ${report.mismatches.tier.length - 10} more`);
    }
  }

  console.log('');
  console.log('--- Additional Confusion Matrices ---');
  console.log('');
  console.log('Certainty:');
  console.log(formatConfusionMatrix(report.confusionMatrices.certainty, 'certainty'));
  console.log('');
  console.log('Scope:');
  console.log(formatConfusionMatrix(report.confusionMatrices.scope, 'scope'));
  console.log('');
  console.log('Risk Action:');
  console.log(formatConfusionMatrix(report.confusionMatrices.risk_action, 'risk_action'));
  console.log('========================================================================');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node evals/classifier-accuracy-eval.mjs [OPTIONS]\n\n' +
      'Evaluates raw classifier accuracy on individual fields (tier, certainty, scope, risk_action).\n\n' +
      'Options:\n' +
      '  --dataset <path.jsonl>  Path to labeled dataset (default: classifier-accuracy-dataset.jsonl)\n' +
      '  --cache <path.jsonl>    Path to cache file for storing/loading classifier responses\n' +
      '  --live                  Call real classifier API (requires ANTHROPIC_API_KEY)\n' +
      '  --json                  Output JSON instead of formatted report\n' +
      '  --help, -h              Show this help message\n\n' +
      'Examples:\n' +
      '  # Run with live classifier and save cache\n' +
      '  ANTHROPIC_API_KEY=... node evals/classifier-accuracy-eval.mjs --live --cache evals/classifier-accuracy-cache.jsonl\n\n' +
      '  # Run offline using cached results\n' +
      '  node evals/classifier-accuracy-eval.mjs --cache evals/classifier-accuracy-cache.jsonl\n'
    );
    return;
  }

  const report = await runClassifierAccuracyEval(opts);
  if (opts.json) {
    // Omit full results array in JSON output for readability
    const { results, ...summary } = report;
    summary.resultCount = results.length;
    console.log(JSON.stringify(summary, null, 2));
  } else {
    printReport(report);
  }
}

if (process.argv[1] && import.meta.url.startsWith('file:')) {
  const modulePath = fileURLToPath(import.meta.url);
  const scriptPath = path.resolve(process.argv[1]);
  if (modulePath === scriptPath) {
    main().catch((err) => {
      console.error(`classifier-accuracy-eval error: ${err.message}`);
      process.exit(1);
    });
  }
}
