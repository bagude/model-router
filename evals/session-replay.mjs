#!/usr/bin/env node
/**
 * Session Replay Harness for model-router
 * 
 * Ingests real Claude Code session transcripts (JSONL format from ~/.claude/projects)
 * and replays them through the router's policy/state code to compare costs across
 * different routing strategies.
 * 
 * Features:
 * - Deterministic replays with mocked/cached classifier responses
 * - Optional --live mode for real Haiku classifier calls
 * - Accurate cost modeling including prompt-cache reads/writes and cache invalidation
 * - Comparison across strategies: subagents-only, balanced, aggressive, v0.1, always-Sonnet, always-Opus
 * - Per-session and aggregate reports in JSON and Markdown formats
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildClassifierPayload,
  evaluateJudgment,
  evaluateEffort,
  parseClassifierJson,
  isShortApproval,
  extractPin,
  isControlCommand,
} from '../plugins/model-router/hooks/policy.ts';
import {
  createInitialState,
  resetRouteState,
  maxTier,
} from '../plugins/model-router/hooks/state.ts';
import { MODEL_BY_TIER } from '../plugins/model-router/hooks/rubric.ts';
import { DEFAULT_CLASSIFIER_MODEL, tokenCostUsd, priceModelId } from './pricing.mjs';

const STRATEGIES = [
  'subagents-only',
  'balanced',
  'aggressive',
  'v0.1',
  'always-sonnet',
  'always-opus',
];

// Cost model constants
const CACHE_TTL_HOURS = 1;
const CACHE_WRITE_MULTIPLIER = 2.5; // Cache writes cost 2.5x input

function parseArgs(argv) {
  const opts = {
    input: null,
    output: null,
    strategies: [...STRATEGIES],
    live: false,
    json: false,
    markdown: false,
    help: false,
    liveModel: process.env.ORG_ROUTER_EVAL_MODEL || DEFAULT_CLASSIFIER_MODEL,
    classifierCache: null,
    saveCache: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--input' || arg === '-i') {
      opts.input = argv[++i];
    } else if (arg === '--output' || arg === '-o') {
      opts.output = argv[++i];
    } else if (arg === '--strategies' || arg === '-s') {
      opts.strategies = argv[++i].split(',');
    } else if (arg === '--live') {
      opts.live = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--markdown' || arg === '--md') {
      opts.markdown = true;
    } else if (arg === '--cache') {
      opts.classifierCache = argv[++i];
    } else if (arg === '--save-cache') {
      opts.saveCache = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  // Validate strategies
  for (const s of opts.strategies) {
    if (!STRATEGIES.includes(s)) {
      throw new Error(`Unknown strategy: ${s}. Valid: ${STRATEGIES.join(', ')}`);
    }
  }

  return opts;
}

function printUsage() {
  console.log(`
Usage: node evals/session-replay.mjs --input <path> [options]

Replay Claude Code session transcripts through model-router policies to compare costs.

Options:
  --input, -i <path>         Path to JSONL transcript file or directory containing *.jsonl
  --output, -o <path>        Output path for reports (default: stdout)
  --strategies, -s <list>    Comma-separated list of strategies to test (default: all)
                             Valid: ${STRATEGIES.join(', ')}
  --live                     Use live Haiku classifier instead of cached/simulated responses
  --cache <path>             Path to classifier cache file (for deterministic replays)
  --save-cache <path>        Save classifier responses to cache file
  --json                     Output JSON report
  --markdown, --md           Output Markdown report
  --help, -h                 Show this help

Examples:
  # Replay with cached classifier responses
  node evals/session-replay.mjs --input ~/.claude/projects/my-project/session.jsonl --markdown

  # Replay with live classifier and save responses
  node evals/session-replay.mjs --input sessions/ --live --save-cache classifier-cache.json --json

  # Compare only specific strategies
  node evals/session-replay.mjs --input session.jsonl --strategies balanced,always-sonnet --markdown

  # Use synthetic fixtures (for CI)
  node evals/session-replay.mjs --input evals/fixtures/sessions/ --markdown
`);
}

/**
 * Load classifier responses from cache file
 */
