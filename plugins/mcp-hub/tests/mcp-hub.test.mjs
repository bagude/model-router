import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DownstreamMcpClient } from '../src/downstream-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_SERVER = path.resolve(__dirname, '..', 'src', 'server.mjs');
const MOCK_BLOATED = path.resolve(__dirname, 'mock-bloated-mcp.mjs');

describe('mcp-hub progressive-disclosure Meta-MCP end-to-end', () => {
  it('collapses 150 bloated downstream schemas (~600 KB) into 4 lean tools (<3 KB) and enforces read/write split', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-hub-test-'));
    const cfgPath = path.join(tmpDir, 'mcp-hub.config.json');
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
    const hubClient = new DownstreamMcpClient('mcp-hub', {
      command: process.execPath,
      args: [HUB_SERVER, '--config', cfgPath],
    });

    try {
      const rawTools = await rawClient.listTools();
      const rawBytes = Buffer.byteLength(JSON.stringify(rawTools), 'utf8');

      const hubTools = await hubClient.listTools();
      const hubBytes = Buffer.byteLength(JSON.stringify(hubTools), 'utf8');

      assert.equal(rawTools.length, 150);
      assert.equal(hubTools.length, 4);
      assert.ok(rawBytes > 400_000, `Expected raw schema > 400 KB, got ${rawBytes}`);
      assert.ok(hubBytes < 3_500, `Expected hub schema < 3.5 KB, got ${hubBytes}`);

      const reductionPct = ((1 - hubBytes / rawBytes) * 100).toFixed(2);
      console.log(
        `  Schema footprint: raw=${(rawBytes / 1024).toFixed(1)} KB (${rawTools.length} tools) -> mcp-hub=${(hubBytes / 1024).toFixed(2)} KB (${hubTools.length} tools) [${reductionPct}% reduction!]`
      );

      // 1. List servers BEFORE connecting downstream -> connected=false (0 lazy spawns!)
      const listRes = await hubClient.callTool('mcp_list_servers', {});
      const listData = JSON.parse(listRes.content[0].text);
      assert.equal(listData.servers.length, 1);
      assert.equal(listData.servers[0].server, 'crm');
      assert.equal(listData.servers[0].connected, false);
      assert.match(listData.servers[0].description, /renewals/i);

      // 2. Search tools lazily with query="renewal" -> returns only 1 match out of 150 with inline inputSchema!
      const searchRes = await hubClient.callTool('mcp_get_schema', {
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
      const schemaRes = await hubClient.callTool('mcp_get_schema', {
        server: 'crm',
        tool: 'get_customer_renewal',
      });
      const schemaData = JSON.parse(schemaRes.content[0].text);
      assert.equal(schemaData.recommendedEndpoint, 'mcp_call_readonly');
      assert.ok(schemaData.inputSchema.properties.accountName);

      // 4. Execute read-only tool via mcp_call_readonly -> succeeds
      const readRes = await hubClient.callTool('mcp_call_readonly', {
        server: 'crm',
        tool: 'get_customer_renewal',
        arguments: { accountName: 'Acme Corp', fiscalQuarter: 'Q4' },
      });
      const readData = JSON.parse(readRes.content[0].text);
      assert.equal(readData.accountName, 'Acme Corp');
      assert.equal(readData.arrUsd, 240000);

      // 5. Attempt mutating tool via mcp_call_readonly -> MUST BE BLOCKED!
      const blockedRes = await hubClient.callTool('mcp_call_readonly', {
        server: 'crm',
        tool: 'delete_customer_record',
        arguments: { accountId: 'acc-123', reason: 'cleanup' },
      });
      assert.equal(blockedRes.isError, true);
      assert.match(blockedRes.content[0].text, /mcp_call_mutating/);

      // 6. Execute mutating tool via mcp_call_mutating -> succeeds
      const writeRes = await hubClient.callTool('mcp_call_mutating', {
        server: 'crm',
        tool: 'delete_customer_record',
        arguments: { accountId: 'acc-123', reason: 'approved' },
      });
      const writeData = JSON.parse(writeRes.content[0].text);
      assert.equal(writeData.deleted, true);
      assert.equal(writeData.accountId, 'acc-123');
    } finally {
      rawClient.close();
      hubClient.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
