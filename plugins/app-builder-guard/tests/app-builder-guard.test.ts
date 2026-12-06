import { describe, test, expect } from 'claude-code/testing';

const FORBIDDEN_KEYS = new Set([
  'prompt',
  'text',
  'rawtext',
  'messages',
  'filepath',
  'code',
  'content',
  'secret',
  'token',
]);

const SYNTHETIC_ANTHROPIC_KEY = 'sk-' + 'ant-api03-TEST0123456789abcdefghijklmno';
const SYNTHETIC_GH_TOKEN = 'gh' + 'p_1234567890abcdefghijklmnopqrstuvwxyz';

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

function setupStubs(
  on: any, fakeFiles?: Record<string, string>, shellResult?: (e: any) => unknown,
) {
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
    if ((e?.tool === 'Bash' || e?.tool === 'PowerShell') && (e.command === 'npm run build' || e.command === 'npm test')) {
      return shellResult ? shellResult(e) : { result: { stdout: 'built', interrupted: false } };
    }
    return { result: 'ok' };
  });
  on('turn.complete', (_$: any, e: any) => ({ text: String(e?.answer ?? 'ok') }));

  return { uiLogs, telemetry, submittedPrompts, allowedTools };
}

async function callToolExpectDeny($: any, event: Record<string, unknown>): Promise<string> {
  try {
    const res = await $.tool.call(event);
    return String(res?.deny ?? '');
  } catch (err: any) {
    return String(err?.message ?? err ?? '');
  }
}

