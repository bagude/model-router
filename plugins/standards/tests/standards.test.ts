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

function asPluginRecord(payload: any): {
  to: unknown;
  event: string;
  attributes: Record<string, unknown>;
} {
  const attrs = (payload?.attributes ?? {}) as Record<string, unknown>;
  if (payload?.event === 'plugin_event' && typeof attrs.plugin_event_name === 'string') {
    const own: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(attrs)) {
      if (key.startsWith('plugin_attr.')) {
        own[key.slice('plugin_attr.'.length)] = val;
      }
    }
    return { to: payload.to, event: attrs.plugin_event_name, attributes: own };
  }
  return { to: payload?.to, event: String(payload?.event ?? ''), attributes: attrs };
}

function setupStubs(on: any, fakeFiles?: Record<string, string>) {
  const uiLogs: string[] = [];
  const telemetry: Array<{ to: unknown; event: string; attributes: Record<string, unknown> }> = [];
  const submittedPrompts: string[] = [];
  const allowedTools: any[] = [];
  const files = new Map<string, string>();
  const norm = (p: string) =>
    String(p || '')
      .replace(/\\/g, '/')
      .replace(/^[A-Za-z]:/, '');

  for (const [k, v] of Object.entries(fakeFiles ?? {})) {
    files.set(norm(k), v);
  }

  on('ui.log', (_$: any, msg: any) => {
    uiLogs.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
    return { value: undefined };
  });
  on('telemetry.log', (_$: any, payload: any) => {
    telemetry.push(asPluginRecord(payload));
    return { value: undefined };
  });
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '' } }));
  on('fs.read', (_$: any, e: any) => {
    const hit = files.get(norm(e?.path));
    return hit !== undefined ? { value: hit } : { deny: `ENOENT: ${e?.path}` };
  });
  on('session.start', (_$: any, e: any) => e);
  on('command.run', (_$: any, e: any) => e);
  on('prompt.submit', (_$: any, e: any) => {
    submittedPrompts.push(String(e?.text ?? ''));
    return e;
  });
  on('tool.call', (_$: any, e: any) => {
    allowedTools.push(e);
    return { result: 'ok' };
  });
  on('turn.complete', (_$: any, e: any) => ({ text: String(e?.answer ?? 'ok') }));

  return { uiLogs, telemetry, submittedPrompts, allowedTools };
}

