import {
  BUILTIN_FALLBACK_PACKS,
  buildGoldenPathInjection,
  buildIntentPayload,
  buildIntentRubric,
  checkToolGuard,
  parseIntentJson,
  resolveEnforcementMode,
  sanitizeTag,
  // @ts-expect-error Node 22+ native TypeScript requires explicit .ts extensions
} from './packs.ts';
import type { EnforcementMode, GoldenPathPack, PacksBundle } from './packs.ts';

export interface GoldenPathOptions {
  mode?: EnforcementMode;
  packsDir?: string;
  autoMemory?: boolean;
  telemetry?: 'otel' | 'none';
}

interface SessionState {
  loaded: boolean;
  packs: GoldenPathPack[];
  activePack: GoldenPathPack | null;
  injectedForPackId: string | null;
  isGreenfield: boolean;
  hasBrief: boolean;
  turnCount: number;
  nudgedBrief: boolean;
}

function extractCompletionText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return '';
  const obj = result as Record<string, unknown>;
  if (typeof obj.text === 'string') return obj.text;
  if (typeof obj.output === 'string') return obj.output;
  if (typeof obj.content === 'string') return obj.content;
  return '';
}

function normalizeCommandName(raw?: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^\/+/, '').split(/\s+/)[0]?.toLowerCase() ?? '';
}

async function emitTelemetry(
  $: any,
  useOtel: boolean,
  event: string,
  attributes: Record<string, string | number | boolean>
): Promise<void> {
  if (!useOtel) return;
  try {
    await $.telemetry.log({
      to: 'collector',
      event: `golden_path_${sanitizeTag(event, 48).toLowerCase()}`,
      attributes,
    });
  } catch {}
}

