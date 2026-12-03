import { spawn } from 'node:child_process';
import { createLineReader, writeJsonRpc } from './stdio-rpc.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Lazy stdio MCP client for a single downstream MCP server.
 * Nothing is spawned until the model actually asks for a server's schema or calls a tool.
 */
export class DownstreamMcpClient {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.toolsCache = null;
    this.connectPromise = null;
  }

  isConnected() {
    return Boolean(this.proc && !this.proc.killed && this.toolsCache !== null);
  }

  async ensureConnected() {
    if (this.isConnected()) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this._connect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async _connect() {
    const cmd = this.config.command;
    const args = Array.isArray(this.config.args) ? this.config.args : [];
    const env = { ...process.env, ...(this.config.env || {}) };

    this.proc = spawn(cmd, args, {
      cwd: this.config.cwd || process.cwd(),
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.on('exit', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`Downstream MCP server "${this.name}" exited unexpectedly`));
      }
      this.pending.clear();
      this.proc = null;
    });

    createLineReader(this.proc.stdout, (msg) => {
      if (msg && typeof msg.id !== 'undefined' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mcp-hub', version: '0.1.0' },
    });
    writeJsonRpc(this.proc.stdin, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });

    const listRes = await this.request('tools/list', {});
    this.toolsCache = Array.isArray(listRes?.tools) ? listRes.tools : [];
  }

  request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.proc || !this.proc.stdin.writable) {
      return Promise.reject(new Error(`Downstream MCP server "${this.name}" is not running`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout (${timeoutMs}ms) calling ${method} on "${this.name}"`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      writeJsonRpc(this.proc.stdin, { jsonrpc: '2.0', id, method, params });
    });
  }

  async listTools() {
    await this.ensureConnected();
    return this.toolsCache ?? [];
  }

  isToolReadOnly(toolDef) {
    if (!toolDef) return false;
    if (toolDef.annotations?.readOnlyHint === true) return true;
    if (toolDef.annotations?.readOnlyHint === false) return false;
    const explicit = Array.isArray(this.config.readOnlyTools) ? this.config.readOnlyTools : [];
    if (explicit.includes(toolDef.name)) return true;
    if (this.config.inferReadOnlyByName === true) {
      return /^(get|list|search|find|read|fetch|query|describe|show|inspect|check)_/i.test(
        toolDef.name
      );
    }
    return false;
  }

  async callTool(toolName, args = {}) {
    await this.ensureConnected();
    return this.request('tools/call', { name: toolName, arguments: args });
  }

  close() {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error(`Shutting down downstream MCP server "${this.name}"`));
    }
    this.pending.clear();
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill();
      } catch {}
    }
    this.proc = null;
  }
}
