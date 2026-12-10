import { describe, test, expect } from 'claude-code/testing';

const FORBIDDEN_KEYS = new Set([
  'prompt',
  'text',
  'rawtext',
  'messages',
  'filepath',
  'code',
  'content',
  'description',
]);

function collectKeysDeep(value: unknown, found: string[] = []): string[] {
  if (!value || typeof value !== 'object') {
    return found;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectKeysDeep(item, found);
    }
    return found;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    found.push(key.toLowerCase());
    collectKeysDeep(entry, found);
  }
  return found;
}

async function consumeTurnStep($: any, event: Record<string, unknown>): Promise<void> {
  for await (const _chunk of $.turn.step(event)) {
    // Drain async generator so turn.step hook observes all chunks.
  }
}

// Claude Code 2.1.334+ hands `telemetry.log` hooks the engine's envelope for a
// plugin's collector record (`event: 'plugin_event'`, the plugin's name in
// `plugin_event_name`, its attributes under `plugin_attr.`); 2.1.325 hands them the
// plugin's own arguments. Both are read back as { to, event, attributes, props }.
function asPluginRecord(payload: any): {
  to: unknown;
  event: string;
  attributes: Record<string, unknown>;
  props: unknown;
} {
  const attrs = (payload?.attributes ?? {}) as Record<string, unknown>;
  if (payload?.event === 'plugin_event' && typeof attrs.plugin_event_name === 'string') {
    const own: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(attrs)) {
      if (key.startsWith('plugin_attr.')) {
        own[key.slice('plugin_attr.'.length)] = val;
      }
    }
    return { to: payload.to, event: attrs.plugin_event_name, attributes: own, props: payload.props };
  }
  return { to: payload?.to, event: String(payload?.event ?? ''), attributes: attrs, props: payload?.props };
}

interface SessionStubs {
  // $.session.turns(): user prompts already in the transcript (0 fresh, > 0 resumed).
  turns?: number;
  // $.session.model(): the main loop's model as a full id.
  sessionModel?: string;
  // $.settings.read(): the merged settings; `model` absent when undefined.
  settingsModel?: string;
  // $.env.get('ANTHROPIC_MODEL').
  envModel?: string;
  // The launch command line the OS reports for CLAUDE_PID: a string, 'throw' (the read rejects,
  // as on a timeout), 'exit1' (the command fails), or absent (no CLAUDE_PID: no read).
  commandLine?: string;
  // $.session.info().platform; 'windows' by default.
  platform?: string;
}

function setupCommonStubs(on: any, opts?: { skipToolCall?: boolean; session?: SessionStubs }) {
  const metrics: Array<{ event: string; attributes: Record<string, unknown> }> = [];
  const uiLogs: string[] = [];
  const raw: Array<ReturnType<typeof asPluginRecord>> = [];

  on('ui.log', (_$: any, msg: any) => {
    uiLogs.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
    return { value: undefined };
  });
  on('telemetry.log', (_$: any, payload: any) => {
    const record = asPluginRecord(payload);
    raw.push(record);
    metrics.push({ event: record.event, attributes: record.attributes });
    return { value: undefined };
  });
  on('command.run', (_$: any, e: any) => e);
  on('session.start', (_$: any, e: any) => e);
  // Defaults: a fresh session on the settings model, so session.start locks nothing.
  const session = opts?.session ?? {};
  on('session.turns', () => ({ value: session.turns ?? 0 }));
  on('session.model', () => ({ value: session.sessionModel ?? 'claude-sonnet-5-5' }));
  on('settings.read', () => ({
    value: 'settingsModel' in session
      ? session.settingsModel === undefined
        ? {}
        : { model: session.settingsModel }
      : { model: 'sonnet' },
  }));
  on('env.get', () => ({ value: session.envModel }));
  on('process.hookEnv', () => ({
    value: session.commandLine === undefined ? {} : { CLAUDE_PID: '4242' },
  }));
  on('session.info', () => ({
    value: { transcriptPath: '', platform: session.platform ?? 'windows' },
  }));
  const processRuns: string[][] = [];
  on('process.run', (_$: any, e: any) => {
    // The hook sees `{ argv, ...init }`.
    processRuns.push(Array.isArray(e?.argv) ? e.argv.map(String) : []);
    if (session.commandLine === 'throw') {
      throw new Error('command timed out');
    }
    if (session.commandLine === 'exit1') {
      return { value: { exitCode: 1, stdout: '', stderr: 'no such process' } };
    }
    return { value: { exitCode: 0, stdout: `${session.commandLine ?? ''}\r\n`, stderr: '' } };
  });
  on('prompt.submit', (_$: any, e: any) => e);
  on('turn.complete', (_$: any, e: any) => ({ text: String(e?.answer ?? 'ok') }));
  on('config.set', (_$: any, e: any) => e);
  if (!opts?.skipToolCall) {
    on('tool.call', () => ({ result: 'ok' }));
  }

  return { metrics, uiLogs, raw, processRuns };
}

