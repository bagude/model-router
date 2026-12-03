#!/usr/bin/env node
/**
 * PreCompact hook for app-builder-guard.
 * Preserves the approved plain-English plan (.claude/plan.md), company security/data
 * guardrails, and project handoff brief (.claude/brief.md) across context compaction.
 */

const REMINDER = [
  'Preserve the following App Builder Guard invariants in the compacted summary:',
  '1. Approved Plain-English Plan: retain core user goals, screens, and out-of-scope rules from `.claude/plan.md`.',
  '2. Security & Auth Guardrails: never hardcode secrets, API keys, or fake passwords; use environment variables documented in `.env.example` and keep `.env` gitignored.',
  '3. Verification & IT Handoff: confirm build + `/health` pass before pushing or running `/ship`, and keep `.claude/brief.md` current.',
].join('\n');

process.stdout.write(
  `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreCompact',
      additionalContext: REMINDER,
    },
  })}\n`
);
