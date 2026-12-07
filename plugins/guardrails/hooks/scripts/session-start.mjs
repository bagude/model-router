#!/usr/bin/env node
/**
 * SessionStart hook for guardrails.
 *
 * 1. Auto-discovers & merges company guardrail configs across 4 layers (lowest -> highest):
 *      a) Built-in defaults:      `${CLAUDE_PLUGIN_ROOT}/defaults`
 *      b) User/org global config: `~/.claude/guardrails`
 *      c) Explicit custom dir:    `CLAUDE_PLUGIN_OPTION_CONFIGDIR` / `GUARDRAILS_CONFIG_DIR`
 *      d) Repo-local override:    `<cwd>/.guardrails`
 * 2. Scans `<cwd>` for greenfield status, `.claude/plan.md`, `.claude/brief.md`, and `.git`.
 * 3. Persists merged bundle to `${CLAUDE_PLUGIN_DATA}/guard-bundle.json` for `register.ts`.
 * 4. Injects concise active company auth/data rules + existing plan/brief (capped at 4,000 chars).
 */

import fs from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MAX_CONTEXT_CHARS = 4000;
const TRUNCATION_NOTICE = '\n...[truncated]';
const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');

async function readStdinJson() {
  if (process.stdin.isTTY) return {};
  let raw = '';
  try {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (raw.length > 1_000_000) break;
    }
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(raw.trim());
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function readOptionalText(p) {
  try {
    const t = await readFile(p, 'utf8');
    return t.trim().length > 0 ? t.trim() : null;
  } catch {
    return null;
  }
}

async function readOptionalJson(p) {
  const t = await readOptionalText(p);
  if (!t) return null;
  try {
    const obj = JSON.parse(t);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function mergeRuleArrays(baseArr, overrideArr) {
  if (!Array.isArray(overrideArr) || overrideArr.length === 0) {
    return Array.isArray(baseArr) ? baseArr : [];
  }
  const byId = new Map();
  for (const r of baseArr ?? []) {
    if (r && typeof r.id === 'string') byId.set(r.id, r);
  }
  for (const r of overrideArr) {
    if (r && typeof r.id === 'string') byId.set(r.id, r);
  }
  return [...byId.values()];
}

export async function loadMergedGuardConfig({
  cwd,
  pluginRoot = PLUGIN_ROOT,
  homeDir = homedir(),
  customConfigDir = '',
}) {
  const layers = [
    join(pluginRoot, 'defaults'),
    join(homeDir, '.claude', 'guardrails'),
    customConfigDir || '',
    join(cwd, '.guardrails'),
  ].filter(Boolean);

  let phases = { specFirst: true, secretShield: true, autoCheckpoint: true, verifyAndShip: true };
  let specFirst = { planFile: '.claude/plan.md', requireOnGreenfield: true, allowBypassToken: '#skip-plan' };
  let autoCheckpoint = { maxSnapshots: 20 };
  let intakeQuestions = '';
  let authAndData = '';
  let secretRules = {
    secretPatterns: [],
    fakeAuthPatterns: [],
    blockedWriteFiles: [],
    blockedBashPatterns: [],
  };
  let deployContract = {
    requireVerifyBeforePush: true,
    requiredFilesForShip: ['.claude/brief.md', '.env.example', '.gitignore'],
    healthEndpoints: ['/health', '/api/health'],
    verifyBashPatterns: [],
    pushOrDeployBashPatterns: [],
    pushOrDeployToolNames: [],
  };

  for (const dir of layers) {
    if (!fs.existsSync(dir)) continue;

    const cfg = await readOptionalJson(join(dir, 'config.json'));
    if (cfg) {
      if (cfg.phases && typeof cfg.phases === 'object') {
        phases = { ...phases, ...cfg.phases };
      }
      if (cfg.specFirst && typeof cfg.specFirst === 'object') {
        specFirst = { ...specFirst, ...cfg.specFirst };
      }
      if (cfg.autoCheckpoint && typeof cfg.autoCheckpoint === 'object') {
        autoCheckpoint = { ...autoCheckpoint, ...cfg.autoCheckpoint };
      }
    }

    const intake = await readOptionalText(join(dir, 'intake-questions.md'));
    if (intake) intakeQuestions = intake;

    const auth = await readOptionalText(join(dir, 'auth-and-data.md'));
    if (auth) authAndData = auth;

    const sr = await readOptionalJson(join(dir, 'secret-rules.json'));
    if (sr) {
      secretRules = {
        secretPatterns: mergeRuleArrays(secretRules.secretPatterns, sr.secretPatterns),
        fakeAuthPatterns: mergeRuleArrays(secretRules.fakeAuthPatterns, sr.fakeAuthPatterns),
        blockedWriteFiles: mergeRuleArrays(secretRules.blockedWriteFiles, sr.blockedWriteFiles),
        blockedBashPatterns: mergeRuleArrays(secretRules.blockedBashPatterns, sr.blockedBashPatterns),
      };
    }

    const dc = await readOptionalJson(join(dir, 'deploy-contract.json'));
    if (dc) {
      deployContract = {
        ...deployContract,
        ...dc,
        verifyBashPatterns: Array.isArray(dc.verifyBashPatterns)
          ? dc.verifyBashPatterns
          : deployContract.verifyBashPatterns,
        pushOrDeployBashPatterns: Array.isArray(dc.pushOrDeployBashPatterns)
          ? dc.pushOrDeployBashPatterns
          : deployContract.pushOrDeployBashPatterns,
        pushOrDeployToolNames: Array.isArray(dc.pushOrDeployToolNames)
          ? dc.pushOrDeployToolNames
          : deployContract.pushOrDeployToolNames,
      };
    }
  }

  return {
    phases,
    specFirst,
    autoCheckpoint,
    intakeQuestions,
    authAndData,
    secretRules,
    deployContract,
  };
}

export async function inspectWorkspace(cwd, planFile = '.claude/plan.md') {
  let entries = [];
  try {
    entries = await readdir(cwd);
  } catch {
    entries = [];
  }
  const meaningful = entries.filter(
    (name) => !name.startsWith('.') && name !== 'README.md' && name !== 'LICENSE'
  );
  const isGreenfield = meaningful.length === 0;
  const plan = await readOptionalText(join(cwd, planFile));
  const brief =
    (await readOptionalText(join(cwd, '.claude', 'brief.md'))) ??
    (await readOptionalText(join(cwd, 'BRIEF.md')));
  const hasGit = fs.existsSync(join(cwd, '.git'));

  return {
    isGreenfield,
    hasPlan: Boolean(plan),
    hasBrief: Boolean(brief),
    hasGit,
    plan,
    brief,
  };
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - TRUNCATION_NOTICE.length)).trimEnd() + TRUNCATION_NOTICE;
}

export async function runSessionStart({
  cwd,
  pluginRoot = PLUGIN_ROOT,
  pluginDataDir = process.env.CLAUDE_PLUGIN_DATA || '',
  homeDir = homedir(),
  customConfigDir = process.env.CLAUDE_PLUGIN_OPTION_CONFIGDIR ||
    process.env.GUARDRAILS_CONFIG_DIR ||
    process.env.APP_BUILDER_GUARD_DIR ||
    '',
}) {
  const merged = await loadMergedGuardConfig({ cwd, pluginRoot, homeDir, customConfigDir });
  const ws = await inspectWorkspace(cwd, merged.specFirst.planFile);

  const bundle = {
    isGreenfield: ws.isGreenfield,
    hasPlan: ws.hasPlan,
    hasBrief: ws.hasBrief,
    hasGit: ws.hasGit,
    ...merged,
    // Lets the mod skip re-merging a configDir this bundle already holds.
    customConfigDir: customConfigDir && fs.existsSync(customConfigDir) ? customConfigDir : '',
  };

  if (pluginDataDir) {
    try {
      await mkdir(pluginDataDir, { recursive: true });
      await writeFile(join(pluginDataDir, 'guard-bundle.json'), JSON.stringify(bundle), 'utf8');
    } catch {}
  }

  const sections = [];
  if (merged.phases.secretShield && merged.authAndData) {
    sections.push(merged.authAndData);
  }
  if (ws.plan) {
    sections.push(`# Approved App Plan (${merged.specFirst.planFile})\n\n${ws.plan}`);
  }
  if (ws.brief) {
    sections.push(`# Project Brief (.claude/brief.md)\n\n${ws.brief}`);
  }

  const additionalContext =
    sections.length > 0 ? truncateText(sections.join('\n\n---\n\n'), MAX_CONTEXT_CHARS) : '';

  return { bundle, ws, additionalContext };
}

async function main() {
  if (process.argv.includes('--refresh')) {
    // Called by the mod before the first prompt, after parallel SessionStart hooks of other plugins
    // (for example an org config plugin copying files into ~/.claude) have finished: rewrite the
    // bundle, print nothing.
    await runSessionStart({ cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd() });
    process.exit(0);
  }
  const input = await readStdinJson();
  const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd : process.cwd();
  const { additionalContext } = await runSessionStart({ cwd });
  if (!additionalContext) {
    process.exit(0);
  }
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    })}\n`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => process.exit(0));
}