function loadClassifierCache(cachePath) {
  if (!cachePath || !fs.existsSync(cachePath)) {
    return new Map();
  }
  const content = fs.readFileSync(cachePath, 'utf8');
  const data = JSON.parse(content);
  return new Map(Object.entries(data));
}

/**
 * Save classifier responses to cache file
 */
function saveClassifierCache(cache, cachePath) {
  const data = Object.fromEntries(cache.entries());
  fs.writeFileSync(cachePath, JSON.stringify(data, null, 2), 'utf8');
}

/**
 * Call live Haiku classifier
 */
async function classifyLive(payload, model) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('--live mode requires ANTHROPIC_API_KEY in environment');
  }
  
  const { RUBRIC_PROMPT } = await import('../plugins/model-router/hooks/rubric.ts');
  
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

/**
 * Parse a single JSONL transcript file
 */
function parseTranscript(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/).filter(line => line.trim().length > 0);
  
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const record = JSON.parse(lines[i]);
      records.push(record);
    } catch (err) {
      console.warn(`Warning: Failed to parse line ${i + 1} in ${filePath}: ${err.message}`);
    }
  }
  
  return records;
}

/**
 * Extract turns from transcript records
 * A turn starts with a user message and includes all subsequent assistant/tool messages
 */
function extractTurns(records) {
  const turns = [];
  let currentTurn = null;
  
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    
    const role = record.role || record.message?.role;
    const content = record.content || record.message?.content;
    
    if (role === 'user' && !isToolResult(record)) {
      // Start a new turn
      if (currentTurn) {
        turns.push(currentTurn);
      }
      currentTurn = {
        userMessage: extractTextContent(content),
        assistantReplies: [],
        toolCalls: [],
        apiCalls: [],
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        turnOrigin: record.turnOrigin || 'human',
        timestamp: record.timestamp,
        model: record.model,
        uuid: record.uuid,
      };
    } else if (currentTurn) {
      // Add to current turn
      if (role === 'assistant') {
        currentTurn.assistantReplies.push(extractTextContent(content));
        
        // Extract usage information
        if (record.usage) {
          currentTurn.usage.inputTokens += record.usage.input_tokens || 0;
          currentTurn.usage.outputTokens += record.usage.output_tokens || 0;
          currentTurn.usage.cacheReadTokens += record.usage.cache_read_input_tokens || 0;
          currentTurn.usage.cacheWriteTokens += record.usage.cache_creation_input_tokens || 0;
        }
        
        // Track model used
        if (record.model) {
          currentTurn.model = record.model;
        }
        
        // Count API calls
        if (record.id || record.message?.id) {
          currentTurn.apiCalls.push(record.id || record.message.id);
        }
      }
      
      // Extract tool calls
      if (record.type === 'tool_use' || (Array.isArray(content) && content.some(b => b.type === 'tool_use'))) {
        const toolBlocks = Array.isArray(content) 
          ? content.filter(b => b.type === 'tool_use')
          : [record];
        currentTurn.toolCalls.push(...toolBlocks.map(b => b.name || b.tool_use?.name).filter(Boolean));
      }
    }
  }
  
  // Push the last turn
  if (currentTurn) {
    turns.push(currentTurn);
  }
  
  return turns;
}

function isToolResult(record) {
  return record.type === 'tool_result' ||
    (Array.isArray(record.content) && record.content.some(b => b.type === 'tool_result'));
}

function extractTextContent(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n');
  }
  return '';
}

/**
 * Calculate cost for a single turn with cache modeling
 */
function calculateTurnCost(modelKey, usage, previousModelKey, cacheState) {
  const model = priceModelId(modelKey);
  
  let inputTokens = usage.inputTokens || 0;
  let cacheRead = usage.cacheReadTokens || 0;
  let cacheWrite = usage.cacheWriteTokens || 0;
  let outputTokens = usage.outputTokens || 0;
  
  // Model cache invalidation on model switches
  let cacheRebuildCost = 0;
  if (previousModelKey && previousModelKey !== modelKey) {
    // Cache miss: convert cached reads to cache writes
    cacheRebuildCost = tokenCostUsd(model, {
      cacheWrite: cacheRead,
    }) * (CACHE_WRITE_MULTIPLIER - 1); // Additional cost beyond normal read
    
    // Update usage to reflect cache miss
    cacheWrite += cacheRead;
    inputTokens += 0; // The tokens that were cache reads are now cache writes
    cacheRead = 0;
  }
  
  const executionCost = tokenCostUsd(model, {
    input: inputTokens,
    output: outputTokens,
    cacheRead,
    cacheWrite,
  });
  
  return {
    executionCost: executionCost || 0,
    cacheRebuildCost,
    totalCost: (executionCost || 0) + cacheRebuildCost,
    model: modelKey,
  };
}

