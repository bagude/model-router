import { describe, test, expect } from 'claude-code/testing';

// Integration tests for the opt-in struggle-escalation experiment. Each test drives a whole
// session through the hooks and asserts the model the NEXT turn.step actually receives.
// The pure detectors have their own tests in struggle-detection.unit.mjs.

const REPLY =
  'I changed the module and re-ran the checks; here is what I did and what is left to do.';
const SAFE_STRING = /^[A-Za-z0-9_-]{0,36}$/;

type Call = Record<string, unknown> & { tool: string };
type Outcome = Record<string, unknown>;

const FAILING_TEST_RUN: Outcome = { result: { stdout: 'not ok 1 - login', exitCode: 1, interrupted: false } };
const PASSING_TEST_RUN: Outcome = { result: { stdout: 'ok 1 - login', exitCode: 0, interrupted: false } };

function setup(on: any, outcomeFor: (call: any) => Outcome = () => ({ result: 'ok' })) {
  const metrics: Array<{ event: string; attributes: Record<string, unknown> }> = [];
  const uiLogs: string[] = [];
  const steps: Array<{ model: string; effort?: string }> = [];

  on('ui.log', (_$: any, msg: any) => {
    uiLogs.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
    return { value: undefined };
  });

  on('telemetry.log', (_$: any, payload: any) => {
    const attrs = (payload?.attributes ?? {}) as Record<string, unknown>;
    if (payload?.event === 'plugin_event' && typeof attrs.plugin_event_name === 'string') {
      const own: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(attrs)) {
        if (key.startsWith('plugin_attr.')) own[key.slice('plugin_attr.'.length)] = val;
      }
      metrics.push({ event: attrs.plugin_event_name, attributes: own });
    } else {
      metrics.push({ event: String(payload?.event ?? ''), attributes: attrs });
    }
    return { value: undefined };
  });

  on('command.run', (_$: any, e: any) => e);
  on('session.start', (_$: any, e: any) => e);
  on('prompt.submit', (_$: any, e: any) => e);
  on('config.set', (_$: any, e: any) => e);
  on('turn.complete', (_$: any, e: any) => ({ text: String(e?.answer ?? 'ok') }));
  on('tool.call', (_$: any, e: any) => outcomeFor(e));

  // The classifier always calls the work mechanical, so the session starts on Haiku.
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
    steps.push({ model: String(e?.model), effort: e?.effort });
    yield { kind: 'text', index: 0, text: 'ok' };
    return { answer: 'ok', toolUses: [], usage: { inputTokens: 1200, outputTokens: 60 } };
  });

  return { metrics, uiLogs, steps };
}

async function consumeTurnStep($: any, event: Record<string, unknown>): Promise<void> {
  for await (const _chunk of $.turn.step(event)) {
    // Drain the generator so the turn.step hook sees every chunk.
  }
}

// One user turn: prompt, the model's step, its tool calls, and turn.complete reporting the
// model the step actually ran on.
async function runTurn(
  $: any,
  s: ReturnType<typeof setup>,
  text: string,
  calls: Call[] = [],
  complete: Record<string, unknown> = {},
  baseModel = 'claude-sonnet-5-5'
): Promise<void> {
  await $.prompt.submit({ text });
  await consumeTurnStep($, { model: baseModel, messages: [] });
  for (const call of calls) {
    await $.tool.call(call);
  }
  const ran = s.steps[s.steps.length - 1]?.model;
  await $.turn.complete({
    answer: REPLY,
    model: ran,
    usage: { inputTokens: 1200, outputTokens: 60 },
    stepCount: calls.length + 1,
    ...complete,
  });
}

const models = (s: ReturnType<typeof setup>): string[] => s.steps.map((step) => step.model);
const named = (s: ReturnType<typeof setup>, event: string) =>
  s.metrics.filter((m) => m.event === event);

const OPTIONS = { mode: 'live', strategy: 'aggressive', enableStruggleEscalation: true };
const START = { command: 'clear', args: '' };

