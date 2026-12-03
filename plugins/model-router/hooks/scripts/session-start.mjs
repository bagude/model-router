#!/usr/bin/env node
/**
 * SessionStart hook for model-router.
 *
 * Reads optional JSON payload `{ cwd }` from stdin, looks for:
 *   1. A project brief (`.claude/brief.md` or `BRIEF.md`)
 *   2. The latest handoff note (`.claude/handoff/latest.md`)
 *   3. A zero-secret Connected MCP Systems directory (combining optional
 *      `.claude/mcp-directory.json` domain hints with configured MCP server
 *      names from `<cwd>/.mcp.json`, `~/.claude.json`, and `~/.claude/settings.json`)
 *
 * Emits via `hookSpecificOutput.additionalContext`, strictly capped at 4,000 chars.
 * Never reads or forwards MCP credentials, env vars, headers, or command args.
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_CONTEXT_CHARS = 4000;
const TRUNCATION_NOTICE = '\n...[truncated]';
const MAX_DIRECTORY_SERVERS = 24;
const GLOBAL_MCP_WARN_THRESHOLD = 3;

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

async function readOptionalJson(filePath) {
  const raw = await readOptionalFile(filePath);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function sanitizeShortText(value, maxLen = 120) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function collectServerNames(obj, scope, map) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return;
  }
  for (const [rawName, cfg] of Object.entries(obj)) {
    const name = sanitizeShortText(rawName, 64);
    if (!name) {
      continue;
    }
    const existing = map.get(name) ?? { name, scopes: new Set(), description: '' };
    existing.scopes.add(scope);
    if (!existing.description && cfg && typeof cfg === 'object') {
      const desc = sanitizeShortText(cfg.description, 120);
      if (desc) {
        existing.description = desc;
      }
    }
    map.set(name, existing);
  }
}

function isToolSearchDisabledOrUnset(settingsJson, env = process.env) {
  const val = env?.ENABLE_TOOL_SEARCH ?? settingsJson?.env?.ENABLE_TOOL_SEARCH;
  if (val === undefined || val === null || val === '') {
    return { configured: false, disabled: false };
  }
  const normalized = String(val).trim().toLowerCase();
  const disabled = ['false', '0', 'off', 'no'].includes(normalized);
  return { configured: !disabled, disabled };
}

/**
 * Builds a compact, zero-secret MCP Connected Systems Directory section so the
 * model knows which external systems exist (and can load their schemas lazily
 * via ToolSearch) without users needing to know MCP terminology.
 */