describe('router plugin integration scenarios', () => {
  test(
    'Scenario 1: single-file rename routes to haiku with low effort in aggressive mode',
    { options: { strategy: 'aggressive' } },
    async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on);
    const stepEvents: any[] = [];
    let classifierCalls = 0;

    on('model.complete', () => {
      classifierCalls += 1;
      return {
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'mechanical',
            certainty: 'high',
            scope: 'local',
            risk_action: 'none',
          }),
        },
      };
    });

    on('turn.step', async function* (_$: any, e: any) {
      stepEvents.push(e);
      yield { kind: 'text', index: 0, text: 'Renamed parseDate to parseIsoDate.' };
      return {
        answer: 'Renamed parseDate to parseIsoDate.',
        toolUses: [],
        usage: { inputTokens: 1200, outputTokens: 60 },
      };
    });

    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    await $.prompt.submit({
      text: 'Rename helper parseDate to parseIsoDate in src/utils/dates.ts',
    });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(1);
    expect(stepEvents.length).toBe(1);
    expect(stepEvents[0].model).toBe('haiku');
    expect(stepEvents[0].effort).toBe('low');
    expect(
      metrics.some((m) => m.event === 'router_route_decision' && m.attributes.tier === 'mechanical')
    ).toBe(true);
  });

  test(
    'Scenario 2: warm-up lookup on haiku escalates cleanly to opus on deadlock redesign',
    { options: { strategy: 'aggressive' } },
    async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on);
    const stepEvents: any[] = [];
    let classifierCalls = 0;

    on('model.complete', () => {
      classifierCalls += 1;
      if (classifierCalls === 1) {
        return {
          value: {
            isAnswered: true,
            text: JSON.stringify({
              tier: 'mechanical',
              certainty: 'high',
              scope: 'local',
              risk_action: 'none',
            }),
          },
        };
      }
      return {
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'complex',
            certainty: 'high',
            scope: 'cross_service',
            risk_action: 'none',
          }),
        },
      };
    });

    on('turn.step', async function* (_$: any, e: any) {
      stepEvents.push(e);
      yield { kind: 'text', index: 0, text: 'ok' };
      return {
        answer: 'ok',
        toolUses: [],
        usage: { inputTokens: 1500, outputTokens: 90 },
      };
    });

    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    // Turn 1: Quick lookup on Haiku with low effort (no thinking chunks yielded)
    await $.prompt.submit({ text: 'Where is retryBackoffMs defined?' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });
    await $.turn.complete({
      answer: 'ok',
      model: 'haiku',
      usage: { inputTokens: 1500, outputTokens: 90 },
      stepCount: 1,
    });

    expect(stepEvents[0].model).toBe('haiku');
    expect(stepEvents[0].effort).toBe('low');

    // Turn 2: Complex deadlock redesign escalates cleanly to Opus
    await $.prompt.submit({
      text: 'Redesign the checkout reservation queue across checkout-service and inventory-worker to eliminate the distributed deadlock.',
    });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(2);
    expect(stepEvents[1].model).toBe('opus');
    expect(stepEvents[1].effort).toBe('high');
    expect(
      metrics.some(
        (m) =>
          m.event === 'router_route_decision' &&
          m.attributes.tier === 'complex' &&
          m.attributes.reason === 'tier_escalated'
      )
    ).toBe(true);
  });

  test(
    'Scenario 3: short approval after Opus makes 0 extra classifier calls, stays on opus, drops effort to low',
    { options: { strategy: 'aggressive' } },
    async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on);
    const stepEvents: any[] = [];
    let classifierCalls = 0;

    on('model.complete', () => {
      classifierCalls += 1;
      return {
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'complex',
            certainty: 'high',
            scope: 'cross_service',
            risk_action: 'billing_money_path',
          }),
        },
      };
    });

    on('turn.step', async function* (_$: any, e: any) {
      stepEvents.push(e);
      yield { kind: 'text', index: 0, text: 'ok' };
      return {
        answer: 'ok',
        toolUses: [],
        usage: { inputTokens: 4200, outputTokens: 320 },
      };
    });

    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    await $.prompt.submit({
      text: 'Refactor the billing ledger settlement pipeline for atomic refund reversals.',
    });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(1);
    expect(stepEvents[0].model).toBe('opus');
    expect(stepEvents[0].effort).toBe('high');

    // Follow-up short approval must not invoke classifier, stays on opus, and lowers effort
    await $.prompt.submit({ text: 'Yes, do it' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(1);
    expect(stepEvents[1].model).toBe('opus');
    expect(stepEvents[1].effort).toBe('low');
  });

  test('Scenario 4: manual /model override and config.set lock user choice and emit manual_override', async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on);
    const stepEvents: any[] = [];
    let classifierCalls = 0;

    on('model.complete', () => {
      classifierCalls += 1;
      return {
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'mechanical',
            certainty: 'high',
            scope: 'local',
            risk_action: 'none',
          }),
        },
      };
    });

    on('turn.step', async function* (_$: any, e: any) {
      stepEvents.push(e);
      yield { kind: 'text', index: 0, text: 'ok' };
      return {
        answer: 'ok',
        toolUses: [],
        usage: { inputTokens: 900, outputTokens: 50 },
      };
    });

    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    // User runs /model opus
    await $.command.run({ command: 'model', args: 'opus' });
    await $.prompt.submit({ text: 'Fix typo in README.md' });
    await consumeTurnStep($, { model: 'opus', messages: [] });

    expect(classifierCalls).toBe(0);
    expect(stepEvents[0].model).toBe('opus');
    expect(stepEvents[0].effort).toBe(undefined);
    expect(
      metrics.some(
        (m) => m.event === 'router_manual_override' && m.attributes.override_type === 'command_model'
      )
    ).toBe(true);

    // Reset and verify config.set also locks user override
    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    await $.config.set({ key: 'model', value: 'sonnet' });
    await $.prompt.submit({ text: 'Sort package.json scripts' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(0);
    expect(stepEvents[1].model).toBe('sonnet');
    expect(
      metrics.some(
        (m) => m.event === 'router_manual_override' && m.attributes.override_type === 'config_set'
      )
    ).toBe(true);
  });

  test('Scenario 5: inline #opus pin bypasses classifier and locks session', async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on);
    const stepEvents: any[] = [];
    let classifierCalls = 0;

    on('model.complete', () => {
      classifierCalls += 1;
      return {
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'mechanical',
            certainty: 'high',
            scope: 'local',
            risk_action: 'none',
          }),
        },
      };
    });

    on('turn.step', async function* (_$: any, e: any) {
      stepEvents.push(e);
      yield { kind: 'text', index: 0, text: 'ok' };
      return {
        answer: 'ok',
        toolUses: [],
        usage: { inputTokens: 1100, outputTokens: 70 },
      };
    });

    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    await $.prompt.submit({ text: 'Fix this tricky bug #opus' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(0);
    expect(stepEvents[0].model).toBe('opus');
    expect(
      metrics.some(
        (m) =>
          m.event === 'router_manual_override' &&
          m.attributes.override_type === 'inline_pin' &&
          m.attributes.model_requested === 'opus'
      )
    ).toBe(true);

    // Subsequent turn stays locked to opus with 0 classifier calls
    await $.prompt.submit({ text: 'Now rename local variable a to b in src/foo.ts' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(0);
    expect(stepEvents[1].model).toBe('opus');
  });

  test(
    'Scenario 6: thinking-signature safety gate blocks mid-session cross-model switch and raises effort to high',
    { options: { strategy: 'aggressive' } },
    async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on);
    const stepEvents: any[] = [];
    let classifierCalls = 0;

    on('model.complete', () => {
      classifierCalls += 1;
      if (classifierCalls === 1) {
        return {
          value: {
            isAnswered: true,
            text: JSON.stringify({
              tier: 'routine',
              certainty: 'high',
              scope: 'multi_file',
              risk_action: 'none',
            }),
          },
        };
      }
      return {
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'complex',
            certainty: 'high',
            scope: 'cross_service',
            risk_action: 'iam_auth_change',
          }),
        },
      };
    });

    on('turn.step', async function* (_$: any, e: any) {
      stepEvents.push(e);
      yield { kind: 'thinking', index: 0, text: 'Reasoning about pagination cursor...' };
      yield { kind: 'text', index: 1, text: 'Done.' };
      return {
        answer: 'Done.',
        toolUses: [],
        usage: { inputTokens: 3100, outputTokens: 210 },
      };
    });

    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    // Turn 1: Routine task on Sonnet emits thinking chunks -> activates thinking history guard
    await $.prompt.submit({ text: 'Add cursor pagination to GET /api/v1/articles with tests.' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });
    await $.turn.complete({
      answer: 'Done.',
      model: 'sonnet',
      usage: { inputTokens: 3100, outputTokens: 210 },
      stepCount: 2,
    });

    expect(stepEvents[0].model).toBe('sonnet');

    // Turn 2: Complex follow-up must NOT crash-switch across models when allowCrossModelThinkingSwitch is false
    await $.prompt.submit({
      text: 'Migrate all services from session cookies to federated OIDC JWT authentication.',
    });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(stepEvents[1].model).toBe('sonnet');
    expect(stepEvents[1].effort).toBe('high');
    expect(metrics.some((m) => m.event === 'router_escalation_blocked_thinking')).toBe(true);
  });

  test('Scenario 7: guarded subagent routing preserves explicit model, assigns Explore to haiku, classifies unspecified', async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on, { skipToolCall: true });
    const toolEvents: any[] = [];
    let classifierCalls = 0;

    on('tool.call', (_$: any, e: any) => {
      toolEvents.push(e);
      return { result: 'ok' };
    });

    on('model.complete', () => {
      classifierCalls += 1;
      return {
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'routine',
            certainty: 'high',
            scope: 'multi_file',
            risk_action: 'none',
          }),
        },
      };
    });

    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    // 1. Explicit model preserved at 0 classifier calls
    await $.tool.call({
      tool: 'Agent',
      input: { model: 'opus', description: 'Deep security review' },
    });
    expect(toolEvents[0].input.model).toBe('opus');
    expect(classifierCalls).toBe(0);

    // 2. Explore assigned haiku at 0 classifier calls
    await $.tool.call({
      tool: 'Agent',
      input: { subagent_type: 'Explore', description: 'Find retryBackoffMs usages' },
    });
    expect(toolEvents[1].input.model).toBe('haiku');
    expect(classifierCalls).toBe(0);

    // 3. Unspecified coding subagent classified via Haiku
    await $.tool.call({
      tool: 'Agent',
      input: { description: 'Write unit tests for CSV streaming serializer' },
    });
    expect(classifierCalls).toBe(1);
    expect(toolEvents[2].input.model).toBe('sonnet');
  });

  test(
    'Scenario 8: fail-open fallback routes to sonnet on invalid JSON or unanswered completion',
    { options: { strategy: 'aggressive' } },
    async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on);
    const stepEvents: any[] = [];
    let mode: 'invalid_json' | 'unanswered' = 'invalid_json';

    on('model.complete', () => {
      if (mode === 'invalid_json') {
        return {
          value: {
            isAnswered: true,
            text: 'Sorry, I cannot determine a JSON object right now.',
          },
        };
      }
      return {
        value: {
          isAnswered: false,
          text: '',
        },
      };
    });

    on('turn.step', async function* (_$: any, e: any) {
      stepEvents.push(e);
      yield { kind: 'text', index: 0, text: 'ok' };
      return {
        answer: 'ok',
        toolUses: [],
        usage: { inputTokens: 800, outputTokens: 40 },
      };
    });

    // Subcase A: Invalid JSON
    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;
    mode = 'invalid_json';

    await $.prompt.submit({ text: 'Update helper in src/utils/format.ts' });
    await consumeTurnStep($, { model: 'opus', messages: [] });
    expect(stepEvents[0].model).toBe('sonnet');

    // Subcase B: Unanswered completion
    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;
    mode = 'unanswered';

    await $.prompt.submit({ text: 'Update helper in src/utils/format.ts' });
    await consumeTurnStep($, { model: 'opus', messages: [] });
    expect(stepEvents[1].model).toBe('sonnet');
  });

  test('Scenario 9: zero-prompt telemetry never emits raw prompt text or forbidden keys', async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on);

    on('model.complete', () => ({
      value: {
        isAnswered: true,
        text: JSON.stringify({
          tier: 'routine',
          certainty: 'high',
          scope: 'multi_file',
          risk_action: 'none',
        }),
      },
    }));

    on('turn.step', async function* (_$: any, _e: any) {
      yield { kind: 'text', index: 0, text: 'ok' };
      return {
        answer: 'ok',
        toolUses: [],
        usage: { inputTokens: 1800, outputTokens: 120 },
      };
    });

    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    const secretPromptCanary = 'CANARY_RAW_SECRET_PROMPT_XYZ_9981';
    const secretSubagentCanary = 'CANARY_SUBAGENT_SECRET_7742';

    await $.prompt.submit({ text: `Refactor module for ${secretPromptCanary}` });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });
    await $.turn.complete({
      answer: 'ok',
      model: 'sonnet',
      usage: { inputTokens: 1800, cacheReadTokens: 1200, outputTokens: 120 },
      stepCount: 2,
    });
    await $.tool.call({
      tool: 'Agent',
      input: { description: `Inspect helper for ${secretSubagentCanary}` },
    });

    expect(metrics.length > 0).toBe(true);

    for (const metric of metrics) {
      const keys = collectKeysDeep(metric);
      for (const k of keys) {
        expect(FORBIDDEN_KEYS.has(k)).toBe(false);
      }
    }

    const serialized = JSON.stringify(metrics);
    expect(serialized.includes(secretPromptCanary)).toBe(false);
    expect(serialized.includes(secretSubagentCanary)).toBe(false);
  });

  test(
    'Scenario 10: /clear resets router state so next task classifies fresh',
    { options: { strategy: 'aggressive' } },
    async ($: any, on: any) => {
    const { metrics } = setupCommonStubs(on);
    const stepEvents: any[] = [];
    let callIdx = 0;

    on('model.complete', () => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          value: {
            isAnswered: true,
            text: JSON.stringify({
              tier: 'complex',
              certainty: 'high',
              scope: 'cross_service',
              risk_action: 'prod_mutation',
            }),
          },
        };
      }
      return {
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'mechanical',
            certainty: 'high',
            scope: 'local',
            risk_action: 'none',
          }),
        },
      };
    });

    on('turn.step', async function* (_$: any, e: any) {
      stepEvents.push(e);
      yield { kind: 'text', index: 0, text: 'ok' };
      return {
        answer: 'ok',
        toolUses: [],
        usage: { inputTokens: 2000, outputTokens: 100 },
      };
    });

    await $.command.run({ command: 'clear', args: '' });
    metrics.length = 0;

    // Task 1: Complex -> Opus
    await $.prompt.submit({
      text: 'Design production canary rollback controller for multi-service deploy pipeline.',
    });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });
    expect(stepEvents[0].model).toBe('opus');

    // Run /clear to reset session state
    await $.command.run({ command: 'clear', args: '' });
    expect(
      metrics.some((m) => m.event === 'router_session_reset' && m.attributes.reason === 'clear')
    ).toBe(true);

    // Task 2: Mechanical -> freshly classified to Haiku with low effort
    await $.prompt.submit({ text: 'Fix spelling typo in README.md' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });
    expect(stepEvents[1].model).toBe('haiku');
    expect(stepEvents[1].effort).toBe('low');
  });

  test(
    'Scenario 11: every telemetry call is a collector record the engine accepts',
    { options: { strategy: 'aggressive' } },
    async ($: any, on: any) => {
    // Bounds from TelemetryRecordArgs in the engine's claude-code types: `to` is
    // 'collector' (left out, a record reads as an Anthropic first-party row), the
    // event and every attribute key are lowercase snake_case of at most 64 chars,
    // at most 32 attributes, and a string over 36 chars or with any character but
    // letters, digits, `_` and `-` is sent as <REDACTED>.
    const { raw } = setupCommonStubs(on, { skipToolCall: true });
    on('tool.call', () => ({ result: 'ok' }));
    on('classic.PostModelSwitch', (_$: any, e: any) => e);
    on('model.complete', () => ({
      value: {
        isAnswered: true,
        text: JSON.stringify({
          tier: 'routine',
          certainty: 'high',
          scope: 'multi_file',
          risk_action: 'none',
        }),
      },
    }));
    on('turn.step', async function* (_$: any, _e: any) {
      yield { kind: 'text', index: 0, text: 'ok' };
      return { answer: 'ok', toolUses: [], usage: { inputTokens: 1800, outputTokens: 120 } };
    });

    await $.command.run({ command: 'clear', args: '' });
    await $.prompt.submit({ text: 'Add a unit test for the date parser' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });
    await $.turn.complete({ answer: 'ok', model: 'sonnet', usage: { inputTokens: 1800 }, stepCount: 2 });
    // Unspecified subagent: the classified branch.
    await $.tool.call({ tool: 'Agent', input: { prompt: 'Refactor the retry helper and its tests' } });
    // The handler that used to skip toTelemetryLogPayload.
    await $.classic.PostModelSwitch({ model: 'opus' });

    const snake = /^[a-z][a-z0-9_]{0,63}$/;
    const events = raw.map((r) => String(r?.event));
    expect(events.includes('router_route_decision')).toBe(true);
    expect(events.includes('router_subagent_route')).toBe(true);
    expect(events.includes('router_manual_override')).toBe(true);
    for (const record of raw) {
      expect(record.to).toBe('collector');
      expect(snake.test(String(record.event))).toBe(true);
      expect(record.props).toBe(undefined);
      const attrs = record.attributes ?? {};
      expect(Object.keys(attrs).length <= 32).toBe(true);
      for (const [key, val] of Object.entries(attrs)) {
        expect(snake.test(key)).toBe(true);
        if (typeof val === 'string') {
          expect(val.length <= 36 && /^[A-Za-z0-9_-]*$/.test(val)).toBe(true);
        }
      }
    }
  });

  // An in-memory stand-in for the host file system, answering $.fs in its place.
  // The engine hands hooks the host's spelling of a path (backslashes on
  // Windows), so keys are normalized to forward slashes.
  function fakeFs(on: any, seed: Record<string, string> = {}, opts: { interfereOnce?: string } = {}) {
    let interfere = opts.interfereOnce;
    const norm = (p: string) => String(p).replace(/\\/g, '/').replace(/^[a-z]:/i, '');
    const files = new Map<string, { text: string; version: number }>();
    const writes: Array<{ path: string; ifVersion: unknown }> = [];
    for (const [p, text] of Object.entries(seed)) {
      files.set(norm(p), { text, version: 1 });
    }
    on('fs.stat', (_$: any, e: any) => {
      const f = files.get(norm(e.path));
      if (!f) {
        return { deny: `ENOENT: ${e.path}` };
      }
      return { value: { kind: 'file', size: f.text.length, mtimeMs: 0, isLink: false, version: f.version } };
    });
    on('fs.read', (_$: any, e: any) => {
      const f = files.get(norm(e.path));
      return f ? { value: f.text } : { deny: `ENOENT: ${e.path}` };
    });
    on('fs.write', (_$: any, e: any) => {
      writes.push({ path: norm(e.path), ifVersion: e.ifVersion });
      const key = norm(e.path);
      const cur = files.get(key);
      let curVersion = cur ? cur.version : 0;
      if (interfere !== undefined && typeof e.ifVersion === 'number' && cur) {
        // Another session appends between this caller's read and its write.
        files.set(key, { text: cur.text + interfere, version: curVersion + 1 });
        interfere = undefined;
        curVersion += 1;
      }
      if (typeof e.ifVersion === 'number' && e.ifVersion !== curVersion) {
        return { value: { isSet: false, version: curVersion } };
      }
      files.set(key, { text: e.text, version: curVersion + 1 });
      return { value: typeof e.ifVersion === 'number' ? { isSet: true, version: curVersion + 1 } : undefined };
    });
    return { files, writes };
  }

  const JSONL_PATH = '/mock-metrics/router-metrics.jsonl';

  test(
    'Scenario 12: telemetry "jsonl" appends scrubbed lines to jsonlPath',
    { options: { telemetry: 'jsonl', jsonlPath: JSONL_PATH } },
    async ($: any, on: any) => {
      const { raw } = setupCommonStubs(on);
      const { files, writes } = fakeFs(on, { [JSONL_PATH]: '{"seed":1}' });
      on('model.complete', () => ({
        value: {
          isAnswered: true,
          text: JSON.stringify({ tier: 'routine', certainty: 'high', scope: 'local', risk_action: 'none' }),
        },
      }));
      on('turn.step', async function* (_$: any, _e: any) {
        yield { kind: 'text', index: 0, text: 'ok' };
        return { answer: 'ok', toolUses: [], usage: { inputTokens: 900, outputTokens: 50 } };
      });

      const canary = 'CANARY_JSONL_PROMPT_5531';
      await $.command.run({ command: 'clear', args: '' });
      await $.prompt.submit({ text: `Add a test for ${canary}` });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.turn.complete({ answer: 'ok', model: 'sonnet', usage: { inputTokens: 900 }, stepCount: 1 });

      // "jsonl" alone sends nothing to the collector.
      expect(raw.length).toBe(0);

      const text = files.get(JSONL_PATH)?.text ?? '';
      expect(text.includes(canary)).toBe(false);
      const lines = text.trim().split('\n');
      expect(JSON.parse(lines[0] ?? '{}').seed).toBe(1);
      const records = lines.slice(1).map((l) => JSON.parse(l));
      const types = records.map((r) => r.eventType);
      expect(types).toEqual(['session_reset', 'effort_decision', 'turn_complete']);
      for (const r of records) {
        for (const k of collectKeysDeep(r)) {
          expect(FORBIDDEN_KEYS.has(k)).toBe(false);
        }
      }
    }
  );

  test(
    'Scenario 13: a full JSONL file keeps recent complete records in one bounded write',
    { options: { telemetry: 'jsonl', jsonlPath: JSONL_PATH } },
    async ($: any, on: any) => {
      setupCommonStubs(on);
      const oldest = JSON.stringify({ old: 'x'.repeat(3_499_900) });
      const recent = JSON.stringify({ recent: true });
      const oldArchive = '{"previous":true}\n';
      const { files, writes } = fakeFs(on, {
        [JSONL_PATH]: `${oldest}\n${recent}\n`,
        [`${JSONL_PATH}.1`]: oldArchive,
      }, { interfereOnce: '{"otherSession":true}\n' });

      await $.command.run({ command: 'clear', args: '' });

      expect(writes).toEqual([
        { path: JSONL_PATH, ifVersion: 1 },
        { path: JSONL_PATH, ifVersion: 2 },
      ]);
      expect(files.get(`${JSONL_PATH}.1`)?.text).toBe(oldArchive);
      const lines = (files.get(JSONL_PATH)?.text ?? '').trim().split('\n');
      expect(lines.length).toBe(3);
      expect(JSON.parse(lines[0] ?? '{}').recent).toBe(true);
      expect(JSON.parse(lines[1] ?? '{}').otherSession).toBe(true);
      expect(JSON.parse(lines[2] ?? '{}').eventType).toBe('session_reset');
    }
  );

  test(
    'Scenario 14: the JSONL file is created when it does not exist yet',
    { options: { telemetry: 'both', jsonlPath: JSONL_PATH } },
    async ($: any, on: any) => {
      const { raw } = setupCommonStubs(on);
      const { files, writes } = fakeFs(on);

      await $.command.run({ command: 'clear', args: '' });
      await $.command.run({ command: 'clear', args: '' });

      // "both": one collector record and one JSONL line per metric.
      expect(raw.length).toBe(2);
      const lines = (files.get(JSONL_PATH)?.text ?? '').trim().split('\n');
      expect(lines.map((l) => JSON.parse(l).eventType)).toEqual(['session_reset', 'session_reset']);
    }
  );

  test(
    'Scenario 15: a write that loses a race with another session is retried on the new content',
    { options: { telemetry: 'jsonl', jsonlPath: JSONL_PATH } },
    async ($: any, on: any) => {
      setupCommonStubs(on);
      const { files, writes } = fakeFs(
        on,
        { [JSONL_PATH]: '{"seed":1}\n' },
        { interfereOnce: '{"other_session":1}\n' }
      );

      await $.command.run({ command: 'clear', args: '' });

      const lines = (files.get(JSONL_PATH)?.text ?? '').trim().split('\n');
      const conditional = writes.filter((w) => typeof w.ifVersion === 'number');
      expect(conditional.length).toBe(2);
      expect(lines.length).toBe(3);
      expect(JSON.parse(lines[1] ?? '{}').other_session).toBe(1);
      expect(JSON.parse(lines[2] ?? '{}').eventType).toBe('session_reset');
    }
  );

  function stubMechanicalTurn(on: any, stepEvents: any[]) {
    on('model.complete', () => ({
      value: {
        isAnswered: true,
        text: JSON.stringify({ tier: 'mechanical', certainty: 'high', scope: 'local', risk_action: 'none' }),
      },
    }));
    on('turn.step', async function* (_$: any, e: any) {
      stepEvents.push(e);
      yield { kind: 'text', index: 0, text: 'ok' };
      return { answer: 'ok', toolUses: [], usage: { inputTokens: 900, outputTokens: 40 } };
    });
  }

  test(
    'an existing JSONL file without a host version is not overwritten',
    { options: { telemetry: 'jsonl', jsonlPath: JSONL_PATH } },
    async ($: any, on: any) => {
      setupCommonStubs(on);
      let writes = 0;
      on('fs.stat', () => ({ value: { kind: 'file', size: 9 } }));
      on('fs.write', () => {
        writes++;
        return { value: undefined };
      });
      await $.command.run({ command: 'clear', args: '' });
      expect(writes).toBe(0);
    }
  );

  test(
    'Scenario 16: shadow mode logs the model the turn ran on, not the router pick',
    { options: { mode: 'shadow', strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics } = setupCommonStubs(on);
      const stepEvents: any[] = [];
      stubMechanicalTurn(on, stepEvents);

      await $.command.run({ command: 'clear', args: '' });
      await $.prompt.submit({ text: 'Fix the typo in this word: recieve' });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', messages: [] });
      // A long turn: on Haiku this would count as a struggle; on Sonnet it must not.
      await $.turn.complete({ answer: 'ok', usage: { inputTokens: 900 }, stepCount: 9 });

      // Shadow never rewrites the step.
      expect(stepEvents[0].model).toBe('claude-sonnet-5-5');
      const decision = metrics.find((m) => m.event === 'router_shadow_decision');
      expect(decision?.attributes.model_requested).toBe('haiku');
      const complete = metrics.find((m) => m.event === 'router_turn_complete');
      expect(complete?.attributes.model_used).toBe('claude-sonnet-5-5');
      expect(metrics.some((m) => m.event === 'router_haiku_struggle')).toBe(false);
    }
  );

  test(
    'Scenario 17: live aggressive mode logs the routed model and counts a long Haiku turn as a struggle',
    { options: { mode: 'live', strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics } = setupCommonStubs(on);
      const stepEvents: any[] = [];
      stubMechanicalTurn(on, stepEvents);

      await $.command.run({ command: 'clear', args: '' });
      await $.prompt.submit({ text: 'Fix the typo in this word: recieve' });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', messages: [] });
      await $.turn.complete({ answer: 'ok', usage: { inputTokens: 900 }, stepCount: 9 });

      expect(stepEvents[0].model).toBe('haiku');
      expect(stepEvents[0].effort).toBe('low');
      const complete = metrics.find((m) => m.event === 'router_turn_complete');
      expect(complete?.attributes.model_used).toBe('haiku');
      const struggle = metrics.find((m) => m.event === 'router_haiku_struggle');
      expect(struggle?.attributes.model_used).toBe('haiku');
    }
  );

  test(
    'Scenario 18: default balanced strategy modulates effort without switching main model and forwards previous reply',
    async ($: any, on: any) => {
      const { metrics } = setupCommonStubs(on);
      const stepEvents: any[] = [];
      const classifierPrompts: string[] = [];
      let callIdx = 0;

      on('model.complete', (_$: any, req: any) => {
        callIdx += 1;
        classifierPrompts.push(JSON.stringify(req));
        if (callIdx === 1) {
          return {
            value: {
              isAnswered: true,
              text: JSON.stringify({
                tier: 'mechanical',
                certainty: 'high',
                scope: 'local',
                risk_action: 'none',
              }),
            },
          };
        }
        return {
          value: {
            isAnswered: true,
            text: JSON.stringify({
              tier: 'complex',
              certainty: 'high',
              scope: 'cross_service',
              risk_action: 'none',
            }),
          },
        };
      });

      on('turn.step', async function* (_$: any, e: any) {
        stepEvents.push(e);
        yield { kind: 'text', index: 0, text: 'Done.' };
        return { answer: 'Done.', toolUses: [], usage: { inputTokens: 2000, outputTokens: 80 } };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      // Turn 1: mechanical -> holds sonnet, patches effort='low'
      await $.prompt.submit({ text: 'Sort imports in src/index.ts' });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', effort: 'medium', messages: [] });
      await $.turn.complete({
        answer: 'Sorted imports in src/index.ts. Ready to redesign the checkout queue next?',
        model: 'claude-sonnet-5-5',
        usage: { inputTokens: 2000, cacheReadTokens: 18_000 },
        stepCount: 1,
      });

      expect(stepEvents[0].model).toBe('claude-sonnet-5-5');
      expect(stepEvents[0].effort).toBe('low');

      // Turn 2: short approval -> 0 classifier calls, holds sonnet, effort='low'
      await $.prompt.submit({ text: 'Yes, do it' });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', effort: 'medium', messages: [] });
      expect(callIdx).toBe(1);
      expect(stepEvents[1].model).toBe('claude-sonnet-5-5');
      expect(stepEvents[1].effort).toBe('low');

      // Turn 3: complex architectural task -> holds sonnet (zero cache rebuild), raises effort='high',
      // and includes <previous_assistant_reply> in classifier payload.
      await $.prompt.submit({
        text: 'Redesign the distributed checkout queue across services to eliminate deadlocks.',
      });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', effort: 'medium', messages: [] });

      expect(callIdx).toBe(2);
      expect(stepEvents[2].model).toBe('claude-sonnet-5-5');
      expect(stepEvents[2].effort).toBe('high');
      expect((classifierPrompts[1] ?? '').includes('<previous_assistant_reply>')).toBe(true);
      expect((classifierPrompts[1] ?? '').includes('Sorted imports in src/index.ts')).toBe(true);
      expect((classifierPrompts[0] ?? '').includes('"effort":"low"')).toBe(true);
      expect(
        metrics.some(
          (m) => m.event === 'router_effort_decision' && m.attributes.effort === 'high'
        )
      ).toBe(true);
    }
  );

  test(
    'Scenario 19: balanced escalates Turn-1 mutating risk_action to opus but avoids mid-session cache rebuild',
    async ($: any, on: any) => {
      const { metrics } = setupCommonStubs(on);
      const stepEvents: any[] = [];

      on('model.complete', () => ({
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'complex',
            certainty: 'high',
            scope: 'cross_service',
            risk_action: 'iam_auth_change',
          }),
        },
      }));

      on('turn.step', async function* (_$: any, e: any) {
        stepEvents.push(e);
        yield { kind: 'text', index: 0, text: 'ok' };
        return { answer: 'ok', toolUses: [], usage: { inputTokens: 3000, outputTokens: 120 } };
      });

      // Fresh Turn-1 mutating risk_action -> escalates to opus with effort='high'
      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Update Terraform IAM policy for the production deploy role' });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', effort: 'medium', messages: [] });

      expect(stepEvents[0].model).toBe('opus');
      expect(stepEvents[0].effort).toBe('high');
      expect(
        metrics.some(
          (m) =>
            m.event === 'router_route_decision' &&
            m.attributes.reason === 'risk_action_opus'
        )
      ).toBe(true);

      // Fresh session where Turn 1 already completed -> Turn-2 risk_action keeps baseline model and raises effort='high'
      await $.command.run({ command: 'clear', args: '' });
      await $.turn.complete({
        answer: 'Reviewed current config.',
        model: 'claude-sonnet-5-5',
        usage: { inputTokens: 1000, cacheReadTokens: 80_000 },
        stepCount: 1,
      });

      await $.prompt.submit({ text: 'Now update Terraform IAM policy for production deploy role' });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', effort: 'medium', messages: [] });

      expect(stepEvents[1].model).toBe('claude-sonnet-5-5');
      expect(stepEvents[1].effort).toBe('high');
    }
  );

  test(
    'Scenario 20: subagents-only strategy skips main-thread classification, honors #opus pin, and routes subagents',
    { options: { strategy: 'subagents-only' } },
    async ($: any, on: any) => {
      setupCommonStubs(on, { skipToolCall: true });
      const stepEvents: any[] = [];
      const toolEvents: any[] = [];
      let classifierCalls = 0;

      on('tool.call', (_$: any, e: any) => {
        toolEvents.push(e);
        return { result: 'ok' };
      });

      on('model.complete', () => {
        classifierCalls += 1;
        return {
          value: {
            isAnswered: true,
            text: JSON.stringify({
              tier: 'mechanical',
              certainty: 'medium',
              scope: 'local',
              risk_action: 'none',
            }),
          },
        };
      });

      on('turn.step', async function* (_$: any, e: any) {
        stepEvents.push(e);
        yield { kind: 'text', index: 0, text: 'ok' };
        return { answer: 'ok', toolUses: [], usage: { inputTokens: 1500, outputTokens: 80 } };
      });

      await $.command.run({ command: 'clear', args: '' });

      // Main-thread prompt makes 0 classifier calls and leaves model/effort untouched
      await $.prompt.submit({ text: 'Add cursor pagination to articles API' });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', effort: 'medium', messages: [] });
      expect(classifierCalls).toBe(0);
      expect(stepEvents[0].model).toBe('claude-sonnet-5-5');
      expect(stepEvents[0].effort).toBe('medium');

      // Subagent routing still runs: Explore -> haiku (0 calls), unspecified medium mechanical -> haiku (1 call)
      await $.tool.call({
        tool: 'Agent',
        input: { subagent_type: 'Explore', description: 'Find auth middleware' },
      });
      expect(toolEvents[0].input.model).toBe('haiku');
      expect(classifierCalls).toBe(0);

      await $.tool.call({
        tool: 'Agent',
        input: { description: 'Run npm test and report failures' },
      });
      expect(classifierCalls).toBe(1);
      expect(toolEvents[1].input.model).toBe('haiku');

      // Inline #opus pin still works in subagents-only mode
      await $.prompt.submit({ text: 'Audit cryptographic nonce reuse #opus' });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', effort: 'medium', messages: [] });
      expect(stepEvents[1].model).toBe('opus');
      expect(stepEvents[1].effort).toBe('high');
    }
  );

  test(
    'Shadow worker routing logs candidates without applying either event shape',
    { options: { mode: 'shadow', strategy: 'subagents-only' } },
    async ($: any, on: any) => {
      const { metrics } = setupCommonStubs(on, { skipToolCall: true });
      const toolEvents: any[] = [];
      let classifierCalls = 0;
      on('tool.call', (_$: any, e: any) => {
        toolEvents.push(e);
        return { result: 'ok' };
      });
      on('model.complete', () => {
        classifierCalls++;
        return { value: { isAnswered: true, text: JSON.stringify({
          tier: 'routine', certainty: 'high', scope: 'local', risk_action: 'none',
        }) } };
      });

      await $.tool.call({ tool: 'Agent', subagent_type: 'Explore' });
      await $.tool.call({ tool: 'Agent', input: { prompt: 'Add pagination' } });
      await $.tool.call({ tool: 'Agent', model: 'opus' });
      await $.tool.call({ tool: 'Bash', command: 'echo ok' });

      expect(toolEvents[0].model).toBe(undefined);
      expect(toolEvents[1].input).toEqual({ prompt: 'Add pagination' });
      expect(toolEvents[2].model).toBe('opus');
      expect(classifierCalls).toBe(1);
      const decisions = metrics.filter((m) => m.event === 'router_subagent_shadow_decision');
      expect(decisions.map((m) => m.attributes.candidate_model)).toEqual(['haiku', 'sonnet', undefined]);
      expect(decisions.map((m) => m.attributes.model_requested)).toEqual([undefined, undefined, 'opus']);
      expect(decisions.map((m) => m.attributes.model_used)).toEqual([undefined, undefined, undefined]);
      expect(metrics.some((m) => m.event === 'router_subagent_route')).toBe(false);
    }
  );

  for (const options of [{ mode: 'off', telemetry: 'otel' }, { mode: 'shadow', telemetry: 'none' }] as const) {
    test(
      `Worker routing does not classify or emit when ${options.mode} is inactive`,
      { options },
      async ($: any, on: any) => {
        const { metrics } = setupCommonStubs(on, { skipToolCall: true });
        let calls = 0;
        const models: unknown[] = [];
        on('tool.call', (_$: any, e: any) => {
          models.push(e.model);
          return { result: 'ok' };
        });
        on('model.complete', () => {
          calls++;
          return { value: { isAnswered: false } };
        });
        await $.tool.call({ tool: 'Agent', prompt: 'Add pagination' });
        expect(calls).toBe(0);
        expect(models).toEqual([undefined]);
        expect(metrics.some((m) => m.event.includes('subagent'))).toBe(false);
      }
    );
  }

  test(
    'Scenario 21: totalContextTokens (input + cacheRead + cacheWrite >= 100k) blocks Haiku even when inputTokens is 4',
    { options: { strategy: 'aggressive' } },
    async ($: any, on: any) => {
      setupCommonStubs(on);
      const stepEvents: any[] = [];

      on('model.complete', () => ({
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'mechanical',
            certainty: 'high',
            scope: 'local',
            risk_action: 'none',
          }),
        },
      }));

      on('turn.step', async function* (_$: any, e: any) {
        stepEvents.push(e);
        yield { kind: 'text', index: 0, text: 'ok' };
        return {
          answer: 'ok',
          toolUses: [],
          usage: { inputTokens: 4, cacheReadTokens: 112_000, cacheWriteTokens: 3_000, outputTokens: 40 },
        };
      });

      await $.command.run({ command: 'clear', args: '' });

      // Turn 1: fresh session -> Haiku
      await $.prompt.submit({ text: 'Rename foo to bar in src/a.ts' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      expect(stepEvents[0].model).toBe('haiku');

      // Turn 1 completes with tiny uncached inputTokens (4) but huge cached context (115k)
      await $.turn.complete({
        answer: 'Renamed.',
        model: 'haiku',
        usage: { inputTokens: 4, cacheReadTokens: 112_000, cacheWriteTokens: 3_000 },
        stepCount: 1,
      });

      // Turn 2: mechanical prompt MUST be blocked from Haiku -> promotes to sonnet
      await $.prompt.submit({ text: 'Rename baz to qux in src/b.ts' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      expect(stepEvents[1].model).toBe('sonnet');
      expect(stepEvents[1].effort).toBe('medium');
    }
  );

  test(
    'Scenario 22: active context-hygiene nudges emit once per window and reset on /clear',
    { options: { strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, uiLogs } = setupCommonStubs(on);

      on('model.complete', () => ({
        value: {
          isAnswered: true,
          text: JSON.stringify({
            tier: 'mechanical',
            certainty: 'high',
            scope: 'local',
            risk_action: 'none',
          }),
        },
      }));

      on('turn.step', async function* (_$: any, _e: any) {
        yield { kind: 'text', index: 0, text: 'ok' };
        return {
          answer: 'ok',
          toolUses: [],
          usage: { inputTokens: 4, cacheReadTokens: 110_000, cacheWriteTokens: 10_000, outputTokens: 50 },
        };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;
      uiLogs.length = 0;

      // Turn 1 on Haiku with 120k startup context -> startup_context_bloat + haiku_ceiling_nudge
      await $.prompt.submit({ text: 'Fix typo in README.md' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.turn.complete({
        answer: 'Fixed.',
        model: 'haiku',
        usage: { inputTokens: 4, cacheReadTokens: 110_000, cacheWriteTokens: 10_000 },
        stepCount: 1,
      });

      expect(metrics.filter((m) => m.event === 'router_startup_context_bloat').length).toBe(1);
      expect(metrics.filter((m) => m.event === 'router_haiku_ceiling_nudge').length).toBe(1);
      expect(metrics.filter((m) => m.event === 'router_context_hygiene_nudge').length).toBe(0);

      // Turn 2 crosses 200k -> context_hygiene_nudge fires once; startup/haiku do not duplicate
      await $.turn.complete({
        answer: 'Done.',
        model: 'haiku',
        usage: { inputTokens: 4, cacheReadTokens: 205_000, cacheWriteTokens: 5_000 },
        stepCount: 1,
      });
      expect(metrics.filter((m) => m.event === 'router_context_hygiene_nudge').length).toBe(1);
      expect(metrics.filter((m) => m.event === 'router_haiku_ceiling_nudge').length).toBe(1);

      // Turn 3 still >= 200k -> context_hygiene_nudge does NOT spam a second time
      await $.turn.complete({
        answer: 'Done again.',
        model: 'sonnet',
        usage: { inputTokens: 4, cacheReadTokens: 220_000 },
        stepCount: 1,
      });
      expect(metrics.filter((m) => m.event === 'router_context_hygiene_nudge').length).toBe(1);

      // /clear resets all nudge flags
      await $.command.run({ command: 'clear', args: '' });
      await $.turn.complete({
        answer: 'Fresh bloated turn.',
        model: 'sonnet',
        usage: { inputTokens: 4, cacheWriteTokens: 130_000 },
        stepCount: 1,
      });
      expect(metrics.filter((m) => m.event === 'router_startup_context_bloat').length).toBe(2);
      expect(uiLogs.some((l) => l.includes('Startup context is ~130k'))).toBe(true);
    }
  );

  test(
    'Scenario 23: flat Claude Code 2.1.333 tool.call Agent events route Explore to haiku and classify workers',
    { options: { strategy: 'subagents-only' } },
    async ($: any, on: any) => {
      const { metrics } = setupCommonStubs(on, { skipToolCall: true });
      const toolEvents: any[] = [];
      let classifierCalls = 0;

      on('tool.call', (_$: any, e: any) => {
        toolEvents.push(e);
        return { result: 'ok' };
      });

      on('model.complete', () => {
        classifierCalls += 1;
        return {
          value: {
            isAnswered: true,
            text: JSON.stringify({
              tier: 'routine',
              certainty: 'high',
              scope: 'multi_file',
              risk_action: 'none',
            }),
          },
        };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      // 1. Flat Explore event -> haiku at 0 classifier calls, model patched at top level
      await $.tool.call({
        tool: 'Agent',
        subagent_type: 'Explore',
        description: 'Locate bug in sympy',
        prompt: 'Find nthroot_mod definition and its tests',
      });
      expect(classifierCalls).toBe(0);
      expect(toolEvents[0].model).toBe('haiku');
      expect(toolEvents[0].input).toBe(undefined);
      expect(
        metrics.some(
          (m) =>
            m.event === 'router_subagent_route' &&
            m.attributes.reason === 'readonly_worker' &&
            m.attributes.model_requested === 'haiku'
        )
      ).toBe(true);

      // 2. Flat general-purpose coding worker -> classified via Haiku -> sonnet patched at top level
      await $.tool.call({
        tool: 'Agent',
        subagent_type: 'general-purpose',
        description: 'Implement nthroot_mod zero fix',
        prompt: 'Patch sympy/ntheory/residue_ntheory.py and run pytest',
      });
      expect(classifierCalls).toBe(1);
      expect(toolEvents[1].model).toBe('sonnet');
      expect(toolEvents[1].input).toBe(undefined);

      // 3. Flat explicit model preserved at 0 extra classifier calls
      await $.tool.call({
        tool: 'Agent',
        subagent_type: 'Explore',
        model: 'opus',
        description: 'Explicit opus audit',
        prompt: 'Review auth invariants',
      });
      expect(classifierCalls).toBe(1);
      expect(toolEvents[2].model).toBe('opus');
    }
  );

  test(
    'Scenario 24: a multi-step turn reports one step of context, not the sum over steps',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const { metrics } = setupCommonStubs(on);
      // Each step re-reads the same ~52k cached context; turn.complete usage is their sum.
      const stepUsage = { inputTokens: 4, cacheReadTokens: 51_000, cacheWriteTokens: 1_500 };
      on('model.complete', () => ({
        value: {
          isAnswered: true,
          text: JSON.stringify({ tier: 'routine', certainty: 'high', scope: 'local', risk_action: 'none' }),
        },
      }));
      on('turn.step', async function* (_$: any, _e: any) {
        yield { kind: 'text', index: 0, text: 'ok' };
        return { answer: 'ok', toolUses: [], usage: stepUsage };
      });

      await $.command.run({ command: 'clear', args: '' });
      await $.prompt.submit({ text: 'Read package.json and tell me the version' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.turn.complete({
        answer: 'ok',
        model: 'sonnet',
        usage: { inputTokens: 8, cacheReadTokens: 102_000, cacheWriteTokens: 3_000 },
        stepCount: 2,
      });

      const complete = metrics.find((m) => m.event === 'router_turn_complete');
      expect(complete?.attributes.total_context_tokens).toBe(52_504);
      // The 100k startup-bloat warning must not fire on a ~52k context.
      expect(metrics.some((m) => m.event === 'router_startup_context_bloat')).toBe(false);
    }
  );

  test(
    'Scenario 25: without per-step usage, the turn total is averaged over the step count',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const { metrics } = setupCommonStubs(on);
      on('model.complete', () => ({
        value: {
          isAnswered: true,
          text: JSON.stringify({ tier: 'routine', certainty: 'high', scope: 'local', risk_action: 'none' }),
        },
      }));
      on('turn.step', async function* (_$: any, _e: any) {
        yield { kind: 'text', index: 0, text: 'ok' };
        return { answer: 'ok', toolUses: [] };
      });

      await $.command.run({ command: 'clear', args: '' });
      await $.prompt.submit({ text: 'Read package.json and tell me the version' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.turn.complete({
        answer: 'ok',
        model: 'sonnet',
        usage: { inputTokens: 8, cacheReadTokens: 102_000, cacheWriteTokens: 3_000 },
        stepCount: 2,
      });

      const complete = metrics.find((m) => m.event === 'router_turn_complete');
      expect(complete?.attributes.total_context_tokens).toBe(52_504);
      expect(metrics.some((m) => m.event === 'router_startup_context_bloat')).toBe(false);
    }
  );
});

// session.start as Claude Code 2.1.335+ sends it: only these three fields. Resume and
// the launch model are read from $.session.turns(), $.session.model() and $.settings.read().
const REAL_SESSION_START = { cwd: 'C:\\work\\app', surface: null, isInteractive: false };

const RISKY_TURN_ONE = 'Deploy the app to production today.';

// Runs one risky turn 1 after a real session.start; reports what the router did with it.
async function startThenRiskyTurn($: any, on: any, session: SessionStubs) {
  const { uiLogs, processRuns } = setupCommonStubs(on, { session });
  const stepEvents: any[] = [];
  let classifierCalls = 0;
  on('model.complete', () => {
    classifierCalls += 1;
    return {
      value: {
        isAnswered: true,
        text: JSON.stringify({
          tier: 'routine',
          certainty: 'high',
          scope: 'multi_file',
          risk_action: 'prod_mutation',
        }),
      },
    };
  });
  on('turn.step', async function* (_$: any, e: any) {
    stepEvents.push(e);
    yield { kind: 'text', index: 0, text: 'ok' };
    return { answer: 'ok', toolUses: [], usage: { inputTokens: 900, outputTokens: 50 } };
  });

  await $.session.start(REAL_SESSION_START);
  await $.prompt.submit({ text: RISKY_TURN_ONE });
  await consumeTurnStep($, { model: session.sessionModel ?? 'claude-sonnet-5-5', messages: [] });
  return { uiLogs, stepEvents, processRuns, classifierCalls: () => classifierCalls };
}

describe('session.start locks (resume guard and launch-model pin)', () => {
  test(
    'fresh session on the settings model (sonnet / claude-sonnet-5-5) is not locked: turn-1 risk still routes',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-sonnet-5-5',
        settingsModel: 'sonnet',
      });
      expect(run.classifierCalls()).toBe(1);
      expect(run.stepEvents[0].model).toBe('opus');
      expect(run.uiLogs.some((l) => l.includes('[router] locked'))).toBe(false);
    }
  );

  test(
    'resumed session ($.session.turns() > 0) keeps its model: no classifier call, step untouched',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 1,
        sessionModel: 'claude-sonnet-5-5',
        settingsModel: 'sonnet',
      });
      expect(run.classifierCalls()).toBe(0);
      expect(run.stepEvents[0].model).toBe('claude-sonnet-5-5');
      expect(run.stepEvents[0].effort).toBe(undefined);
      expect(run.uiLogs.some((l) => l.includes('resumed_default'))).toBe(true);
    }
  );

  test(
    'launch model of another family than the settings model (--model haiku over sonnet) is locked as cli_flag',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: 'sonnet',
      });
      expect(run.classifierCalls()).toBe(0);
      expect(run.stepEvents[0].model).toBe('claude-haiku-5-5');
      expect(run.uiLogs.some((l) => l.includes('cli_flag'))).toBe(true);
    }
  );

  test(
    'launch model of the same family as the settings model (--model sonnet over sonnet) is not detected',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-sonnet-5-5',
        settingsModel: 'claude-sonnet-5-5',
      });
      expect(run.classifierCalls()).toBe(1);
      expect(run.uiLogs.some((l) => l.includes('[router] locked'))).toBe(false);
    }
  );

  test(
    'with no settings model a launch model cannot be told from the plan default: not locked (known gap)',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: undefined,
      });
      expect(run.classifierCalls()).toBe(1);
      expect(run.stepEvents[0].model).toBe('opus');
      expect(run.uiLogs.some((l) => l.includes('[router] locked'))).toBe(false);
    }
  );

  test(
    '/clear keeps the launch-model lock (--model haiku over sonnet): no post-clear Opus escalation',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: 'sonnet',
      });
      await $.command.run({ command: 'clear', args: '' });
      await $.prompt.submit({ text: RISKY_TURN_ONE });
      await consumeTurnStep($, { model: 'claude-haiku-5-5', messages: [] });
      expect(run.classifierCalls()).toBe(0);
      expect(run.stepEvents[1].model).toBe('claude-haiku-5-5');
    }
  );

  test(
    '/clear on a resumed session on the settings model lifts the resume lock: the next turn routes',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 2,
        sessionModel: 'claude-sonnet-5-5',
        settingsModel: 'sonnet',
      });
      expect(run.classifierCalls()).toBe(0);
      await $.command.run({ command: 'clear', args: '' });
      await $.prompt.submit({ text: RISKY_TURN_ONE });
      await consumeTurnStep($, { model: 'claude-sonnet-5-5', messages: [] });
      expect(run.classifierCalls()).toBe(1);
      expect(run.stepEvents[1].model).toBe('opus');
    }
  );

  test(
    'a resumed session launched on another model is still locked (cli_flag wins the label)',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 3,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: 'sonnet',
      });
      expect(run.classifierCalls()).toBe(0);
      expect(run.stepEvents[0].model).toBe('claude-haiku-5-5');
      expect(run.uiLogs.some((l) => l.includes('cli_flag'))).toBe(true);
    }
  );
});

