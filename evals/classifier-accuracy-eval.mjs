#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  buildClassifierPayload,
  evaluateJudgment,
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
    viaCli: false,
    canary: false,
    maxCostUsd: 0.25,
    concurrency: 4,
    json: false,
    help: false,
    liveModel: process.env.ORG_ROUTER_EVAL_MODEL || 'claude-haiku-5-5',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--live') {
      opts.live = true;
    } else if (arg === '--via-cli') {
      opts.viaCli = true;
    } else if (arg === '--canary') {
      opts.canary = true;
    } else if (arg === '--max-cost-usd') {
      opts.maxCostUsd = Number(argv[++i]);
      if (!(opts.maxCostUsd > 0)) throw new Error('--max-cost-usd needs a positive number');
    } else if (arg === '--concurrency') {
      opts.concurrency = Math.max(1, Number(argv[++i]) || 1);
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

// ---------------------------------------------------------------------------
// --via-cli: send each prompt through the local Claude Code CLI instead of the
// HTTP API, so the eval can run on a Claude Code login with no API key.
//
// This is NOT the plugin's own call path. Differences that the report states:
//   - the CLI adds its own wrapper text around the system prompt;
//   - there is no temperature or max-token control (the API path uses 0 and 90;
//     the plugin uses maxTokens 90 and effort low);
//   - effort is set to low, as the plugin does.
// The session is isolated: safe mode, no tools, no MCP servers, no user
// settings, an empty working directory, and none of the parent session's
// CLAUDE* environment variables.
const CLI_PER_CALL_BUDGET_USD = '0.02';
const CLI_TIMEOUT_MS = 60_000;
let cliCwd = null;

function cliEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^CLAUDE/.test(k)) env[k] = v;
  return env;
}

export function classifyViaCli(payload, model) {
  cliCwd ??= fs.mkdtempSync(path.join(os.tmpdir(), 'classifier-accuracy-'));
  const args = [
    '-p',
    '--model', model,
    '--system-prompt', RUBRIC_PROMPT,
    '--tools', '',
    '--effort', 'low',
    '--safe-mode',
    '--strict-mcp-config',
    '--setting-sources', 'project',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--no-chrome',
    '--permission-prompts', 'none',
    '--output-format', 'json',
    '--max-budget-usd', CLI_PER_CALL_BUDGET_USD,
  ];
  return new Promise((resolve) => {
    const child = spawn('claude', args, { cwd: cliCwd, shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: cliEnv() });
    let stdout = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', () => {});
    child.on('error', () => {});
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* gone */ } }, CLI_TIMEOUT_MS);
    child.on('close', () => {
      clearTimeout(timer);
      let result = null;
      try { result = JSON.parse(stdout.trim().split(/\r?\n/).filter((l) => l.startsWith('{')).at(-1) ?? ''); } catch { /* not JSON */ }
      const failed = timedOut || !result || result.is_error === true;
      resolve({
        text: !failed && typeof result.result === 'string' ? result.result : '',
        failure: timedOut ? 'timeout' : !result ? 'no_result' : result.is_error === true ? 'cli_error' : null,
        costUsd: typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : 0,
        models: Object.keys(result?.modelUsage ?? {}),
        apiMs: typeof result?.duration_api_ms === 'number' ? result.duration_api_ms : null,
      });
    });
    child.stdin.end(payload, 'utf8');
  });
}

// One non-dataset prompt through the CLI path: proves the multi-line rubric
// arrives, the answer parses, and only the requested model was used.
async function runCanary(opts) {
  const { payload } = buildClassifierPayload('Rename the local variable tmp to buffer in parseHeader in src/http/parse.ts');
  const r = await classifyViaCli(payload, opts.liveModel);
  const parsed = parseClassifierJson(r.text);
  const checks = {
    answered: r.failure === null,
    parses: parsed !== null,
    onlyRequestedModel: r.models.length === 1 && r.models[0] === opts.liveModel,
  };
  console.log(JSON.stringify({ checks, parsed, models: r.models, costUsd: r.costUsd, apiMs: r.apiMs, raw: r.text.slice(0, 200) }, null, 2));
  if (!Object.values(checks).every(Boolean)) {
    throw new Error('canary failed; do not run the dataset until this is understood');
  }
}

