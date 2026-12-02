#!/usr/bin/env node
/**
 * SessionStart hook for model-router.
 *
 * Reads optional JSON payload `{ cwd }` from stdin, looks for a project brief
 * (`.claude/brief.md` or `BRIEF.md`) and the latest handoff note
 * (`.claude/handoff/latest.md`), and injects them via `hookSpecificOutput`
 * while capping total injected context at 4000 characters.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_CONTEXT_CHARS = 4000;
const TRUNCATION_NOTICE = '\n...[truncated]';

async function readStdinJson() {
  if (process.stdin.isTTY) {
    return {};
  }

  let raw = '';
  try {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (raw.length > 1_000_000) {
        break;
      }
    }
  } catch {
    return {};
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }

  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function readOptionalFile(filePath) {
  try {
    const text = await readFile(filePath, 'utf8');
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= TRUNCATION_NOTICE.length) {
    return text.slice(0, Math.max(0, maxChars));
  }
  return text.slice(0, maxChars - TRUNCATION_NOTICE.length).trimEnd() + TRUNCATION_NOTICE;
}

function formatSections(sections, totalBudget) {
  if (sections.length === 0) {
    return '';
  }

  const separator = '\n\n---\n\n';
  const renderedFull = sections
    .map(({ heading, body }) => `${heading}\n\n${body}`)
    .join(separator);

  if (renderedFull.length <= totalBudget) {
    return renderedFull;
  }

  const overhead =
    sections.reduce((acc, s) => acc + s.heading.length + 2, 0) +
    separator.length * (sections.length - 1);
  const bodyBudget = Math.max(0, totalBudget - overhead);

  // Allocate budget evenly across sections, giving unused budget to longer sections.
  const perSection = Math.floor(bodyBudget / sections.length);
  const allocations = sections.map((s) => Math.min(s.body.length, perSection));
  let remaining = bodyBudget - allocations.reduce((a, b) => a + b, 0);

  for (let i = 0; i < sections.length && remaining > 0; i += 1) {
    const need = sections[i].body.length - allocations[i];
    if (need > 0) {
      const extra = Math.min(need, remaining);
      allocations[i] += extra;
      remaining -= extra;
    }
  }

  const rendered = sections
    .map((s, idx) => `${s.heading}\n\n${truncateText(s.body, allocations[idx])}`)
    .join(separator);

  return truncateText(rendered, totalBudget);
}

async function main() {
  const input = await readStdinJson();
  const cwd =
    typeof input.cwd === 'string' && input.cwd.trim().length > 0
      ? input.cwd
      : process.cwd();

  const sections = [];

  const dotClaudeBrief = await readOptionalFile(join(cwd, '.claude', 'brief.md'));
  if (dotClaudeBrief) {
    sections.push({
      heading: '# Project Brief (.claude/brief.md)',
      body: dotClaudeBrief,
    });
  } else {
    const rootBrief = await readOptionalFile(join(cwd, 'BRIEF.md'));
    if (rootBrief) {
      sections.push({
        heading: '# Project Brief (BRIEF.md)',
        body: rootBrief,
      });
    }
  }

  const latestHandoff = await readOptionalFile(
    join(cwd, '.claude', 'handoff', 'latest.md'),
  );
  if (latestHandoff) {
    sections.push({
      heading: '# Latest Session Handoff (.claude/handoff/latest.md)',
      body: latestHandoff,
    });
  }

  if (sections.length === 0) {
    process.exit(0);
  }

  const additionalContext = formatSections(sections, MAX_CONTEXT_CHARS);
  if (!additionalContext) {
    process.exit(0);
  }

  const payload = {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext,
    },
  };

  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

main().catch(() => {
  // Fail open so SessionStart never blocks a user session.
  process.exit(0);
});
