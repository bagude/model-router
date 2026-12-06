import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_GUARD_BUNDLE,
  buildSpecFirstInjection,
  checkSecretShieldTool,
  checkSpecFirstToolGate,
  checkVerifyBeforePush,
  isSourceCodeFile,
  isVerifyBashCommand,
  looksLikeAppBuildPrompt,
  looksLikePlanApproval,
  mergeSecretRules,
  resolveGuardMode,
  sameConfigDir,
  scanPromptForSecrets,
} from '../hooks/guard.ts';
import {
  MAX_CONTEXT_CHARS,
  loadMergedGuardConfig,
  runSessionStart,
} from '../hooks/scripts/session-start.mjs';
import {
  createCheckpoint,
  listCheckpoints,
  previewCheckpoint,
  restoreCheckpoint,
} from '../hooks/scripts/checkpoint.mjs';

// Construct synthetic test tokens via concatenation so repo secret scanners never flag fixtures
const FAKE_ANTHROPIC = 'sk-' + 'ant-api03-TEST0123456789abcdefghijklmno';
const FAKE_AWS = 'AKIA' + 'IOSFODNN7EXAMPLE';
const FAKE_GH = 'gh' + 'p_1234567890abcdefghijklmnopqrstuvwxyz';
const FAKE_DB_URL = 'postgres://admin:' + 'SuperSecretPass99@db.internal:5432/prod';

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('app-builder-guard Phase 1 (Spec-First)', () => {
  test('resolveGuardMode defaults to enforce and supports off/advise/enforce', () => {
    assert.equal(resolveGuardMode(undefined), 'enforce');
    assert.equal(resolveGuardMode('bad'), 'enforce');
    assert.equal(resolveGuardMode('off'), 'off');
    assert.equal(resolveGuardMode('advise'), 'advise');
    assert.equal(resolveGuardMode('enforce'), 'enforce');
  });

  test('detects app build intent and plain-English approvals', () => {
    assert.equal(looksLikeAppBuildPrompt('Build an internal web app for tracking vendor approvals'), true);
    assert.equal(looksLikeAppBuildPrompt('Create a dashboard for finance team budgets'), true);
    assert.equal(looksLikeAppBuildPrompt('What is the weather today?'), false);

    assert.equal(looksLikePlanApproval('Looks good, go ahead!'), true);
    assert.equal(looksLikePlanApproval('approved'), true);
    assert.equal(looksLikePlanApproval('Build it #skip-plan'), true);
    assert.equal(looksLikePlanApproval('Can we change step 2 to also email finance?'), false);
  });

  test('spec-first tool gate blocks app code & scaffolds before approval, allows .claude/plan.md', () => {
    const allowedPlan = checkSpecFirstToolGate(
      { tool: 'Write', file_path: '.claude/plan.md', content: '# Plan' },
      { planFile: '.claude/plan.md', planRequired: true, planDrafted: false, planApproved: false }
    );
    assert.equal(allowedPlan.matched, false);

    const blockedApp = checkSpecFirstToolGate(
      { tool: 'Write', file_path: 'src/app/page.tsx', content: 'export default function Page() {}' },
      { planFile: '.claude/plan.md', planRequired: true, planDrafted: false, planApproved: false }
    );
    assert.equal(blockedApp.matched, true);
    assert.equal(blockedApp.phase, 'spec_first');
    assert.equal(blockedApp.ruleId, 'plan_not_drafted');

    const blockedScaffold = checkSpecFirstToolGate(
      { tool: 'Bash', command: 'npx create-next-app@latest .' },
      { planFile: '.claude/plan.md', planRequired: true, planDrafted: true, planApproved: false }
    );
    assert.equal(blockedScaffold.matched, true);
    assert.equal(blockedScaffold.ruleId, 'scaffold_before_plan');

    const blockedPsScaffold = checkSpecFirstToolGate(
      { tool: 'PowerShell', command: 'npm install next react' },
      { planFile: '.claude/plan.md', planRequired: true, planDrafted: true, planApproved: false }
    );
    assert.equal(blockedPsScaffold.matched, true);
    assert.equal(blockedPsScaffold.ruleId, 'scaffold_before_plan');

    const unlocked = checkSpecFirstToolGate(
      { tool: 'Write', file_path: 'src/app/page.tsx', content: 'export default function Page() {}' },
      { planFile: '.claude/plan.md', planRequired: true, planDrafted: true, planApproved: true }
    );
    assert.equal(unlocked.matched, false);

    const injection = buildSpecFirstInjection(DEFAULT_GUARD_BUNDLE, 'enforce');
    assert.ok(injection.includes('<app_builder_guard phase="spec_first" mode="enforce">'));
    assert.ok(injection.includes('.claude/plan.md'));
  });
});

