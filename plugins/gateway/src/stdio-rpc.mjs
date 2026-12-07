/**
 * Minimal zero-dependency MCP JSON-RPC 2.0 stdio transport helpers.
 * Supports newline-delimited JSON (MCP stdio spec 2024-11-05 / 2025-03-26).
 */

export function createLineReader(stream, onMessage) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      // Ignore Content-Length header lines if a client sends LSP framing
      if (/^Content-Length:/i.test(line)) continue;
      try {
        const msg = JSON.parse(line);
        onMessage(msg);
      } catch {
        // Ignore non-JSON log noise on stdout
      }
    }
  });
}

export function writeJsonRpc(stream, message) {
  stream.write(`${JSON.stringify(message)}\n`);
}