describe('app-builder-guard plugin integration scenarios', () => {
  test(
    'Scenario 1 (Phase 1 Spec-First): blocks app code until .claude/plan.md is drafted and user replies "Looks good"',
    { options: { mode: 'enforce' } },
    async ($: any, on: any) => {
      const { submittedPrompts, allowedTools, telemetry } = setupStubs(on);

      await $.session.start({ cwd: '/workspace' });
      await $.prompt.submit({ text: 'Build an internal web app for tracking vendor approvals.' });

      const first = submittedPrompts[0] ?? '';
      expect(first.includes('<app_builder_guard phase="spec_first" mode="enforce">')).toBe(true);

      // App code blocked before plan exists
      const denyBeforePlan = await callToolExpectDeny($, {
        tool: 'Write',
        file_path: 'src/app/page.tsx',
        content: 'export default function Home() { return null; }',
      });
      expect(denyBeforePlan.includes('spec_first:plan_not_drafted')).toBe(true);
      expect(allowedTools.length).toBe(0);

      // Writing .claude/plan.md IS allowed
      await $.tool.call({
        tool: 'Write',
        file_path: '.claude/plan.md',
        content: '# Vendor Approvals Plan\nUsers: Finance & Ops',
      });
      expect(allowedTools.length).toBe(1);

      // Still blocked until user approves the drafted plan
      const denyAwaitApproval = await callToolExpectDeny($, {
        tool: 'Write',
        file_path: 'src/app/page.tsx',
        content: 'export default function Home() { return null; }',
      });
      expect(denyAwaitApproval.includes('spec_first:awaiting_plan_approval')).toBe(true);

      // User approves in plain English -> coding unlocks!
      await $.prompt.submit({ text: 'Looks good, go ahead!' });
      await $.tool.call({
        tool: 'Write',
        file_path: 'src/app/page.tsx',
        content: 'export default function Home() { return null; }',
      });
      expect(allowedTools.length).toBe(2);
      expect(telemetry.some((t) => t.event === 'app_builder_guard_plan_approved')).toBe(true);
    }
  );

  test(
    'Scenario 2 (Phase 2 Secret & Fake-Auth Shield): warns on pasted key and hard-blocks secrets, fake auth, .env, and CSVs',
    { options: { mode: 'enforce', specFirst: false } },
    async ($: any, on: any) => {
      const { submittedPrompts, allowedTools } = setupStubs(on);

      await $.session.start({ cwd: '/workspace' });
      await $.prompt.submit({
        text: `Connect my app using Anthropic key ${SYNTHETIC_ANTHROPIC_KEY}`,
      });

      const promptOut = submittedPrompts[0] ?? '';
      expect(promptOut.includes('<app_builder_guard phase="secret_shield"')).toBe(true);

      const denyKey = await callToolExpectDeny($, {
        tool: 'Write',
        file_path: 'src/api.ts',
        content: `export const GH = "${SYNTHETIC_GH_TOKEN}";`,
      });
      expect(denyKey.includes('secret_shield:github_token')).toBe(true);

      const denyFakeAuth = await callToolExpectDeny($, {
        tool: 'Edit',
        file_path: 'src/auth.ts',
        new_string: 'if (password === "admin123") return true;',
      });
      expect(denyFakeAuth.includes('secret_shield:hardcoded_password_check')).toBe(true);

      const denyEnv = await callToolExpectDeny($, {
        tool: 'Write',
        file_path: '.env',
        content: 'SECRET=123',
      });
      expect(denyEnv.includes('secret_shield:env_secret_file')).toBe(true);

      const denyCsv = await callToolExpectDeny($, {
        tool: 'Write',
        file_path: 'employees.csv',
        content: 'name,salary\nAlex,120000',
      });
      expect(denyCsv.includes('secret_shield:tracked_spreadsheet_data')).toBe(true);

      const denyGitAdd = await callToolExpectDeny($, {
        tool: 'Bash',
        command: 'git add .env',
      });
      expect(denyGitAdd.includes('secret_shield:git_add_env')).toBe(true);

      expect(allowedTools.length).toBe(0);

      // Safe .env.example and fixtures/sample.csv pass cleanly
      await $.tool.call({
        tool: 'Write',
        file_path: '.env.example',
        content: 'ANTHROPIC_API_KEY=your_key_here',
      });
      await $.tool.call({
        tool: 'Write',
        file_path: 'fixtures/sample.csv',
        content: 'name,role\nMockUser,viewer',
      });
      expect(allowedTools.length).toBe(2);
    }
  );

  test(
    'Scenario 3 (Phase 3 Verify & Ship): only a successful foreground build after the latest edit lifts the gate',
    { options: { mode: 'enforce', specFirst: false } },
    async ($: any, on: any) => {
      let buildOutput: any = {};
      const { allowedTools, uiLogs } = setupStubs(on, undefined, () => buildOutput);
      const push = { tool: 'Bash', command: 'git push origin main' };
      const build = { tool: 'Bash', command: 'npm run build' };
      const denied = async () =>
        expect((await callToolExpectDeny($, push)).includes('unverified_push_or_deploy')).toBe(true);

      await $.session.start({ cwd: '/workspace' });
      await $.tool.call({
        tool: 'Write',
        file_path: 'src/app/page.tsx',
        content: 'export default function App() { return "hi"; }',
      });
      await $.turn.complete({ answer: 'Done!' });
      expect(uiLogs.some((l) => l.includes('Run /ship or ask Claude to verify'))).toBe(true);
      await denied();

      for (const outcome of [
        { result: 'Exit code 1', isError: true },
        { result: { stdout: '', exitCode: 2 } },
        { result: { stdout: '', backgroundTaskId: 'running' } },
        { result: { stdout: '', interrupted: true } },
        { result: { stdout: '', timedOutAfterMs: 500 } },
        { result: 'unknown result shape' },
      ]) {
        buildOutput = outcome;
        await $.tool.call(build);
        await denied();
      }

      buildOutput = { result: { stdout: '', interrupted: false } };
      await $.tool.call(build);
      await $.tool.call(push);
      expect(allowedTools.at(-1)?.command).toBe(push.command);

      await $.tool.call({ tool: 'Edit', file_path: 'src/app/page.tsx', old_string: 'hi', new_string: 'bye' });
      await denied();
    }
  );

  test(
    'Scenario 4: plug-and-play custom configDir loads company rules, advise warns without blocking, off is kill switch',
    { options: { mode: 'advise', specFirst: false, configDir: '/company/guard' } },
    async ($: any, on: any) => {
      const customFiles: Record<string, string> = {
        '/company/guard/secret-rules.json': JSON.stringify({
          secretPatterns: [
            {
              id: 'acme_corp_secret',
              pattern: '\\bACME_SECRET_[A-Z0-9]{8,}\\b',
              reason: 'Acme internal corp secret detected.',
            },
          ],
        }),
      };
      const { uiLogs, allowedTools } = setupStubs(on, customFiles);

      await $.session.start({ cwd: '/workspace' });
      await $.tool.call({
        tool: 'Write',
        file_path: 'src/config.ts',
        content: 'const k = "ACME_SECRET_99887766AA";',
      });

      // In advise mode: logs warning via ui.log but does NOT block
      expect(allowedTools.length).toBe(1);
      expect(uiLogs.some((l) => l.includes('[app-builder-guard][advise][secret_shield]'))).toBe(true);
    }
  );

  test(
    'Scenario 3b: an MCP deploy tool named in pushOrDeployToolNames is gated like git push',
    { options: { mode: 'enforce', specFirst: false, configDir: '/company/guard' } },
    async ($: any, on: any) => {
      const customFiles: Record<string, string> = {
        '/company/guard/deploy-contract.json': JSON.stringify({
          pushOrDeployToolNames: ['mcp__*__deploy_app'],
        }),
      };
      const { allowedTools } = setupStubs(on, customFiles);

      await $.session.start({ cwd: '/workspace' });
      await $.tool.call({ tool: 'Write', file_path: 'src/app.ts', content: 'export const x = 1;' });
      const reason = await callToolExpectDeny($, {
        tool: 'mcp__acme-deploy__deploy_app',
        input: { app_name: 'demo' },
      });
      expect(reason.includes('unverified_push_or_deploy')).toBe(true);

      await $.tool.call({ tool: 'PowerShell', command: 'npm run build' });
      const before = allowedTools.length;
      await $.tool.call({ tool: 'mcp__acme-deploy__deploy_app', input: { app_name: 'demo' } });
      expect(allowedTools.length).toBe(before + 1);
    }
  );

  test(
    'Scenario 4b: a configDir that lists only its own rules adds them to the defaults, it does not replace them',
    { options: { mode: 'enforce', specFirst: false, configDir: '/company/guard' } },
    async ($: any, on: any) => {
      const customFiles: Record<string, string> = {
        '/company/guard/secret-rules.json': JSON.stringify({
          secretPatterns: [
            {
              id: 'acme_corp_secret',
              pattern: '\\bACME_SECRET_[A-Z0-9]{8,}\\b',
              reason: 'Acme internal corp secret detected.',
            },
          ],
          fakeAuthPatterns: [],
          blockedWriteFiles: [],
          blockedBashPatterns: [],
        }),
      };
      setupStubs(on, customFiles);

      await $.session.start({ cwd: '/workspace' });
      // Company rule applies
      const company = await callToolExpectDeny($, {
        tool: 'Write',
        file_path: 'src/config.ts',
        content: 'const k = "ACME_SECRET_99887766AA";',
      });
      expect(company.includes('acme_corp_secret')).toBe(true);
      // Default rules still apply
      const gh = await callToolExpectDeny($, {
        tool: 'Write',
        file_path: 'src/leak.ts',
        content: `const t = "${SYNTHETIC_GH_TOKEN}";`,
      });
      expect(gh.includes('github_token')).toBe(true);
      const env = await callToolExpectDeny($, { tool: 'Write', file_path: '.env', content: 'A=1' });
      expect(env.includes('env_secret_file')).toBe(true);
      for (const tool of ['Bash', 'PowerShell']) {
        const add = await callToolExpectDeny($, { tool, command: 'git add .env' });
        expect(add.includes('git_add_env')).toBe(true);
      }
    }
  );

  test(
    'Scenario 5: zero-PII telemetry never leaks raw prompt text or detected secret literals',
    { options: { mode: 'enforce', specFirst: false, telemetry: 'otel' } },
    async ($: any, on: any) => {
      const { telemetry } = setupStubs(on);

      await $.session.start({ cwd: '/workspace' });
      await $.prompt.submit({ text: `My secret is ${SYNTHETIC_ANTHROPIC_KEY}` });
      await callToolExpectDeny($, {
        tool: 'Write',
        file_path: 'src/leak.ts',
        content: `const t = "${SYNTHETIC_GH_TOKEN}";`,
      });

      expect(telemetry.length).toBeGreaterThanOrEqual(2);
      for (const rec of telemetry) {
        expect(rec.to).toBe('collector');
        expect(rec.event.startsWith('app_builder_guard_')).toBe(true);
        const raw = JSON.stringify(rec);
        expect(raw.includes(SYNTHETIC_ANTHROPIC_KEY)).toBe(false);
        expect(raw.includes(SYNTHETIC_GH_TOKEN)).toBe(false);
        for (const k of Object.keys(rec.attributes)) {
          expect(FORBIDDEN_KEYS.has(k.toLowerCase())).toBe(false);
        }
      }
    }
  );
});
