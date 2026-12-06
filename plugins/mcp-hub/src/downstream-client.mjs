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
    this.connection = null;
    this.nextId = 1;
    this.connectPromise = null;
  }

  get toolsCache() {
    return this.connection?.tools ?? null;
  }

  isConnected() {
    return this.toolsCache !== null;
  }

  async ensureConnected() {
    if (this.isConnected()) return this.connection;
    if (!this.connectPromise) {
      this.connectPromise = this._connect().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  async _connect() {
    const cmd = this.config.command;
    const args = Array.isArray(this.config.args) ? this.config.args : [];
    const env = { ...process.env, ...(this.config.env || {}) };

    let proc;
    try {
      proc = spawn(cmd, args, {
        cwd: this.config.cwd || process.cwd(),
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw this._transportError('could not start', error);
    }

    const connection = { proc, pending: new Map(), tools: null, error: null };
    this.connection = connection;

    proc.once('error', (error) => {
      this._drop(connection, this._transportError('process error', error));
    });
    proc.stdin.on('error', (error) => {
      this._drop(connection, this._transportError('input stream error', error));
    });
    proc.stdout.on('error', (error) => {
      this._drop(connection, this._transportError('output stream error', error));
    });
    // Do not relay downstream diagnostics (they can contain sensitive values),
    // but drain stderr so a verbose server cannot block on a full pipe.
    proc.stderr.on('error', () => {});
    proc.stderr.resume();

    const disconnected = () => this._drop(connection, this._transportError('disconnected'));
    proc.stdout.once('end', disconnected);
    proc.once('close', disconnected);

    createLineReader(proc.stdout, (msg) => {
      const entry = connection.pending.get(msg?.id);
      if (!entry) return;
      connection.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result);
      }
    });

    try {
      await this._request(connection, 'initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'mcp-hub', version: '0.1.0' },
      });
      if (connection.error) throw connection.error;
      writeJsonRpc(proc.stdin, { jsonrpc: '2.0', method: 'notifications/initialized' });

      const listRes = await this._request(connection, 'tools/list', {});
      if (connection.error) throw connection.error;
      connection.tools = Array.isArray(listRes?.tools) ? listRes.tools : [];
      return connection;
    } catch (error) {
      this._drop(connection, error);
      throw connection.error;
    }
  }

  _transportError(reason, cause) {
    const code = /^[A-Z][A-Z0-9_]*$/.test(cause?.code ?? '') ? ` (${cause.code})` : '';
    return new Error(`Downstream MCP server "${this.name}" ${reason}${code}`);
  }

  _drop(connection, error) {
    if (connection.error) return;
    connection.error = error;
    if (this.connection === connection) this.connection = null;
    for (const { reject, timer } of connection.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    connection.pending.clear();
    connection.proc.stdin.destroy();
    // Do not wait for this process to close to allow a later call to reconnect.
    // Its late events only affect this connection, never its replacement.
    try {
      if (!connection.proc.killed) connection.proc.kill();
    } catch {}
  }

  _request(connection, method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (connection.error) return Promise.reject(connection.error);
    if (!connection.proc.stdin.writable) {
      const error = this._transportError('input stream is closed');
      this._drop(connection, error);
      return Promise.reject(error);
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id);
        reject(new Error(`Timeout (${timeoutMs}ms) calling ${method} on "${this.name}"`));
      }, timeoutMs);
      connection.pending.set(id, { resolve, reject, timer });
      try {
        writeJsonRpc(connection.proc.stdin, { jsonrpc: '2.0', id, method, params });
      } catch {
        clearTimeout(timer);
        connection.pending.delete(id);
        reject(new Error(`Could not send ${method} to downstream MCP server "${this.name}"`));
      }
    });
  }

  async listTools() {
    const connection = await this.ensureConnected();
    if (connection.error) throw connection.error;
    return connection.tools;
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

  async callTool(toolName, args = {}, checkedTools) {
    const connection = await this.ensureConnected();
    if (checkedTools && connection.tools !== checkedTools) {
      throw this._transportError('reconnected before execution; discover the tool again');
    }
    // A write may have reached the server before a disconnect. Never retry
    // a tool call automatically, even if it has not returned a response.
    return this._request(connection, 'tools/call', { name: toolName, arguments: args });
  }

  close() {
    if (this.connection) {
      this._drop(this.connection, this._transportError('is shutting down'));
    }
  }
}
