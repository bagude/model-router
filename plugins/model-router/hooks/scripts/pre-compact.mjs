#!/usr/bin/env node
/**
 * PreCompact hook for model-router.
 *
 * Emits structured compaction guidance so critical task state, decisions,
 * verification status, blockers, and model-routing rationale survive context
 * compaction intact.
 */

async function drainStdin() {
  if (process.stdin.isTTY) {
    return;
  }

  try {
    for await (const _chunk of process.stdin) {
      // Drain stdin cleanly before writing hook output.
    }
  } catch {
    // Ignore stdin errors and still emit compaction guidance.
  }
}

const COMPACTION_INSTRUCTIONS = [
  'When compacting this conversation, explicitly preserve the following five items:',
  '1. Current task goal: the exact user objective, scope boundaries, and acceptance criteria.',
  '2. Architectural and design decisions: chosen approaches, constraints, and rejected alternatives with rationale.',
  '3. Files modified and test status: exact file paths edited or created, commands run, and current pass/fail results.',
  '4. Open items and blockers: remaining work, unresolved questions, failing checks, or external dependencies.',
  '5. Active model routing rationale: why the current tier/model was selected (or escalated/pinned) and any active routing policy constraints.',
].join('\n');

async function main() {
  await drainStdin();

  const payload = {
    hookSpecificOutput: {
      hookEventName: 'PreCompact',
      additionalContext: COMPACTION_INSTRUCTIONS,
    },
  };

  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

main().catch(() => {
  process.exit(0);
});