describe('app-builder-guard Phase 2 (Secret, PII & Fake-Auth Shield)', () => {
  test('scanPromptForSecrets detects API keys, AWS keys, GitHub tokens, and DB passwords', () => {
    const r1 = scanPromptForSecrets(`Use my key ${FAKE_ANTHROPIC}`, DEFAULT_GUARD_BUNDLE.secretRules);
    assert.equal(r1.found, true);
    assert.equal(r1.ruleId, 'anthropic_key');

    const r2 = scanPromptForSecrets(`AWS=${FAKE_AWS}`, DEFAULT_GUARD_BUNDLE.secretRules);
    assert.equal(r2.found, true);
    assert.equal(r2.ruleId, 'aws_access_key');

    const r3 = scanPromptForSecrets(`DB=${FAKE_DB_URL}`, DEFAULT_GUARD_BUNDLE.secretRules);
    assert.equal(r3.found, true);
    assert.equal(r3.ruleId, 'db_url_with_password');

    const ok = scanPromptForSecrets('Read DATABASE_URL from process.env', DEFAULT_GUARD_BUNDLE.secretRules);
    assert.equal(ok.found, false);
  });

  test('checkSecretShieldTool blocks hardcoded secrets, fake auth, .env, tracked CSVs, and git add .env', () => {
    // Hardcoded secret in Write (flat Claude Code 2.1.333+ shape)
    const secWrite = checkSecretShieldTool(
      { tool: 'Write', file_path: 'src/client.ts', content: `const token = "${FAKE_GH}";` },
      DEFAULT_GUARD_BUNDLE.secretRules
    );
    assert.equal(secWrite.matched, true);
    assert.equal(secWrite.ruleId, 'github_token');

    // Fake hardcoded password check in Edit
    const fakeAuth = checkSecretShieldTool(
      { tool: 'Edit', file_path: 'src/login.ts', new_string: 'if (password === "admin123") return true;' },
      DEFAULT_GUARD_BUNDLE.secretRules
    );
    assert.equal(fakeAuth.matched, true);
    assert.equal(fakeAuth.ruleId, 'hardcoded_password_check');

    // Direct .env write blocked, .env.example allowed!
    const envBlock = checkSecretShieldTool(
      { tool: 'Write', file_path: '.env', content: 'API_KEY=something' },
      DEFAULT_GUARD_BUNDLE.secretRules
    );
    assert.equal(envBlock.matched, true);
    assert.equal(envBlock.ruleId, 'env_secret_file');

    const envExampleOk = checkSecretShieldTool(
      { tool: 'Write', file_path: '.env.example', content: 'API_KEY=your_api_key_here\nDATABASE_URL=postgres://user:pass@localhost/db' },
      DEFAULT_GUARD_BUNDLE.secretRules
    );
    assert.equal(envExampleOk.matched, false);

    // Tracked CSV blocked, fixtures/ CSV allowed!
    const csvBlock = checkSecretShieldTool(
      { tool: 'Write', file_path: 'customers.csv', content: 'name,ssn\nJane,123' },
      DEFAULT_GUARD_BUNDLE.secretRules
    );
    assert.equal(csvBlock.matched, true);
    assert.equal(csvBlock.ruleId, 'tracked_spreadsheet_data');

    const fixtureOk = checkSecretShieldTool(
      { tool: 'Write', file_path: 'fixtures/sample-vendors.csv', content: 'name,status\nAcme,approved' },
      DEFAULT_GUARD_BUNDLE.secretRules
    );
    assert.equal(fixtureOk.matched, false);

    // git add .env blocked
    const gitAddEnv = checkSecretShieldTool(
      { tool: 'Bash', command: 'git add -f .env' },
      DEFAULT_GUARD_BUNDLE.secretRules
    );
    assert.equal(gitAddEnv.matched, true);
    assert.equal(gitAddEnv.ruleId, 'git_add_env');

    // Same command rules through the Windows PowerShell tool
    const psGitAddEnv = checkSecretShieldTool(
      { tool: 'PowerShell', command: 'git add -f .env' },
      DEFAULT_GUARD_BUNDLE.secretRules
    );
    assert.equal(psGitAddEnv.matched, true);
    assert.equal(psGitAddEnv.ruleId, 'git_add_env');

    const psSecret = checkSecretShieldTool(
      { tool: 'PowerShell', command: `$env:GH_TOKEN = "${FAKE_GH}"` },
      DEFAULT_GUARD_BUNDLE.secretRules
    );
    assert.equal(psSecret.matched, true);
    assert.equal(psSecret.ruleId, 'bash_github_token');
    assert.match(psSecret.reason, /PowerShell command/);
  });
});