/**
 * Replay a single turn through the router policy
 */
async function replayTurn(turn, state, strategy, opts, classifierCache) {
  const userText = turn.userMessage;
  
  // Check for control commands
  if (isControlCommand(userText)) {
    const cmd = userText.trim().replace(/^\/+/, '').split(/\s+/)[0]?.toLowerCase() || '';
    if (cmd === 'clear' || cmd === 'new') {
      resetRouteState(state);
      return { action: 'reset', tier: null, effort: null };
    } else if (cmd === 'model') {
      state.lockedByUser = true;
      // Extract model from command if present
      return { action: 'lock', tier: state.tier, effort: state.effort };
    }
  }
  
  // Check for inline pins
  const pin = extractPin(userText);
  if (pin) {
    state.tier = pin;
    state.lockedByUser = true;
    state.source = 'pin';
    return { action: 'pin', tier: pin, effort: null };
  }
  
  // Check if locked by user
  if (state.lockedByUser) {
    return { action: 'locked', tier: state.tier, effort: state.effort };
  }
  
  // Strategy-specific logic
  if (strategy === 'always-sonnet') {
    return { action: 'baseline', tier: 'routine', effort: 'medium', model: 'sonnet' };
  }
  
  if (strategy === 'always-opus') {
    return { action: 'baseline', tier: 'complex', effort: 'high', model: 'opus' };
  }
  
  if (strategy === 'subagents-only') {
    // No main-thread routing, stay on baseline
    return { action: 'subagents-only', tier: 'routine', effort: 'medium', model: 'sonnet' };
  }
  
  if (strategy === 'balanced') {
    // Shipped balanced (hooks/register.ts): the main thread holds its baseline model, so there
    // is no mid-session cache rebuild. The classifier runs on every turn except short
    // approvals and only sets effort. The one model change is a Turn-1 promotion to Opus
    // when the classifier reports a risk action. The baseline here is Sonnet, the same as
    // the always-sonnet arm, so the two are directly comparable.
    const heldTier = state.tier ?? 'routine';
    if (isShortApproval(userText)) {
      return { action: 'effort-modulation', tier: heldTier, effort: 'low', model: MODEL_BY_TIER[heldTier] };
    }
    const { sanitized, payload } = buildClassifierPayload(userText, state.lastAssistantTail);
    const judgment = await getClassification(payload, opts, classifierCache);
    const effort = evaluateEffort(judgment, userText, sanitized);
    const promoteToOpus =
      state.turnCount === 0 &&
      !state.hasThinkingHistory &&
      Boolean(judgment) &&
      judgment.risk_action !== 'none';
    const tier = promoteToOpus ? 'complex' : heldTier;
    return { action: 'balanced-route', tier, effort, model: MODEL_BY_TIER[tier] };
  }

  // For aggressive and v0.1 strategies, we need to classify
  const needsClassification = !state.lockedByUser && 
    (state.tier === null || strategy === 'aggressive' || 
     (strategy === 'v0.1' && !state.hasThinkingHistory));
  
  if (!needsClassification) {
    return { action: 'hold-tier', tier: state.tier, effort: state.effort, model: MODEL_BY_TIER[state.tier] };
  }
  
  // Classify
  const { sanitized, payload } = buildClassifierPayload(userText, state.lastAssistantTail);
  const judgment = await getClassification(payload, opts, classifierCache);
  
  // Evaluate tier and effort
  // Use state.totalContextTokens if available (tracking across turns), otherwise calculate from current turn
  const totalContextTokens = state.totalContextTokens || 
    (turn.usage.inputTokens + turn.usage.cacheReadTokens + turn.usage.cacheWriteTokens);
  const candidateTier = evaluateJudgment(judgment, {
    lastInputTokens: turn.usage.inputTokens,
    totalContextTokens,
    allowMediumHaiku: strategy === 'aggressive',
    charCount: sanitized.charCount,
    rawText: userText,
    sanitized,
  });
  
  // Apply strategy-specific rules
  let finalTier = candidateTier;
  
  if (strategy === 'v0.1') {
    // v0.1 behavior: routine + low certainty promotes to Opus, thinking gate prevents downgrades
    if (candidateTier === 'routine' && judgment?.certainty === 'low') {
      finalTier = 'complex';
    }
    // Thinking gate: prevent escalations if thinking history exists
    if (state.hasThinkingHistory && candidateTier !== state.tier) {
      finalTier = state.tier;
      return { 
        action: 'thinking-gate-deferred', 
        tier: finalTier, 
        effort: null, 
        model: MODEL_BY_TIER[finalTier],
        deferredTier: candidateTier 
      };
    }
  }
  
  if (strategy === 'aggressive') {
    // aggressive: allow model switches at Turn 1 or after /clear
    const canSwitch = state.turnCount === 0 || totalContextTokens < 50000;
    if (canSwitch) {
      finalTier = candidateTier;
    } else if (state.tier !== null) {
      finalTier = maxTier(state.tier, candidateTier);
    }
    
    const effort = evaluateEffort(judgment, userText, sanitized);
    return { 
      action: 'aggressive-route', 
      tier: finalTier, 
      effort, 
      model: MODEL_BY_TIER[finalTier] 
    };
  }
  
  // Default: apply ratchet
  if (state.tier !== null) {
    finalTier = maxTier(state.tier, candidateTier);
  }
  
  const effort = evaluateEffort(judgment, userText, sanitized);
  
  return { 
    action: 'route', 
    tier: finalTier, 
    effort, 
    model: MODEL_BY_TIER[finalTier] 
  };
}

