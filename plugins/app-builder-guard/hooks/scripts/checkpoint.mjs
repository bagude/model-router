#!/usr/bin/env node
/**
 * Phase 2 Automatic Silent Checkpoint script for app-builder-guard.
 *
 * Runs on UserPromptSubmit (or directly via CLI for /undo):
 * - Creates an out-of-band git snapshot under `refs/app-builder-guard/checkpoints/cp-<ms>`
 *   using a temporary GIT_INDEX_FILE to keep working and staged content separate.
 *   Snapshotting never stages changes or changes HEAD.
 * - Only runs inside an existing git repository, even if clean (never
 *   auto-initializes git in random directories).
 * - Automatically prunes old snapshots beyond `maxSnapshots` (default 20).
 *
 * CLI helpers (used by /undo skill):
 *   node checkpoint.mjs --list <cwd>
 *   node checkpoint.mjs --preview <cwd> [ref]
 *   node checkpoint.mjs --restore <cwd> [ref] [--remove-new=<confirmation-token>]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REF_PREFIX = 'refs/app-builder-guard/checkpoints';
const DEFAULT_MAX_SNAPSHOTS = 20;
const SNAPSHOT_MARKER = 'app-builder-guard checkpoint v1';
const CHECKPOINT_GIT_ENV = {
  GIT_AUTHOR_NAME: 'app-builder-guard',
  GIT_AUTHOR_EMAIL: 'checkpoint@local',
  GIT_COMMITTER_NAME: 'app-builder-guard',
  GIT_COMMITTER_EMAIL: 'checkpoint@local',
};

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
      '--sort=-refname',
      '--format=%(refname)|%(objectname:short)|%(committerdate:iso8601)|%(contents:subject)',
      REF_PREFIX,
    ]);
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [ref, shortSha, date, ...subject] = line.split('|');
        return { ref, shortSha, date, subject: subject.join('|') };
      });
  } catch {
    return [];
  }
}

function headAt(cwd) {
  try {
    return runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
  } catch {
    return 'unborn';
  }
}

function snapshotMeta(cwd, ref) {
  const message = runGit(cwd, ['show', '-s', '--format=%B', ref]);
  const metadata = message.split(/\r?\n/).slice(2);
  if (metadata[0] !== SNAPSHOT_MARKER) return null;
  const head = metadata[1];
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64}|unborn)$/.test(head || '')) {
    throw new Error('invalid_checkpoint_metadata');
  }
  return { head, indexTree: runGit(cwd, ['rev-parse', `${ref}^1^{tree}`]) };
}

function gitPaths(cwd, args) {
  const result = execFileSync('git', args, {
    cwd, timeout: 5000, maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!isUtf8(result)) throw new Error('unsupported_non_utf8_git_path');
  return result.toString('utf8').split('\0').filter(Boolean);
}

function currentFileKind(path) {
  try {
    return fs.lstatSync(path);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function isPathSafeToTouch(cwd, path) {
  const segments = path.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) {
    return false;
  }
  // On Windows, a backslash or a drive specifier is a path separator or special path,
  // including when reading a checkpoint created on a Unix host.
  if (process.platform === 'win32' && /[\\:]/.test(path)) return false;
  let parent = cwd;
  for (const segment of segments.slice(0, -1)) {
    parent = join(parent, segment);
    const stat = currentFileKind(parent);
    if (stat && !stat.isDirectory()) return false;
  }
  const stat = currentFileKind(join(cwd, path));
  return !stat || stat.isFile() || stat.isSymbolicLink();
}

export async function createCheckpoint(cwd, { label = 'auto-checkpoint', maxSnapshots = DEFAULT_MAX_SNAPSHOTS } = {}) {
  if (!cwd || !fs.existsSync(join(cwd, '.git'))) {
    return { created: false, reason: 'no_git_repo' };
  }

  let tempDir;
  try {
    const head = headAt(cwd);
    const indexTree = runGit(cwd, ['write-tree']);
    tempDir = await mkdtemp(join(os.tmpdir(), 'abg-idx-'));
    const env = { GIT_INDEX_FILE: join(tempDir, 'index') };

    // Seed from the staged tree so that Git treats already-tracked ignored files as tracked.
    runGit(cwd, ['read-tree', indexTree], env);
    runGit(cwd, ['add', '-A'], env);
    const treeSha = runGit(cwd, ['write-tree'], env);

    const existing = listCheckpoints(cwd);
    if (existing.length > 0) {
      try {
        const latest = existing[0].ref;
        const previous = snapshotMeta(cwd, latest);
        if (previous?.head === head && previous.indexTree === indexTree
          && runGit(cwd, ['rev-parse', `${latest}^{tree}`]) === treeSha) {
          return { created: false, reason: 'unchanged_since_last_checkpoint' };
        }
      } catch {}
    }

    const safeLabel = String(label || 'auto-checkpoint').replace(/[\r\n]+/g, ' ').slice(0, 72);
    // The staged tree is anchored by a parent commit so Git garbage collection keeps it
    // for the lifetime of the checkpoint. Neither commit is added to the current branch.
    const indexCommit = runGit(cwd, [
      'commit-tree', indexTree, '-m', 'app-builder-guard: staged checkpoint data',
    ], CHECKPOINT_GIT_ENV);
    const commitSha = runGit(cwd, [
      'commit-tree', treeSha, '-p', indexCommit, '-m', `checkpoint: ${safeLabel}`,
      '-m', `${SNAPSHOT_MARKER}\n${head}`,
    ], CHECKPOINT_GIT_ENV);
    const refName = `${REF_PREFIX}/cp-${Date.now()}`;
    runGit(cwd, ['update-ref', refName, commitSha]);

    for (const stale of listCheckpoints(cwd).slice(maxSnapshots)) {
      try {
        runGit(cwd, ['update-ref', '-d', stale.ref]);
      } catch {}
    }

    return { created: true, ref: refName, sha: commitSha };
  } catch {
    return { created: false, reason: 'snapshot_error' };
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function planRestore(cwd, targetRef) {
  const cps = listCheckpoints(cwd);
  if (cps.length === 0) throw new Error('no_checkpoints_found');
  const chosen = targetRef ? cps.find((c) => c.ref === targetRef || c.shortSha === targetRef) : cps[0];
  if (!chosen) throw new Error('checkpoint_not_found');
  const meta = snapshotMeta(cwd, chosen.ref);
  if (meta && meta.head !== headAt(cwd)) throw new Error('checkpoint_head_changed');
  // There is no reliable staged tree to restore while a merge has unmerged entries.
  if (runGit(cwd, ['ls-files', '--unmerged'])) throw new Error('unmerged_index');

  const treeEntries = gitPaths(cwd, ['ls-tree', '-r', '-z', chosen.ref]);
  if (treeEntries.some((entry) => entry.startsWith('160000 '))) {
    throw new Error('submodule_restore_not_supported');
  }
  const savedPaths = new Set(treeEntries.map((entry) => entry.slice(entry.indexOf('\t') + 1)));
  const currentPaths = new Set(gitPaths(cwd, [
    'ls-files', '--cached', '--others', '--exclude-standard', '-z',
  ]));
  const ignored = new Set(gitPaths(cwd, [
    'ls-files', '--others', '--ignored', '--exclude-standard', '-z',
  ]));
  // Refuse case-only collisions rather than risk deleting the restored file on a
  // case-insensitive filesystem (the default on Windows and macOS).
  const savedByCase = new Map();
  for (const path of savedPaths) {
    const folded = path.toLowerCase();
    if (savedByCase.has(folded)) throw new Error('checkpoint_path_conflict');
    savedByCase.set(folded, path);
  }
  for (const path of [...currentPaths, ...ignored]) {
    const saved = savedByCase.get(path.toLowerCase());
    if (saved && saved !== path) throw new Error('checkpoint_path_conflict');
  }
  const newPaths = meta ? [...currentPaths].filter((path) => !savedPaths.has(path)) : [];
  const removalPaths = [];
  for (const path of newPaths) {
    if (!isPathSafeToTouch(cwd, path)) throw new Error('checkpoint_path_conflict');
    if (currentFileKind(join(cwd, path))) removalPaths.push(path);
  }
  for (const path of savedPaths) {
    if (!isPathSafeToTouch(cwd, path) || ignored.has(path)) {
      throw new Error('checkpoint_path_conflict');
    }
  }
  removalPaths.sort();
  const removalToken = removalPaths.length ? createHash('sha256')
    .update(JSON.stringify([chosen.ref, removalPaths])).digest('hex') : undefined;
  return { chosen, meta, removalPaths, removalToken };
}

export function previewCheckpoint(cwd, targetRef) {
  try {
    const { chosen, meta, removalPaths, removalToken } = planRestore(cwd, targetRef);
    return { ready: true, ...chosen, restoreStaging: Boolean(meta), removalPaths, removalToken };
  } catch (err) {
    return { ready: false, reason: String(err?.message || 'preview_failed') };
  }
}

export function restoreCheckpoint(cwd, targetRef, { removalToken: approvedToken } = {}) {
  let tempDir;
  let restoreStarted = false;
  try {
    const { chosen, meta, removalPaths, removalToken } = planRestore(cwd, targetRef);
    if (removalToken && approvedToken !== removalToken) {
      return { restored: false, reason: 'confirm_removed_paths', ref: chosen.ref, removalPaths, removalToken };
    }

    // Restore saved paths using a temporary index. checkout-index never alters working
    // files outside that index and leaves the real staging area alone.
    tempDir = fs.mkdtempSync(join(os.tmpdir(), 'abg-restore-'));
    const env = { GIT_INDEX_FILE: join(tempDir, 'index') };
    runGit(cwd, ['read-tree', chosen.ref], env);
    restoreStarted = true;
    runGit(cwd, ['checkout-index', '--all', '--force'], env);
    for (const path of removalPaths) {
      if (!isPathSafeToTouch(cwd, path)) throw new Error('checkpoint_path_conflict');
      if (currentFileKind(join(cwd, path))) fs.unlinkSync(join(cwd, path));
    }
    if (meta) runGit(cwd, ['read-tree', meta.indexTree]);

    return { restored: true, ...chosen, restoredStaging: Boolean(meta), removedPaths: removalPaths };
  } catch (err) {
    return { restored: false, mayBePartial: restoreStarted, reason: String(err?.message || 'restore_failed') };
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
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
  if (args[0] === '--preview' || args[0] === '--restore') {
    const cwd = args[1] || process.cwd();
    const ref = args.slice(2).find((arg) => !arg.startsWith('--'));
    const res = args[0] === '--preview'
      ? previewCheckpoint(cwd, ref)
      : restoreCheckpoint(cwd, ref, {
        removalToken: args.slice(2).find((arg) => arg.startsWith('--remove-new='))?.slice('--remove-new='.length),
      });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exitCode = (res.ready || res.restored) ? 0 : 1;
    return;
  }

  // Standard UserPromptSubmit hook mode (silent, fail-open)
  const cfg = await isCheckpointEnabled(process.env.CLAUDE_PLUGIN_DATA || '');
  if (!cfg || !cfg.enabled) {
    process.exit(0);
  }

  const input = await readStdinJson();
  // Do not let asking for /undo itself replace the checkpoint the user wants to restore.
  if (/^\s*\/(?:app-builder-guard:)?undo(?:\s|$)/i.test(input.prompt ?? '')) return;
  const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd : process.cwd();
  await createCheckpoint(cwd, {
    label: 'before user turn',
    maxSnapshots: cfg.maxSnapshots,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => process.exit(0));
}