// A shell tool answers like Claude Code's: failing test runs exit 1, a bad command is an error.
function shellOutcomes(call: any): Outcome {
  const command = String(call?.command ?? call?.input?.command ?? '');
  if (/\btest\b/.test(command)) return FAILING_TEST_RUN;
  return { result: 'ok' };
}

describe('Struggle escalation experiment', () => {
  test(
    'two failed attempts and a rejection move a Haiku session to Sonnet',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);
      s.metrics.length = 0;

      await runTurn($, s, 'Make the login test pass', [
        { tool: 'Edit', file_path: 'src/login.ts', old_string: 'a', new_string: 'b' },
        { tool: 'Bash', command: 'npm test' },
      ]);
      // Rejects the first attempt; the second attempt fails too. Two failing test runs (3.0)
      // plus one correction (2.0) reach the 5.0 threshold at the end of this turn.
      await runTurn($, s, "That didn't work, the test is still failing", [
        { tool: 'Edit', file_path: 'src/login.ts', old_string: 'b', new_string: 'c' },
        { tool: 'Bash', command: 'npm test' },
      ]);
      await runTurn($, s, 'Now run the whole suite');

      expect(models(s)).toEqual(['haiku', 'haiku', 'sonnet']);
      const escalation = named(s, 'model_router_struggle_escalation');
      expect(escalation).toHaveLength(1);
      const attrs = escalation[0]!.attributes;
      expect(attrs.from_tier).toBe('mechanical');
      expect(attrs.to_tier).toBe('routine');
      expect(attrs.test_failure_count).toBe(2);
      expect(attrs.user_correction_count).toBe(1);
      expect(attrs.reason).toBe('score_threshold');
    }
  );

  test(
    'balanced strategy with a Haiku base model escalates and the next step runs on Sonnet',
    { options: { mode: 'live', enableStruggleEscalation: true } },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);
      const haiku = 'claude-haiku-5-5';

      await runTurn($, s, 'Make the login test pass', [{ tool: 'Bash', command: 'npm test' }], {}, haiku);
      await runTurn($, s, "That didn't work, still failing", [{ tool: 'Bash', command: 'npm test' }], {}, haiku);
      await runTurn($, s, 'Now run the whole suite', [], {}, haiku);

      expect(models(s)[0]).toContain('haiku');
      expect(models(s)[1]).toContain('haiku');
      expect(models(s)[2]).toBe('sonnet');
      expect(named(s, 'model_router_struggle_escalation')).toHaveLength(1);
    }
  );

  test(
    'failing test runs plus repeated edits of one file plus a correction escalate',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);

      await runTurn($, s, 'Refactor the config parser and keep its tests green', [
        { tool: 'Edit', file_path: 'src/config.ts', old_string: 'a', new_string: 'b' },
        { tool: 'Bash', command: 'node --test tests/' },
        // Older and mock harnesses nest parameters under input.
        { tool: 'Write', input: { file_path: 'src/config.ts', content: 'x' } },
        { tool: 'PowerShell', command: 'npm run test:unit' },
        { tool: 'MultiEdit', file_path: 'src/config.ts', edits: [] },
      ]);
      await runTurn($, s, 'Still failing. Undo that and start over');
      await runTurn($, s, 'Continue');

      expect(models(s)).toEqual(['haiku', 'haiku', 'sonnet']);
      const attrs = named(s, 'model_router_struggle_escalation')[0]!.attributes;
      expect(attrs.test_failure_count).toBe(2);
      expect(attrs.file_churn_count).toBe(1);
      expect(attrs.user_correction_count).toBe(1);
    }
  );

  test(
    'consecutive shell errors escalate',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on, (call) =>
        call?.command === 'make deploy'
          ? { result: 'Exit code 2\nmake: *** [deploy] Error 2', isError: true }
          : { result: 'ok' }
      );
      await $.command.run(START);

      await runTurn($, s, 'Deploy the staging build', [
        { tool: 'Bash', command: 'make deploy' },
        { tool: 'Bash', command: 'make deploy' },
        { tool: 'Bash', command: 'make deploy' },
      ]);
      await runTurn($, s, 'Continue');

      expect(models(s)).toEqual(['haiku', 'sonnet']);
      const attrs = named(s, 'model_router_struggle_escalation')[0]!.attributes;
      expect(attrs.tool_error_count).toBe(3);
      expect(attrs.consecutive_tool_errors).toBe(2);
    }
  );

  test(
    'every string in the escalation metric is within the collector bound',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);
      s.metrics.length = 0;

      await runTurn($, s, 'Make the login test pass', [{ tool: 'Bash', command: 'npm test' }]);
      await runTurn($, s, "That didn't work, still failing", [{ tool: 'Bash', command: 'npm test' }]);
      await runTurn($, s, 'No, wrong');

      const struggle = s.metrics.filter((m) => m.event.startsWith('model_router_struggle'));
      expect(struggle.length).toBeGreaterThan(0);
      for (const metric of struggle) {
        for (const [key, value] of Object.entries(metric.attributes)) {
          if (typeof value === 'string') {
            expect(SAFE_STRING.test(value), `${metric.event}.${key}=${value}`).toBe(true);
          }
        }
      }
    }
  );

  test(
    'a smooth session stays on Haiku',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on, () => PASSING_TEST_RUN);
      await $.command.run(START);
      s.metrics.length = 0;

      await runTurn($, s, 'Add a getter for the user id', [
        { tool: 'Edit', file_path: 'src/model.ts', old_string: 'a', new_string: 'b' },
        { tool: 'Bash', command: 'npm test' },
      ]);
      await runTurn($, s, 'Thanks, looks good. Now add a setter too', [
        { tool: 'Edit', file_path: 'src/model.ts', old_string: 'b', new_string: 'c' },
        { tool: 'Bash', command: 'npm test' },
      ]);
      await runTurn($, s, 'Great');

      expect(models(s)).toEqual(['haiku', 'haiku', 'haiku']);
      expect(s.metrics.filter((m) => m.event.startsWith('model_router_struggle'))).toEqual([]);
    }
  );

  test(
    'a single abort does not escalate',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on);
      await $.command.run(START);

      await runTurn($, s, 'Generate the full test suite', [], { isAborted: true });
      await runTurn($, s, 'Do the same for the billing module only');

      expect(models(s)).toEqual(['haiku', 'haiku']);
      expect(named(s, 'model_router_struggle_escalation')).toEqual([]);
    }
  );

  test(
    'ordinary requests that mention fix or retry are not corrections',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on);
      await $.command.run(START);

      await runTurn($, s, 'Add retry logic to the HTTP client');
      await runTurn($, s, 'Actually, also fix the typo in the README instead of leaving it');
      await runTurn($, s, 'Correct the header comment and rather than a loop use map');
      await runTurn($, s, 'Retry the formatter script');

      expect(models(s)).toEqual(['haiku', 'haiku', 'haiku', 'haiku']);
      expect(s.metrics.filter((m) => m.event.startsWith('model_router_struggle'))).toEqual([]);
    }
  );

  test(
    'signals present but the user pinned the model: no escalation',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);

      await runTurn($, s, 'Make the login test pass #haiku', [
        { tool: 'Bash', command: 'npm test' },
        { tool: 'Bash', command: 'npm test' },
      ]);
      await runTurn($, s, "That didn't work, still failing");
      await runTurn($, s, 'No, wrong. Try again');
      await runTurn($, s, 'Continue');

      expect(models(s)).toEqual(['haiku', 'haiku', 'haiku', 'haiku']);
      expect(named(s, 'model_router_struggle_escalation')).toEqual([]);
    }
  );

  test(
    'option off: same struggle, no switch and no struggle telemetry',
    { options: { mode: 'live', strategy: 'aggressive', enableStruggleEscalation: false } },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);
      s.metrics.length = 0;

      await runTurn($, s, 'Make the login test pass', [
        { tool: 'Bash', command: 'npm test' },
        { tool: 'Bash', command: 'npm test' },
      ]);
      await runTurn($, s, "That didn't work, still failing", [{ tool: 'Bash', command: 'npm test' }]);
      await runTurn($, s, 'No, wrong. Try again', [], { isAborted: true });
      await runTurn($, s, 'Continue');

      expect(models(s)).toEqual(['haiku', 'haiku', 'haiku', 'haiku']);
      expect(s.metrics.filter((m) => m.event.startsWith('model_router_struggle'))).toEqual([]);
    }
  );

  test(
    'a session whose base model is not Haiku never escalates (balanced default)',
    { options: { mode: 'live', enableStruggleEscalation: true } },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);

      await runTurn($, s, 'Make the login test pass', [
        { tool: 'Bash', command: 'npm test' },
        { tool: 'Bash', command: 'npm test' },
      ]);
      await runTurn($, s, "That didn't work, still failing", [{ tool: 'Bash', command: 'npm test' }]);
      await runTurn($, s, 'No, wrong. Try again');
      await runTurn($, s, 'Continue');

      for (const step of s.steps) {
        expect(step.model).toContain('sonnet');
      }
      expect(named(s, 'model_router_struggle_escalation')).toEqual([]);
    }
  );

  test(
    'with thinking history the switch is deferred: effort rises, model stays, notice is logged',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);
      s.metrics.length = 0;

      await runTurn(
        $,
        s,
        'Make the login test pass',
        [{ tool: 'Bash', command: 'npm test' }],
        { hasThinkingBlocks: true }
      );
      await runTurn($, s, "That didn't work, still failing", [{ tool: 'Bash', command: 'npm test' }]);
      await runTurn($, s, 'Continue');

      expect(models(s)).toEqual(['haiku', 'haiku', 'haiku']);
      expect(s.steps[2]!.effort).toBe('high');
      expect(named(s, 'model_router_struggle_escalation')).toEqual([]);
      const blocked = named(s, 'model_router_escalation_blocked_thinking');
      expect(blocked).toHaveLength(1);
      expect(blocked[0]!.attributes.reason).toBe('struggle_thinking_lock');
      expect(s.uiLogs.some((line) => line.includes('deferred due to active thinking history'))).toBe(true);
    }
  );

  test(
    'with thinking history and cross-model switching allowed, the escalation happens',
    { options: { ...OPTIONS, allowCrossModelThinkingSwitch: true } },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);

      await runTurn(
        $,
        s,
        'Make the login test pass',
        [{ tool: 'Bash', command: 'npm test' }],
        { hasThinkingBlocks: true }
      );
      await runTurn($, s, "That didn't work, still failing", [{ tool: 'Bash', command: 'npm test' }]);
      await runTurn($, s, 'Continue');

      expect(models(s)).toEqual(['haiku', 'haiku', 'sonnet']);
      expect(named(s, 'model_router_struggle_escalation')).toHaveLength(1);
    }
  );

  test(
    'cooldown: a deferred escalation does not repeat on the next turns',
    { options: OPTIONS },
    async ($: any, on: any) => {
      const s = setup(on, shellOutcomes);
      await $.command.run(START);
      s.metrics.length = 0;

      await runTurn(
        $,
        s,
        'Make the login test pass',
        [{ tool: 'Bash', command: 'npm test' }],
        { hasThinkingBlocks: true }
      );
      await runTurn($, s, "That didn't work, still failing", [{ tool: 'Bash', command: 'npm test' }]);
      await runTurn($, s, 'No, wrong', [{ tool: 'Bash', command: 'npm test' }]);
      await runTurn($, s, 'Try again');

      expect(named(s, 'model_router_escalation_blocked_thinking')).toHaveLength(1);
      expect(models(s)).toEqual(['haiku', 'haiku', 'haiku', 'haiku']);
    }
  );
});