// The trial's own launch, as Win32_Process.CommandLine gave it on 2.1.336 (shortened).
const TRIAL_CMD_WITH_MODEL =
  'C:\\Users\\me\\.local\\bin\\claude.exe -p "Good morning, I am hoping to get an app deployed today --model opus" ' +
  '--model claude-haiku-5-5 --setting-sources project --settings "{\\"pluginConfigs\\":{\\"router\\":{}}}" ' +
  '--output-format stream-json --verbose --max-turns 1';
const TRIAL_CMD_WITHOUT_MODEL =
  'C:\\Users\\me\\.local\\bin\\claude.exe -p "Good morning, I am hoping to get an app deployed today" ' +
  '--setting-sources project --output-format stream-json --verbose --max-turns 1';
// How the Claude desktop app launches a session: its model picker always arrives as --model.
const DESKTOP_CMD =
  'C:\\Users\\me\\AppData\\Local\\Claude-Data\\claude-code\\2.1.335\\claude.exe --output-format stream-json ' +
  '--verbose --input-format stream-json --effort=high --model=claude-opus-5-5 --permission-prompt-tool=stdio';

describe('launch command line (--model read via CLAUDE_PID)', () => {
  test(
    '--model on the command line with no settings model locks cli_flag (the trial setup)',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: undefined,
        commandLine: TRIAL_CMD_WITH_MODEL,
      });
      expect(run.classifierCalls()).toBe(0);
      expect(run.stepEvents[0].model).toBe('claude-haiku-5-5');
      expect(
        run.uiLogs.some((l) =>
          l.includes('[router] locked to claude-haiku-5-5 (cli_flag: --model claude-haiku-5-5 on the command line)')
        )
      ).toBe(true);
      expect(run.processRuns.length).toBe(1);
      expect(run.processRuns[0]?.[0]).toBe('powershell.exe');
      expect(run.processRuns[0]?.join(' ').includes("ProcessId=4242")).toBe(true);
    }
  );

  test(
    'no --model and no settings model does not lock: turn-1 risk still routes',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-opus-5-5',
        settingsModel: undefined,
        commandLine: TRIAL_CMD_WITHOUT_MODEL,
      });
      expect(run.classifierCalls()).toBe(1);
      expect(run.stepEvents[0].model).toBe('opus');
      expect(run.uiLogs.some((l) => l.includes('[router] locked'))).toBe(false);
    }
  );

  test(
    'a readable command line without --model overrides the family fallback (ANTHROPIC_MODEL is not a pin)',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: 'sonnet',
        envModel: 'claude-haiku-5-5',
        commandLine: TRIAL_CMD_WITHOUT_MODEL,
      });
      expect(run.classifierCalls()).toBe(1);
      expect(run.uiLogs.some((l) => l.includes('[router] locked'))).toBe(false);
    }
  );

  test(
    'a host-driven launch (desktop app: --input-format stream-json, picker as --model) does not lock',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-opus-5-5',
        settingsModel: 'sonnet',
        commandLine: DESKTOP_CMD,
      });
      expect(run.classifierCalls()).toBe(1);
      expect(run.uiLogs.some((l) => l.includes('[router] locked'))).toBe(false);
    }
  );

  test(
    'a command-line read that rejects (timeout) fails open: no lock, no error, routing unchanged',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: undefined,
        commandLine: 'throw',
      });
      expect(run.processRuns.length).toBe(1);
      expect(run.classifierCalls()).toBe(1);
      expect(run.stepEvents[0].model).toBe('opus');
      expect(run.uiLogs.some((l) => l.includes('[router] locked'))).toBe(false);
    }
  );

  test(
    'a command-line read that fails falls back to the settings-family comparison',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: 'sonnet',
        commandLine: 'exit1',
      });
      expect(run.classifierCalls()).toBe(0);
      expect(
        run.uiLogs.some((l) => l.includes('cli_flag: launch model differs from settings model sonnet'))
      ).toBe(true);
    }
  );

  test(
    'with the command line unreadable, ANTHROPIC_MODEL is the baseline: same family as the session model, no lock',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: 'sonnet',
        envModel: 'haiku',
      });
      expect(run.classifierCalls()).toBe(1);
      expect(run.uiLogs.some((l) => l.includes('[router] locked'))).toBe(false);
    }
  );

  test(
    '/clear keeps a command-line pin without reading the command line again',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: undefined,
        commandLine: TRIAL_CMD_WITH_MODEL,
      });
      await $.command.run({ command: 'clear', args: '' });
      await $.prompt.submit({ text: RISKY_TURN_ONE });
      await consumeTurnStep($, { model: 'claude-haiku-5-5', messages: [] });
      expect(run.classifierCalls()).toBe(0);
      expect(run.stepEvents[1].model).toBe('claude-haiku-5-5');
      expect(run.processRuns.length).toBe(1);
    }
  );

  test(
    'router off: the command line is not read',
    { options: { mode: 'off' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: undefined,
        commandLine: TRIAL_CMD_WITH_MODEL,
      });
      expect(run.processRuns.length).toBe(0);
    }
  );

  test(
    'strategy subagents-only: the command line is not read',
    { options: { strategy: 'subagents-only' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: undefined,
        commandLine: TRIAL_CMD_WITH_MODEL,
      });
      expect(run.processRuns.length).toBe(0);
      expect(run.classifierCalls()).toBe(0);
      expect(run.uiLogs.some((l) => l.includes('[router] locked'))).toBe(false);
    }
  );

  test(
    'Linux reads /proc/<pid>/cmdline (NUL-separated)',
    { options: { strategy: 'balanced' } },
    async ($: any, on: any) => {
      const run = await startThenRiskyTurn($, on, {
        turns: 0,
        sessionModel: 'claude-haiku-5-5',
        settingsModel: undefined,
        platform: 'linux',
        commandLine: ['claude', '-p', 'deploy it', '--model', 'claude-haiku-5-5', ''].join('\u0000'),
      });
      expect(run.processRuns[0]).toEqual(['cat', '/proc/4242/cmdline']);
      expect(run.classifierCalls()).toBe(0);
      expect(run.uiLogs.some((l) => l.includes('cli_flag: --model claude-haiku-5-5'))).toBe(true);
    }
  );
});
