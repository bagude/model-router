#!/usr/bin/env node
/**
 * SessionStart hook for standards.
 *
 * 1. Auto-discovers plug-and-play pack folders (`<pack-id>/pack.json` + optional `guidelines.md`)
 *    across layered directories (lowest -> highest precedence):
 *      a) Built-in starter packs: `${CLAUDE_PLUGIN_ROOT}/packs`
 *      b) User/org global packs:  `~/.claude/standards/packs`
 *      c) Explicit custom dir:    `STANDARDS_PACKS_DIR` env var (if set)
 *      d) Repo-local override:    `<cwd>/.standards/packs`
 * 2. Fingerprints `<cwd>` (existing stack files / package.json deps vs greenfield empty dir).
 * 3. Writes `${CLAUDE_PLUGIN_DATA}/packs-bundle.json` so the sandboxed mod (`register.ts`)
 *    loads every dropped-in company pack automatically with zero manual index editing!
 * 4. Injects the detected pack's guidelines whole, then `.claude/brief.md` + `.claude/handoff/latest.md`
 *    (the brief and handoff together capped at 4,000 chars; injects nothing heavy on greenfield folders!).
 */

import fs from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Cap on `.claude/brief.md` and `.claude/handoff/latest.md` together. The pack is not counted. */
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

export async function discoverPacksFromDir(dirPath) {
  const found = [];
  if (!dirPath || !fs.existsSync(dirPath)) return found;
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const sub = join(dirPath, ent.name);
    const packObj = await readOptionalJson(join(sub, 'pack.json'));
    if (!packObj || typeof packObj.id !== 'string' || !packObj.id.trim()) continue;
    const guidelines = (await readOptionalText(join(sub, 'guidelines.md'))) ?? '';
    found.push({ ...packObj, guidelines });
  }
  return found;
}

export async function loadMergedPacks({ cwd, pluginRoot = PLUGIN_ROOT, homeDir = homedir(), customPacksDir }) {
  const layers = [
    join(pluginRoot, 'packs'),
    join(homeDir, '.claude', 'standards', 'packs'),
    customPacksDir || '',
    join(cwd, '.standards', 'packs'),
  ].filter(Boolean);

  const byId = new Map();
  for (const dir of layers) {
    const packs = await discoverPacksFromDir(dir);
    for (const p of packs) {
      byId.set(p.id, p);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export async function detectWorkspaceState(cwd, packs) {
  let entries = [];
  try {
    entries = await readdir(cwd);
  } catch {
    entries = [];
  }
  const meaningful = entries.filter((name) => !name.startsWith('.') && name !== 'README.md' && name !== 'LICENSE');
  const isGreenfield = meaningful.length === 0;

  const pkgJson = await readOptionalJson(join(cwd, 'package.json'));
  const pkgDeps = new Set([
    ...Object.keys(pkgJson?.dependencies ?? {}),
    ...Object.keys(pkgJson?.devDependencies ?? {}),
  ]);
  const pyproject = (await readOptionalText(join(cwd, 'pyproject.toml'))) ?? '';

  let detectedPack = null;
  for (const pack of packs) {
    const detFiles = pack.detect?.files ?? [];
    if (detFiles.some((rel) => fs.existsSync(join(cwd, rel)))) {
      detectedPack = pack;
      break;
    }
    const detDeps = pack.detect?.packageDeps ?? [];
    if (
      detDeps.some(
        (dep) =>
          pkgDeps.has(dep) ||
          (pyproject.length > 0 && new RegExp(`["']?${dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']?`, 'i').test(pyproject))
      )
    ) {
      detectedPack = pack;
      break;
    }
  }

  const brief =
    (await readOptionalText(join(cwd, '.claude', 'brief.md'))) ??
    (await readOptionalText(join(cwd, 'BRIEF.md')));
  const handoff = await readOptionalText(join(cwd, '.claude', 'handoff', 'latest.md'));

  return {
    isGreenfield,
    detectedPack,
    brief,
    handoff,
    hasBrief: Boolean(brief),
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
  customPacksDir = process.env.CLAUDE_PLUGIN_OPTION_PACKSDIR ||
    process.env.STANDARDS_PACKS_DIR ||
    process.env.GOLDEN_PATH_PACKS_DIR ||
    '',
  refresh = false,
}) {
  const packs = await loadMergedPacks({ cwd, pluginRoot, homeDir, customPacksDir });
  const ws = await detectWorkspaceState(cwd, packs);

  // `refresh` re-merges the pack folders just before the first prompt, because another plugin's
  // SessionStart hook (for example an org config plugin that copies packs into ~/.claude) runs in
  // parallel with this one and may have written them after the first merge. SessionStart already
  // injected guidelines for a repo-detected pack, so keep that decision; never detect a new one here.
  let detectedPackId = ws.detectedPack?.id ?? null;
  if (refresh) {
    const previous = await readOptionalJson(join(pluginDataDir || '', 'packs-bundle.json'));
    const keep = previous?.detectedPackId;
    detectedPackId = typeof keep === 'string' && packs.some((p) => p.id === keep) ? keep : null;
  }

  // Persist merged packs bundle for register.ts mod (zero manual index.json editing!)
  if (pluginDataDir) {
    try {
      await mkdir(pluginDataDir, { recursive: true });
      const bundle = {
        detectedPackId,
        isGreenfield: ws.isGreenfield,
        hasBrief: ws.hasBrief,
        packs,
      };
      await writeFile(join(pluginDataDir, 'packs-bundle.json'), JSON.stringify(bundle), 'utf8');
    } catch {}
  }

  const sections = [];
  if (ws.detectedPack) {
    const stackList = (ws.detectedPack.approvedStacks ?? [])
      .map((s) => `- **${s.name}**${s.scaffold ? ` (\`${s.scaffold}\`)` : ''}`)
      .join('\n');
    sections.push(
      `# Active Company Standards: ${ws.detectedPack.title} (\`${ws.detectedPack.id}\`)\n\n` +
        (stackList ? `Approved stacks:\n${stackList}\n\n` : '') +
        (ws.detectedPack.guidelines || '')
    );
  }
  // The pack goes in whole; the brief and handoff have their own cap.
  const memory = [];
  if (ws.brief) {
    memory.push(`# Project Memory Brief (.claude/brief.md)\n\n${ws.brief}`);
  }
  if (ws.handoff) {
    memory.push(`# Latest Session Handoff (.claude/handoff/latest.md)\n\n${ws.handoff}`);
  }
  if (memory.length > 0) {
    sections.push(truncateText(memory.join('\n\n---\n\n'), MAX_CONTEXT_CHARS));
  }

  const additionalContext = sections.length > 0 ? sections.join('\n\n---\n\n') : '';

  return { packs, ws, additionalContext };
}

async function main() {
  if (process.argv.includes('--refresh')) {
    // Called by the mod before the first prompt: rewrite the bundle, print nothing.
    await runSessionStart({ cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd(), refresh: true });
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