async function getClassification(payload, opts, classifierCache) {
  const cacheKey = payload;
  
  // Check cache first
  if (classifierCache.has(cacheKey)) {
    const cached = classifierCache.get(cacheKey);
    return parseClassifierJson(cached);
  }
  
  // Live classification
  if (opts.live) {
    const rawText = await classifyLive(payload, opts.liveModel);
    classifierCache.set(cacheKey, rawText);
    return parseClassifierJson(rawText);
  }
  
  // No cached response and not live mode: return null (will be treated as routine)
  return null;
}

/**
 * Replay an entire session through a strategy
 */
async function replaySession(turns, strategy, opts, classifierCache) {
  const state = createInitialState();
  const results = [];
  let previousModel = null;
  let totalCost = 0;
  let totalCacheRebuildCost = 0;
  let classifierCalls = 0;
  
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    
    // Skip non-human turns for routing decisions
    if (turn.turnOrigin !== 'human') {
      continue;
    }
    
    const decision = await replayTurn(turn, state, strategy, opts, classifierCache);
    
    if (decision.action === 'reset') {
      previousModel = null;
      continue;
    }
    
    // Update state
    if (decision.tier) {
      state.tier = decision.tier;
    }
    if (decision.effort) {
      state.effort = decision.effort;
    }
    state.turnCount++;
    state.lastInputTokens = turn.usage.inputTokens;
    state.totalContextTokens = turn.usage.inputTokens + turn.usage.cacheReadTokens + turn.usage.cacheWriteTokens;
    
    // Track thinking history (assume thinking if model is not Haiku or effort is high)
    if (decision.model !== 'haiku' || decision.effort === 'high') {
      state.hasThinkingHistory = true;
    }
    
    // Update last assistant reply for next turn
    if (turn.assistantReplies.length > 0) {
      state.lastAssistantTail = turn.assistantReplies[turn.assistantReplies.length - 1].slice(-1000);
    }
    
    // Calculate cost
    const costResult = calculateTurnCost(
      decision.model || MODEL_BY_TIER[decision.tier || 'routine'],
      turn.usage,
      previousModel,
      {}
    );
    
    totalCost += costResult.totalCost;
    totalCacheRebuildCost += costResult.cacheRebuildCost;
    
    if (decision.action.includes('route') || decision.action === 'balanced-route') {
      classifierCalls++;
    }
    
    results.push({
      turnIndex: i,
      userMessage: turn.userMessage.slice(0, 100),
      decision,
      cost: costResult,
      state: {
        tier: state.tier,
        effort: state.effort,
        turnCount: state.turnCount,
      },
    });
    
    previousModel = costResult.model;
  }
  
  return {
    strategy,
    turns: results,
    summary: {
      totalTurns: results.length,
      totalCost,
      totalCacheRebuildCost,
      classifierCalls,
      tierDistribution: {
        mechanical: results.filter(r => r.decision.tier === 'mechanical').length,
        routine: results.filter(r => r.decision.tier === 'routine').length,
        complex: results.filter(r => r.decision.tier === 'complex').length,
      },
      modelDistribution: {
        haiku: results.filter(r => r.decision.model === 'haiku').length,
        sonnet: results.filter(r => r.decision.model === 'sonnet').length,
        opus: results.filter(r => r.decision.model === 'opus').length,
      },
    },
  };
}