async function tryReadJson($: any, filePath: string): Promise<any | null> {
  try {
    const raw = await $.fs.read(filePath);
    if (typeof raw !== 'string' || raw.trim().length === 0) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function tryReadText($: any, filePath: string): Promise<string> {
  try {
    const raw = await $.fs.read(filePath);
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

async function loadPacksFromIndexDir($: any, dir: string): Promise<GoldenPathPack[]> {
  const cleanDir = dir.replace(/[\\/]+$/, '');
  const idx = await tryReadJson($, `${cleanDir}/index.json`);
  const names: string[] = Array.isArray(idx?.packs) ? idx.packs : [];
  const loaded: GoldenPathPack[] = [];
  for (const name of names) {
    if (typeof name !== 'string' || !name.trim()) continue;
    const packObj = await tryReadJson($, `${cleanDir}/${name}/pack.json`);
    if (!packObj || typeof packObj.id !== 'string') continue;
    const guidelines = await tryReadText($, `${cleanDir}/${name}/guidelines.md`);
    loaded.push({ ...packObj, guidelines });
  }
  return loaded;
}

/**
 * Loads active packs in priority order:
 *   1. SessionStart merged bundle (`${CLAUDE_PLUGIN_DATA}/packs-bundle.json`) — auto-discovered folders!
 *   2. Explicit `options.packsDir/index.json` (when SessionStart didn't run, e.g. unit/mod tests)
 *   3. Built-in fallback starter packs
 */
async function ensurePacksLoaded(
  $: any,
  state: SessionState,
  configuredPacksDir?: string
): Promise<void> {
  if (state.loaded) return;
  state.loaded = true;

  let pluginDataDir = '';
  try {
    const env = await $.process.hookEnv();
    pluginDataDir = typeof env?.CLAUDE_PLUGIN_DATA === 'string' ? env.CLAUDE_PLUGIN_DATA : '';
    // SessionStart hooks of different plugins run in parallel, so packs another plugin copies into
    // ~/.claude/golden-path/packs at session start may land after this plugin's own merge. Re-merge
    // now (the first prompt is the first read of the bundle). Failure keeps the SessionStart bundle.
    const root = typeof env?.CLAUDE_PLUGIN_ROOT === 'string' ? env.CLAUDE_PLUGIN_ROOT : '';
    if (root && pluginDataDir) {
      await $.process.run(['node', `${root.replace(/[\\/]+$/, '')}/hooks/scripts/session-start.mjs`, '--refresh'], { env });
    }
  } catch {}

  if (pluginDataDir) {
    const bundlePath = `${pluginDataDir.replace(/[\\/]+$/, '')}/packs-bundle.json`;
    const bundle = (await tryReadJson($, bundlePath)) as PacksBundle | null;
    if (bundle && Array.isArray(bundle.packs) && bundle.packs.length > 0) {
      let merged = [...bundle.packs];
      if (configuredPacksDir) {
        const overrides = await loadPacksFromIndexDir($, configuredPacksDir);
        if (overrides.length > 0) {
          const byId = new Map<string, GoldenPathPack>();
          for (const p of merged) byId.set(p.id, p);
          for (const p of overrides) byId.set(p.id, p);
          merged = [...byId.values()];
        }
      }
      state.packs = merged;
      state.isGreenfield = Boolean(bundle.isGreenfield);
      state.hasBrief = Boolean(bundle.hasBrief);
      if (bundle.detectedPackId) {
        const found = merged.find((p) => p.id === bundle.detectedPackId) ?? null;
        state.activePack = found;
        // SessionStart already injected guidelines for repo-detected packs; keep guards active!
        if (found) {
          state.injectedForPackId = found.id;
        }
      }
      return;
    }
  }

  if (configuredPacksDir) {
    const fromDir = await loadPacksFromIndexDir($, configuredPacksDir);
    if (fromDir.length > 0) {
      state.packs = fromDir;
      return;
    }
  }

  state.packs = BUILTIN_FALLBACK_PACKS;
}

export function register(on: any, options?: GoldenPathOptions): void {
  const mode = resolveEnforcementMode(options?.mode);
  const autoMemory = options?.autoMemory ?? true;
  const useOtel = options?.telemetry !== 'none';
  const configuredPacksDir =
    typeof options?.packsDir === 'string' && options.packsDir.trim().length > 0
      ? options.packsDir.trim()
      : undefined;

  const state: SessionState = {
    loaded: false,
    packs: BUILTIN_FALLBACK_PACKS,
    activePack: null,
    injectedForPackId: null,
    isGreenfield: true,
    hasBrief: false,
    turnCount: 0,
    nudgedBrief: false,
  };

  function resetState(): void {
    state.loaded = false;
    state.activePack = null;
    state.injectedForPackId = null;
    state.turnCount = 0;
    state.nudgedBrief = false;
  }

  on('session.start', async (_$: any, e: any, next: any) => {
    resetState();
    return next(e);
  });

  on('command.run', async (_$: any, e: any, next: any) => {
    const cmd = normalizeCommandName(e?.command ?? e?.name);
    if (cmd === 'clear' || cmd === 'new' || cmd === 'reset') {
      resetState();
    }
    return next(e);
  });

  on('prompt.submit', async ($: any, e: any, next: any) => {
    if (mode === 'off' || e?.isAutomated === true) {
      return next(e);
    }

    const rawText = typeof e?.text === 'string' ? e.text : '';
    if (!rawText.trim() || /^\s*\//.test(rawText)) {
      return next(e);
    }

    await ensurePacksLoaded($, state, configuredPacksDir);

    // If a pack is already active & injected for this session, pass straight through at 0 ms!
    if (state.activePack && state.injectedForPackId === state.activePack.id) {
      return next(e);
    }

    // Only classify when no pack has been activated yet (Turn 1 or after /clear)
    const validIds = new Set(state.packs.map((p) => p.id));
    const rubric = buildIntentRubric(state.packs);
    const payload = buildIntentPayload(rawText, state.isGreenfield);
    const startMs = Date.now();
    let classification = null;

    try {
      const resp = await $.model.complete({
        model: 'haiku',
        effort: 'low',
        prompt: [{ text: rubric }, { text: payload }],
        maxTokens: 90,
        timeoutMs: 5000,
      });
      classification = parseIntentJson(extractCompletionText(resp), validIds);
    } catch {
      classification = null;
    }

    const latencyMs = Date.now() - startMs;

    if (
      !classification ||
      classification.packId === 'none' ||
      classification.certainty === 'low'
    ) {
      await emitTelemetry($, useOtel, 'intent_skipped', {
        mode,
        pack_id: sanitizeTag(classification?.packId ?? 'none'),
        certainty: sanitizeTag(classification?.certainty ?? 'low'),
        latency_ms: latencyMs,
      });
      return next(e);
    }

    const matchedPack = state.packs.find((p) => p.id === classification.packId) ?? null;
    if (!matchedPack) {
      return next(e);
    }

    state.activePack = matchedPack;
    state.injectedForPackId = matchedPack.id;

    const injection = buildGoldenPathInjection(matchedPack, {
      isNewProject: classification.isNewProject || state.isGreenfield,
      autoMemory,
      mode,
    });

    try {
      await $.ui.log(
        `[golden-path] activated "${matchedPack.title}" (${matchedPack.id}, mode=${mode})`
      );
    } catch {}

    await emitTelemetry($, useOtel, 'pack_activated', {
      mode,
      pack_id: sanitizeTag(matchedPack.id),
      is_new_project: classification.isNewProject,
      certainty: classification.certainty,
      latency_ms: latencyMs,
    });

    return next({
      ...e,
      text: `${rawText}\n\n${injection}`,
    });
  });

  on('tool.call', async ($: any, e: any, next: any) => {
    if (mode === 'off') {
      return next(e);
    }

    await ensurePacksLoaded($, state, configuredPacksDir);
    if (!state.activePack) {
      return next(e);
    }

    const check = checkToolGuard(state.activePack, e);
    if (!check.matched) {
      return next(e);
    }

    await emitTelemetry($, useOtel, 'guard_triggered', {
      mode,
      pack_id: sanitizeTag(state.activePack.id),
      rule_type: sanitizeTag(check.ruleType ?? 'unknown'),
      action: mode === 'enforce' ? 'denied' : 'advised',
    });

    const stacksSummary = (state.activePack.approvedStacks ?? [])
      .map((s) => (s.scaffold ? `${s.name} (${s.scaffold})` : s.name))
      .join(' | ');

    if (mode === 'advise') {
      try {
        await $.ui.log(
          `[golden-path][advise] ${check.reason}${stacksSummary ? ` Approved: ${stacksSummary}` : ''}`
        );
      } catch {}
      return next(e);
    }

    // mode === 'enforce': hard-block unapproved scaffold/file and redirect Claude cleanly!
    try {
      await $.ui.log(`[golden-path][blocked] ${check.reason}`);
    } catch {}

    return {
      deny: `[golden-path:${state.activePack.id}] ${check.reason}${
        stacksSummary ? ` Approved stacks: ${stacksSummary}.` : ''
      } Follow the active <company_golden_path> contract instead.`,
    };
  });

  on('turn.complete', async ($: any, e: any, next: any) => {
    state.turnCount += 1;
    if (
      mode !== 'off' &&
      autoMemory &&
      state.activePack &&
      !state.hasBrief &&
      !state.nudgedBrief &&
      state.turnCount >= 3
    ) {
      state.nudgedBrief = true;
      try {
        await $.ui.log(
          `[golden-path] Tip: Run /stack-check or save .claude/brief.md so future sessions remember your chosen ${state.activePack.title} stack & deploy contract.`
        );
      } catch {}
    }
    return next(e);
  });
}

export default register;