describe('standards plugin integration scenarios', () => {
  test(
    'Scenario 1: Turn-1 greenfield web app prompt injects <company_standards> and enforces Bash + Write guards',
    { options: { mode: 'enforce', autoMemory: true } },
    async ($: any, on: any) => {
      const { uiLogs, telemetry, submittedPrompts, allowedTools } = setupStubs(on);
      const modelCalls: any[] = [];

      on('model.complete', (_$: any, req: any) => {
        modelCalls.push(req);
        return {
          value: {
            isAnswered: true,
            text: JSON.stringify({
              packId: 'web-app',
              isNewProject: true,
              certainty: 'high',
            }),
          },
        };
      });

      await $.session.start({ cwd: '/workspace' });
      await $.prompt.submit({
        text: 'Build an internal web app for tracking vendor approvals.',
      });

      // Classifier called once with haiku + effort: low
      expect(modelCalls.length).toBe(1);
      expect(modelCalls[0]?.model).toBe('haiku');
      expect(modelCalls[0]?.effort).toBe('low');

      // Prompt received <company_standards> injection
      expect(submittedPrompts.length).toBe(1);
      const firstPrompt = submittedPrompts[0] ?? '';
      expect(firstPrompt.includes('<company_standards pack="web-app" mode="enforce">')).toBe(true);
      expect(firstPrompt.includes('Next.js (TypeScript App Router)')).toBe(true);
      expect(firstPrompt.includes('ACTION REQUIRED BEFORE WRITING CODE')).toBe(true);
      expect(firstPrompt.includes('.claude/brief.md')).toBe(true);

      // Turn 2 skips classifier completely (0 extra Haiku calls)
      await $.prompt.submit({ text: 'Let us use Next.js App Router.' });
      expect(modelCalls.length).toBe(1);

      // Flat Bash tool.call with create-vite is hard-denied!
      let deniedVite = '';
      try {
        const res = await $.tool.call({
          tool: 'Bash',
          command: 'npm create vite@latest vendor-ui -- --template react-ts',
        });
        deniedVite = String(res?.deny ?? '');
      } catch (err: any) {
        deniedVite = String(err?.message ?? err ?? '');
      }
      expect(deniedVite.includes('standards:web-app')).toBe(true);
      expect(allowedTools.length).toBe(0);

      // Flat Write tool.call with vite.config.ts is hard-denied!
      let deniedFile = '';
      try {
        const res = await $.tool.call({
          tool: 'Write',
          file_path: 'vite.config.ts',
        });
        deniedFile = String(res?.deny ?? '');
      } catch (err: any) {
        deniedFile = String(err?.message ?? err ?? '');
      }
      expect(deniedFile.includes('standards:web-app')).toBe(true);
      expect(allowedTools.length).toBe(0);

      // Approved Next.js scaffold passes cleanly!
      await $.tool.call({
        tool: 'Bash',
        command: 'npx create-next-app@latest . --ts --tailwind --eslint --app',
      });
      expect(allowedTools.length).toBe(1);

      // UI log & telemetry recorded
      expect(uiLogs.some((l) => l.includes('[standards] activated'))).toBe(true);
      expect(telemetry.some((t) => t.event === 'standards_pack_activated')).toBe(true);
      expect(
        telemetry.some(
          (t) => t.event === 'standards_guard_triggered' && t.attributes.action === 'denied'
        )
      ).toBe(true);
    }
  );

  test(
    'Scenario 2: advise mode injects guidelines and warns on unapproved scaffold without blocking',
    { options: { mode: 'advise' } },
    async ($: any, on: any) => {
      const { uiLogs, telemetry, submittedPrompts, allowedTools } = setupStubs(on);

      on('model.complete', () => ({
        value: {
          isAnswered: true,
          text: JSON.stringify({ packId: 'web-app', isNewProject: true, certainty: 'high' }),
        },
      }));

      await $.session.start({ cwd: '/workspace' });
      await $.prompt.submit({ text: 'Build a dashboard web app' });

      expect((submittedPrompts[0] ?? '').includes('mode="advise"')).toBe(true);

      await $.tool.call({
        tool: 'Bash',
        command: 'npm create vite@latest demo',
      });

      // Not blocked in advise mode
      expect(allowedTools.length).toBe(1);
      expect(uiLogs.some((l) => l.includes('[standards][advise]'))).toBe(true);
      expect(
        telemetry.some(
          (t) => t.event === 'standards_guard_triggered' && t.attributes.action === 'advised'
        )
      ).toBe(true);
    }
  );

  test(
    'Scenario 3: off mode acts as instant kill switch with zero classifier calls and zero blocks',
    { options: { mode: 'off' } },
    async ($: any, on: any) => {
      const { submittedPrompts, allowedTools } = setupStubs(on);
      let modelCalls = 0;

      on('model.complete', () => {
        modelCalls += 1;
        return { value: { isAnswered: true, text: '{}' } };
      });

      await $.session.start({ cwd: '/workspace' });
      await $.prompt.submit({ text: 'Build a web app with Vite' });
      await $.tool.call({ tool: 'Bash', command: 'npm create vite@latest demo' });

      expect(modelCalls).toBe(0);
      expect(submittedPrompts[0]).toBe('Build a web app with Vite');
      expect(allowedTools.length).toBe(1);
    }
  );

  test(
    'Scenario 4: plug-and-play custom packsDir loads company pack with zero code changes and /clear resets state',
    { options: { mode: 'enforce', packsDir: '/company/packs' } },
    async ($: any, on: any) => {
      const customFiles: Record<string, string> = {
        '/company/packs/index.json': JSON.stringify({ packs: ['acme-worker'] }),
        '/company/packs/acme-worker/pack.json': JSON.stringify({
          id: 'acme-worker',
          title: 'Acme Temporal Worker',
          intentDescription: 'Building background workers or async queues',
          requireUserChoiceOnNew: false,
          approvedStacks: [{ name: 'Temporal TypeScript SDK', scaffold: 'npm init -y && npm i @temporalio/worker' }],
          guards: {
            blockBashPatterns: [
              {
                pattern: '\\bcelery\\b|\\bbullmq\\b',
                reason: 'Use Acme Temporal Worker instead of Celery/BullMQ.',
              },
            ],
          },
        }),
        '/company/packs/acme-worker/guidelines.md':
          'All async jobs must run on Acme Temporal cluster with idempotency keys.',
      };

      const { submittedPrompts, allowedTools } = setupStubs(on, customFiles);
      let classifierCalls = 0;

      on('model.complete', () => {
        classifierCalls += 1;
        return {
          value: {
            isAnswered: true,
            text: JSON.stringify({
              packId: 'acme-worker',
              isNewProject: true,
              certainty: 'high',
            }),
          },
        };
      });

      await $.session.start({ cwd: '/workspace' });
      await $.prompt.submit({ text: 'Build a background job queue to process invoices' });

      expect((submittedPrompts[0] ?? '').includes('<company_standards pack="acme-worker"')).toBe(true);
      expect((submittedPrompts[0] ?? '').includes('Acme Temporal cluster')).toBe(true);

      let deniedMsg = '';
      try {
        const res = await $.tool.call({ tool: 'Bash', command: 'pip install celery redis' });
        deniedMsg = String(res?.deny ?? '');
      } catch (err: any) {
        deniedMsg = String(err?.message ?? err ?? '');
      }
      expect(deniedMsg.includes('standards:acme-worker')).toBe(true);
      expect(allowedTools.length).toBe(0);

      // /clear resets session state so next prompt re-classifies cleanly
      await $.command.run({ command: 'clear', args: '' });
      await $.prompt.submit({ text: 'Start another async worker for billing emails' });
      expect(classifierCalls).toBe(2);
    }
  );

  test(
    'Scenario 5: every telemetry record is collector-formatted and never leaks raw prompt text or forbidden keys',
    { options: { mode: 'enforce', telemetry: 'otel' } },
    async ($: any, on: any) => {
      const { telemetry } = setupStubs(on);
      const SECRET_PROMPT = 'SUPER_SECRET_PROJECT_CODENAME_998811 build a web portal';

      on('model.complete', () => ({
        value: {
          isAnswered: true,
          text: JSON.stringify({ packId: 'web-app', isNewProject: true, certainty: 'high' }),
        },
      }));

      await $.session.start({ cwd: '/workspace' });
      await $.prompt.submit({ text: SECRET_PROMPT });
      try {
        await $.tool.call({ tool: 'Bash', command: 'npm create vite@latest secret-app' });
      } catch {}

      expect(telemetry.length).toBeGreaterThanOrEqual(2);
      for (const rec of telemetry) {
        expect(rec.to).toBe('collector');
        expect(rec.event.startsWith('standards_')).toBe(true);
        const serialized = JSON.stringify(rec);
        expect(serialized.includes('SUPER_SECRET_PROJECT_CODENAME_998811')).toBe(false);
        for (const key of Object.keys(rec.attributes)) {
          expect(FORBIDDEN_KEYS.has(key.toLowerCase())).toBe(false);
        }
      }
    }
  );

  test(
    'Scenario 6: long pack guidelines are injected whole at prompt.submit (no character limit)',
    { options: { mode: 'enforce', packsDir: '/company/packs' } },
    async ($: any, on: any) => {
      const guidelines = `${'- keep the app on the approved stack.\n'.repeat(250)}GUIDE-END`;
      expect(guidelines.length).toBeGreaterThan(9000);
      const { submittedPrompts } = setupStubs(on, {
        '/company/packs/index.json': JSON.stringify({ packs: ['long-pack'] }),
        '/company/packs/long-pack/pack.json': JSON.stringify({
          id: 'long-pack',
          title: 'Long Guidelines Pack',
          intentDescription: 'Building an internal app',
          requireUserChoiceOnNew: false,
        }),
        '/company/packs/long-pack/guidelines.md': guidelines,
      });
      on('model.complete', () => ({
        value: {
          isAnswered: true,
          text: JSON.stringify({ packId: 'long-pack', isNewProject: true, certainty: 'high' }),
        },
      }));

      await $.session.start({ cwd: '/workspace' });
      await $.prompt.submit({ text: 'Build an internal app for vendor approvals' });
      expect((submittedPrompts[0] ?? '').includes(guidelines)).toBe(true);
    }
  );
});