/**
 * Generate Markdown report
 */
function generateMarkdownReport(sessionResults, aggregate) {
  const lines = [];
  
  lines.push('# Session Replay Report');
  lines.push('');
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push('');
  
  // Aggregate summary
  lines.push('## Aggregate Summary');
  lines.push('');
  lines.push('| Strategy | Total Cost | Cache Rebuild Cost | Classifier Calls | Haiku | Sonnet | Opus | vs Always-Sonnet |');
  lines.push('|----------|------------|-------------------|------------------|-------|--------|------|------------------|');
  
  const baselineCost = aggregate.strategies.find(s => s.strategy === 'always-sonnet')?.summary.totalCost || 0;
  
  for (const result of aggregate.strategies) {
    const { strategy, summary } = result;
    const delta = baselineCost > 0 ? ((summary.totalCost - baselineCost) / baselineCost * 100).toFixed(1) : 'N/A';
    const deltaSign = delta > 0 ? '+' : '';
    
    lines.push(
      `| ${strategy} | $${summary.totalCost.toFixed(2)} | $${summary.totalCacheRebuildCost.toFixed(2)} | ${summary.classifierCalls} | ${summary.modelDistribution.haiku} | ${summary.modelDistribution.sonnet} | ${summary.modelDistribution.opus} | ${deltaSign}${delta}% |`
    );
  }
  
  lines.push('');
  
  // Per-session breakdown
  lines.push('## Per-Session Results');
  lines.push('');
  
  for (const session of sessionResults) {
    lines.push(`### Session: ${session.sessionPath}`);
    lines.push('');
    lines.push(`Total turns: ${session.results[0]?.summary.totalTurns || 0}`);
    lines.push('');
    lines.push('| Strategy | Cost | Cache Rebuild | Haiku | Sonnet | Opus |');
    lines.push('|----------|------|---------------|-------|--------|------|');
    
    for (const result of session.results) {
      const { strategy, summary } = result;
      lines.push(
        `| ${strategy} | $${summary.totalCost.toFixed(2)} | $${summary.totalCacheRebuildCost.toFixed(2)} | ${summary.modelDistribution.haiku} | ${summary.modelDistribution.sonnet} | ${summary.modelDistribution.opus} |`
      );
    }
    
    lines.push('');
  }
  
  return lines.join('\n');
}

/**
 * Main replay function
 */
