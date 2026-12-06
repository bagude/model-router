#!/usr/bin/env node
/**
 * Compare routing strategies on multi-turn sessions to evaluate cache-aware switching.
 * 
 * This script simulates multi-turn conversations and calculates the total cost
 * for each strategy (balanced, aggressive, cost-aware), accounting for:
 * - Cache rebuild costs when switching models
 * - Per-turn costs with 70% cache read rate
 * - Haiku's >100k context pricing cliff
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildClassifierPayload,
  evaluateJudgment,
  parseClassifierJson,
} from '../plugins/model-router/hooks/policy.ts';
import { MODEL_BY_TIER, TIER_RANK } from '../plugins/model-router/hooks/rubric.ts';
import {
  tokenCostUsd,
  estimateSwitchCost,
  estimateTurnCost,
  ROUTE_MODELS,
  PRICE_SNAPSHOT,
} from './pricing.mjs';
import { maxTier } from '../plugins/model-router/hooks/state.ts';

function loadMultiTurnDataset(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const rows = raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));

  // Group by session
  const sessions = new Map();
  for (const row of rows) {
    const sessionId = row.session || row.id;
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, []);
    }
    sessions.get(sessionId).push(row);
  }

  // Sort each session by turn number
  for (const [sessionId, turns] of sessions) {
    turns.sort((a, b) => (a.turn || 0) - (b.turn || 0));
  }

  return sessions;
}

function simulateBalanced(turns) {
  // Balanced: Never switches main-thread model (stays on Sonnet),
  // only escalates to Opus on Turn 1 for risk_action
  const decisions = [];
  let currentTier = 'routine'; // Start on Sonnet
  let totalCost = 0;
  let cacheIsWarm = false;

  for (const turn of turns) {
    const judgment = parseClassifierJson(turn.simulated_haiku_json);
    const contextTokens = Number(turn.context_tokens || 4000);

    // Balanced only escalates to Opus on Turn 1 for risk_action
    if (turn.turn === 1 && judgment?.risk_action !== 'none') {
      currentTier = 'complex';
    }

    const model = MODEL_BY_TIER[currentTier];
    const outputTokens = currentTier === 'complex' ? 1850 : currentTier === 'routine' ? 900 : 260;

    // First turn of session pays cache write, subsequent turns read from cache
    if (!cacheIsWarm) {
      // First turn: input + cache write + output
      const cost = tokenCostUsd(model, {
        input: contextTokens,
        cacheWrite: 0, // Balanced doesn't switch, so no extra writes
        output: outputTokens,
      });
      totalCost += cost || 0;
      cacheIsWarm = true;
    } else {
      // Subsequent turn: use 70% cache read rate
      const cost = estimateTurnCost(model, contextTokens, outputTokens);
      totalCost += cost || 0;
    }

    decisions.push({ turn: turn.turn, tier: currentTier, model, contextTokens });
  }

  return { decisions, totalCost };
}

function simulateAggressive(turns) {
  // Aggressive: Monotonic upward ratchet, switches aggressively
  const decisions = [];
  let currentTier = null;
  let totalCost = 0;
  let lastModel = null;

  for (const turn of turns) {
    const judgment = parseClassifierJson(turn.simulated_haiku_json);
    const contextTokens = Number(turn.context_tokens || 4000);
    
    const candidate = evaluateJudgment(judgment, {
      lastInputTokens: contextTokens,
      totalContextTokens: contextTokens,
      allowMediumHaiku: turn.turn === 1,
      charCount: turn.prompt.length,
      rawText: turn.prompt,
      sanitized: { clipped: turn.prompt, charCount: turn.prompt.length, hasCodeBlock: false, wasTruncated: false },
    });

    const nextTier = maxTier(currentTier, candidate);
    const nextModel = MODEL_BY_TIER[nextTier];

    // Calculate cost
    const outputTokens = nextTier === 'complex' ? 1850 : nextTier === 'routine' ? 900 : 260;

    if (lastModel !== nextModel && lastModel !== null) {
      // Model switch: pay cache rebuild cost
      const switchCost = estimateSwitchCost(lastModel, nextModel, contextTokens);
      totalCost += switchCost || 0;
      
      // Then pay for the turn with fresh cache
      const turnCost = tokenCostUsd(nextModel, {
        input: Math.round(contextTokens * 0.3),
        cacheRead: Math.round(contextTokens * 0.7),
        output: outputTokens,
      });
      totalCost += turnCost || 0;
    } else {
      // No switch: normal turn cost
      const cost = turn.turn === 1
        ? tokenCostUsd(nextModel, { input: contextTokens, output: outputTokens })
        : estimateTurnCost(nextModel, contextTokens, outputTokens);
      totalCost += cost || 0;
    }

    currentTier = nextTier;
    lastModel = nextModel;
    decisions.push({ turn: turn.turn, tier: nextTier, model: nextModel, contextTokens });
  }

  return { decisions, totalCost };
}

function simulateCostAware(turns) {
  // Cost-aware: Switches only when expected savings exceed rebuild cost
  const decisions = [];
  let currentTier = 'routine'; // Default to routine
  let totalCost = 0;
  let lastModel = MODEL_BY_TIER[currentTier];

  for (const turn of turns) {
    const judgment = parseClassifierJson(turn.simulated_haiku_json);
    const contextTokens = Number(turn.context_tokens || 4000);
    
    const candidate = evaluateJudgment(judgment, {
      lastInputTokens: contextTokens,
      totalContextTokens: contextTokens,
      allowMediumHaiku: turn.turn === 1,
      charCount: turn.prompt.length,
      rawText: turn.prompt,
      sanitized: { clipped: turn.prompt, charCount: turn.prompt.length, hasCodeBlock: false, wasTruncated: false },
    });

    // Cost-aware decision logic
    const candidateModel = MODEL_BY_TIER[candidate];
    let shouldSwitch = false;

    if (lastModel === candidateModel) {
      shouldSwitch = false;
    } else {
      // Estimate remaining turns in session (simple heuristic)
      const remainingTurns = Math.max(1, turns.length - turn.turn);
      const expectedOutput = candidate === 'complex' ? 1850 : candidate === 'routine' ? 900 : 260;

      const switchCost = estimateSwitchCost(lastModel, candidateModel, contextTokens);
      const stayCost = estimateTurnCost(lastModel, contextTokens, expectedOutput);
      const switchTurnCost = estimateTurnCost(candidateModel, contextTokens, expectedOutput);

      if (switchCost !== null && stayCost !== null && switchTurnCost !== null) {
        const totalStayCost = stayCost * remainingTurns;
        const totalSwitchCost = switchCost + (switchTurnCost * remainingTurns);
        const savings = totalStayCost - totalSwitchCost;
        shouldSwitch = savings > 0.0001; // $0.0001 threshold
      } else {
        // Can't price, default to classifier
        shouldSwitch = true;
      }
    }

    const finalTier = shouldSwitch ? candidate : currentTier;
    const finalModel = MODEL_BY_TIER[finalTier];
    const outputTokens = finalTier === 'complex' ? 1850 : finalTier === 'routine' ? 900 : 260;

    // Calculate cost
    if (lastModel !== finalModel && turn.turn > 1) {
      // Model switch: pay cache rebuild cost
      const switchCost = estimateSwitchCost(lastModel, finalModel, contextTokens);
      totalCost += switchCost || 0;
      
      // Then pay for the turn
      const turnCost = tokenCostUsd(finalModel, {
        input: Math.round(contextTokens * 0.3),
        cacheRead: Math.round(contextTokens * 0.7),
        output: outputTokens,
      });
      totalCost += turnCost || 0;
    } else {
      // No switch: normal turn cost
      const cost = turn.turn === 1
        ? tokenCostUsd(finalModel, { input: contextTokens, output: outputTokens })
        : estimateTurnCost(finalModel, contextTokens, outputTokens);
      totalCost += cost || 0;
    }

    currentTier = finalTier;
    lastModel = finalModel;
    decisions.push({
      turn: turn.turn,
      tier: finalTier,
      model: finalModel,
      contextTokens,
      switched: shouldSwitch && turn.turn > 1,
    });
  }

  return { decisions, totalCost };
}

function main() {
  const datasetPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'dataset-multiturn.jsonl'
  );

  console.log('========================================================================');
  console.log('  Multi-Turn Strategy Comparison: Balanced vs Aggressive vs Cost-Aware');
  console.log('========================================================================');
  console.log(`Dataset: ${datasetPath}`);
  console.log(`Pricing: ${PRICE_SNAPSHOT}\n`);

  const sessions = loadMultiTurnDataset(datasetPath);
  
  let totalBalanced = 0;
  let totalAggressive = 0;
  let totalCostAware = 0;
  let totalTurns = 0;

  console.log('Per-Session Results:\n');

  for (const [sessionId, turns] of sessions) {
    const balanced = simulateBalanced(turns);
    const aggressive = simulateAggressive(turns);
    const costAware = simulateCostAware(turns);

    totalBalanced += balanced.totalCost;
    totalAggressive += aggressive.totalCost;
    totalCostAware += costAware.totalCost;
    totalTurns += turns.length;

    console.log(`Session: ${sessionId} (${turns.length} turns)`);
    console.log(`  Balanced:   $${balanced.totalCost.toFixed(6)}`);
    console.log(`  Aggressive: $${aggressive.totalCost.toFixed(6)}`);
    console.log(`  Cost-Aware: $${costAware.totalCost.toFixed(6)}`);
    console.log(`  Best: ${
      costAware.totalCost <= balanced.totalCost && costAware.totalCost <= aggressive.totalCost
        ? 'Cost-Aware'
        : balanced.totalCost <= aggressive.totalCost
          ? 'Balanced'
          : 'Aggressive'
    }\n`);
  }

  console.log('========================================================================');
  console.log('Aggregate Results:');
  console.log(`  Total Sessions: ${sessions.size}`);
  console.log(`  Total Turns:    ${totalTurns}`);
  console.log(`  Balanced:       $${totalBalanced.toFixed(6)}`);
  console.log(`  Aggressive:     $${totalAggressive.toFixed(6)}`);
  console.log(`  Cost-Aware:     $${totalCostAware.toFixed(6)}`);
  console.log('');
  console.log('Savings vs Balanced:');
  console.log(`  Aggressive:     ${((1 - totalAggressive / totalBalanced) * 100).toFixed(2)}%`);
  console.log(`  Cost-Aware:     ${((1 - totalCostAware / totalBalanced) * 100).toFixed(2)}%`);
  console.log('');
  console.log('Cost-Aware vs Aggressive:');
  console.log(`  Difference:     ${((1 - totalCostAware / totalAggressive) * 100).toFixed(2)}%`);
  console.log('========================================================================\n');

  console.log('Key Assumptions:');
  console.log('  - Cache read rate: 70% (steady state)');
  console.log('  - Cache rebuild triggers on model switch');
  console.log('  - Expected output tokens: mechanical=260, routine=900, complex=1850');
  console.log('  - Haiku pricing cliff at 100k tokens');
  console.log('  - Cost-aware uses remaining turns heuristic for decision');
}

main();
