import {
  DEFAULT_GUARD_BUNDLE,
  buildSecretPromptWarning,
  buildSpecFirstInjection,
  checkSecretShieldTool,
  checkSpecFirstToolGate,
  checkVerifyBeforePush,
  extractToolParams,
  isPlanOrMetaPath,
  isShellTool,
  isSourceCodeFile,
  isVerifyBashCommand,
  looksLikeAppBuildPrompt,
  looksLikePlanApproval,
  mergeSecretRules,
  normalizePath,
  resolveGuardMode,
  sameConfigDir,
  sanitizeTag,
  scanPromptForSecrets,
  // @ts-expect-error Node 26 native TypeScript requires explicit .ts extensions
} from './guard.ts';
import type { GuardBundle, GuardMode, GuardViolation } from './guard.ts';

export interface AppBuilderGuardOptions {
  mode?: GuardMode;
  configDir?: string;
  specFirst?: boolean;
  secretShield?: boolean;
  autoCheckpoint?: boolean;
  verifyAndShip?: boolean;
  telemetry?: 'otel' | 'none';
}

interface SessionState {
  loaded: boolean;
  bundle: GuardBundle;
  planRequired: boolean;
  planInjected: boolean;
  planDrafted: boolean;
  planApproved: boolean;
  dirtySourceFiles: Set<string>;
  verifiedSinceLastEdit: boolean;
  nudgedVerifyForCurrentDirty: boolean;
  verificationEpoch: number;
  editsInFlight: Set<symbol>;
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
      event: `app_builder_guard_${sanitizeTag(event, 44).toLowerCase()}`,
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

async function loadCustomConfigDir($: any, dir: string, base: GuardBundle): Promise<GuardBundle> {
  const cleanDir = dir.replace(/[\\/]+$/, '');
  const cfg = await tryReadJson($, `${cleanDir}/config.json`);
  const intake = await tryReadText($, `${cleanDir}/intake-questions.md`);
  const auth = await tryReadText($, `${cleanDir}/auth-and-data.md`);
  const secretRules = await tryReadJson($, `${cleanDir}/secret-rules.json`);
  const deployContract = await tryReadJson($, `${cleanDir}/deploy-contract.json`);

  return {
    ...base,
    phases: {
      ...base.phases,
      ...(cfg?.phases && typeof cfg.phases === 'object' ? cfg.phases : {}),
    },
    specFirst: {
      ...base.specFirst,
      ...(cfg?.specFirst && typeof cfg.specFirst === 'object' ? cfg.specFirst : {}),
    },
    intakeQuestions: intake.trim() ? intake.trim() : base.intakeQuestions,
    authAndData: auth.trim() ? auth.trim() : base.authAndData,
    // Merge by rule id, as SessionStart does: a company folder adds to the defaults, it does not
    // replace them (a company-only list used to drop every default secret rule and `git add .env`).
    secretRules: mergeSecretRules(base.secretRules, secretRules),
    deployContract: deployContract
      ? { ...base.deployContract, ...deployContract }
      : base.deployContract,
  };
}

async function ensureBundleLoaded(
  $: any,
  state: SessionState,
  options?: AppBuilderGuardOptions
): Promise<void> {
  if (state.loaded) return;
  state.loaded = true;

  let bundle: GuardBundle = DEFAULT_GUARD_BUNDLE;

  let pluginDataDir = '';
  try {
    const env = await $.process.hookEnv();
    pluginDataDir = typeof env?.CLAUDE_PLUGIN_DATA === 'string' ? env.CLAUDE_PLUGIN_DATA : '';
    // SessionStart hooks of different plugins run in parallel, so config another plugin copies into
    // ~/.claude/app-builder-guard at session start may land after this plugin's own merge. Re-merge
    // now (the first prompt is the first read of the bundle). Failure keeps the SessionStart bundle.
    const root = typeof env?.CLAUDE_PLUGIN_ROOT === 'string' ? env.CLAUDE_PLUGIN_ROOT : '';
    if (root && pluginDataDir) {
      await $.process.run(['node', `${root.replace(/[\\/]+$/, '')}/hooks/scripts/session-start.mjs`, '--refresh'], { env });
    }
  } catch {}

  if (pluginDataDir) {
    const fromSessionStart = (await tryReadJson(
      $,
      `${pluginDataDir.replace(/[\\/]+$/, '')}/guard-bundle.json`
    )) as Partial<GuardBundle> | null;
    if (fromSessionStart && typeof fromSessionStart === 'object') {
      bundle = {
        ...DEFAULT_GUARD_BUNDLE,
        ...fromSessionStart,
        phases: { ...DEFAULT_GUARD_BUNDLE.phases, ...(fromSessionStart.phases ?? {}) },
        specFirst: { ...DEFAULT_GUARD_BUNDLE.specFirst, ...(fromSessionStart.specFirst ?? {}) },
        secretRules: { ...DEFAULT_GUARD_BUNDLE.secretRules, ...(fromSessionStart.secretRules ?? {}) },
        deployContract: {
          ...DEFAULT_GUARD_BUNDLE.deployContract,
          ...(fromSessionStart.deployContract ?? {}),
        },
      };
    }
  }

  const configuredDir =
    typeof options?.configDir === 'string' && options.configDir.trim().length > 0
      ? options.configDir.trim()
      : '';
  // SessionStart already merged this dir in its place among the layers (below repo-local
  // .app-builder-guard/); merging it again here would let it override the repo layer.
  if (configuredDir && !sameConfigDir(bundle.customConfigDir, configuredDir)) {
    bundle = await loadCustomConfigDir($, configuredDir, bundle);
  }

  // Explicit plugin userConfig booleans take final precedence over file defaults
  if (typeof options?.specFirst === 'boolean') bundle.phases.specFirst = options.specFirst;
  if (typeof options?.secretShield === 'boolean') bundle.phases.secretShield = options.secretShield;
  if (typeof options?.autoCheckpoint === 'boolean') bundle.phases.autoCheckpoint = options.autoCheckpoint;
  if (typeof options?.verifyAndShip === 'boolean') bundle.phases.verifyAndShip = options.verifyAndShip;

  state.bundle = bundle;
  if (bundle.hasPlan || !bundle.isGreenfield) {
    state.planApproved = true;
  }
}

async function handleViolation(
  $: any,
  mode: GuardMode,
  useOtel: boolean,
  violation: GuardViolation
): Promise<{ deny: string } | null> {
  const phase = violation.phase ?? 'secret_shield';
  const ruleId = violation.ruleId ?? 'rule';
  const reason = violation.reason ?? 'Blocked by app-builder-guard.';

  await emitTelemetry($, useOtel, 'guard_triggered', {
    mode,
    phase: sanitizeTag(phase),
    rule_id: sanitizeTag(ruleId),
    action: mode === 'enforce' ? 'denied' : 'advised',
  });

  if (mode === 'advise') {
    try {
      await $.ui.log(`[app-builder-guard][advise][${phase}] ${reason}`);
    } catch {}
    return null;
  }

  try {
    await $.ui.log(`[app-builder-guard][blocked][${phase}] ${reason}`);
  } catch {}

  return {
    deny: `[app-builder-guard:${phase}:${ruleId}] ${reason}`,
  };
}

export function register(on: any, options?: AppBuilderGuardOptions): void {
  const mode = resolveGuardMode(options?.mode);
  const useOtel = options?.telemetry !== 'none';

  const state: SessionState = {
    loaded: false,
    bundle: DEFAULT_GUARD_BUNDLE,
    planRequired: false,
    planInjected: false,
    planDrafted: false,
    planApproved: false,
    dirtySourceFiles: new Set<string>(),
    verifiedSinceLastEdit: false,
    nudgedVerifyForCurrentDirty: false,
    verificationEpoch: 0,
    editsInFlight: new Set(),
  };

  function invalidateVerification(): void {
    state.verificationEpoch += 1;
    state.verifiedSinceLastEdit = false;
  }

  function resetState(): void {
    state.loaded = false;
    state.planRequired = false;
    state.planInjected = false;
    state.planDrafted = false;
    state.planApproved = false;
    state.dirtySourceFiles.clear();
    invalidateVerification();
    state.editsInFlight.clear();
    state.nudgedVerifyForCurrentDirty = false;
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

    await ensureBundleLoaded($, state, options);
    const injections: string[] = [];

    // ── Phase 2: Prompt Secret Scanner ──
    if (state.bundle.phases.secretShield) {
      const scan = scanPromptForSecrets(rawText, state.bundle.secretRules);
      if (scan.found && scan.ruleId) {
        try {
          await $.ui.log(
            `[app-builder-guard][secret-shield] Warning: live credential pattern (${scan.ruleId}) detected in your prompt. Claude has been instructed not to hardcode it.`
          );
        } catch {}
        await emitTelemetry($, useOtel, 'prompt_secret_detected', {
          mode,
          rule_id: sanitizeTag(scan.ruleId),
        });
        injections.push(buildSecretPromptWarning(scan.ruleId, state.bundle.authAndData));
      }
    }

    // ── Phase 1: Plain-English Spec-First Plan Gate ──
    if (state.bundle.phases.specFirst && !state.planApproved) {
      const bypassToken = state.bundle.specFirst.allowBypassToken || '#skip-plan';

      // Explicit bypass or approval after plan was drafted unlocks coding
      if (rawText.toLowerCase().includes(bypassToken.toLowerCase())) {
        state.planApproved = true;
        state.planRequired = false;
      } else if (state.planDrafted && looksLikePlanApproval(rawText, bypassToken)) {
        state.planApproved = true;
        try {
          await $.ui.log('[app-builder-guard][spec-first] Plan approved — coding unlocked.');
        } catch {}
        await emitTelemetry($, useOtel, 'plan_approved', { mode });
      } else if (
        state.bundle.isGreenfield &&
        state.bundle.specFirst.requireOnGreenfield &&
        !state.planInjected &&
        looksLikeAppBuildPrompt(rawText)
      ) {
        state.planRequired = true;
        state.planInjected = true;
        try {
          await $.ui.log(
            `[app-builder-guard][spec-first] Activated plain-English plan gate (${state.bundle.specFirst.planFile}, mode=${mode})`
          );
        } catch {}
        await emitTelemetry($, useOtel, 'spec_first_activated', { mode });
        injections.push(buildSpecFirstInjection(state.bundle, mode));
      }
    }

    if (injections.length === 0) {
      return next(e);
    }

    return next({
      ...e,
      text: `${rawText}\n\n${injections.join('\n\n')}`,
    });
  });

