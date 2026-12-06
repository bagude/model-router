import { describe, test, expect } from 'claude-code/testing';

function setupStubs(on: any) {
  const metrics: Array<{ event: string; attributes: Record<string, unknown> }> = [];
  const uiLogs: string[] = [];
  const stepModels: string[] = [];

  on('ui.log', (_$: any, msg: any) => {
    uiLogs.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
    return { value: undefined };
  });

  on('telemetry.log', (_$: any, payload: any) => {
    const attrs = (payload?.attributes ?? {}) as Record<string, unknown>;
    const event =
      payload?.event === 'plugin_event' && typeof attrs.plugin_event_name === 'string'
        ? attrs.plugin_event_name
        : String(payload?.event ?? '');
    const ownAttrs: Record<string, unknown> = {};
    if (payload?.event === 'plugin_event') {
      for (const [key, val] of Object.entries(attrs)) {
        if (key.startsWith('plugin_attr.')) {
          ownAttrs[key.slice('plugin_attr.'.length)] = val;
        }
      }
    } else {
      Object.assign(ownAttrs, attrs);
    }
    metrics.push({ event, attributes: ownAttrs });
    return { value: undefined };
  });

  on('command.run', (_$: any, e: any) => e);
  on('session.start', (_$: any, e: any) => e);
  on('prompt.submit', (_$: any, e: any) => e);
  on('config.set', (_$: any, e: any) => e);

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
    stepModels.push(e?.model || 'unknown');
    yield { kind: 'text', index: 0, text: 'ok' };
    return { answer: 'ok', toolUses: [], usage: { inputTokens: 1200, outputTokens: 60 } };
  });

  on('turn.complete', (_$: any, e: any) => ({ text: String(e?.answer ?? 'ok') }));

  return { metrics, uiLogs, stepModels };
}

async function consumeTurnStep($: any, event: Record<string, unknown>): Promise<void> {
  for await (const _chunk of $.turn.step(event)) {
    // Drain async generator
  }
}

