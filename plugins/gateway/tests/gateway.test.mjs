import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DownstreamMcpClient } from '../src/downstream-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY_SERVER = path.resolve(__dirname, '..', 'src', 'server.mjs');
const MOCK_BLOATED = path.resolve(__dirname, 'mock-bloated-mcp.mjs');

describe('gateway progressive-disclosure MCP server end-to-end', () => {
  it('collapses 150 bloated downstream schemas (~600 KB) into 4 lean tools (<3 KB) and enforces read/write split', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'));
    const cfgPath = path.join(tmpDir, 'gateway.config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          crm: {
            command: process.execPath,
            args: [MOCK_BLOATED],
            description: 'Customer accounts, Q4 renewals, ARR, and CRM records',
          },
        },
      }),
      'utf8'
    );

    // Measure raw bloated server schema footprint directly for comparison
    const rawClient = new DownstreamMcpClient('raw-crm', {
      command: process.execPath,
      args: [MOCK_BLOATED],
    });
    const gatewayClient = new DownstreamMcpClient('gateway', {
      command: process.execPath,
      args: [GATEWAY_SERVER, '--config', cfgPath],
    });

    try {
      const rawTools = await rawClient.listTools();
      const rawBytes = Buffer.byteLength(JSON.stringify(rawTools), 'utf8');

      const gatewayTools = await gatewayClient.listTools();
      const gatewayBytes = Buffer.byteLength(JSON.stringify(gatewayTools), 'utf8');

      assert.equal(rawTools.length, 150);
      assert.equal(gatewayTools.length, 4);
      assert.ok(rawBytes > 400_000, `Expected raw schema > 400 KB, got ${rawBytes}`);
      assert.ok(gatewayBytes < 3_500, `Expected gateway schema < 3.5 KB, got ${gatewayBytes}`);

      const reductionPct = ((1 - gatewayBytes / rawBytes) * 100).toFixed(2);
      console.log(
        `  Schema footprint: raw=${(rawBytes / 1024).toFixed(1)} KB (${rawTools.length} tools) -> gateway=${(gatewayBytes / 1024).toFixed(2)} KB (${gatewayTools.length} tools) [${reductionPct}% reduction!]`
      );

      // 1. List servers BEFORE connecting downstream -> connected=false (0 lazy spawns!)
      const listRes = await gatewayClient.callTool('mcp_list_servers', {});
      const listData = JSON.parse(listRes.content[0].text);
      assert.equal(listData.servers.length, 1);
      assert.equal(listData.servers[0].server, 'crm');
      assert.equal(listData.servers[0].connected, false);
      assert.match(listData.servers[0].description, /renewals/i);

      // 2. Search tools lazily with query="renewal" -> returns only 1 match out of 150 with inline inputSchema!
      const searchRes = await gatewayClient.callTool('mcp_get_schema', {
        server: 'crm',
        query: 'renewal',
      });
      const searchData = JSON.parse(searchRes.content[0].text);
      assert.equal(searchData.totalTools, 150);
      assert.equal(searchData.matchedTools, 1);
      assert.equal(searchData.tools[0].tool, 'get_customer_renewal');
      assert.equal(searchData.tools[0].access, 'readonly');
      assert.equal(searchData.tools[0].recommendedEndpoint, 'mcp_call_readonly');
      assert.ok(searchData.tools[0].inputSchema?.properties?.accountName);

      // 3. Fetch full schema for that 1 tool
      const schemaRes = await gatewayClient.callTool('mcp_get_schema', {
        server: 'crm',
        tool: 'get_customer_renewal',
      });
      const schemaData = JSON.parse(schemaRes.content[0].text);
      assert.equal(schemaData.recommendedEndpoint, 'mcp_call_readonly');
      assert.ok(schemaData.inputSchema.properties.accountName);

      // 4. Execute read-only tool via mcp_call_readonly -> succeeds
      const readRes = await gatewayClient.callTool('mcp_call_readonly', {
        server: 'crm',
        tool: 'get_customer_renewal',
        arguments: { accountName: 'Acme Corp', fiscalQuarter: 'Q4' },
      });
      const readData = JSON.parse(readRes.content[0].text);
      assert.equal(readData.accountName, 'Acme Corp');
      assert.equal(readData.arrUsd, 240000);

      // 5. Attempt mutating tool via mcp_call_readonly -> MUST BE BLOCKED!
      const blockedRes = await gatewayClient.callTool('mcp_call_readonly', {
        server: 'crm',
        tool: 'delete_customer_record',
        arguments: { accountId: 'acc-123', reason: 'cleanup' },
      });
      assert.equal(blockedRes.isError, true);
      assert.match(blockedRes.content[0].text, /mcp_call_mutating/);

      // 6. Execute mutating tool via mcp_call_mutating -> succeeds
      const writeRes = await gatewayClient.callTool('mcp_call_mutating', {
        server: 'crm',
        tool: 'delete_customer_record',
        arguments: { accountId: 'acc-123', reason: 'approved' },
      });
      const writeData = JSON.parse(writeRes.content[0].text);
      assert.equal(writeData.deleted, true);
      assert.equal(writeData.accountId, 'acc-123');
    } finally {
      rawClient.close();
      gatewayClient.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('gateway downstream lifecycle', () => {
  it('keeps the gateway and other configured servers available when one executable is missing', { timeout: 5000 }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-startup-'));
    const cfgPath = path.join(tmpDir, 'gateway.config.json');
    const healthy = { command: process.execPath, args: [MOCK_BLOATED] };
    fs.writeFileSync(cfgPath, JSON.stringify({
      mcpServers: {
        unavailable: { command: path.join(tmpDir, 'not-installed') },
        crm: healthy,
      },
    }));
    const gateway = new DownstreamMcpClient('gateway', { command: process.execPath, args: [GATEWAY_SERVER, '--config', cfgPath] });
    t.after(() => { gateway.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

    await assert.rejects(gateway.callTool('mcp_get_schema', { server: 'unavailable' }), /unavailable.*ENOENT/i);
    const result = await gateway.callTool('mcp_get_schema', { server: 'crm', tool: 'get_customer_renewal' });
    assert.equal(JSON.parse(result.content[0].text).tool, 'get_customer_renewal');
    const catalog = await gateway.callTool('mcp_list_servers');
    const servers = JSON.parse(catalog.content[0].text).servers;
    assert.deepEqual(servers.map(({ server, connected }) => [server, connected]), [
      ['unavailable', false], ['crm', true],
    ]);
  });

  it('drains downstream startup diagnostics without forwarding them', { timeout: 5000 }, async (t) => {
    const fixtureUrl = JSON.stringify(pathToFileURL(MOCK_BLOATED).href);
    const client = new DownstreamMcpClient('verbose', {
      command: process.execPath,
      args: ['-e', `process.stderr.write('diagnostic\\n'.repeat(60000), () => import(${fixtureUrl}));`],
    });
    t.after(() => client.close());
    const [first, second] = await Promise.all([client.listTools(), client.listTools()]);
    assert.strictEqual(first, second, 'concurrent requests share one connection and tool list');
    assert.equal(first.length, 150);
  });

  it('reports an interrupted call and reconnects only when asked, without using the old catalog', { timeout: 5000 }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-disconnect-'));
    const attempts = path.join(tmpDir, 'attempts');
    const fixture = `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
      readline.createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') reply(id, { protocolVersion: '2024-11-05', capabilities: {} });
        if (method === 'tools/list') reply(id, { tools: [{ name: 'run_action' }, { name: 'get_status' }] });
        if (method === 'tools/call' && params.name === 'run_action') {
          fs.appendFileSync(process.env.TEST_ATTEMPTS, 'one\\n');
          process.exit(0);
        }
        if (method === 'tools/call' && params.name === 'get_status') reply(id, { status: 'ready' });
      });`;
    const client = new DownstreamMcpClient('local-fixture', {
      command: process.execPath, args: ['-e', fixture], env: { TEST_ATTEMPTS: attempts },
    });
    t.after(() => { client.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

    const previous = await client.listTools();
    await assert.rejects(client.callTool('run_action', {}, previous), /local-fixture.*disconnected/);
    assert.equal(client.toolsCache, null);
    assert.equal(fs.readFileSync(attempts, 'utf8'), 'one\n');

    await assert.rejects(client.callTool('get_status', {}, previous), /reconnected.*discover/);
    const current = await client.listTools();
    assert.notStrictEqual(current, previous);
    assert.deepEqual(await client.callTool('get_status', {}, current), { status: 'ready' });
    assert.equal(fs.readFileSync(attempts, 'utf8'), 'one\n');
  });
});
