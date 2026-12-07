#!/usr/bin/env node
/**
 * Realistic bloated mock downstream MCP server exposing 150 tools (~650 KB of JSON schemas,
 * mirroring real enterprise MCP servers) to test & benchmark gateway progressive disclosure.
 */
import { createLineReader, writeJsonRpc } from '../src/stdio-rpc.mjs';

const TOOLS = [
  {
    name: 'get_customer_renewal',
    description: 'Look up a customer account renewal date, ARR, and contract owner by account name.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        accountName: { type: 'string', description: 'Customer company name, e.g. Acme Corp' },
        fiscalQuarter: { type: 'string', description: 'Optional quarter filter, e.g. Q4' },
      },
      required: ['accountName'],
    },
  },
  {
    name: 'delete_customer_record',
    description: 'Permanently delete a customer record from CRM production storage.',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: 'Exact CRM record ID to delete' },
        reason: { type: 'string', description: 'Audit reason for deletion' },
      },
      required: ['accountId', 'reason'],
    },
  },
];

// Add 148 realistic enterprise CRUD/analytics schemas (~4.2 KB each -> ~620 KB total)
for (let i = 1; i <= 148; i += 1) {
  const isRead = i % 2 === 1;
  const props = {};
  for (let p = 1; p <= 18; p += 1) {
    props[`field_${p}`] = {
      type: 'string',
      description: `Enterprise schema field ${p} for CRM module ${i}: supports ISO-8601 dates, tenant filters, pagination cursors, and custom attribute projections.`,
    };
  }
  TOOLS.push({
    name: `${isRead ? 'query' : 'mutate'}_crm_entity_${String(i).padStart(3, '0')}`,
    description: `${isRead ? 'Read-only query' : 'State-changing mutation'} against enterprise CRM subsystem ${i} with full filter, sort, and audit payload support.`,
    annotations: { readOnlyHint: isRead, destructiveHint: !isRead },
    inputSchema: {
      type: 'object',
      properties: props,
      required: ['field_1'],
    },
  });
}

createLineReader(process.stdin, (msg) => {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (method === 'notifications/initialized') return;

  if (method === 'initialize') {
    writeJsonRpc(process.stdout, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-bloated-crm', version: '1.0.0' },
      },
    });
    return;
  }

  if (method === 'tools/list') {
    writeJsonRpc(process.stdout, { jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    if (params?.name === 'get_customer_renewal') {
      writeJsonRpc(process.stdout, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                accountName: params.arguments?.accountName,
                quarter: params.arguments?.fiscalQuarter || 'Q4',
                arrUsd: 240000,
                renewalDate: '2026-12-31',
                status: 'in_negotiation',
              }),
            },
          ],
        },
      });
      return;
    }
    if (params?.name === 'delete_customer_record') {
      writeJsonRpc(process.stdout, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ deleted: true, accountId: params.arguments?.accountId }),
            },
          ],
        },
      });
      return;
    }
    writeJsonRpc(process.stdout, {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: params?.name }) }] },
    });
  }
});