describe('Struggle Escalation Experiment', () => {
  test(
    'Fixture 1: Multiple tool errors escalate Haiku to Sonnet',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);
      const toolCalls: any[] = [];

      on('tool.call', async (_$: any, e: any) => {
        toolCalls.push(e);
        const errorIndex = toolCalls.length;
        if (errorIndex <= 3) {
          return { error: 'Tool failed', isError: true };
        }
        return { result: 'success' };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Fix bug in authentication flow' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      await $.tool.call({ tool: 'StrReplace', input: { path: 'auth.ts' } });
      await $.tool.call({ tool: 'Shell', input: { command: 'npm test' } });
      await $.tool.call({ tool: 'Read', input: { path: 'auth.ts' } });

      await $.turn.complete({
        answer: 'Attempted to fix auth flow',
        model: 'haiku',
        usage: { inputTokens: 1200 },
        stepCount: 3,
      });

      expect(stepModels[0]).toBe('haiku');

      await $.prompt.submit({ text: 'Continue with the fix' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[1]).toBe('sonnet');

      const escalation = metrics.find((m) => m.event === 'model_router_struggle_escalation');
      expect(escalation).toBeTruthy();
      expect(escalation?.attributes.from_tier).toBe('mechanical');
      expect(escalation?.attributes.to_tier).toBe('routine');
      expect(escalation?.attributes.tool_error_count).toBeGreaterThan(0);
    }
  );

  test(
    'Fixture 2: User corrections escalate Haiku to Sonnet',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Add logging to the user service' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.turn.complete({
        answer: 'Added logging using console.log',
        model: 'haiku',
        usage: { inputTokens: 1200 },
        stepCount: 2,
      });

      await $.prompt.submit({ text: 'No, that is wrong. Use the logger module instead' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.turn.complete({
        answer: 'Updated to use logger module',
        model: 'haiku',
        usage: { inputTokens: 1200 },
        stepCount: 2,
      });

      await $.prompt.submit({ text: 'Actually, the import is incorrect. Fix it' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.turn.complete({
        answer: 'Fixed import',
        model: 'haiku',
        usage: { inputTokens: 1200 },
        stepCount: 1,
      });

      await $.prompt.submit({ text: 'Now add error handling' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[0]).toBe('haiku');
      expect(stepModels[3]).toBe('sonnet');

      const escalation = metrics.find((m) => m.event === 'model_router_struggle_escalation');
      expect(escalation).toBeTruthy();
      expect(escalation?.attributes.user_correction_count).toBeGreaterThanOrEqual(2);
    }
  );

  test(
    'Fixture 3: File churn (repeated edits) escalates Haiku to Sonnet',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);

      on('tool.call', async (_$: any, e: any) => {
        return { result: 'ok' };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Refactor the config parser' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      await $.tool.call({ tool: 'StrReplace', input: { path: 'config.ts' } });
      await $.tool.call({ tool: 'StrReplace', input: { path: 'config.ts' } });
      await $.tool.call({ tool: 'StrReplace', input: { path: 'config.ts' } });
      await $.tool.call({ tool: 'Write', input: { path: 'config.ts' } });

      await $.turn.complete({
        answer: 'Refactored config parser',
        model: 'haiku',
        usage: { inputTokens: 1500 },
        stepCount: 4,
      });

      await $.prompt.submit({ text: 'Continue' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[1]).toBe('sonnet');

      const escalation = metrics.find((m) => m.event === 'model_router_struggle_escalation');
      expect(escalation).toBeTruthy();
      expect(escalation?.attributes.file_churn_count).toBeGreaterThan(0);
    }
  );

  test(
    'Fixture 4: Abort signal escalates immediately',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Generate comprehensive test suite' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.turn.complete({
        answer: 'Started generating tests...',
        model: 'haiku',
        usage: { inputTokens: 2000 },
        stepCount: 5,
        isAborted: true,
      });

      await $.prompt.submit({ text: 'Try again with better structure' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[1]).toBe('sonnet');

      const escalation = metrics.find((m) => m.event === 'model_router_struggle_escalation');
      expect(escalation).toBeTruthy();
      expect(escalation?.attributes.abort_count).toBeGreaterThanOrEqual(1);
    }
  );

  test(
    'Fixture 5: Failing test runs trigger escalation',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);

      on('tool.call', async (_$: any, e: any) => {
        const toolName = e?.tool || e?.name || '';
        if (/test|spec/i.test(toolName)) {
          return { passed: false, failed: 3, success: false };
        }
        return { result: 'ok' };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Fix the failing unit tests' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      await $.tool.call({ tool: 'RunTests', input: { suite: 'unit' } });
      await $.tool.call({ tool: 'StrReplace', input: { path: 'test.ts' } });
      await $.tool.call({ tool: 'RunTests', input: { suite: 'unit' } });

      await $.turn.complete({
        answer: 'Tests still failing',
        model: 'haiku',
        usage: { inputTokens: 1800 },
        stepCount: 4,
      });

      await $.prompt.submit({ text: 'Keep trying' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[1]).toBe('sonnet');

      const escalation = metrics.find((m) => m.event === 'model_router_struggle_escalation');
      expect(escalation).toBeTruthy();
      expect(escalation?.attributes.test_failure_count).toBeGreaterThanOrEqual(2);
    }
  );

  test(
    'Fixture 6: Multiple signals combine for high struggle score',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);

      on('tool.call', async (_$: any, e: any) => {
        const toolName = e?.tool || e?.name || '';
        if (/test/i.test(toolName)) {
          return { passed: false, failed: 1 };
        }
        return { error: 'Tool failed' };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Implement oauth callback handler' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      await $.tool.call({ tool: 'Write', input: { path: 'oauth.ts' } });
      await $.tool.call({ tool: 'RunTest', input: { file: 'oauth.test.ts' } });
      await $.tool.call({ tool: 'StrReplace', input: { path: 'oauth.ts' } });

      await $.turn.complete({
        answer: 'Implemented but tests failing',
        model: 'haiku',
        usage: { inputTokens: 1600 },
        stepCount: 3,
      });

      await $.prompt.submit({ text: 'No, the token validation is wrong. Fix it' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[1]).toBe('sonnet');

      const escalation = metrics.find((m) => m.event === 'model_router_struggle_escalation');
      expect(escalation).toBeTruthy();
      expect(typeof escalation?.attributes.struggle_score === 'number').toBe(true);
      expect(escalation?.attributes.struggle_score).toBeGreaterThan(5);
    }
  );

  test(
    'Fixture 7: No escalation on smooth Haiku session',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);

      on('tool.call', async (_$: any, e: any) => {
        return { result: 'success', passed: true };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Add a simple getter method' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      await $.tool.call({ tool: 'StrReplace', input: { path: 'model.ts' } });

      await $.turn.complete({
        answer: 'Added getter method',
        model: 'haiku',
        usage: { inputTokens: 900 },
        stepCount: 1,
      });

      await $.prompt.submit({ text: 'Thanks, looks good' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[0]).toBe('haiku');
      expect(stepModels[1]).toBe('haiku');

      const escalation = metrics.find((m) => m.event === 'model_router_struggle_escalation');
      expect(escalation).toBeFalsy();
    }
  );

  test(
    'Fixture 8: Escalation cooldown prevents flapping',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);

      on('tool.call', async (_$: any, e: any) => {
        return { error: 'failed' };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Task 1' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.tool.call({ tool: 'Write', input: { path: 'a.ts' } });
      await $.tool.call({ tool: 'Write', input: { path: 'a.ts' } });
      await $.tool.call({ tool: 'Write', input: { path: 'a.ts' } });
      await $.turn.complete({
        answer: 'Done',
        model: 'haiku',
        usage: { inputTokens: 1000 },
        stepCount: 3,
      });

      await $.prompt.submit({ text: 'Task 2' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[1]).toBe('sonnet');

      await $.tool.call({ tool: 'Write', input: { path: 'b.ts' } });
      await $.tool.call({ tool: 'Write', input: { path: 'b.ts' } });
      await $.turn.complete({
        answer: 'Done',
        model: 'sonnet',
        usage: { inputTokens: 1100 },
        stepCount: 2,
      });

      await $.prompt.submit({ text: 'Task 3' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[2]).toBe('sonnet');

      const escalations = metrics.filter((m) => m.event === 'model_router_struggle_escalation');
      expect(escalations.length).toBe(1);
    }
  );

  test(
    'Fixture 9: User pin overrides escalation',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);

      on('tool.call', async (_$: any, e: any) => {
        return { error: 'failed' };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Simple task' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.tool.call({ tool: 'Write', input: { path: 'x.ts' } });
      await $.tool.call({ tool: 'Write', input: { path: 'x.ts' } });
      await $.tool.call({ tool: 'Write', input: { path: 'x.ts' } });
      await $.turn.complete({
        answer: 'Done',
        model: 'haiku',
        usage: { inputTokens: 1000 },
        stepCount: 3,
      });

      await $.prompt.submit({ text: 'Continue on haiku #haiku' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[1]).toBe('haiku');

      const escalation = metrics.find((m) => m.event === 'model_router_struggle_escalation');
      expect(escalation).toBeFalsy();
    }
  );

  test(
    'Fixture 10: Feature disabled has no effect',
    { options: { enableStruggleEscalation: false, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);

      on('tool.call', async (_$: any, e: any) => {
        return { error: 'Tool failed', isError: true };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      await $.prompt.submit({ text: 'Task with errors' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });
      await $.tool.call({ tool: 'Write', input: { path: 'fail.ts' } });
      await $.tool.call({ tool: 'Write', input: { path: 'fail.ts' } });
      await $.tool.call({ tool: 'Write', input: { path: 'fail.ts' } });
      await $.turn.complete({
        answer: 'Done',
        model: 'haiku',
        usage: { inputTokens: 1200 },
        stepCount: 3,
      });

      await $.prompt.submit({ text: 'No, that is wrong, fix it' });
      await consumeTurnStep($, { model: 'sonnet', messages: [] });

      expect(stepModels[0]).toBe('haiku');
      expect(stepModels[1]).toBe('haiku');

      const escalation = metrics.find((m) => m.event === 'model_router_struggle_escalation');
      expect(escalation).toBeFalsy();
    }
  );

  test(
    'Cost Impact Analysis: Track escalations vs baseline',
    { options: { enableStruggleEscalation: true, strategy: 'aggressive' } },
    async ($: any, on: any) => {
      const { metrics, stepModels } = setupStubs(on);
      const tokenUsage = { haiku: 0, sonnet: 0 };

      on('tool.call', async (_$: any, e: any) => {
        return { error: 'failed' };
      });

      on('turn.step', async function* (_$: any, e: any) {
        const model = e?.model || 'unknown';
        stepModels.push(model);
        yield { kind: 'text', index: 0, text: 'ok' };
        
        const tokens = 1200;
        if (/haiku/i.test(model)) {
          tokenUsage.haiku += tokens;
        } else if (/sonnet/i.test(model)) {
          tokenUsage.sonnet += tokens;
        }
        
        return { answer: 'ok', toolUses: [], usage: { inputTokens: tokens, outputTokens: 60 } };
      });

      await $.command.run({ command: 'clear', args: '' });
      metrics.length = 0;

      for (let i = 0; i < 5; i++) {
        await $.prompt.submit({ text: `Task ${i + 1}` });
        await consumeTurnStep($, { model: 'sonnet', messages: [] });
        
        if (i < 2) {
          await $.tool.call({ tool: 'Write', input: { path: 'file.ts' } });
          await $.tool.call({ tool: 'Write', input: { path: 'file.ts' } });
          await $.tool.call({ tool: 'Write', input: { path: 'file.ts' } });
        }
        
        await $.turn.complete({
          answer: `Done task ${i + 1}`,
          model: stepModels[stepModels.length - 1].includes('haiku') ? 'haiku' : 'sonnet',
          usage: { inputTokens: 1200 },
          stepCount: 2,
        });
      }

      const haikuCount = stepModels.filter((m) => /haiku/i.test(m)).length;
      const sonnetCount = stepModels.filter((m) => /sonnet/i.test(m)).length;
      
      expect(haikuCount).toBeGreaterThan(0);
      expect(sonnetCount).toBeGreaterThan(0);
      expect(sonnetCount).toBeLessThan(5);

      const escalations = metrics.filter((m) => m.event === 'model_router_struggle_escalation');
      expect(escalations.length).toBeGreaterThan(0);
    }
  );
});
