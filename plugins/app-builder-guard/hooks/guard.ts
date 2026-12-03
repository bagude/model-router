export type GuardMode = 'off' | 'advise' | 'enforce';

export interface RegexRule {
  id: string;
  pattern: string;
  reason: string;
}

export interface SecretRulesConfig {
  secretPatterns: RegexRule[];
  fakeAuthPatterns: RegexRule[];
  blockedWriteFiles: RegexRule[];
  blockedBashPatterns: RegexRule[];
}

export interface DeployContractConfig {
  requireVerifyBeforePush: boolean;
  requiredFilesForShip: string[];
  healthEndpoints: string[];
  verifyBashPatterns: string[];
  pushOrDeployBashPatterns: string[];
  /**
   * Non-shell tools that push or deploy, such as an MCP deploy tool. Exact names, or `*` as a
   * wildcard (`mcp__*__deploy_app`), since an MCP tool's prefix depends on how its server was added.
   */
  pushOrDeployToolNames?: string[];
}

export interface GuardBundle {
  isGreenfield: boolean;
  hasPlan: boolean;
  hasBrief: boolean;
  hasGit: boolean;
  phases: {
    specFirst: boolean;
    secretShield: boolean;
    autoCheckpoint: boolean;
    verifyAndShip: boolean;
  };
  specFirst: {
    planFile: string;
    requireOnGreenfield: boolean;
    allowBypassToken: string;
  };
  intakeQuestions: string;
  authAndData: string;
  secretRules: SecretRulesConfig;
  deployContract: DeployContractConfig;
  /** The custom config dir SessionStart already merged into this bundle, if any. */
  customConfigDir?: string;
}

/**
 * Merge a config layer's rules over a lower layer's, by `id`: a rule with a known id replaces that
 * rule, a new id is added, and every other lower-layer rule stays. A missing or empty list keeps
 * the lower layer. Same semantics as `mergeRuleArrays` in hooks/scripts/session-start.mjs.
 */
export function mergeRuleArrays(baseArr: RegexRule[] | undefined, overrideArr: unknown): RegexRule[] {
  if (!Array.isArray(overrideArr) || overrideArr.length === 0) {
    return Array.isArray(baseArr) ? baseArr : [];
  }
  const byId = new Map<string, RegexRule>();
  for (const r of baseArr ?? []) {
    if (r && typeof r.id === 'string') byId.set(r.id, r);
  }
  for (const r of overrideArr as RegexRule[]) {
    if (r && typeof r.id === 'string') byId.set(r.id, r);
  }
  return [...byId.values()];
}

export function mergeSecretRules(base: SecretRulesConfig, override: unknown): SecretRulesConfig {
  if (!override || typeof override !== 'object') return base;
  const o = override as Partial<Record<keyof SecretRulesConfig, unknown>>;
  return {
    secretPatterns: mergeRuleArrays(base.secretPatterns, o.secretPatterns),
    fakeAuthPatterns: mergeRuleArrays(base.fakeAuthPatterns, o.fakeAuthPatterns),
    blockedWriteFiles: mergeRuleArrays(base.blockedWriteFiles, o.blockedWriteFiles),
    blockedBashPatterns: mergeRuleArrays(base.blockedBashPatterns, o.blockedBashPatterns),
  };
}