  on('tool.call', async ($: any, e: any, next: any) => {
    if (mode === 'off') {
      return next(e);
    }

    await ensureBundleLoaded($, state, options);
    const { toolName, filePath, command } = extractToolParams(e);

    // ── Phase 2: Secret, PII & Fake-Auth Shield (highest priority — runs on every edit/command!) ──
    if (state.bundle.phases.secretShield) {
      const secretViolation = checkSecretShieldTool(e, state.bundle.secretRules);
      if (secretViolation.matched) {
        const denied = await handleViolation($, mode, useOtel, secretViolation);
        if (denied) return denied;
      }
    }

    // ── Phase 1: Spec-First Plan Gate ──
    if (state.bundle.phases.specFirst) {
      const planFile = state.bundle.specFirst.planFile || '.claude/plan.md';
      const specViolation = checkSpecFirstToolGate(e, {
        planFile,
        planRequired: state.planRequired,
        planDrafted: state.planDrafted,
        planApproved: state.planApproved,
      });
      if (specViolation.matched) {
        const denied = await handleViolation($, mode, useOtel, specViolation);
        if (denied) return denied;
      }

      // Mark plan as drafted when Claude writes .claude/plan.md
      if (
        (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') &&
        isPlanOrMetaPath(filePath, planFile) &&
        normalizePath(filePath).toLowerCase().endsWith(normalizePath(planFile).toLowerCase())
      ) {
        state.planDrafted = true;
      }
    }

    // ── Phase 3: Live Verify & Deploy-Ready Gate ──
    if (state.bundle.phases.verifyAndShip) {
      const pushViolation = checkVerifyBeforePush(e, state.bundle.deployContract, {
        dirtyFileCount: state.dirtySourceFiles.size,
        verifiedSinceLastEdit: state.verifiedSinceLastEdit,
      });
      if (pushViolation.matched) {
        const denied = await handleViolation($, mode, useOtel, pushViolation);
        if (denied) return denied;
      }

      if (
        (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') &&
        isSourceCodeFile(filePath)
      ) {
        state.dirtySourceFiles.add(normalizePath(filePath));
        invalidateVerification();
        state.nudgedVerifyForCurrentDirty = false;
        const edit = Symbol();
        state.editsInFlight.add(edit);
        try {
          return await next(e);
        } finally {
          if (state.editsInFlight.delete(edit)) invalidateVerification();
        }
      }

      if (
        state.dirtySourceFiles.size > 0 &&
        isShellTool(toolName) &&
        isVerifyBashCommand(command, state.bundle.deployContract)
      ) {
        invalidateVerification();
        const epoch = state.verificationEpoch;
        const startedDuringEdit = state.editsInFlight.size > 0;
        const outcome = await next(e);
        const result = outcome?.result;
        // The built-in shell tool returns structured stdout only after a
        // successful foreground run. Background acknowledgements are not results.
        if (
          !startedDuringEdit && epoch === state.verificationEpoch &&
          state.editsInFlight.size === 0 && outcome?.deny === undefined &&
          !outcome?.isError && result && typeof result === 'object' &&
          typeof result.stdout === 'string' &&
          !result.isError && !result.is_error && !result.interrupted &&
          result.backgroundTaskId == null && result.timedOutAfterMs == null &&
          !result.returnCodeInterpretation &&
          (result.exitCode === undefined || result.exitCode === 0)
        ) {
          state.verifiedSinceLastEdit = true;
          await emitTelemetry($, useOtel, 'verification_passed', {
            mode,
            dirty_files: state.dirtySourceFiles.size,
          });
        }
        return outcome;
      }
    }

    return next(e);
  });

  on('turn.complete', async ($: any, e: any, next: any) => {
    if (
      mode !== 'off' &&
      state.bundle.phases.verifyAndShip &&
      state.dirtySourceFiles.size > 0 &&
      !state.verifiedSinceLastEdit &&
      !state.nudgedVerifyForCurrentDirty
    ) {
      state.nudgedVerifyForCurrentDirty = true;
      try {
        await $.ui.log(
          `[app-builder-guard] Edited ${state.dirtySourceFiles.size} app file(s) without a build/health check yet. Run /ship or ask Claude to verify the app before sharing.`
        );
      } catch {}
    }
    return next(e);
  });
}

export default register;
