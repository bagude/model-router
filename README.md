# Claude Code Governance Suite (`bagude/model-router`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.18.0](https://img.shields.io/badge/Node.js-%3E%3D22.18.0-339933.svg)](https://nodejs.org/)
[![Claude Code >= 2.1.324](https://img.shields.io/badge/Claude%20Code-%3E%3D2.1.324-C85A32.svg)](https://code.claude.com/)

**Zero-infrastructure cost, context, and architecture governance for Claude Code — combining model and effort routing (`router`), a progressive-disclosure MCP gateway (`gateway`), company technology standards enforcement (`standards`), application safety and delivery guardrails (`guardrails`), and Enterprise config-as-code.**

`bagude/model-router` runs natively inside Claude Code with **zero proxy servers**, **zero prompt egress outside your Anthropic contract**, full preservation of prompt caches and explicit `/model` overrides, and instant `mode: "off"` kill switches.

![Architecture Overview](./docs/assets/architecture.png)

---

## Four Opt-In Plugins, One Marketplace

| Plugin | Install | What It Does | Footprint |
| :--- | :--- | :--- | :--- |
| **`router`** *(v0.3.1)* | `/plugin install router --marketplace bagude/model-router` | Cache-safe main-thread `effort` modulation (`low` / `medium` / `high`), cache-cold subagent routing (`Haiku` / `Sonnet` / `Opus`), active context-hygiene nudges, `SessionStart` MCP capability directory, `/context-audit`, `/handoff`, and zero-prompt telemetry | In-process mod (`0` external servers, `0` prompt egress) |
| **`gateway`** *(v0.2.0)* | `/plugin install gateway --marketplace bagude/model-router` | Progressive-disclosure MCP gateway collapsing downstream MCP tool schemas into **4 lean endpoints** (`~650` tokens constant) with split read/write permission boundaries; also runs standalone in Claude Desktop, Cowork, or Cursor | `4` lean tools (`~650` tokens constant, lazy downstream startup) |
| **`standards`** *(v0.2.0)* | `/plugin install standards --marketplace bagude/model-router` | Plug-and-play company technology standards enforcer: drop `<pack-id>/pack.json` + `guidelines.md` folders to detect repository stacks, guide new projects to approved frameworks, block unapproved scaffolds via `tool.call`, and maintain persistent `.claude/brief.md` memory | In-process mod + folder-based packs (`0` code edits to customize) |
| **`guardrails`** *(v0.2.0)* | `/plugin install guardrails --marketplace bagude/model-router` | End-to-end application safety and delivery guardrails: Phase 1 plain-English spec-first plan gate, Phase 2 real-time secret/PII/auth protection with automatic silent undo checkpoints (`/undo`), and Phase 3 live build/health verification and IT handoff (`/ship`) | In-process mod + folder-based configs (`0` code edits to customize) |

---

## Quick Start

### 1. Install via Marketplace (Claude Code `>= 2.1.275`; mods require `>= 2.1.287`; Enterprise remote mods `>= 2.1.324`)

```text
# Model & effort routing, subagent routing, and MCP context hygiene
/plugin install router --marketplace bagude/model-router

# Optional: Progressive-disclosure MCP gateway for multi-MCP setups
/plugin install gateway --marketplace bagude/model-router

# Optional: Plug-and-play company technology standards & scaffolding enforcer
/plugin install standards --marketplace bagude/model-router

# Optional: End-to-end application safety, undo checkpoints, and IT handoff (Phases 1-3)
/plugin install guardrails --marketplace bagude/model-router
```

### 2. Try Locally with `--plugin-dir` (Zero Install)

```bash
git clone https://github.com/bagude/model-router.git
cd model-router

# Try router live in a single session
claude --plugin-dir ./plugins/router

# Try in shadow mode with local scrubbed JSONL telemetry
claude --plugin-dir ./plugins/router \
  --settings '{"pluginConfigs":{"router":{"options":{"mode":"shadow","strategy":"balanced","telemetry":"jsonl"}}}}'
```

---

## Plugin 1: `router` (Model & Effort Router)

### Routing Strategies (`options.strategy`)
| Strategy | Main-Thread Model | Main-Thread Effort | Subagent Routing | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **`"balanced"` *(default)*** | Holds baseline model (`0` cache rebuilds); promotes Turn-1 mutating `risk_action` to `Opus` | Modulates `low` / `medium` / `high` per turn (`"Yes, do it"` → `low` at `0` calls) | Active (`Explore`/RO → `Haiku`, unspecified classified) | Zero cache churn, faster easy turns, deeper reasoning on complex turns, and automatic subagent routing |
| **`"subagents-only"`** | Untouched (`0` main classifier calls; inline `#opus` / `#sonnet` / `#haiku` pins still honored) | Untouched | Active | Zero main-thread latency while routing cache-cold subagents automatically |
| **`"aggressive"`** | Turn-1 / post-`/clear` `Haiku` / `Sonnet` / `Opus` with monotonic upward escalation, `100k` total-context ceiling, and thinking-signature safety gate | Matches tier (`low` / `medium` / `high`; raises to `high` when cross-model switch is deferred) | Active | Short, fresh-task workflows where Turn-1 Haiku main-thread routing is desired |

### Runtime Options (`pluginConfigs["router@<marketplace>"].options`)
| Option | Values | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `mode` | `"off"` \| `"shadow"` \| `"live"` | `"live"` | `"off"` is an instant kill switch (`0` classifier calls); `"shadow"` logs decisions silently; `"live"` applies routing |
| `strategy` | `"subagents-only"` \| `"balanced"` \| `"aggressive"` | `"balanced"` | Selects main-thread vs. subagent routing behavior |
| `allowCrossModelThinkingSwitch` | `true` \| `false` | `false` | Gates mid-session cross-model switches once thinking blocks appear (`aggressive` mode) |
| `telemetry` | `"otel"` \| `"jsonl"` \| `"both"` \| `"none"` | `"otel"` | Metadata-only telemetry (`router_<event>` collector records or bounded JSONL); **never logs prompt text** |
| `jsonlPath` | absolute path | plugin data dir | Local JSONL file for `jsonl` / `both`; keeps the latest whole records in one file up to 3.5 MB (Claude Code 2.1.333+) |

### Developer Controls & Context Hygiene
- **Inline pins & overrides:** `#haiku`, `#sonnet`, `#opus`, `/model`, CLI `--model`, and `--resume` always win across every strategy.
- **Active context-hygiene nudges (once per window, reset on `/clear`):**
  - `startup_context_bloat`: Flags Turn-1 context above `100k` tokens (MCP/plugin startup bloat).
  - `context_hygiene_nudge`: Prompts `/handoff` + `/clear` when a session crosses `200k` tokens or `25` turns.
  - `haiku_ceiling_nudge`: Alerts when a Haiku session crosses `100k` tokens or `6` Haiku turns.
- **Zero-Secret MCP Discovery (`SessionStart`):** Discovers configured global and project MCP server names (never reading secrets, `env`, headers, or command args), merges optional plain-English descriptions from `.claude/mcp-directory.json`, injects a compact `# Connected MCP Systems` directory so Claude loads tools lazily via `ToolSearch`, and flags un-deferred global MCP setups.
- **Bundled Skills & Hooks:** `/handoff` (structured task handoff to `.claude/handoff/latest.md`), `/context-audit` (audits MCP, plugin, and `CLAUDE.md` startup overhead), `SessionStart` (`<= 4,000` chars cap), and `PreCompact` state preservation.

---

## Plugin 2: `gateway` (Progressive-Disclosure MCP Gateway)

For teams connecting many MCP servers — or wanting non-technical users to query connected systems without knowing MCP names — `plugins/gateway` sits in front of downstream stdio MCP servers and exposes **4 lean endpoints (`~650` tokens constant)**:

| Endpoint | `readOnlyHint` | Purpose |
| :--- | :---: | :--- |
| `mcp_list_servers` | `true` | Returns a plain-English domain catalog (`"crm": "Customer accounts, renewals, ARR"`) with `0` downstream processes spawned at Turn 1 |
| `mcp_get_schema` | `true` | Lazily connects and searches tools by `query` (inlining full `inputSchema` + recommended endpoint when `<= 3` tools match) or fetches 1 exact `tool` schema |
| `mcp_call_readonly` | `true` | Executes verified read-only downstream tools (`readOnlyHint` / allowlist); **rejects mutating tools** so Enterprise admins can safely auto-allow reads |
| `mcp_call_mutating` | `false` | Executes state-changing/write tools through a separately permission-gated endpoint |

Copy [plugins/gateway/gateway.config.example.json](./plugins/gateway/gateway.config.example.json) to `gateway.config.json` (or configure `configPath` in plugin `userConfig`), or run `node plugins/gateway/src/server.mjs --config ./gateway.config.json` standalone in **Claude Desktop, Cowork, or Cursor**. See [plugins/gateway/README.md](./plugins/gateway/README.md) for setup details.

---

## Plugin 3: `standards` (Company Technology Standards & Scaffolding Enforcer)

Teams often ship documentation for approved frameworks, only to discover users start from a blank prompt and Claude scaffolds an un-deployable stack anyway. `plugins/standards` enforces company deployment contracts automatically — and every organization customizes it strictly by dropping plain JSON + Markdown folders with **zero code edits**:

- **Layered Folder Auto-Discovery (`SessionStart`):** Automatically merges `<pack-id>/pack.json` + `guidelines.md` from built-in starter packs (`web-app`, `api-service`, `data-pipeline`), `~/.claude/standards/packs/`, `packsDir` (`STANDARDS_PACKS_DIR`), and repo-local `.standards/packs/`.
- **Turn-1 Intent Routing (`prompt.submit`):** On greenfield prompts, classifies intent with `Haiku` (`effort: "low"`) and injects `<company_standards>` constraints (approved stacks, choice gate, and `.claude/brief.md` memory scaffold) before Claude writes code.
- **Configurable Enforcement (`tool.call`):** `mode: "enforce"` *(default)* hard-blocks unapproved scaffold commands (`create-vite`, `flask`, `express`, etc.) and config files (`vite.config.*`) with a redirect to approved stacks; `mode: "advise"` injects constraints and logs warnings; `mode: "off"` is an instant kill switch.
- **Bundled Skills & Hooks:** `/init-pack` (interactive pack folder wizard), `/stack-check` (compliance audit + `.claude/brief.md` sync), `SessionStart`, and `PreCompact` state preservation.

See [plugins/standards/README.md](./plugins/standards/README.md) for the 2-minute pack customization guide.

---

## Plugin 4: `guardrails` (Application Safety & Delivery Guardrails — Phases 1–3)

Designed for organizations where **non-developers and developers build internal apps with Claude Code**, `plugins/guardrails` combines all three safety and handoff phases into a single plug-and-play plugin customized strictly through plain JSON + Markdown files in `.guardrails/` or `~/.claude/guardrails/`:

- **Phase 1 — Plain-English Spec-First Plan Gate (`specFirst`):** On greenfield app prompts, asks 3–5 jargon-free discovery questions (`intake-questions.md`), drafts `.claude/plan.md`, and blocks source-file writes/scaffolding until the user confirms (*"looks good"*).
- **Phase 2 — Secret/PII/Auth Shield (`secretShield`) + Automatic Undo Checkpoints (`autoCheckpoint`):** Scans prompts for pasted credentials, hard-blocks hardcoded API keys/tokens, fake hardcoded password checks, direct `.env` writes, `git add .env`, and raw `.csv`/`.xlsx` files in tracked paths — while silently capturing out-of-band git save-points before edits so builders can roll back anytime with `/undo`.
- **Phase 3 — Live Verify & IT Handoff Gate (`verifyAndShip`):** Tracks edited source files, blocks `git push` / `gh pr create` / deploy commands until a build, test, or `/health` check passes, and bundles `/ship` to package a deploy-ready IT handoff summary in `.claude/brief.md`.

See [plugins/guardrails/README.md](./plugins/guardrails/README.md) for customization and per-phase toggles.

---

## Enterprise Config-as-Code & Rollout

Claude Enterprise server-managed group configs **do not merge** at runtime. `infra/managed-settings/` renders complete, self-contained group JSONs (`base.json` + `groups/*.overlay.json`) and validates them with strict CI security rules:
- `cc-plugin-sec-default@builtin` enforced at `prependPlugins[0]` with `allowManagedModsOnly: true`
- `env.ENABLE_TOOL_SEARCH: "auto:5"` enabled org-wide (linter blocks disabling deferred MCP loading)
- `mode` (`off | shadow | live`) and `strategy` (`subagents-only | balanced | aggressive`) validated
- Immutable semver tag pinning (`v0.3.1`) and `autoUpdate: false` enforced on `prod-*` configs
- Zero Fable auto-routing

The three active rollout overlays are **templates, not ready-to-upload settings**. Replace the
`org/model-router` marketplace source in `pilot-shadow`, `pilot-live`, and `prod-rollout`
with your organization-owned GitHub fork or marketplace repository. Keep
`allowManagedModsOnly: true`; uploading these templates unchanged or pointing them at a
personal namespace is not a substitute for an organization-owned marketplace.

Set both pilot groups to the same ref you actually published in that repository, and pin
production to a protected release tag. The public example `pilot-v1` is not a published ref
in this upstream repository. Verify that the refs exist **in your repository**, that the
repositories and ref are accessible to your fleet, and that their catalogs contain the
`router` plugin. For example, for a pilot branch and a production tag:

```bash
git ls-remote --exit-code https://github.com/MY-ORG/model-router.git refs/heads/MY-PILOT-REF
git ls-remote --exit-code https://github.com/MY-ORG/model-router.git refs/tags/MY-PROD-TAG

npm run fleet:check
npm run config:build
npm run config:lint -- --deploy-owner MY-ORG
```

For a pilot tag, verify `refs/tags/MY-PILOT-REF` instead. Ordinary `npm run config:lint`
is an offline check and warns about the checked-in marketplace placeholders. The
pre-upload `--deploy-owner` check fails on placeholders, missing refs, and mismatched
GitHub owners; it does not connect to GitHub or check remote access or organization status.

**Instant Rollback:** Set `"mode": "off"` in `pluginConfigs["router@<marketplace>"].options` and re-render. Active sessions revert to the Admin Baseline immediately while keeping `cc-plugin-sec-default@builtin` and `ENABLE_TOOL_SEARCH` intact.

---

## Local Verification & Testing

```bash
npm run validate    # Strict Claude Code manifest & mod validation (marketplace + all 4 plugins)
npm run test:unit   # Unit tests: router, gateway, standards, guardrails, managed-settings, evals
npm run test:mod    # Claude Code mod integration suites (router + standards + guardrails)
npm run ci          # Full offline CI suite (unit tests, config build/lint, safety eval gates, telemetry audit)
```

---

## Repository Layout

```text
model-router/
├── .claude-plugin/marketplace.json          # Marketplace catalog (4 opt-in plugins)
├── plugins/
│   ├── router/                              # Model & effort router, subagent routing & MCP context hygiene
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
│   ├── gateway/                             # Optional progressive-disclosure MCP gateway plugin
│   │   ├── .claude-plugin/plugin.json       # Manifest + userConfig.configPath
│   │   ├── .mcp.json                        # Registers gateway stdio server
│   │   ├── gateway.config.example.json      # Example downstream MCP server catalog
│   │   ├── src/                             # Zero-dependency progressive-disclosure MCP gateway
│   │   └── tests/                           # End-to-end gateway & read/write boundary tests
│   ├── standards/                           # Optional company technology standards enforcer plugin
│   │   ├── .claude-plugin/plugin.json       # Manifest + userConfig (mode, packsDir, autoMemory, telemetry)
│   │   ├── packs/                           # Plug-and-play starter packs (web-app, api-service, data-pipeline)
│   │   ├── hooks/                           # register.ts, packs.ts, session-start.mjs, pre-compact.mjs
│   │   ├── skills/                          # /init-pack wizard & /stack-check auditor
│   │   └── tests/                           # standards.test.ts + packs.unit.mjs
│   └── guardrails/                          # Optional application safety & delivery guardrails plugin (Phases 1-3)
│       ├── .claude-plugin/plugin.json       # Manifest + userConfig (mode, configDir, per-phase toggles)
│       ├── defaults/                        # Starter config.json, intake-questions.md, auth-and-data.md, secret-rules.json, deploy-contract.json
│       ├── hooks/                           # register.ts, guard.ts, session-start.mjs, checkpoint.mjs, pre-compact.mjs
│       ├── skills/                          # /init-guard wizard, /undo checkpoint rollback, /ship IT handoff
│       └── tests/                           # guardrails.test.ts + guard.unit.mjs
├── infra/managed-settings/                  # Non-merging Enterprise group configs, security linter & fleet check
├── evals/                                   # Safety gate eval suite, classifier accuracy eval, dashboard & replay harness
├── docs/                                    # Architecture reference & engineering notes
└── .github/workflows/ci.yml                 # Automated CI
```

---

## Documentation

- [Changelog](./CHANGELOG.md)
- [Architecture Reference](./docs/architecture.md)
- [Plugin Documentation (`router`)](./plugins/router/README.md)
- [MCP Gateway Documentation (`gateway`)](./plugins/gateway/README.md)
- [Company Standards Documentation (`standards`)](./plugins/standards/README.md)
- [Application Guardrails Documentation (`guardrails`)](./plugins/guardrails/README.md)
- [Security Policy](./SECURITY.md)
- [Contributing Guide](./CONTRIBUTING.md)