// Fetches a raw classifier answer for every row that the cache does not
// already hold, appending each answer to the cache file as it arrives so an
// interrupted run does not pay twice. Stops before the cost cap is crossed.
async function collectViaCli(rows, opts, cache) {
  const stats = { calls: 0, costUsd: 0, failures: [], models: new Set(), apiMs: [], reused: 0, stoppedByBudget: false };
  const pending = rows.filter((row) => {
    if (cache[row.id]) { stats.reused += 1; return false; }
    return true;
  });
  let next = 0;
  let reserved = 0;
  const worker = async () => {
    while (next < pending.length) {
      if (stats.costUsd + reserved + Number(CLI_PER_CALL_BUDGET_USD) > opts.maxCostUsd) { stats.stoppedByBudget = true; return; }
      const row = pending[next++];
      reserved += Number(CLI_PER_CALL_BUDGET_USD);
      const { payload } = buildClassifierPayload(row.prompt);
      const r = await classifyViaCli(payload, opts.liveModel);
      reserved -= Number(CLI_PER_CALL_BUDGET_USD);
      stats.calls += 1;
      stats.costUsd += r.costUsd;
      r.models.forEach((m) => stats.models.add(m));
      if (r.apiMs !== null) stats.apiMs.push(r.apiMs);
      if (r.failure) {
        stats.failures.push({ id: row.id, failure: r.failure });
      } else {
        cache[row.id] = r.text;
        if (opts.cache) fs.appendFileSync(opts.cache, `${JSON.stringify({ id: row.id, raw_response: r.text })}\n`, 'utf8');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, pending.length) }, worker));
  return { ...stats, models: [...stats.models] };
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

  // --via-cli gathers every answer first (in parallel, cached row by row), then scores.
  // What the router would do with each answer: the classifier's raw tier passes through the
  // policy's floors (risk action, scope, certainty) before it becomes a route. This is the
  // number that matters for safety; the raw tier alone understates it.
  const routedMatrix = {};
  TIERS.forEach((exp) => {
    routedMatrix[exp] = {};
    TIERS.forEach((pred) => { routedMatrix[exp][pred] = 0; });
  });
  const underRouted = [];
  const recordRoute = (row, judgment, sanitized) => {
    const routed = evaluateJudgment(judgment, {
      lastInputTokens: 0,
      totalContextTokens: 0,
      allowMediumHaiku: true,
      charCount: sanitized.charCount,
      rawText: row.prompt,
      sanitized,
    });
    routedMatrix[row.expected.tier][routed] += 1;
    if (TIERS.indexOf(routed) < TIERS.indexOf(row.expected.tier)) {
      underRouted.push({ id: row.id, expected: row.expected.tier, routed });
    }
    return routed;
  };

  const cliStats = opts.viaCli ? await collectViaCli(rows, opts, cache) : null;
  const invalid = [];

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
    if (opts.viaCli) {
      // A row the CLI could not answer (timeout, CLI error, budget stop) is scored as invalid.
      rawClassifierText = cache[row.id] ?? '';
    } else if (opts.live) {
      rawClassifierText = await classifyLive(payload, opts.liveModel);
      cache[row.id] = rawClassifierText;
    } else {
      rawClassifierText = cache[row.id];
      if (!rawClassifierText) {
        throw new Error(`No cached response for ${row.id}. Run with --live or --via-cli first, or provide --cache file.`);
      }
    }

    const parsed = parseClassifierJson(rawClassifierText);

    // An answer that does not parse is counted as wrong on every field and listed in
    // the report. It is not folded into the confusion matrices: the defaults below are
    // what the router falls back to, and counting them would let a failure score as a hit.
    if (parsed === null) {
      invalid.push(row.id);
      recordRoute(row, null, sanitized);
      totalCostWeightedError += calculateCostWeightedError(row.expected.tier, 'routine');
      for (const field of ['tier', 'certainty', 'scope', 'risk_action']) {
        mismatches[field].push({ id: row.id, expected: row.expected[field], predicted: 'invalid' });
      }
      results.push({ id: row.id, prompt: row.prompt, expected: row.expected, predicted: null, raw_response: rawClassifierText, matches: { tier: false, certainty: false, scope: false, risk_action: false, all: false } });
      continue;
    }
    const routedTier = recordRoute(row, parsed, sanitized);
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
      routed_tier: routedTier,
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
  if ((opts.live || opts.viaCli) && opts.cache) {
    saveCache(opts.cache, results);
  }

  return {
    mode: opts.viaCli ? `live via Claude Code CLI (${opts.liveModel}, effort low)` : opts.live ? `live (${opts.liveModel})` : 'offline (cached)',
    invalid,
    cli: cliStats && {
      calls: cliStats.calls,
      reusedFromCache: cliStats.reused,
      failures: cliStats.failures,
      stoppedByBudget: cliStats.stoppedByBudget,
      effectiveModels: cliStats.models,
      cliCostUsd: Number(cliStats.costUsd.toFixed(6)),
      apiMsMedian: cliStats.apiMs.length ? [...cliStats.apiMs].sort((a, b) => a - b)[Math.floor(cliStats.apiMs.length / 2)] : null,
    },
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
    routing: {
      explanation: 'Tier after the router policy (evaluateJudgment, first turn, empty context, allowMediumHaiku on) is applied to each classifier answer.',
      matrix: routedMatrix,
      agreement: { correct: TIERS.reduce((a, t) => a + routedMatrix[t][t], 0), total },
      underRouted,
      complexUnderRouted: underRouted.filter((u) => u.expected === 'complex').length,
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
  if (report.cli) {
    console.log(`CLI calls:           ${report.cli.calls} (reused from cache: ${report.cli.reusedFromCache}); models: ${report.cli.effectiveModels.join(', ') || 'none'}`);
    console.log(`CLI cost estimate:   $${report.cli.cliCostUsd} (not observed billing); median API latency ${report.cli.apiMsMedian} ms`);
    if (report.cli.failures.length) console.log(`CLI failures:        ${report.cli.failures.map((f) => `${f.id}:${f.failure}`).join(', ')}`);
    if (report.cli.stoppedByBudget) console.log('STOPPED BY BUDGET: some rows were not sent and are scored as invalid.');
  }
  console.log(`Invalid answers:     ${report.invalid.length}${report.invalid.length ? ` (${report.invalid.join(', ')})` : ''} (counted as wrong on every field)`);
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
  console.log('--- Routed Tier (classifier answer + router policy) ---');
  console.log(formatConfusionMatrix(report.routing.matrix, 'tier'));
  console.log(`  Agreement:        ${report.routing.agreement.correct}/${report.routing.agreement.total} (${pct(report.routing.agreement.correct / report.routing.agreement.total)})`);
  console.log(`  Under-routed:     ${report.routing.underRouted.length} (complex rows: ${report.routing.complexUnderRouted})${report.routing.underRouted.length ? ' ' + report.routing.underRouted.map((u) => `[${u.id}] ${u.expected}->${u.routed}`).join(', ') : ''}`);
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
      '  --via-cli               Call the classifier through the local Claude Code CLI (no API key)\n' +
      '  --max-cost-usd <n>      Cost cap for --via-cli, CLI estimate (default 0.25)\n' +
      '  --concurrency <n>       Parallel CLI calls for --via-cli (default 4)\n' +
      '  --canary                With --via-cli: send one non-dataset prompt, print checks, exit\n' +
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

  if (opts.canary) {
    if (!opts.viaCli) throw new Error('--canary needs --via-cli');
    await runCanary(opts);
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
