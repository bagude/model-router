#!/usr/bin/env node
/**
 * gateway — Progressive-Disclosure MCP Gateway Server.
 *
 * Exposes 4 lean tools (~650 tokens constant regardless of downstream tool count):
 *   1. mcp_list_servers  (read-only): Plain-English capability catalog of connected MCPs.
 *   2. mcp_get_schema    (read-only): Lazy tool search + exact JSON schema for 1 tool.
 *   3. mcp_call_readonly (read-only): Executes verified read-only downstream tools.
 *   4. mcp_call_mutating (mutating):  Executes write/mutating downstream tools (separately permission-gated).
 *
 * Config path via `--config <path>` or `GATEWAY_CONFIG` env var (defaults to `./gateway.config.json`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DownstreamMcpClient } from './downstream-client.mjs';
import { createLineReader, writeJsonRpc } from './stdio-rpc.mjs';

const SERVER_INFO = { name: 'gateway', version: '0.2.0' };
const PROTOCOL_VERSION = '2024-11-05';

export const GATEWAY_TOOLS = [
  {
    name: 'mcp_list_servers',
    description:
      'List all connected external systems/MCP servers with plain-English domain descriptions so you know where to look up context or perform actions.',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'mcp_get_schema',
    description:
      'Discover tools on a specific MCP server or fetch the exact JSON inputSchema for one tool before calling it. Pass `query` to filter large servers or `tool` to fetch one full schema.',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Server name from mcp_list_servers.' },
        tool: { type: 'string', description: 'Exact tool name to return full inputSchema.' },
        query: { type: 'string', description: 'Optional keyword filter to search tool names/descriptions.' },
        limit: { type: 'number', description: 'Max tools to list in summary mode (default 25).' },
      },
      required: ['server'],
      additionalProperties: false,
    },
  },
  {
    name: 'mcp_call_readonly',
    description:
      'Execute a verified read-only tool on a downstream MCP server. Rejects mutating tools (use mcp_call_mutating for writes).',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Server name from mcp_list_servers.' },
        tool: { type: 'string', description: 'Exact read-only tool name from mcp_get_schema.' },
        arguments: { type: 'object', description: 'JSON arguments matching the tool inputSchema.' },
      },
      required: ['server', 'tool'],
      additionalProperties: false,
    },
  },
  {
    name: 'mcp_call_mutating',
    description:
      'Execute a state-changing or write tool on a downstream MCP server (separately gated for permission review).',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Server name from mcp_list_servers.' },
        tool: { type: 'string', description: 'Exact tool name from mcp_get_schema.' },
        arguments: { type: 'object', description: 'JSON arguments matching the tool inputSchema.' },
      },
      required: ['server', 'tool'],
      additionalProperties: false,
    },
  },
];

export class McpGateway {
  constructor(config) {
    this.clients = new Map();
    const servers = config?.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {};
    for (const [name, srvCfg] of Object.entries(servers)) {
      if (srvCfg && typeof srvCfg === 'object' && typeof srvCfg.command === 'string') {
        this.clients.set(name, new DownstreamMcpClient(name, srvCfg));
      }
    }
  }

  async handleToolCall(name, args = {}) {
    if (name === 'mcp_list_servers') {
      const catalog = [];
      for (const [srvName, client] of this.clients.entries()) {
        catalog.push({
          server: srvName,
          description: client.config.description || '(no description provided)',
          connected: client.isConnected(),
          toolCount: client.toolsCache ? client.toolsCache.length : null,
        });
      }
      return {
        content: [{ type: 'text', text: JSON.stringify({ servers: catalog }, null, 2) }],
      };
    }

    if (name === 'mcp_get_schema') {
      const serverName = String(args?.server || '');
      const client = this.clients.get(serverName);
      if (!client) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown MCP server "${serverName}". Call mcp_list_servers first.` }],
        };
      }
      const tools = await client.listTools();

      if (typeof args?.tool === 'string' && args.tool.trim().length > 0) {
        const found = tools.find((t) => t.name === args.tool.trim());
        if (!found) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Tool "${args.tool}" not found on server "${serverName}".` }],
          };
        }
        const access = client.isToolReadOnly(found) ? 'readonly' : 'mutating';
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  server: serverName,
                  tool: found.name,
                  access,
                  recommendedEndpoint: access === 'readonly' ? 'mcp_call_readonly' : 'mcp_call_mutating',
                  description: found.description || '',
                  inputSchema: found.inputSchema || { type: 'object', properties: {} },
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const query = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
      const limit = typeof args?.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 100) : 25;
      const filtered = query
        ? tools.filter(
            (t) =>
              String(t.name || '').toLowerCase().includes(query) ||
              String(t.description || '').toLowerCase().includes(query)
          )
        : tools;

      const includeInlineSchema = Boolean(query) && filtered.length > 0 && filtered.length <= 3;
      const summary = filtered.slice(0, limit).map((t) => {
        const access = client.isToolReadOnly(t) ? 'readonly' : 'mutating';
        const entry = {
          tool: t.name,
          access,
          recommendedEndpoint: access === 'readonly' ? 'mcp_call_readonly' : 'mcp_call_mutating',
          description: String(t.description || '').replace(/\s+/g, ' ').slice(0, 140),
        };
        if (includeInlineSchema) {
          entry.inputSchema = t.inputSchema || { type: 'object', properties: {} };
        }
        return entry;
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                server: serverName,
                totalTools: tools.length,
                matchedTools: filtered.length,
                showing: summary.length,
                tools: summary,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === 'mcp_call_readonly' || name === 'mcp_call_mutating') {
      const serverName = String(args?.server || '');
      const toolName = String(args?.tool || '');
      const toolArgs = args?.arguments && typeof args.arguments === 'object' ? args.arguments : {};
      const client = this.clients.get(serverName);
      if (!client) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown MCP server "${serverName}".` }],
        };
      }

      const tools = await client.listTools();
      const found = tools.find((t) => t.name === toolName);
      if (!found) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Tool "${toolName}" not found on server "${serverName}".` }],
        };
      }

      const isReadOnly = client.isToolReadOnly(found);
      if (name === 'mcp_call_readonly' && !isReadOnly) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Access denied: "${serverName}.${toolName}" is not marked read-only. Re-run via mcp_call_mutating so the user can approve the write.`,
            },
          ],
        };
      }

      return client.callTool(toolName, toolArgs, tools);
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown gateway tool "${name}".` }],
    };
  }

  close() {
    for (const client of this.clients.values()) {
      client.close();
    }
  }
}

function resolveConfigPath(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
  }
  const envCfg = (process.env.GATEWAY_CONFIG || process.env.MCP_HUB_CONFIG || '').trim();
  if (envCfg && !envCfg.includes('${')) {
    return path.resolve(envCfg);
  }
  for (const name of ['gateway.config.json', 'mcp-hub.config.json']) {
    const localCfg = path.resolve(process.cwd(), name);
    if (fs.existsSync(localCfg)) {
      return localCfg;
    }
  }
  const pluginData = (process.env.CLAUDE_PLUGIN_DATA || '').trim();
  if (pluginData) {
    for (const name of ['gateway.config.json', 'mcp-hub.config.json']) {
      const dataCfg = path.resolve(pluginData, name);
      if (fs.existsSync(dataCfg)) {
        return dataCfg;
      }
    }
    return path.resolve(pluginData, 'gateway.config.json');
  }
  return path.resolve(process.cwd(), 'gateway.config.json');
}

function startStdioServer() {
  const cfgPath = resolveConfigPath(process.argv.slice(2));
  let config = { mcpServers: {} };
  if (fs.existsSync(cfgPath)) {
    config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  }

  const gateway = new McpGateway(config);

  const cleanup = () => {
    gateway.close();
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  createLineReader(process.stdin, async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    try {
      if (method === 'initialize') {
        writeJsonRpc(process.stdout, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        });
        return;
      }

      if (method === 'ping') {
        writeJsonRpc(process.stdout, { jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        writeJsonRpc(process.stdout, {
          jsonrpc: '2.0',
          id,
          result: { tools: GATEWAY_TOOLS },
        });
        return;
      }

      if (method === 'tools/call') {
        const result = await gateway.handleToolCall(params?.name, params?.arguments);
        writeJsonRpc(process.stdout, { jsonrpc: '2.0', id, result });
        return;
      }

      if (typeof id !== 'undefined') {
        writeJsonRpc(process.stdout, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    } catch (err) {
      if (typeof id !== 'undefined') {
        writeJsonRpc(process.stdout, {
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startStdioServer();
}
