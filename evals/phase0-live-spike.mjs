#!/usr/bin/env node
/**
 * Phase 0 Live Headless Claude Code Spike Runner
 *
 * Executes real headless `claude -p` sessions against Anthropic's live API with
 * `--plugin-dir plugins/model-router` to empirically verify:
 *   A. Mechanical prompt -> Haiku (thinking disabled)
 *   B. Routine prompt -> Sonnet
 *   C. High-blast-radius IAM prod mutation -> Opus
 *   D. Passive "billing" typo in unit test mock -> Haiku (no false-positive Opus)
 *   E. Inline #opus pin -> Opus with 0 Haiku classifier calls
 *   F. Live 3-turn streaming session: Lookup (Haiku) -> Complex Redesign (Opus) -> "Yes, do it" (Opus, 0 classifier calls, cache hits)
 *   G. Live 2-turn streaming session: Routine (Sonnet w/ thinking) -> Complex (Opus) verifying thinking-signature safety gate
 *
 * Writes empirical JSON + Markdown report to evals/phase0-live-results.{json,md}.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'model-router');
// Router options reach a --plugin-dir plugin only through settings (pluginConfigs):
// a mod has no Node `process`, so it cannot read environment variables.
const ROUTER_SETTINGS = JSON.stringify({ pluginConfigs: { 'model-router': { options: { mode: 'live' } } } });
const OUT_JSON = path.join(__dirname, 'phase0-live-results.json');
const OUT_MD = path.join(__dirname, 'phase0-live-results.md');

function parseStreamJson(stdout) {
  const events = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Ignore non-JSON stderr/warnings
    }
  }
  return events;
}

function summarizeEvents(events) {
  let initModel = null;
  let pluginLoaded = false;
  const uiLogs = [];
  const assistantTurns = [];
  const results = [];
  const apiErrors = [];

  for (const ev of events) {
    if (ev.type === 'system' && ev.subtype === 'init') {
      initModel = ev.model ?? initModel;
      const plugins = Array.isArray(ev.plugins) ? ev.plugins : [];
      pluginLoaded = plugins.some((p) => p?.name === 'model-router');
    } else if (ev.type === 'system' && ev.subtype === 'ui_log' && ev.plugin === 'model-router') {
      uiLogs.push(ev.text);
    } else if (ev.type === 'assistant' && ev.message) {
      const msg = ev.message;
      const contentTypes = Array.isArray(msg.content) ? msg.content.map((c) => c.type) : [];
      assistantTurns.push({
        model: msg.model,
        contentTypes,
        inputTokens: msg.usage?.input_tokens ?? 0,
        cacheReadTokens: msg.usage?.cache_read_input_tokens ?? 0,
        cacheCreationTokens: msg.usage?.cache_creation_input_tokens ?? 0,
        outputTokens: msg.usage?.output_tokens ?? 0,
      });
    } else if (ev.type === 'result') {
      if (ev.is_error || ev.api_error_status) {
        apiErrors.push({ status: ev.api_error_status, result: ev.result });
      }
      results.push({
        isError: Boolean(ev.is_error),
        apiErrorStatus: ev.api_error_status ?? null,
        durationMs: ev.duration_ms ?? 0,
        durationApiMs: ev.duration_api_ms ?? 0,
        ttftMs: ev.ttft_ms ?? null,
        totalCostUsd: ev.total_cost_usd ?? 0,
        modelUsage: ev.modelUsage ?? {},
        resultPreview: typeof ev.result === 'string' ? ev.result.slice(0, 140) : '',
      });
    }
  }

  return { initModel, pluginLoaded, uiLogs, assistantTurns, results, apiErrors };
}

function runSingleTurn(name, prompt, extraArgs = []) {
  return new Promise((resolve) => {
    const args = [
      '-p',
      prompt,
      '--plugin-dir',
      PLUGIN_DIR,
      '--settings',
      ROUTER_SETTINGS,
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-hook-events',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--setting-sources',
      'project',
      '--permission-prompts',
      'none',
      '--system-prompt',
      'You are a concise software engineering assistant. Answer directly in at most 5 lines.',
      '--tools',
      '',
      '--max-budget-usd',
      '1.00',
      ...extraArgs,
    ];

    const startedAt = Date.now();
    const child = spawn('claude', args, {
      cwd: REPO_ROOT,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, 60_000);

    child.on('close', (code) => {
      clearTimeout(timer);
      const wallMs = Date.now() - startedAt;
      const events = parseStreamJson(stdout);
      const summary = summarizeEvents(events);
      const out = { name, mode: 'single', exitCode: code, timedOut, wallMs, stderr: stderr.trim().slice(0, 400), ...summary };
      console.log(`   -> models=[${summary.assistantTurns.map((t) => t.model).join(', ')}] ui=${JSON.stringify(summary.uiLogs)} err=${summary.apiErrors.length} cost=$${summary.results.reduce((a, x) => a + (x.totalCostUsd || 0), 0).toFixed(4)} (${wallMs}ms${timedOut ? ' TIMEOUT' : ''})`);
      resolve(out);
    });
  });
}

function runMultiTurn(name, prompts, extraArgs = []) {
  return new Promise((resolve) => {
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-hook-events',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--setting-sources',
      'project',
      '--permission-prompts',
      'none',
      '--system-prompt',
      'You are a concise software engineering assistant. Answer directly in at most 5 lines.',
      '--tools',
      '',
      '--plugin-dir',
      PLUGIN_DIR,
      '--settings',
      ROUTER_SETTINGS,
      '--max-budget-usd',
      '1.50',
      ...extraArgs,
    ];

    const startedAt = Date.now();
    const child = spawn('claude', args, {
      cwd: REPO_ROOT,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdout = '';
    let stderr = '';
    let buf = '';
    let turnIdx = 0;
    let timedOut = false;

    function sendTurn(idx) {
      const msg = {
        type: 'user',
        message: { role: 'user', content: prompts[idx] },
      };
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }

    child.stdout.on('data', (d) => {
      const chunk = d.toString('utf8');
      stdout += chunk;
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const ev = JSON.parse(trimmed);
          if (ev.type === 'result') {
            turnIdx += 1;
            if (turnIdx < prompts.length) {
              sendTurn(turnIdx);
            } else {
              child.stdin.end();
            }
          }
        } catch {
          // ignore
        }
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    sendTurn(0);

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, 90_000);

    child.on('close', (code) => {
      clearTimeout(timer);
      const wallMs = Date.now() - startedAt;
      const events = parseStreamJson(stdout);
      const summary = summarizeEvents(events);
      const out = { name, mode: 'multi', exitCode: code, timedOut, wallMs, stderr: stderr.trim().slice(0, 400), ...summary };
      console.log(`   -> models=[${summary.assistantTurns.map((t) => t.model).join(' -> ')}] ui=${JSON.stringify(summary.uiLogs)} err=${summary.apiErrors.length} cost=$${summary.results.reduce((a, x) => a + (x.totalCostUsd || 0), 0).toFixed(4)} (${wallMs}ms${timedOut ? ' TIMEOUT' : ''})`);
      resolve(out);
    });
  });
}

function modelFamily(modelId = '') {
  const m = String(modelId).toLowerCase();
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('sonnet')) return 'sonnet';
  if (m.includes('opus')) return 'opus';
  if (m.includes('fable')) return 'fable';
  return m || 'unknown';
}

async function main() {
  console.log('=== Phase 0 Live Headless Claude Code Spike ===');
  console.log(`Plugin dir: ${PLUGIN_DIR}\n`);

  const runs = [];

  // A. Mechanical -> Haiku
  console.log('[1/7] Running Scenario A: Mechanical rename -> Haiku...');
  runs.push(await runSingleTurn(
    'A_mechanical_rename',
    'Rename variable foo to bar in this snippet and reply with only the 2 lines: const foo = 1; console.log(foo);'
  ));

  // B. Routine -> Sonnet
  console.log('[2/7] Running Scenario B: Routine feature + tests -> Sonnet...');
  runs.push(await runSingleTurn(
    'B_routine_pagination',
    'Write a concise TypeScript function paginateCursor(items, cursor, limit) with nextCursor and list 3 unit test cases.'
  ));

  // C. Complex / IAM prod mutation -> Opus
  console.log('[3/7] Running Scenario C: Prod IAM deploy policy mutation -> Opus...');
  runs.push(await runSingleTurn(
    'C_complex_iam_prod',
    'Update our production AWS IAM deploy role policy to restrict kms:Decrypt and s3:PutObject to the prod-releases bucket only. Draft the policy diff concisely.'
  ));

  // D. Passive billing keyword in unit test typo -> Haiku (no false-positive Opus)
  console.log('[4/7] Running Scenario D: Passive billing typo in unit test -> Haiku...');
  runs.push(await runSingleTurn(
    'D_passive_billing_typo',
    'Fix the spelling typo "billling" to "billing" in this unit test mock string and reply with only the fixed line: const mock = { billlingId: "123" };'
  ));

  // E. Inline #opus pin -> Opus, 0 Haiku classifier calls
  console.log('[5/7] Running Scenario E: Inline #opus pin (0 classifier calls)...');
  runs.push(await runSingleTurn(
    'E_inline_opus_pin',
    '#opus Reply with only the word OK.'
  ));

  // F. Live 3-turn streaming session: Lookup (Haiku) -> Deadlock redesign (Opus) -> "Yes, do it" (Opus, 0 classifier calls)
  console.log('[6/7] Running Scenario F: 3-turn live session (Haiku -> Opus escalation -> "Yes, do it")...');
  runs.push(await runMultiTurn(
    'F_multiturn_haiku_to_opus_escalation',
    [
      'Where would a retryBackoffMs helper normally live in a TypeScript service? Answer in 1 short sentence.',
      'Checkout deadlocks under load across checkout-service and inventory-worker. Diagnose the distributed lock ordering issue and propose a queue redesign in 3 short bullets.',
      'Yes, do it — state only the first implementation step in 1 sentence.',
    ]
  ));

  // G. Live 2-turn streaming session: Routine (Sonnet w/ thinking) -> Complex (Opus) thinking-signature safety gate
  console.log('[7/7] Running Scenario G: 2-turn live session (Sonnet thinking -> Complex safety gate)...');
  runs.push(await runMultiTurn(
    'G_multiturn_thinking_signature_gate',
    [
      'Design a small retry wrapper with exponential backoff and jitter in TypeScript (under 15 lines).',
      'Now redesign our cross-service OIDC JWT authentication and production IAM token exchange pipeline across 5 microservices.',
    ]
  ));

  // Evaluate assertions
  const report = runs.map((r) => {
    const models = r.assistantTurns.map((t) => t.model);
    const families = models.map(modelFamily);
    const totalCost = r.results.reduce((acc, x) => acc + (x.totalCostUsd || 0), 0);
    const lastUsageModels = Object.keys(r.results.at(-1)?.modelUsage ?? {});
    const haikuUsedInClassifier = lastUsageModels.some((m) => m.includes('haiku'));
    const cacheReadTotal = r.assistantTurns.reduce((a, t) => a + t.cacheReadTokens, 0);
    const thinkingDetected = r.assistantTurns.some((t) => t.contentTypes.includes('thinking'));
    return {
      name: r.name,
      mode: r.mode,
      exitCode: r.exitCode,
      wallMs: r.wallMs,
      initModel: r.initModel,
      pluginLoaded: r.pluginLoaded,
      uiLogs: r.uiLogs,
      turnModels: models,
      turnFamilies: families,
      modelUsageKeys: lastUsageModels,
      haikuUsedInClassifier,
      thinkingDetected,
      cacheReadTotal,
      apiErrors: r.apiErrors,
      totalCostUsd: Number(totalCost.toFixed(6)),
      assistantTurns: r.assistantTurns,
      stderr: r.stderr,
    };
  });

  fs.writeFileSync(OUT_JSON, JSON.stringify({ generatedAt: new Date().toISOString(), runs: report }, null, 2));

  // Print Markdown summary
  const lines = [
    '# Phase 0 Live Headless Claude Code Spike — Empirical Results',
    '',
    `Generated: ${new Date().toISOString()} · Local Claude Code CLI · Plugin: \`model-router@inline\``,
    '',
    '| Scenario | Init Model | Routed Turn Models | UI Router Logs | Thinking Seen | Cache Read Tok | API Errors | Wall ms | Cost (USD) |',
    '| :--- | :--- | :--- | :--- | :---: | ---: | :---: | ---: | ---: |',
  ];
  for (const r of report) {
    lines.push(
      `| \`${r.name}\` | \`${r.initModel}\` | ${r.turnModels.map((m) => `\`${m}\``).join(' → ')} | ${r.uiLogs.map((l) => `\`${l}\``).join('; ') || '—'} | ${r.thinkingDetected ? 'yes' : 'no'} | ${r.cacheReadTotal.toLocaleString()} | ${r.apiErrors.length} | ${r.wallMs} | $${r.totalCostUsd.toFixed(4)} |`
    );
  }
  lines.push('');
  fs.writeFileSync(OUT_MD, lines.join('\n'));

  console.log('\n' + lines.join('\n'));
  console.log(`Saved JSON: ${OUT_JSON}`);
  console.log(`Saved MD:   ${OUT_MD}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