describe('app-builder-guard config merge (mod configDir path)', () => {
  test('mergeSecretRules adds a company layer to the defaults by id instead of replacing them', () => {
    const base = DEFAULT_GUARD_BUNDLE.secretRules;
    const merged = mergeSecretRules(base, {
      secretPatterns: [
        { id: 'acme_secret', pattern: 'ACME_[0-9]{8}', reason: 'acme' },
        { id: 'github_token', pattern: 'ghx_[0-9]{4}', reason: 'overridden' },
      ],
      fakeAuthPatterns: [],
      blockedWriteFiles: [],
      blockedBashPatterns: [],
    });
    const ids = merged.secretPatterns.map((r) => r.id);
    assert.ok(ids.includes('acme_secret'));
    for (const r of base.secretPatterns) assert.ok(ids.includes(r.id), r.id);
    assert.equal(merged.secretPatterns.find((r) => r.id === 'github_token').reason, 'overridden');
    assert.deepEqual(merged.fakeAuthPatterns, base.fakeAuthPatterns);
    assert.deepEqual(merged.blockedWriteFiles, base.blockedWriteFiles);
    assert.deepEqual(merged.blockedBashPatterns, base.blockedBashPatterns);
    assert.equal(mergeSecretRules(base, null), base);

    const gitAddEnv = checkSecretShieldTool({ tool: 'Bash', command: 'git add .env' }, merged);
    assert.equal(gitAddEnv.ruleId, 'git_add_env');
  });

  test('sameConfigDir ignores slash direction, trailing slash and case; empty never matches', () => {
    assert.equal(sameConfigDir('C:\\co\\guard\\', 'c:/co/guard'), true);
    assert.equal(sameConfigDir('/co/guard', '/co/other'), false);
    assert.equal(sameConfigDir('', ''), false);
    assert.equal(sameConfigDir(undefined, '/co/guard'), false);
  });

  test('runSessionStart records the custom config dir it merged, and only one that exists', async () => {
    const root = await makeTempDir('abg-cfgdir-');
    try {
      const custom = path.join(root, 'company');
      await fs.mkdir(custom, { recursive: true });
      const repo = path.join(root, 'repo');
      await fs.mkdir(repo, { recursive: true });
      const home = path.join(root, 'home');
      const hit = await runSessionStart({ cwd: repo, homeDir: home, pluginDataDir: '', customConfigDir: custom });
      assert.equal(hit.bundle.customConfigDir, custom);
      const miss = await runSessionStart({
        cwd: repo, homeDir: home, pluginDataDir: '', customConfigDir: path.join(root, 'missing'),
      });
      assert.equal(miss.bundle.customConfigDir, '');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('app-builder-guard Phase 3 (Live Verify & Push Gate)', () => {
  test('blocks git push / gh pr create when dirty source files have not been verified', () => {
    assert.equal(isSourceCodeFile('src/app/page.tsx'), true);
    assert.equal(isSourceCodeFile('.claude/plan.md'), false);
    assert.equal(isVerifyBashCommand('npm run build', DEFAULT_GUARD_BUNDLE.deployContract), true);
    assert.equal(isVerifyBashCommand('pytest -q', DEFAULT_GUARD_BUNDLE.deployContract), true);

    const blockedPush = checkVerifyBeforePush(
      { tool: 'Bash', command: 'git push origin main' },
      DEFAULT_GUARD_BUNDLE.deployContract,
      { dirtyFileCount: 2, verifiedSinceLastEdit: false }
    );
    assert.equal(blockedPush.matched, true);
    assert.equal(blockedPush.phase, 'verify_and_ship');

    const okPush = checkVerifyBeforePush(
      { tool: 'Bash', command: 'git push origin main' },
      DEFAULT_GUARD_BUNDLE.deployContract,
      { dirtyFileCount: 2, verifiedSinceLastEdit: true }
    );
    assert.equal(okPush.matched, false);

    // Windows PowerShell tool: push gated, Invoke-WebRequest health check counts as verification
    const psPush = checkVerifyBeforePush(
      { tool: 'PowerShell', command: 'git push origin main' },
      DEFAULT_GUARD_BUNDLE.deployContract,
      { dirtyFileCount: 1, verifiedSinceLastEdit: false }
    );
    assert.equal(psPush.matched, true);
    assert.equal(
      isVerifyBashCommand('Invoke-WebRequest http://localhost:3000/api/health', DEFAULT_GUARD_BUNDLE.deployContract),
      true
    );
    assert.equal(
      isVerifyBashCommand('irm http://127.0.0.1:8000/health', DEFAULT_GUARD_BUNDLE.deployContract),
      true
    );
    assert.equal(
      isVerifyBashCommand('Invoke-WebRequest https://example.com/health', DEFAULT_GUARD_BUNDLE.deployContract),
      false
    );
  });

  test('pushOrDeployToolNames gates non-shell deploy tools, exact or * wildcard', () => {
    const dirty = { dirtyFileCount: 1, verifiedSinceLastEdit: false };
    // Default lists no tools: an MCP deploy tool is not gated
    assert.equal(
      checkVerifyBeforePush({ tool: 'mcp__acme__deploy_app' }, DEFAULT_GUARD_BUNDLE.deployContract, dirty).matched,
      false
    );
    const contract = {
      ...DEFAULT_GUARD_BUNDLE.deployContract,
      pushOrDeployToolNames: ['mcp__*__deploy_app', 'mcp__vercel__deploy'],
    };
    for (const tool of ['mcp__acme__deploy_app', 'mcp__claude_ai_Acme_Deploy__deploy_app', 'mcp__vercel__deploy']) {
      const v = checkVerifyBeforePush({ tool, input: { app: 'x' } }, contract, dirty);
      assert.equal(v.matched, true, tool);
      assert.equal(v.ruleId, 'unverified_push_or_deploy');
    }
    for (const tool of ['mcp__acme__deploy_app_status', 'mcp__vercel__deployments', 'Write', 'mcp__a.b__deploy_app.x']) {
      assert.equal(checkVerifyBeforePush({ tool }, contract, dirty).matched, false, tool);
    }
    assert.equal(
      checkVerifyBeforePush({ tool: 'mcp__acme__deploy_app' }, contract, { dirtyFileCount: 1, verifiedSinceLastEdit: true }).matched,
      false
    );
    assert.equal(
      checkVerifyBeforePush({ tool: 'mcp__acme__deploy_app' }, contract, { dirtyFileCount: 0, verifiedSinceLastEdit: false }).matched,
      false
    );
  });
});

describe('app-builder-guard session-start.mjs layered config & checkpoint.mjs snapshots', () => {
  test('loadMergedGuardConfig merges layered folders and runSessionStart writes guard-bundle.json', async () => {
    const root = await makeTempDir('abg-layers-');
    try {
      const home = path.join(root, 'home');
      const repo = path.join(root, 'repo');
      const dataDir = path.join(root, 'plugin-data');

      // Org global override: custom auth-and-data.md
      await fs.mkdir(path.join(home, '.claude', 'app-builder-guard'), { recursive: true });
      await fs.writeFile(
        path.join(home, '.claude', 'app-builder-guard', 'auth-and-data.md'),
        'Use Acme Okta SSO middleware and Postgres RDS.'
      );

      // Repo-local override: custom secret pattern & disable specFirst
      await fs.mkdir(path.join(repo, '.app-builder-guard'), { recursive: true });
      await fs.writeFile(
        path.join(repo, '.app-builder-guard', 'config.json'),
        JSON.stringify({ phases: { specFirst: false } })
      );
      await fs.writeFile(
        path.join(repo, '.app-builder-guard', 'secret-rules.json'),
        JSON.stringify({
          secretPatterns: [
            {
              id: 'acme_internal_token',
              pattern: '\\bacme_sec_[A-Za-z0-9]{12,}\\b',
              reason: 'Acme internal token detected.',
            },
          ],
        })
      );

      const merged = await loadMergedGuardConfig({ cwd: repo, homeDir: home });
      assert.equal(merged.phases.specFirst, false);
      assert.equal(merged.phases.secretShield, true);
      assert.ok(merged.authAndData.includes('Acme Okta SSO'));
      // Custom secret rule merged WITH built-in secret rules (does not drop anthropic_key!)
      const ids = merged.secretRules.secretPatterns.map((r) => r.id);
      assert.ok(ids.includes('acme_internal_token'));
      assert.ok(ids.includes('anthropic_key'));

      const res = await runSessionStart({ cwd: repo, pluginDataDir: dataDir, homeDir: home });
      assert.ok(res.additionalContext.includes('Acme Okta SSO'));
      assert.ok(res.additionalContext.length <= MAX_CONTEXT_CHARS);

      const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'guard-bundle.json'), 'utf8'));
      assert.equal(saved.phases.specFirst, false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('checkpoint.mjs creates out-of-band snapshot without polluting git log and restores cleanly', async () => {
    const repo = await makeTempDir('abg-cp-');
    try {
      execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });

      await fs.writeFile(path.join(repo, 'app.txt'), 'version-1-committed\n');
      execFileSync('git', ['add', 'app.txt'], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'initial'], { cwd: repo, stdio: 'ignore' });

      // Modify app.txt (uncommitted working version) and capture checkpoint
      await fs.writeFile(path.join(repo, 'app.txt'), 'version-2-working\n');
      const cp = await createCheckpoint(repo, { label: 'working version' });
      assert.equal(cp.created, true);
      assert.ok(cp.ref.startsWith('refs/app-builder-guard/checkpoints/cp-'));

      // Verify real git log STILL has only 1 commit (never polluted!)
      const logCount = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
        cwd: repo,
        encoding: 'utf8',
      }).trim();
      assert.equal(logCount, '1');

      // Simulate broken edit on next turn, then restore via restoreCheckpoint
      await fs.writeFile(path.join(repo, 'app.txt'), 'version-3-BROKEN\n');
      const cps = listCheckpoints(repo);
      assert.equal(cps.length, 1);

      const restored = restoreCheckpoint(repo);
      assert.equal(restored.restored, true);
      const restoredContent = await fs.readFile(path.join(repo, 'app.txt'), 'utf8');
      assert.equal(restoredContent.trim(), 'version-2-working');
      assert.equal(execFileSync('git', ['status', '--short'], {
        cwd: repo, encoding: 'utf8',
      }), ' M app.txt\n');
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  test('checkpoint restores staged and working versions separately and previews all removals', async () => {
    const repo = await makeTempDir('abg-cp-staged-');
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const put = (name, content) => fs.writeFile(path.join(repo, name), content);
    const read = (name) => fs.readFile(path.join(repo, name), 'utf8');
    try {
      git('init');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.com');
      await put('app.txt', 'committed');
      await put('.gitignore', '*.ignore\n');
      git('add', '--', '.gitignore', 'app.txt');
      git('commit', '-m', 'initial');
      const clean = await createCheckpoint(repo);
      assert.equal(clean.created, true, 'clean repositories need a pre-edit checkpoint');
      assert.equal((await createCheckpoint(repo)).reason, 'unchanged_since_last_checkpoint');

      await put('app.txt', 'staged');
      git('add', '--', 'app.txt');
      await put('app.txt', 'working');
      await put('draft.txt', 'pre-existing untracked');
      const mixed = await createCheckpoint(repo);
      assert.equal(mixed.created, true);
      await put('app.txt', 'changed');
      git('add', '--', 'app.txt');
      await put('build.ignore', 'ignored and untouched');
      await put('new.txt', 'later untracked');
      await put('later-staged.txt', 'later staged');
      git('add', '--', 'later-staged.txt');

      const preview = previewCheckpoint(repo, mixed.ref);
      assert.equal(preview.ready, true);
      assert.deepEqual(preview.removalPaths, ['later-staged.txt', 'new.txt']);
      assert.equal(restoreCheckpoint(repo, mixed.ref).reason, 'confirm_removed_paths');
      assert.equal(await read('app.txt'), 'changed');
      await put('another-new.txt', 'changed after preview');
      assert.equal(restoreCheckpoint(repo, mixed.ref, { removalToken: preview.removalToken }).reason, 'confirm_removed_paths');
      assert.equal(await read('another-new.txt'), 'changed after preview');

      const reviewed = previewCheckpoint(repo, mixed.ref);
      const restored = restoreCheckpoint(repo, mixed.ref, { removalToken: reviewed.removalToken });
      assert.equal(restored.restored, true);
      assert.deepEqual(restored.removedPaths, ['another-new.txt', 'later-staged.txt', 'new.txt']);
      assert.equal(git('show', ':app.txt'), 'staged');
      assert.equal(await read('app.txt'), 'working');
      assert.equal(await read('draft.txt'), 'pre-existing untracked');
      assert.equal(await read('build.ignore'), 'ignored and untouched');
      await assert.rejects(read('new.txt'), { code: 'ENOENT' });
      assert.equal(git('status', '--short'), 'MM app.txt\n?? draft.txt\n');
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  test('checkpoint refuses another HEAD and restores older checkpoints without touching staging', async () => {
    const repo = await makeTempDir('abg-cp-legacy-');
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const put = (name, content) => fs.writeFile(path.join(repo, name), content);
    const read = (name) => fs.readFile(path.join(repo, name), 'utf8');
    try {
      git('init');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.com');
      await put('app.txt', 'first version');
      git('add', '--', 'app.txt');
      git('commit', '-m', 'initial');
      const legacy = 'refs/app-builder-guard/checkpoints/cp-1';
      git('update-ref', legacy, 'HEAD');
      const modern = await createCheckpoint(repo);
      await put('app.txt', 'second version');
      git('add', '--', 'app.txt');
      git('commit', '-m', 'second');
      await put('app.txt', 'staged newer version');
      git('add', '--', 'app.txt');
      await put('new.txt', 'untracked');
      assert.equal(previewCheckpoint(repo, modern.ref).reason, 'checkpoint_head_changed');
      assert.equal(await read('app.txt'), 'staged newer version');

      assert.equal(previewCheckpoint(repo, legacy).restoreStaging, false);
      assert.equal(restoreCheckpoint(repo, legacy).restoredStaging, false);
      assert.equal(git('show', ':app.txt'), 'staged newer version');
      assert.equal(await read('app.txt'), 'first version');
      assert.equal(await read('new.txt'), 'untracked');
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

});