export async function buildMcpDirectorySection({
  cwd,
  homeDir = homedir(),
  env = process.env,
}) {
  const servers = new Map();

  // 1. Project-scoped .mcp.json
  const projectMcp = await readOptionalJson(join(cwd, '.mcp.json'));
  collectServerNames(projectMcp?.mcpServers ?? projectMcp, 'project', servers);

  // 2. Global ~/.claude.json (top-level + current project entry)
  const claudeJson = await readOptionalJson(join(homeDir, '.claude.json'));
  const globalNames = new Set();
  if (claudeJson?.mcpServers && typeof claudeJson.mcpServers === 'object') {
    for (const k of Object.keys(claudeJson.mcpServers)) {
      globalNames.add(k);
    }
    collectServerNames(claudeJson.mcpServers, 'global', servers);
  }
  if (claudeJson?.projects && typeof claudeJson.projects === 'object') {
    const resolvedCwd = resolve(cwd).toLowerCase();
    for (const [projKey, projVal] of Object.entries(claudeJson.projects)) {
      if (resolve(projKey).toLowerCase() === resolvedCwd && projVal?.mcpServers) {
        collectServerNames(projVal.mcpServers, 'project', servers);
      }
    }
  }

  // 3. Global ~/.claude/settings.json
  const settingsJson = await readOptionalJson(join(homeDir, '.claude', 'settings.json'));
  if (settingsJson?.mcpServers && typeof settingsJson.mcpServers === 'object') {
    for (const k of Object.keys(settingsJson.mcpServers)) {
      globalNames.add(k);
    }
    collectServerNames(settingsJson.mcpServers, 'global', servers);
  }

  // 4. Optional human-authored capability catalog (.claude/mcp-directory.json)
  // Format: { "linear": "engineering issues, sprints", "datadog": "prod logs, monitors" }
  const catalog =
    (await readOptionalJson(join(cwd, '.claude', 'mcp-directory.json'))) ??
    (await readOptionalJson(join(homeDir, '.claude', 'mcp-directory.json')));
  if (catalog && typeof catalog === 'object' && !Array.isArray(catalog)) {
    const entries =
      catalog.servers && typeof catalog.servers === 'object' ? catalog.servers : catalog;
    for (const [rawName, val] of Object.entries(entries)) {
      const name = sanitizeShortText(rawName, 64);
      if (!name) {
        continue;
      }
      const desc =
        typeof val === 'string'
          ? sanitizeShortText(val, 120)
          : sanitizeShortText(val?.description, 120);
      if (!desc) {
        continue;
      }
      const existing = servers.get(name) ?? { name, scopes: new Set(['catalog']), description: '' };
      existing.description = desc;
      servers.set(name, existing);
    }
  }

  if (servers.size === 0) {
    return null;
  }

  const sorted = [...servers.values()].sort((a, b) => a.name.localeCompare(b.name));
  const shown = sorted.slice(0, MAX_DIRECTORY_SERVERS);
  const lines = [
    'Use ToolSearch to load schemas on demand when the user asks about a connected system below:',
  ];

  for (const s of shown) {
    const scopeLabel = [...s.scopes].sort().join('+');
    const suffix = s.description ? ` — ${s.description}` : '';
    lines.push(`- \`${s.name}\` (${scopeLabel})${suffix}`);
  }
  if (sorted.length > shown.length) {
    lines.push(`- ...and ${sorted.length - shown.length} more MCP server(s).`);
  }

  const tsStatus = isToolSearchDisabledOrUnset(settingsJson, env);
  if (
    tsStatus.disabled ||
    (!tsStatus.configured && globalNames.size >= GLOBAL_MCP_WARN_THRESHOLD)
  ) {
    lines.push(
      '',
      `Hygiene tip: ${globalNames.size} global MCP server(s) detected without ENABLE_TOOL_SEARCH=auto:5. Set "env": { "ENABLE_TOOL_SEARCH": "auto:5" } in settings or run /context-audit to cut Turn-1 schema bloat.`
    );
  }

  return {
    heading: '# Connected MCP Systems (Deferred Discovery)',
    body: lines.join('\n'),
  };
}

export function truncateText(text, maxChars) {
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= TRUNCATION_NOTICE.length) {
    return text.slice(0, Math.max(0, maxChars));
  }
  return text.slice(0, maxChars - TRUNCATION_NOTICE.length).trimEnd() + TRUNCATION_NOTICE;
}

export function formatSections(sections, totalBudget = MAX_CONTEXT_CHARS) {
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

export async function buildSessionStartContext({
  cwd,
  homeDir = homedir(),
  env = process.env,
}) {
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

  const latestHandoff = await readOptionalFile(join(cwd, '.claude', 'handoff', 'latest.md'));
  if (latestHandoff) {
    sections.push({
      heading: '# Latest Session Handoff (.claude/handoff/latest.md)',
      body: latestHandoff,
    });
  }

  const mcpSection = await buildMcpDirectorySection({ cwd, homeDir, env });
  if (mcpSection) {
    sections.push(mcpSection);
  }

  if (sections.length === 0) {
    return '';
  }

  return formatSections(sections, MAX_CONTEXT_CHARS);
}

async function main() {
  const input = await readStdinJson();
  const cwd =
    typeof input.cwd === 'string' && input.cwd.trim().length > 0
      ? input.cwd
      : process.cwd();

  const additionalContext = await buildSessionStartContext({ cwd });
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    // Fail open so SessionStart never blocks a user session.
    process.exit(0);
  });
}
