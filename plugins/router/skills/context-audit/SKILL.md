---
name: context-audit
description: Audit startup context bloat (global MCP servers, ENABLE_TOOL_SEARCH deferral, plugins, and CLAUDE.md files) and generate a safe cleanup plan to slash Turn-1 cache-write spend.
---

# Startup Context & MCP Bloat Audit

Use this skill when a session triggers `startup_context_bloat` (`> 100k` Turn-1 tokens) or when you want to trim upfront MCP tool schemas and `CLAUDE.md` overhead without breaking developer workflows.

## Instructions

1. **Inspect configuration metadata safely (NEVER print API keys, tokens, headers, or `env` values):**
   - Check `~/.claude/settings.json` for `env.ENABLE_TOOL_SEARCH` and `enabledPlugins`.
   - Check `~/.claude.json` top-level `mcpServers` keys vs. project-scoped `.mcp.json` keys.
   - Measure byte sizes of `~/.claude/CLAUDE.md`, project `CLAUDE.md`, and `.claude/brief.md` (`~1 token ≈ 4 bytes`).
2. **Identify the top Turn-1 token drivers:**
   - Flag if `ENABLE_TOOL_SEARCH` is unset or disabled when `>= 1` heavy MCP server is configured (deferring MCP schemas with `"ENABLE_TOOL_SEARCH": "auto:5"` typically cuts `100k–250k` tokens on Turn 1).
   - Flag global MCP servers that are only needed in specific repositories (recommend moving them into project-scoped `.mcp.json`).
   - Flag oversized `CLAUDE.md` or brief files (`> 16 KB` / `> 4k` tokens).
3. **Propose a concrete, non-destructive cleanup plan (ask before editing user settings):**
   - **Deferred MCP loading:** Add `"env": { "ENABLE_TOOL_SEARCH": "auto:5" }` to `~/.claude/settings.json` (or Enterprise managed settings).
   - **Non-technical discovery directory:** Offer to create `.claude/mcp-directory.json` mapping each MCP server name to a concise 1-line domain description (e.g., `"linear": "engineering issues, sprints, roadmaps"`) so `SessionStart` injects a ~150-token capability map and Claude knows which system to load via `ToolSearch` even when users don't mention MCP names.
   - **Project scoping:** Show which global MCP servers can move into `.mcp.json` for only the repos that need them.
4. **Report estimated savings** clearly in a short markdown table (current startup risk, recommended changes, estimated Turn-1 token reduction).