async function runReplay(opts) {
  if (!opts.input) {
    throw new Error('--input is required');
  }
  
  // Load classifier cache
  const classifierCache = loadClassifierCache(opts.classifierCache);
  
  // Find transcript files
  let transcriptPaths = [];
  const inputStat = fs.statSync(opts.input);
  
  if (inputStat.isDirectory()) {
    const files = fs.readdirSync(opts.input);
    transcriptPaths = files
      .filter(f => f.endsWith('.jsonl'))
      .map(f => path.join(opts.input, f));
  } else {
    transcriptPaths = [opts.input];
  }
  
  if (transcriptPaths.length === 0) {
    throw new Error(`No JSONL files found in ${opts.input}`);
  }
  
  console.error(`Found ${transcriptPaths.length} transcript(s)`);
  
  // Replay each session
  const sessionResults = [];
  
  for (const transcriptPath of transcriptPaths) {
    console.error(`\nReplaying: ${transcriptPath}`);
    
    const records = parseTranscript(transcriptPath);
    const turns = extractTurns(records);
    
    console.error(`  Extracted ${turns.length} turns`);
    
    if (turns.length === 0) {
      console.error(`  Skipping empty session`);
      continue;
    }
    
    const sessionResult = {
      sessionPath: transcriptPath,
      totalTurns: turns.length,
      results: [],
    };
    
    for (const strategy of opts.strategies) {
      console.error(`  Running strategy: ${strategy}`);
      const result = await replaySession(turns, strategy, opts, classifierCache);
      sessionResult.results.push(result);
    }
    
    sessionResults.push(sessionResult);
  }
  
  // Calculate aggregate statistics
  const aggregate = {
    totalSessions: sessionResults.length,
    strategies: [],
  };
  
  for (const strategy of opts.strategies) {
    const strategyResults = sessionResults.map(s => s.results.find(r => r.strategy === strategy));
    const totalCost = strategyResults.reduce((sum, r) => sum + r.summary.totalCost, 0);
    const totalCacheRebuildCost = strategyResults.reduce((sum, r) => sum + r.summary.totalCacheRebuildCost, 0);
    const totalClassifierCalls = strategyResults.reduce((sum, r) => sum + r.summary.classifierCalls, 0);
    const totalTurns = strategyResults.reduce((sum, r) => sum + r.summary.totalTurns, 0);
    
    const modelDistribution = {
      haiku: strategyResults.reduce((sum, r) => sum + r.summary.modelDistribution.haiku, 0),
      sonnet: strategyResults.reduce((sum, r) => sum + r.summary.modelDistribution.sonnet, 0),
      opus: strategyResults.reduce((sum, r) => sum + r.summary.modelDistribution.opus, 0),
    };
    
    aggregate.strategies.push({
      strategy,
      summary: {
        totalCost,
        totalCacheRebuildCost,
        classifierCalls: totalClassifierCalls,
        totalTurns,
        modelDistribution,
      },
    });
  }
  
  // Save classifier cache if requested
  if (opts.saveCache) {
    saveClassifierCache(classifierCache, opts.saveCache);
    console.error(`\nSaved classifier cache to ${opts.saveCache} (${classifierCache.size} entries)`);
  }
  
  // Generate output
  const output = {
    metadata: {
      generatedAt: new Date().toISOString(),
      transcriptPaths,
      strategies: opts.strategies,
      liveMode: opts.live,
      classifierModel: opts.liveModel,
    },
    aggregate,
    sessions: sessionResults,
  };
  
  if (opts.json) {
    const jsonOutput = JSON.stringify(output, null, 2);
    if (opts.output) {
      fs.writeFileSync(opts.output, jsonOutput, 'utf8');
      console.error(`\nWrote JSON report to ${opts.output}`);
    } else {
      console.log(jsonOutput);
    }
  }
  
  if (opts.markdown) {
    const mdOutput = generateMarkdownReport(sessionResults, aggregate);
    if (opts.output) {
      const mdPath = opts.output.replace(/\.json$/, '.md');
      fs.writeFileSync(mdPath, mdOutput, 'utf8');
      console.error(`\nWrote Markdown report to ${mdPath}`);
    } else {
      console.log(mdOutput);
    }
  }
  
  if (!opts.json && !opts.markdown) {
    // Default: print summary to stderr
    console.log(generateMarkdownReport(sessionResults, aggregate));
  }
  
  return output;
}

// Main entry point
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  
  if (opts.help) {
    printUsage();
    return;
  }
  
  try {
    await runReplay(opts);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    if (process.env.DEBUG) {
      console.error(err.stack);
    }
    process.exit(1);
  }
}

// Compare URLs, not a URL with a raw path: `file://${process.argv[1]}` never matches on
// Windows, where the CLI then did nothing and still exited 0.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}

export { runReplay, parseTranscript, extractTurns, replaySession, calculateTurnCost };
