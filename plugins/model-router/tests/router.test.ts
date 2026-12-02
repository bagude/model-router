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

function setupCommonStubs(on: any, opts?: { skipToolCall?: boolean }) {
  const metrics: Array<{ event: string; attributes: Record<string, unknown> }> = [];
  const uiLogs: string[] = [];

  on('ui.log', (_$: any, msg: any) => {
    uiLogs.push(String(msg));
    return { value: undefined };
  });
  on('telemetry.log', (_$: any, payload: any) => {
    metrics.push({
      event: String(payload?.event ?? ''),
      attributes: (payload?.attributes ?? {}) as Record<string, unknown>,
    });
    return { value: undefined };
  });
  on('command.run', (_$: any, e: any) => e);
  on('session.start', (_$: any, e: any) => e);
  on('prompt.submit', (_$: any, e: any) => e);
  on('turn.complete', (_$: any, e: any) => ({ text: String(e?.answer ?? 'ok') }));
  on('config.set', (_$: any, e: any) => e);
  if (!opts?.skipToolCall) {
    on('tool.call', () => ({ result: 'ok' }));
  }

  return { metrics, uiLogs };
}

describe('model-router plugin integration scenarios', () => {
  test('Scenario 1: single-file rename routes to haiku with thinking disabled', async ($: any, on: any) => {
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
    expect(stepEvents[0].thinking).toBe(false);
    expect(
      metrics.some((m) => m.event === 'model_router.route_decision' && m.attributes.tier === 'mechanical')
    ).toBe(true);
  });

  test('Scenario 2: warm-up lookup on haiku escalates cleanly to opus on deadlock redesign', async ($: any, on: any) => {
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

    // Turn 1: Quick lookup on Haiku with thinking disabled (no thinking chunks yielded)
    await $.prompt.submit({ text: 'Where is retryBackoffMs defined?' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });
    await $.turn.complete({
      answer: 'ok',
      model: 'haiku',
      usage: { inputTokens: 1500, outputTokens: 90 },
      stepCount: 1,
    });

    expect(stepEvents[0].model).toBe('haiku');
    expect(stepEvents[0].thinking).toBe(false);

    // Turn 2: Complex deadlock redesign escalates cleanly to Opus
    await $.prompt.submit({
      text: 'Redesign the checkout reservation queue across checkout-service and inventory-worker to eliminate the distributed deadlock.',
    });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(2);
    expect(stepEvents[1].model).toBe('opus');
    expect(
      metrics.some(
        (m) =>
          m.event === 'model_router.route_decision' &&
          m.attributes.tier === 'complex' &&
          m.attributes.reason === 'tier_escalated'
      )
    ).toBe(true);
  });

  test('Scenario 3: short approval after Opus makes 0 extra classifier calls and stays on opus', async ($: any, on: any) => {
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

    // Follow-up short approval must not invoke classifier and must stay on opus
    await $.prompt.submit({ text: 'Yes, do it' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(1);
    expect(stepEvents[1].model).toBe('opus');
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
    expect(stepEvents[0].thinking).toBe(undefined);
    expect(
      metrics.some(
        (m) => m.event === 'model_router.manual_override' && m.attributes.overrideType === 'command_model'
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
        (m) => m.event === 'model_router.manual_override' && m.attributes.overrideType === 'config_set'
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
          m.event === 'model_router.manual_override' &&
          m.attributes.overrideType === 'inline_pin' &&
          m.attributes.modelRequested === 'opus'
      )
    ).toBe(true);

    // Subsequent turn stays locked to opus with 0 classifier calls
    await $.prompt.submit({ text: 'Now rename local variable a to b in src/foo.ts' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });

    expect(classifierCalls).toBe(0);
    expect(stepEvents[1].model).toBe('opus');
  });

  test('Scenario 6: thinking-signature safety gate blocks mid-session cross-model switch', async ($: any, on: any) => {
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
    expect(metrics.some((m) => m.event === 'model_router.escalation_blocked_thinking')).toBe(true);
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

  test('Scenario 8: fail-open fallback routes to sonnet on invalid JSON or unanswered completion', async ($: any, on: any) => {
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

  test('Scenario 10: /clear resets router state so next task classifies fresh', async ($: any, on: any) => {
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
      metrics.some((m) => m.event === 'model_router.session_reset' && m.attributes.reason === 'clear')
    ).toBe(true);

    // Task 2: Mechanical -> freshly classified to Haiku with thinking disabled
    await $.prompt.submit({ text: 'Fix spelling typo in README.md' });
    await consumeTurnStep($, { model: 'sonnet', messages: [] });
    expect(stepEvents[1].model).toBe('haiku');
    expect(stepEvents[1].thinking).toBe(false);
  });
});