export function sameConfigDir(a: string | undefined, b: string | undefined): boolean {
  const norm = (p: string | undefined) =>
    String(p || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  return norm(a) !== '' && norm(a) === norm(b);
}

export interface GuardViolation {
  matched: boolean;
  phase?: 'spec_first' | 'secret_shield' | 'verify_and_ship';
  ruleId?: string;
  reason?: string;
}

export const DEFAULT_GUARD_BUNDLE: GuardBundle = {
  isGreenfield: true,
  hasPlan: false,
  hasBrief: false,
  hasGit: false,
  phases: {
    specFirst: true,
    secretShield: true,
    autoCheckpoint: true,
    verifyAndShip: true,
  },
  specFirst: {
    planFile: '.claude/plan.md',
    requireOnGreenfield: true,
    allowBypassToken: '#skip-plan',
  },
  intakeQuestions: [
    'Before writing any application code, ask 3–5 plain-English discovery questions (no jargon):',
    '1. Who will use this app?',
    '2. What are the 2–3 core actions a user takes?',
    '3. Where does the data live, and is any of it sensitive?',
    '4. Does it need company login (SSO) or role permissions?',
    '5. Any must-have integrations (Excel/CSV export, Slack, existing API)?',
    'Write a crisp 1-page `.claude/plan.md` and ask the user to reply "looks good" before writing app code.',
  ].join('\n'),
  authAndData:
    'Never hardcode API keys, passwords, or fake admin logins. Read secrets from environment variables documented in .env.example, keep .env in .gitignore, use company SSO (or a clearly labeled dev-only stub), and never store real customer/employee PII in tracked repo files or browser localStorage.',
  secretRules: {
    secretPatterns: [
      {
        id: 'anthropic_key',
        pattern: '\\bsk-ant-[A-Za-z0-9_-]{20,}\\b',
        reason:
          'Detected an Anthropic API key. Never hardcode API keys in code—use environment variables and .env.example.',
      },
      {
        id: 'openai_or_stripe_key',
        pattern: '\\b(sk-(proj-|live-|test-)?[A-Za-z0-9_-]{24,}|rk_live_[A-Za-z0-9]{20,})\\b',
        reason:
          'Detected a live API secret key. Read secrets from environment variables and document placeholders in .env.example.',
      },
      {
        id: 'aws_access_key',
        pattern: '\\b(AKIA|ASIA)[0-9A-Z]{16}\\b',
        reason:
          'Detected an AWS access key ID. Use IAM roles or environment variables—never hardcode cloud credentials.',
      },
      {
        id: 'github_token',
        pattern: '\\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|gho_[A-Za-z0-9]{30,})\\b',
        reason: 'Detected a GitHub personal access token. Never commit tokens to source files.',
      },
      {
        id: 'slack_token',
        pattern: '\\bxox[baprs]-[0-9A-Za-z-]{16,}\\b',
        reason: 'Detected a Slack API token. Store tokens in environment variables, not source code.',
      },
      {
        id: 'private_key_block',
        pattern: '-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----',
        reason: 'Detected a private key block. Never write private keys into source files.',
      },
      {
        id: 'db_url_with_password',
        pattern:
          '\\b(postgres|postgresql|mysql|mongodb(\\+srv)?|redis):\\/\\/[^:\\s\\/"\'`]+:[^@\\s"\'`]{6,}@[^\\s"\'`]+',
        reason:
          'Detected a database connection string with an embedded password. Use process.env.DATABASE_URL / os.environ["DATABASE_URL"] instead.',
      },
    ],
    fakeAuthPatterns: [
      {
        id: 'hardcoded_password_check',
        pattern: '\\bpassword\\s*===?\\s*[\'"][^\'"]{3,}[\'"]',
        reason:
          'Hardcoded password comparison detected. Do not ship fake password checks—use company SSO (see auth-and-data.md) or a dev-only auth stub.',
      },
      {
        id: 'hardcoded_admin_secret',
        pattern:
          '\\b(ADMIN_PASSWORD|DEFAULT_PASSWORD|HARDCODED_PASSWORD|SECRET_KEY)\\s*[:=]\\s*[\'"][^\'"]{4,}[\'"]',
        reason:
          'Hardcoded admin password or secret key detected. Read auth secrets from environment variables and follow auth-and-data.md.',
      },
    ],
    blockedWriteFiles: [
      {
        id: 'env_secret_file',
        pattern: '(^|[\\\\/])\\.env(\\.local|\\.production|\\.prod)?$',
        reason:
          'Avoid writing real credentials directly to .env via the agent. Write safe placeholders to .env.example and ask the user to fill their local .env (ensure .env is in .gitignore).',
      },
      {
        id: 'tracked_spreadsheet_data',
        pattern: '^(?!.*(^|[\\\\/])(fixtures|mocks|examples|tests|__tests__)[\\\\/]).*\\.(csv|xlsx|xls)$',
        reason:
          'Avoid writing raw spreadsheet data directly into tracked app paths (risk of committing customer/employee PII). Place synthetic mock fixtures under fixtures/ or mocks/.',
      },
    ],
    blockedBashPatterns: [
      {
        id: 'git_add_env',
        pattern: '\\bgit\\s+add\\b[^\\n]*\\.env(\\b|\\.local|\\.prod)',
        reason:
          'Refusing to stage .env files into git. Keep .env gitignored and commit only .env.example.',
      },
    ],
  },
  deployContract: {
    requireVerifyBeforePush: true,
    requiredFilesForShip: ['.claude/brief.md', '.env.example', '.gitignore'],
    healthEndpoints: ['/health', '/api/health'],
    verifyBashPatterns: [
      '\\b(npm|pnpm|yarn)\\s+(run\\s+)?(build|test|lint|typecheck|check)\\b',
      '\\bnpx\\s+(tsc|next\\s+build|vitest|jest|playwright)\\b',
      '\\b(pytest|mypy|ruff\\s+check|python\\s+-m\\s+unittest|uv\\s+run\\s+pytest)\\b',
      '\\bcurl\\b[^\\n]*(localhost|127\\.0\\.0\\.1)[^\\n]*(health|ready)',
      '\\b(Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\\b[^\\n]*(localhost|127\\.0\\.0\\.1)[^\\n]*(health|ready)',
    ],
    pushOrDeployBashPatterns: [
      '\\bgit\\s+push\\b',
      '\\bgh\\s+pr\\s+create\\b',
      '\\b(vercel|netlify|flyctl|railway|render)\\s+deploy\\b',
    ],
    pushOrDeployToolNames: [],
  },
};

export function resolveGuardMode(raw?: unknown): GuardMode {
  if (raw === 'off' || raw === 'advise' || raw === 'enforce') {
    return raw;
  }
  return 'enforce';
}

export function sanitizeTag(value: string, maxLen = 36): string {
  return String(value || '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, maxLen);
}

function safeRegexTest(pattern: string, target: string, flags = 'i'): boolean {
  try {
    return new RegExp(pattern, flags).test(target);
  } catch {
    return false;
  }
}

export function normalizePath(fp: string): string {
  return String(fp || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim();
}

// Claude Code runs shell commands through the Bash tool, and on Windows also through the
// PowerShell tool. Command rules (blocked, verify, push/deploy) apply to both.
export const SHELL_TOOL_NAMES = ['Bash', 'PowerShell'];

export function isShellTool(toolName: string): boolean {
  return SHELL_TOOL_NAMES.includes(toolName);
}

export function extractToolParams(toolEvent: Record<string, unknown> | undefined): {
  toolName: string;
  command: string;
  filePath: string;
  writtenText: string;
} {
  if (!toolEvent) {
    return { toolName: '', command: '', filePath: '', writtenText: '' };
  }
  const toolName = String(toolEvent.tool ?? toolEvent.name ?? '');
  const hasNestedInput = Boolean(toolEvent.input && typeof toolEvent.input === 'object');
  const params = (hasNestedInput ? toolEvent.input : toolEvent) as Record<string, unknown>;

  const command = typeof params.command === 'string' ? params.command : '';
  const filePath =
    typeof params.file_path === 'string'
      ? params.file_path
      : typeof params.path === 'string'
        ? params.path
        : '';

  const textParts: string[] = [];
  if (typeof params.content === 'string') textParts.push(params.content);
  if (typeof params.new_string === 'string') textParts.push(params.new_string);
  if (Array.isArray(params.edits)) {
    for (const ed of params.edits) {
      if (ed && typeof ed === 'object' && typeof (ed as any).new_string === 'string') {
        textParts.push((ed as any).new_string);
      }
    }
  }

  return {
    toolName,
    command,
    filePath,
    writtenText: textParts.join('\n'),
  };
}

// ── Phase 1: Spec-First Helpers ──────────────────────────────────────────────

const BUILD_INTENT_RE =
  /\b(build|create|make|start|scaffold|develop|design|spin up|set up|generate)\b[^.\n]{0,80}\b(app|web\s*app|webapp|tool|dashboard|portal|site|website|tracker|form|workflow|service|api|bot|prototype|mvp)\b/i;

const APPROVAL_RE =
  /^\s*(looks?\s+good|approved?|approve|lgtm|go\s+ahead|yes|yep|yeah|perfect|sounds?\s+good|build\s+it|start\s+building|let'?s\s+(do|build|go|proceed)|proceed|ship\s+it|confirmed?)\b/i;

export function looksLikeAppBuildPrompt(text: string): boolean {
  return BUILD_INTENT_RE.test(String(text || ''));
}

export function looksLikePlanApproval(text: string, bypassToken = '#skip-plan'): boolean {
  const s = String(text || '').trim();
  if (!s) return false;
  if (bypassToken && s.toLowerCase().includes(bypassToken.toLowerCase())) {
    return true;
  }
  return APPROVAL_RE.test(s);
}

export function isPlanOrMetaPath(filePath: string, planFile = '.claude/plan.md'): boolean {
  const norm = normalizePath(filePath).toLowerCase();
  const normPlan = normalizePath(planFile).toLowerCase();
  if (!norm) return false;
  if (norm === normPlan || norm.endsWith(`/${normPlan}`)) return true;
  if (
    norm.startsWith('.claude/') ||
    norm.includes('/.claude/') ||
    norm.startsWith('.app-builder-guard/') ||
    norm.includes('/.app-builder-guard/') ||
    norm.startsWith('.golden-path/') ||
    norm.includes('/.golden-path/') ||
    norm === '.gitignore' ||
    norm.endsWith('/.gitignore') ||
    norm === 'readme.md' ||
    norm.endsWith('/readme.md')
  ) {
    return true;
  }
  return false;
}

export function buildSpecFirstInjection(bundle: GuardBundle, mode: GuardMode): string {
  const planFile = bundle.specFirst.planFile || '.claude/plan.md';
  return [
    `<app_builder_guard phase="spec_first" mode="${mode}">`,
    'PHASE 1 — PLAIN-ENGLISH PLAN BEFORE CODING:',
    'The user is starting a new app in an empty workspace. Do NOT write application code or scaffold project files yet.',
    '',
    bundle.intakeQuestions.trim().slice(0, 1800),
    '',
    `Save the agreed 1-page plain-English plan to \`${planFile}\` and wait for the user to confirm ("looks good" / "go ahead") before creating application files.`,
    bundle.authAndData
      ? `\nCompany auth & data rules to align the plan with:\n${bundle.authAndData.trim().slice(0, 900)}`
      : '',
    '</app_builder_guard>',
  ]
    .filter(Boolean)
    .join('\n');
}

export function checkSpecFirstToolGate(
  toolEvent: Record<string, unknown> | undefined,
  opts: {
    planFile: string;
    planRequired: boolean;
    planDrafted: boolean;
    planApproved: boolean;
  }
): GuardViolation {
  if (!opts.planRequired || opts.planApproved) {
    return { matched: false };
  }
  const { toolName, filePath, command } = extractToolParams(toolEvent);

  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') {
    if (isPlanOrMetaPath(filePath, opts.planFile)) {
      return { matched: false };
    }
    return {
      matched: true,
      phase: 'spec_first',
      ruleId: opts.planDrafted ? 'awaiting_plan_approval' : 'plan_not_drafted',
      reason: opts.planDrafted
        ? `Plain-English plan (${opts.planFile}) has not been approved by the user yet. Summarize the plan and ask the user to reply "looks good" before writing application code.`
        : `No plain-English plan (${opts.planFile}) exists yet for this new app. Ask your discovery questions and write ${opts.planFile} for user approval before creating application files.`,
    };
  }

  if (isShellTool(toolName)) {
    // Allow read-only inspection commands (ls, pwd, git status, cat, etc.) during discovery,
    // block scaffolding / package-install / mutating app setup before plan approval.
    const mutatingScaffoldRe =
      /\b(create-next-app|create-vite|create-react-app|npm\s+(init|install|i|create)|pnpm\s+(init|add|create)|yarn\s+(init|add|create)|uv\s+(init|add)|pip\s+install|django-admin|rails\s+new)\b/i;
    if (mutatingScaffoldRe.test(command)) {
      return {
        matched: true,
        phase: 'spec_first',
        ruleId: 'scaffold_before_plan',
        reason: `Do not scaffold or install app packages before the user approves ${opts.planFile}. Finish plain-English discovery and get confirmation first.`,
      };
    }
  }

  return { matched: false };
}

// ── Phase 2: Secret, PII & Fake-Auth Shield Helpers ──────────────────────────

const SAFE_PLACEHOLDER_RE =
  /(your[_-]?|example|placeholder|changeme|dummy|fake|replace[_-]?me|xxx+|000000)/i;

export function scanPromptForSecrets(
  rawPrompt: string,
  rules: SecretRulesConfig
): { found: boolean; ruleId?: string; reason?: string } {
  const text = String(rawPrompt || '');
  if (!text) return { found: false };
  for (const rule of rules.secretPatterns ?? []) {
    if (safeRegexTest(rule.pattern, text, '')) {
      return { found: true, ruleId: rule.id, reason: rule.reason };
    }
  }
  return { found: false };
}

export function buildSecretPromptWarning(ruleId: string, authAndData: string): string {
  return [
    `<app_builder_guard phase="secret_shield" detected="${sanitizeTag(ruleId)}">`,
    'SECURITY WARNING: The user message appears to contain a live API key, token, or credential.',
    '- NEVER echo the raw secret back or hardcode it into any source file, config file, or git command.',
    '- Read credentials exclusively from environment variables (process.env.* / os.environ) and put safe placeholder keys in `.env.example`.',
    '- Remind the user in plain English to rotate this credential if it was accidentally pasted and to store it only in their local gitignored `.env`.',
    authAndData ? `\nCompany policy:\n${authAndData.trim().slice(0, 700)}` : '',
    '</app_builder_guard>',
  ]
    .filter(Boolean)
    .join('\n');
}

function isExampleOrTemplateEnv(filePath: string): boolean {
  const norm = normalizePath(filePath).toLowerCase();
  return (
    norm.endsWith('.env.example') ||
    norm.endsWith('.env.sample') ||
    norm.endsWith('.env.template')
  );
}

export function checkSecretShieldTool(
  toolEvent: Record<string, unknown> | undefined,
  rules: SecretRulesConfig
): GuardViolation {
  const { toolName, filePath, writtenText, command } = extractToolParams(toolEvent);

  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') {
    const normPath = normalizePath(filePath);

    // 1. Blocked sensitive file paths (.env, tracked .csv/.xlsx)
    if (normPath && !isExampleOrTemplateEnv(normPath)) {
      for (const rule of rules.blockedWriteFiles ?? []) {
        if (safeRegexTest(rule.pattern, normPath, 'i')) {
          return {
            matched: true,
            phase: 'secret_shield',
            ruleId: rule.id,
            reason: rule.reason,
          };
        }
      }
    }

    // 2. Scan written file contents for live secrets (skip safe placeholders in .env.example)
    if (writtenText) {
      for (const rule of rules.secretPatterns ?? []) {
        try {
          const match = writtenText.match(new RegExp(rule.pattern));
          if (match && (!isExampleOrTemplateEnv(normPath) || !SAFE_PLACEHOLDER_RE.test(match[0]))) {
            return {
              matched: true,
              phase: 'secret_shield',
              ruleId: rule.id,
              reason: rule.reason,
            };
          }
        } catch {}
      }

      // 3. Scan written code for fake/hardcoded auth checks (skip markdown docs)
      if (!normPath.toLowerCase().endsWith('.md')) {
        for (const rule of rules.fakeAuthPatterns ?? []) {
          if (safeRegexTest(rule.pattern, writtenText, 'i')) {
            return {
              matched: true,
              phase: 'secret_shield',
              ruleId: rule.id,
              reason: rule.reason,
            };
          }
        }
      }
    }
  }

  if (isShellTool(toolName) && command) {
    for (const rule of rules.blockedBashPatterns ?? []) {
      if (safeRegexTest(rule.pattern, command, 'i')) {
        return {
          matched: true,
          phase: 'secret_shield',
          ruleId: rule.id,
          reason: rule.reason,
        };
      }
    }
    for (const rule of rules.secretPatterns ?? []) {
      if (safeRegexTest(rule.pattern, command, '')) {
        return {
          matched: true,
          phase: 'secret_shield',
          ruleId: `bash_${rule.id}`,
          reason: `Secret literal detected in ${toolName} command (${rule.id}). Pass secrets via environment variables instead of inline shell commands.`,
        };
      }
    }
  }

  return { matched: false };
}

// ── Phase 3: Live Verify & Deploy-Ready Gate Helpers ─────────────────────────

const SOURCE_CODE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|html|css|scss|sql)$/i;

export function isSourceCodeFile(filePath: string): boolean {
  const norm = normalizePath(filePath);
  if (!norm || isPlanOrMetaPath(norm)) return false;
  return SOURCE_CODE_EXT_RE.test(norm);
}

export function isVerifyBashCommand(command: string, contract: DeployContractConfig): boolean {
  if (!command) return false;
  return (contract.verifyBashPatterns ?? []).some((pat) => safeRegexTest(pat, command, 'i'));
}

export function isPushOrDeployCommand(command: string, contract: DeployContractConfig): boolean {
  if (!command) return false;
  return (contract.pushOrDeployBashPatterns ?? []).some((pat) => safeRegexTest(pat, command, 'i'));
}

function toolNameGlobMatches(glob: string, toolName: string): boolean {
  if (typeof glob !== 'string' || !glob.trim()) return false;
  const re = glob
    .trim()
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return safeRegexTest(`^${re}$`, toolName, 'i');
}

export function isPushOrDeployTool(toolName: string, contract: DeployContractConfig): boolean {
  if (!toolName) return false;
  return (contract.pushOrDeployToolNames ?? []).some((name) => toolNameGlobMatches(name, toolName));
}

export function checkVerifyBeforePush(
  toolEvent: Record<string, unknown> | undefined,
  contract: DeployContractConfig,
  opts: { dirtyFileCount: number; verifiedSinceLastEdit: boolean }
): GuardViolation {
  if (!contract.requireVerifyBeforePush) {
    return { matched: false };
  }
  const { toolName, command } = extractToolParams(toolEvent);
  const shellPush = isShellTool(toolName) && isPushOrDeployCommand(command, contract);
  if (!shellPush && !isPushOrDeployTool(toolName, contract)) {
    return { matched: false };
  }
  if (opts.dirtyFileCount > 0 && !opts.verifiedSinceLastEdit) {
    return {
      matched: true,
      phase: 'verify_and_ship',
      ruleId: 'unverified_push_or_deploy',
      reason: `Edited ${opts.dirtyFileCount} source file(s) since the last passing build/verification check. Run your build, test, or /health check (or run /ship) before pushing or deploying.`,
    };
  }
  return { matched: false };
}
