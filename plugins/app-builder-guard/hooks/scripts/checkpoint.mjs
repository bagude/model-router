#!/usr/bin/env node
/**
 * Phase 2 Automatic Silent Checkpoint script for app-builder-guard.
 *
 * Runs on UserPromptSubmit (or directly via CLI for /undo):
 * - Creates an out-of-band git snapshot under `refs/app-builder-guard/checkpoints/cp-<ms>`
 *   using a temporary GIT_INDEX_FILE so it NEVER touches the user's real git staging area
 *   or commit history!
 * - Only runs when inside an existing git repository with uncommitted changes (never
 *   auto-initializes git in random directories).
 * - Automatically prunes old snapshots beyond `maxSnapshots` (default 20).
 *
 * CLI helpers (used by /undo skill):
 *   node checkpoint.mjs --list <cwd>
 *   node checkpoint.mjs --restore <cwd> [ref]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REF_PREFIX = 'refs/app-builder-guard/checkpoints';
const DEFAULT_MAX_SNAPSHOTS = 20;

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

function runGit(cwd, args, envExtra = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...envExtra },
  }).trim();
}

export function listCheckpoints(cwd) {
  if (!cwd || !fs.existsSync(join(cwd, '.git'))) {
    return [];
  }
  try {
    const out = runGit(cwd, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)|%(objectname:short)|%(committerdate:iso8601)|%(contents:subject)',
      REF_PREFIX,
    ]);
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [ref, shortSha, date, subject] = line.split('|');
        return { ref, shortSha, date, subject };
      });
  } catch {
    return [];
  }
}

export async function createCheckpoint(cwd, { label = 'auto-checkpoint', maxSnapshots = DEFAULT_MAX_SNAPSHOTS } = {}) {
  if (!cwd || !fs.existsSync(join(cwd, '.git'))) {
    return { created: false, reason: 'no_git_repo' };
  }

  let status = '';
  try {
    status = runGit(cwd, ['status', '--porcelain']);
  } catch {
    return { created: false, reason: 'git_status_failed' };
  }
  if (!status) {
    return { created: false, reason: 'clean_working_tree' };
  }

  const tmpIdx = join(
    os.tmpdir(),
    `abg-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );

  try {
    // Stage working tree snapshot into an isolated temporary index file (never mutates .git/index!)
    runGit(cwd, ['add', '-A'], { GIT_INDEX_FILE: tmpIdx });
    const treeSha = runGit(cwd, ['write-tree'], { GIT_INDEX_FILE: tmpIdx });

    // Skip duplicate snapshot if working tree matches latest checkpoint tree
    const existing = listCheckpoints(cwd);
    if (existing.length > 0) {
      try {
        const prevTree = runGit(cwd, ['rev-parse', `${existing[0].ref}^{tree}`]);
        if (prevTree === treeSha) {
          return { created: false, reason: 'unchanged_since_last_checkpoint' };
        }
      } catch {}
    }

    const safeLabel = String(label || 'auto-checkpoint')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 72);

    const commitArgs = ['commit-tree', treeSha, '-m', `checkpoint: ${safeLabel}`];
    try {
      const headSha = runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
      if (headSha) {
        commitArgs.push('-p', headSha);
      }
    } catch {}

    const commitSha = runGit(cwd, commitArgs, {
      GIT_AUTHOR_NAME: 'app-builder-guard',
      GIT_AUTHOR_EMAIL: 'checkpoint@local',
      GIT_COMMITTER_NAME: 'app-builder-guard',
      GIT_COMMITTER_EMAIL: 'checkpoint@local',
    });

    const refName = `${REF_PREFIX}/cp-${Date.now()}`;
    runGit(cwd, ['update-ref', refName, commitSha]);

    // Prune oldest snapshots beyond maxSnapshots
    const updated = listCheckpoints(cwd);
    if (updated.length > maxSnapshots) {
      for (const stale of updated.slice(maxSnapshots)) {
        try {
          runGit(cwd, ['update-ref', '-d', stale.ref]);
        } catch {}
      }
    }

    return { created: true, ref: refName, sha: commitSha };
  } catch {
    return { created: false, reason: 'snapshot_error' };
  } finally {
    await rm(tmpIdx, { force: true }).catch(() => {});
  }
}

export function restoreCheckpoint(cwd, targetRef) {
  const cps = listCheckpoints(cwd);
  if (cps.length === 0) {
    return { restored: false, reason: 'no_checkpoints_found' };
  }
  const chosen = targetRef ? cps.find((c) => c.ref === targetRef || c.shortSha === targetRef) : cps[0];
  if (!chosen) {
    return { restored: false, reason: 'checkpoint_not_found' };
  }
  try {
    runGit(cwd, ['checkout', chosen.ref, '--', '.']);
    return { restored: true, ref: chosen.ref, date: chosen.date, subject: chosen.subject };
  } catch (err) {
    return { restored: false, reason: String(err?.message || 'restore_failed') };
  }
}

async function isCheckpointEnabled(pluginDataDir) {
  if (process.env.CLAUDE_PLUGIN_OPTION_MODE === 'off') return false;
  if (process.env.CLAUDE_PLUGIN_OPTION_AUTOCHECKPOINT === 'false') return false;
  if (pluginDataDir) {
    try {
      const raw = await readFile(join(pluginDataDir, 'guard-bundle.json'), 'utf8');
      const bundle = JSON.parse(raw);
      if (bundle?.phases?.autoCheckpoint === false) return false;
      return { enabled: true, maxSnapshots: bundle?.autoCheckpoint?.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS };
    } catch {}
  }
  return { enabled: true, maxSnapshots: DEFAULT_MAX_SNAPSHOTS };
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--list') {
    const cwd = args[1] || process.cwd();
    process.stdout.write(`${JSON.stringify(listCheckpoints(cwd), null, 2)}\n`);
    return;
  }
  if (args[0] === '--restore') {
    const cwd = args[1] || process.cwd();
    const ref = args[2];
    const res = restoreCheckpoint(cwd, ref);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exit(res.restored ? 0 : 1);
  }

  // Standard UserPromptSubmit hook mode (silent, fail-open)
  const cfg = await isCheckpointEnabled(process.env.CLAUDE_PLUGIN_DATA || '');
  if (!cfg || !cfg.enabled) {
    process.exit(0);
  }

  const input = await readStdinJson();
  const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd : process.cwd();
  await createCheckpoint(cwd, {
    label: 'before user turn',
    maxSnapshots: cfg.maxSnapshots,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => process.exit(0));
}
