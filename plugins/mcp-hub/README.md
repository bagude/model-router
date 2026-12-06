# `mcp-hub` — Progressive-Disclosure Meta-MCP Gateway ("One MCP to Rule Them All")

A zero-dependency Node.js MCP server that sits in front of any number of downstream stdio MCP servers and collapses hundreds of upfront JSON tool schemas into **4 tiny discovery & split read/write endpoints (~650 tokens constant)**.

## Why?

Loading heavy MCP servers directly into Claude Code, Desktop, or Cowork dumps **100k–250k+ tokens** of raw JSON tool schemas into Turn 1 of every session — and leaves non-technical users guessing which MCP holds their data.

`mcp-hub` solves both problems:
1. **Constant `~650`-token footprint** whether you connect 2 MCPs or 50 MCPs (150+ tools).
2. **Zero MCP literacy required:** `mcp_list_servers` exposes a plain-English domain catalog (`"crm": "Customer accounts, Q4 renewals, ARR"`), so the model self-discovers the right system on the first try.
3. **Enterprise permission safety preserved:** Read-only and mutating calls are split into separate tools (`mcp_call_readonly` vs. `mcp_call_mutating`). `mcp_call_readonly` enforces `readOnlyHint` / allowlists and rejects writes cleanly, so admins can auto-allow reads while still prompting on mutations.
4. **Lazy startup:** Downstream MCP servers are not even spawned until the model actually queries or calls them.

## The 4 Endpoints

| Tool | `readOnlyHint` | Purpose |
| :--- | :---: | :--- |
| `mcp_list_servers` | `true` | Returns the plain-English catalog of connected MCP servers |
| `mcp_get_schema` | `true` | Lazily searches a server's tools (`query`) or fetches 1 exact `inputSchema` (`tool`) |
| `mcp_call_readonly` | `true` | Executes verified read-only downstream tools (rejects writes) |
| `mcp_call_mutating` | `false` | Executes state-changing/write downstream tools (permission-gated) |

## Quick Start

Install as an opt-in Claude Code plugin (`>= 2.1.275`):

```text
/plugin install mcp-hub --marketplace bagude/model-router
```

Or run standalone in Claude Desktop, Cowork, Cursor, or Claude Code (`--mcp-config`):

Create `mcp-hub.config.json` (see `mcp-hub.config.example.json`):

```json
{
  "mcpServers": {
    "linear": {
      "command": "npx",
      "args": ["-y", "@linear/mcp-server"],
      "description": "Engineering issues, sprints, projects, and roadmaps",
      "inferReadOnlyByName": true
    },
    "crm": {
      "command": "node",
      "args": ["./servers/crm-mcp.mjs"],
      "description": "Customer accounts, Q4 renewals, ARR, and contracts",
      "readOnlyTools": ["get_customer_renewal", "search_accounts"]
    }
  }
}
```

Register `mcp-hub` as your single MCP server in `.mcp.json` (or Claude Code `--mcp-config`):

```json
{
  "mcpServers": {
    "hub": {
      "command": "node",
      "args": ["./mcp-hub/src/server.mjs", "--config", "./mcp-hub.config.json"]
    }
  }
}
```

## Run Tests

```bash
npm run test:unit
```

### Downstream connection failures

A missing executable or a disconnected server fails only the affected call. Other
configured servers remain available, and a later request can reconnect. If the
server reconnects between tool lookup and execution, retry discovery so the hub can
check the current tool definition. The hub never automatically replays an
interrupted tool call; check downstream state before manually retrying a write.
