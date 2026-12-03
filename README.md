# Claude Code Model Router & MCP Hub (`bagude/model-router`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 26](https://img.shields.io/badge/Node.js-%3E%3D26-339933.svg)](https://nodejs.org/)
[![Claude Code >= 2.1.324](https://img.shields.io/badge/Claude%20Code-%3E%3D2.1.324-C85A32.svg)](https://code.claude.com/)

**Zero-infrastructure Claude Code cost & context governance — combining cache-safe effort modulation, subagent model routing, deferred MCP discovery, an opt-in Meta-MCP gateway (`mcp-hub`), and Enterprise config-as-code.**

`bagude/model-router` is an open-source Claude Code plugin marketplace built around empirical measurements from **1,686 real developer turns, 194 subagent runs, and live Claude Code `2.1.333` profiling** ([Dev 1 benchmark](./docs/benchmark-2026-12.md), [Dev 2 benchmark](./docs/benchmark-2026-12-dev2.md)). Every feature targets the levers that actually move cost and latency in real coding sessions—without burning prompt caches, leaking prompt text outside your Anthropic contract, or deploying proxy gateways.

![Architecture Overview](./docs/assets/architecture.png)

---

## Two Opt-In Plugins, One Marketplace

| Plugin | Install | What It Solves | Footprint |
| :--- | :--- | :--- | :--- |
| **`model-router`** *(v0.2.1)* | `/plugin install model-router --marketplace bagude/model-router` | Cache-safe main-thread `effort` modulation (`low` / `medium` / `high`), cache-cold subagent routing (`Haiku` / `Sonnet` / `Opus`), active context-hygiene nudges, `SessionStart` MCP capability directory, `/context-audit`, `/handoff`, zero-prompt telemetry | In-process mod (`0` external servers, `0` prompt egress) |
| **`mcp-hub`** *(v0.1.0)* | `/plugin install mcp-hub --marketplace bagude/model-router` | **"One MCP to Rule Them All"** — progressive-disclosure Meta-MCP gateway collapsing 100s of downstream MCP tool schemas into **4 lean endpoints** (`~650` tokens constant) with split read/write permission boundaries; also runs standalone in Claude Desktop, Cowork, or Cursor | `2.16 KB` (`4` tools) vs `524+ KB` (`150+` tools) — **`99.6%` schema reduction** |

---

## Why This Exists (What the Real Data Taught Us)

Before designing v0.2, we replayed v0.1 across **1,686 real developer turns** and audited live Turn-1 startup snapshots. Four hard empirical lessons shaped everything in this repository:

1. **Mid-session main-thread model switching loses money:** Because `85–90%` of multi-turn coding spend is cached input reads (`p50 = 146k–203k`, `p90 = 301k–691k`), stepping down mid-session burned `$76–$84` in cache rebuilds (`+24%` to `+92%` *more* than Always Sonnet). Meanwhile, v0.1's `routine + low certainty → Opus` lock-in cost `+21%` to `+37.3%` more than Always Sonnet.
2. **Cache-safe `effort` modulation works live:** Probing Claude Code `2.1.333` confirmed `turn.step` natively accepts `effort: "low" | "medium" | "high"`. Patching `effort: "low"` suppresses thinking tokens (`thinkingTokens: 0`) while switching `low ↔ high` preserves **100% of the prompt cache** across turns.
3. **Cache-cold subagents are a massive zero-risk savings engine:** In Developer 2's corpus, 194 subagents accounted for **`34%` of total spend (`$1,046.89`)**. Because every subagent starts with an empty cache (`$0` rebuild tax), routing `Explore`/read-only workers to `Haiku` and coding workers to `Sonnet` cuts subagent spend **`-60.5%` to `-65%`** with zero main-thread disruption.
4. **Startup MCP schema bloat is a hidden 10× cost driver:** Auditing a real local machine with `210` global MCP tools (`753.2 KB` of raw JSON schemas, `ENABLE_TOOL_SEARCH` unset) measured **`301,481` Turn-1 tokens (`$1.206` cache write on Sonnet for a 1-line rename)**. Enabling `ENABLE_TOOL_SEARCH=auto:5` cut Turn 1 to **`47,796` tokens (`-84.1%`)**, and wrapping a 150-tool server behind `mcp-hub` cut schemas **`99.59%` (`524.1 KB → 2.16 KB`)** while enabling non-technical plain-English discovery.

### Empirical Summary (v0.1 vs. v0.2 on 728 Real Turns + 194 Subagents)

| Policy | Main Cost | vs Sonnet | Cache Rebuild | Effort (`L / M / H`) | Main + Subagents (vs `$3,086`) |
| :--- | ---: | ---: | ---: | :---: | ---: |
| **Actual historical (Fable/Opus)** | `$2,039.26` | `+281.7%` | `$0.00` | — | `$3,086.16` (`0.0%`) |
| **Always Sonnet 5.5 (Admin Baseline)** | `$534.24` | `0.0%` | `$0.00` | `0 / 728 / 0` | `$947.99` (`-69.3%`) |
| **v0.1 as shipped** | `$733.62` | `+37.3%` | `$0.00` | — | `$1,136.22` (`-63.2%`) |
| **v0.2 `subagents-only`** | **`$534.24`** | **`0.0%`** | **`$0.00`** | `0 / 728 / 0` | **`$936.84` (`-69.6%`)** |
| **v0.2 `balanced` *(default)*** | **`$534.44`** *(est. `$524.68` w/ low-effort trim)* | **`0.0%`** *(`-1.8%` w/ trim)* | **`$0.00`** | **`185 / 464 / 79`** | **`$937.04` (`-69.6%`)** |
| **v0.2 `aggressive`** | `$594.81` | `+11.3%` | `$0.81` | `56 / 384 / 288` | `$997.41` (`-67.7%`) |

Adding sanitized `<previous_assistant_reply>` context in v0.2 boosted classifier `high` certainty **5.5×** (`2.6% → 14.3%`), boosted `medium` certainty **3.1×** (`13.5% → 42.4%`), and cut `low` certainty by **`-40.6 pp`** (`83.9% → 43.3%`). See [docs/benchmark-2026-12.md](./docs/benchmark-2026-12.md) and [docs/benchmark-2026-12-dev2.md](./docs/benchmark-2026-12-dev2.md) for full details.

---

## Quick Start

### 1. Install via Marketplace (Claude Code `>= 2.1.275`; mods require `>= 2.1.287`; Enterprise remote mods `>= 2.1.324`)

```text
# Core router, effort modulation, subagent routing, and Layer 1 MCP hygiene
/plugin install model-router --marketplace bagude/model-router

# Optional: Progressive-disclosure Meta-MCP gateway for heavy multi-MCP setups
/plugin install mcp-hub --marketplace bagude/model-router
```

### 2. Try Locally with `--plugin-dir` (Zero Install)

```bash
git clone https://github.com/bagude/model-router.git
cd model-router

# Try model-router live in a single session
claude --plugin-dir ./plugins/model-router

# Try in shadow mode with local scrubbed JSONL telemetry
claude --plugin-dir ./plugins/model-router \
  --settings '{"pluginConfigs":{"model-router":{"options":{"mode":"shadow","strategy":"balanced","telemetry":"jsonl"}}}}'
```

---

## Plugin 1: `model-router` Reference

### Routing Strategies (`options.strategy`)
| Strategy | Main-Thread Model | Main-Thread Effort | Subagent Routing | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **`"balanced"` *(default)*** | Holds baseline model (`0` cache rebuilds); promotes Turn-1 mutating `risk_action` to `Opus` | Modulates `low` / `medium` / `high` per turn (`"Yes, do it"` → `low` at `0` calls) | Active (`Explore`/RO → `Haiku`, unspecified classified) | Teams wanting zero cache churn, faster easy turns, higher reasoning on hard turns, and subagent savings |
| **`"subagents-only"`** | Untouched (`0` main classifier calls; inline `#opus` / `#sonnet` / `#haiku` pins still honored) | Untouched | Active | Lowest-latency option for Opus/Fable or Sonnet users wanting immediate subagent savings |
| **`"aggressive"`** | Turn-1 / post-`/clear` `Haiku` / `Sonnet` / `Opus` with monotonic upward escalation, real `totalContextTokens < 100k` ceiling, and thinking-signature gate | Matches tier (`low` / `medium` / `high`; raises to `high` when cross-model switch is deferred) | Active | Short, fresh-task workflows where Turn-1 Haiku routing is desired |

### Runtime Options (`pluginConfigs["model-router@<marketplace>"].options`)
| Option | Values | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `mode` | `"off"` \| `"shadow"` \| `"live"` | `"live"` | `"off"` is an instant kill switch (`0` classifier calls); `"shadow"` logs decisions silently; `"live"` applies routing |
| `strategy` | `"subagents-only"` \| `"balanced"` \| `"aggressive"` | `"balanced"` | Selects main-thread vs subagent routing behavior (see table above) |
| `allowCrossModelThinkingSwitch` | `true` \| `false` | `false` | Gates mid-session cross-model switches once thinking blocks appear (`aggressive` mode) |
| `telemetry` | `"otel"` \| `"jsonl"` \| `"both"` \| `"none"` | `"otel"` | Metadata-only telemetry (`model_router_<event>` collector records or rotating JSONL); **never logs prompt text** |
| `jsonlPath` | absolute path | plugin data dir | Local JSONL file for `jsonl` / `both`; rotated to `<path>.1` at ~3.5 MB |

### Developer Controls & Bundled Hygiene
- **Inline pins & overrides:** `#haiku`, `#sonnet`, `#opus`, `/model`, CLI `--model`, and `--resume` always win across every strategy.
- **Active context-hygiene nudges (once per window, reset on `/clear`):**
  - `startup_context_bloat`: Turn-1 `totalContextTokens > 100k` (flags MCP/plugin startup bloat).
  - `context_hygiene_nudge`: Session reaches `>= 200k` tokens or `25` turns (prompts `/handoff` + `/clear`).
  - `haiku_ceiling_nudge`: Haiku session crosses `100k` tokens or `6` Haiku turns.
- **Layer 1 MCP Deferred Discovery (`SessionStart`):** Automatically discovers configured global + project MCP server names (never reading secrets/env/headers/args), merges optional human-written domain hints from `.claude/mcp-directory.json`, injects a compact `~150`-token `# Connected MCP Systems` directory so Claude knows which system to load via `ToolSearch`, and warns if `>= 3` global MCPs lack `ENABLE_TOOL_SEARCH=auto:5`.
- **Bundled Skills & Hooks:** `/handoff` (clean task handoff to `.claude/handoff/latest.md`), `/context-audit` (MCP/`CLAUDE.md`/plugin bloat audit), `SessionStart` (`<= 4,000` chars cap), and `PreCompact` state preservation.

---

## Plugin 2: `mcp-hub` (Progressive-Disclosure Meta-MCP Gateway)

For organizations connecting 10–50+ internal MCP servers—or wanting non-technical users to query connected systems without knowing MCP names—`plugins/mcp-hub` sits in front of downstream stdio MCP servers and exposes **only 4 razor-lean tools (`2.16 KB` / `~650` tokens constant)**:

| Endpoint | `readOnlyHint` | Purpose |
| :--- | :---: | :--- |
| `mcp_list_servers` | `true` | Returns plain-English domain catalog (`"crm": "Customer accounts, Q4 renewals, ARR"`) with `0` downstream processes spawned at Turn 1 |
| `mcp_get_schema` | `true` | Lazily connects and searches tools by `query` (automatically inlining full `inputSchema` + recommended endpoint when `<= 3` tools match) or fetches 1 exact `tool` schema |
| `mcp_call_readonly` | `true` | Executes verified read-only downstream tools (`readOnlyHint` / allowlist); **rejects mutating tools** so Enterprise admins can safely auto-allow reads |
| `mcp_call_mutating` | `false` | Executes state-changing/write tools through a separately permission-gated endpoint |

Copy [plugins/mcp-hub/mcp-hub.config.example.json](./plugins/mcp-hub/mcp-hub.config.example.json) to `mcp-hub.config.json` (or set `configPath` in plugin `userConfig`), or run `node plugins/mcp-hub/src/server.mjs --config ./mcp-hub.config.json` directly in **Claude Desktop, Cowork, or Cursor**. See [plugins/mcp-hub/README.md](./plugins/mcp-hub/README.md) for setup details.

---

## Verified Test & CI Matrix

| Suite | Command | Verified Result |
| :--- | :--- | :--- |
| **Strict Manifest & Mod Validation** | `npm run validate` | **PASS** (`0` errors, `0` strict warnings across marketplace, `model-router`, and `mcp-hub`) |
| **Claude Code Mod Integration Tests** | `npm run test:mod` | **22 / 22 PASS** (`claude plugin test` — `balanced`, `subagents-only`, `aggressive`, `totalContextTokens`, hygiene nudges, JSONL rotation & CAS retries) |
| **Unit & Gateway Tests** | `npm run test:unit` | **39 / 39 PASS** (`policy`, `session-start` MCP directory, `mcp-hub` 150-tool vs 4-tool end-to-end, and `managed-settings` linter) |
| **Offline Benchmark & CI Safety Gates** | `npm run eval` | **42 / 42 (100%) PASS** · `0.00%` complex→Haiku · `0.00%` complex→Sonnet · `4/4` adversarial prompt-injection tests blocked |
| **Enterprise Config-as-Code Security Lint** | `npm run config:build && npm run config:lint` | **PASS** (`4` non-merging group JSONs, `ENABLE_TOOL_SEARCH=auto:5` enforced, `0` security violations) |
| **Live Claude Code `2.1.333` Verification** | `npm run spike:live` | **PASS** (`effort: low` → `thinkingTokens: 0`; `effort: high` → `292k` cache-read hit; `ENABLE_TOOL_SEARCH=auto:5` cut Turn 1 `301k → 48k`; `mcp-hub` solved non-technical CRM query autonomously at `1,437` cache-write tokens) |

---

## Enterprise Config-as-Code & Rollout

Claude Enterprise server-managed group configs **do not merge** at runtime. `infra/managed-settings/` renders complete, self-contained group JSONs (`base.json` + `groups/*.overlay.json`) and validates them against strict CI security rules:
- `cc-plugin-sec-default@builtin` enforced at `prependPlugins[0]` with `allowManagedModsOnly: true`
- `env.ENABLE_TOOL_SEARCH: "auto:5"` enabled org-wide (linter blocks disabling it)
- `mode` (`off | shadow | live`) and `strategy` (`subagents-only | balanced | aggressive`) strictly validated
- Immutable semver tag pinning (`v0.2.1`) and `autoUpdate: false` enforced on `prod-*` configs
- Zero Fable auto-routing

```bash
# 1. Verify fleet meets Claude Code >= 2.1.324
npm run fleet:check

# 2. Render & lint all 4 Enterprise rollout group configs (everyone-else, pilot-shadow, pilot-live, prod-rollout)
npm run config:build
npm run config:lint
```

**Instant Rollback:** Set `"mode": "off"` in `pluginConfigs["model-router@<marketplace>"].options` and re-render. Active sessions revert to the Admin Baseline immediately while keeping `cc-plugin-sec-default@builtin` and `ENABLE_TOOL_SEARCH` intact.

---

## Repository Layout

```text
model-router/
├── .claude-plugin/marketplace.json          # Marketplace catalog ("model-router" + "mcp-hub")
├── plugins/
│   ├── model-router/                        # Core router mod, effort modulation & Layer 1 MCP hygiene
│   │   ├── .claude-plugin/plugin.json       # Manifest + userConfig schema
│   │   ├── hooks/
│   │   │   ├── hooks.json                   # Mod entry + SessionStart & PreCompact hooks
│   │   │   ├── register.ts                  # Lifecycle hooks, strategy engine, hygiene nudges (0 node:* imports)
│   │   │   ├── policy.ts                    # Pre-router, sanitizer, effort & subagent policy
│   │   │   ├── rubric.ts                    # Context-aware Haiku rubric & types
│   │   │   ├── state.ts                     # RouteState & pure-JS FNV-1a session hashing
│   │   │   ├── telemetry.ts                 # Zero-prompt-text collector & JSONL scrubber
│   │   │   └── scripts/                     # session-start.mjs (MCP directory + brief) & pre-compact.mjs
│   │   ├── skills/
│   │   │   ├── handoff/SKILL.md             # /handoff skill
│   │   │   └── context-audit/SKILL.md       # /context-audit skill
│   │   └── tests/                           # router.test.ts + policy.unit.mjs + session-start.unit.mjs
│   └── mcp-hub/                             # Optional sibling Meta-MCP plugin ("One MCP to Rule Them All")
│       ├── .claude-plugin/plugin.json       # Manifest + userConfig.configPath
│       ├── .mcp.json                        # Registers mcp-hub stdio server
│       ├── mcp-hub.config.example.json      # Example downstream MCP server catalog
│       ├── src/                             # Zero-dependency progressive-disclosure MCP gateway
│       └── tests/                           # 150-tool CRM bloat vs 4-tool hub end-to-end test
├── infra/managed-settings/                  # Non-merging Enterprise group configs, 6-rule linter & fleet check
├── evals/                                   # 42-case scrubbed benchmark, live spike & telemetry reporter
├── docs/
│   ├── architecture.md                      # Hardened reference architecture
│   ├── benchmark-2026-12.md                 # Real-session benchmark — Developer 1 (958 turns)
│   ├── benchmark-2026-12-dev2.md            # Real-session benchmark — Developer 2 (728 turns + 194 subagents + v0.2 replay)
│   ├── phase0-live-spike.md                 # Live Claude Code 2.1.333 spike & FinOps findings
│   └── assets/architecture.png              # System architecture diagram
└── .github/workflows/ci.yml                 # Automated CI (unit + mcp-hub tests, config lint, eval gates)
```

---

## Documentation

- [Architecture Reference](./docs/architecture.md)
- [Real-Session Benchmark — Developer 1 (958 Turns)](./docs/benchmark-2026-12.md)
- [Real-Session Benchmark — Developer 2 (728 Turns + 194 Subagents + v0.2 Replay)](./docs/benchmark-2026-12-dev2.md)
- [Phase 0 Live Spike Report & FinOps Caveats](./docs/phase0-live-spike.md)
- [Plugin Documentation (`model-router`)](./plugins/model-router/README.md)
- [Meta-MCP Gateway Documentation (`mcp-hub`)](./plugins/mcp-hub/README.md)
- [Security Policy](./SECURITY.md)
- [Contributing Guide](./CONTRIBUTING.md)
