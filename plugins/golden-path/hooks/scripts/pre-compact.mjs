#!/usr/bin/env node
/**
 * PreCompact hook for golden-path.
 * Ensures the active company golden-path stack contract, deployment requirements,
 * and project memory decisions survive conversation compaction.
 */

const PRESERVATION_INSTRUCTIONS = [
  'When compacting this conversation, preserve the following Golden-Path state:',
  '1. Active company golden-path pack ID and the approved framework/stack chosen.',
  '2. Mandatory deployment constraints (health checks, auth/SSO, env vars, forbidden frameworks).',
  '3. Project goal, key architectural decisions, modified files, and test status.',
  '4. Whether `.claude/brief.md` is up to date with the current stack & architecture.',
].join('\n');

process.stdout.write(
  `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreCompact',
      additionalContext: PRESERVATION_INSTRUCTIONS,
    },
  })}\n`
);
