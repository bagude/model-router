import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  MAX_CONTEXT_CHARS,
  buildMcpDirectorySection,
  buildSessionStartContext,
} from '../hooks/scripts/session-start.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('session-start.mjs MCP directory & context hygiene', () => {
  it('discovers global + project MCP servers, merges mcp-directory.json descriptions, and never leaks secrets', async () => {
    const tmpHome = makeTempDir('mr-home-');
    const tmpProj = makeTempDir('mr-proj-');
    try {
      const secretToken = 'SUPER_SECRET_API_KEY_999111';
      fs.writeFileSync(
        path.join(tmpHome, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            linear: {
              command: 'npx',
              args: ['-y', 'linear-mcp', '--token', secretToken],
              env: { LINEAR_API_KEY: secretToken },
            },
            datadog: { command: 'node', args: ['dd.js'] },
            slack: { command: 'node', args: ['slack.js'] },
          },
        }),
        'utf8'
      );

      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, '.claude', 'settings.json'), JSON.stringify({}), 'utf8');

      fs.writeFileSync(
        path.join(tmpProj, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            billing: {
              command: 'node',
              description: 'internal invoicing and subscription ledger',
              headers: { Authorization: `Bearer ${secretToken}` },
            },
          },
        }),
        'utf8'
      );

      fs.mkdirSync(path.join(tmpProj, '.claude'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpProj, '.claude', 'mcp-directory.json'),
        JSON.stringify({
          linear: 'engineering issues, sprints, and roadmaps',
          datadog: 'production logs, monitors, and APM traces',
        }),
        'utf8'
      );

      const section = await buildMcpDirectorySection({
        cwd: tmpProj,
        homeDir: tmpHome,
        env: {},
      });

      assert.ok(section);
      assert.match(section.heading, /Connected MCP Systems/);
      assert.ok(section.body.includes('`billing` (project) — internal invoicing and subscription ledger'));
      assert.ok(section.body.includes('`linear` (global) — engineering issues, sprints, and roadmaps'));
      assert.ok(section.body.includes('`datadog` (global) — production logs, monitors, and APM traces'));
      assert.ok(section.body.includes('`slack` (global)'));
      // 3 global MCPs without ENABLE_TOOL_SEARCH triggers hygiene tip
      assert.ok(section.body.includes('ENABLE_TOOL_SEARCH=auto:5'));
      // Zero secret leakage
      assert.ok(!section.body.includes(secretToken));
      assert.ok(!section.body.includes('LINEAR_API_KEY'));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  });

  it('omits ENABLE_TOOL_SEARCH warning when already configured in settings or env', async () => {
    const tmpHome = makeTempDir('mr-home-ts-');
    const tmpProj = makeTempDir('mr-proj-ts-');
    try {
      fs.writeFileSync(
        path.join(tmpHome, '.claude.json'),
        JSON.stringify({ mcpServers: { a: {}, b: {}, c: {}, d: {} } }),
        'utf8'
      );
      fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpHome, '.claude', 'settings.json'),
        JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'auto:5' } }),
        'utf8'
      );

      const section = await buildMcpDirectorySection({
        cwd: tmpProj,
        homeDir: tmpHome,
        env: {},
      });
      assert.ok(section);
      assert.ok(!section.body.includes('Hygiene tip:'));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  });

  it('caps combined brief + handoff + MCP directory strictly within MAX_CONTEXT_CHARS', async () => {
    const tmpHome = makeTempDir('mr-home-cap-');
    const tmpProj = makeTempDir('mr-proj-cap-');
    try {
      fs.mkdirSync(path.join(tmpProj, '.claude', 'handoff'), { recursive: true });
      fs.writeFileSync(path.join(tmpProj, '.claude', 'brief.md'), 'B'.repeat(3000), 'utf8');
      fs.writeFileSync(
        path.join(tmpProj, '.claude', 'handoff', 'latest.md'),
        'H'.repeat(3000),
        'utf8'
      );
      fs.writeFileSync(
        path.join(tmpProj, '.mcp.json'),
        JSON.stringify({ mcpServers: { alpha: { description: 'docs' } } }),
        'utf8'
      );

      const rendered = await buildSessionStartContext({
        cwd: tmpProj,
        homeDir: tmpHome,
        env: { ENABLE_TOOL_SEARCH: 'auto:5' },
      });
      assert.ok(rendered.length > 0);
      assert.ok(rendered.length <= MAX_CONTEXT_CHARS);
      assert.ok(rendered.includes('# Connected MCP Systems'));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  });
});
