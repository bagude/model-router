# Claude Code Model Router (`model-router`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 26](https://img.shields.io/badge/Node.js-%3E%3D26-339933.svg)](https://nodejs.org/)
[![Claude Code >= 2.1.324](https://img.shields.io/badge/Claude%20Code-%3E%3D2.1.324-C85A32.svg)](https://code.claude.com/)

**Zero-infrastructure, cache-safe effort modulation, subagent model routing, active context hygiene, and Enterprise config-as-code governance for Claude Code.**

`model-router` v0.2 is an open-source Claude Code plugin/mod informed by **1,686 real developer turns + 194 subagent runs** ([Dev 1 benchmark](./docs/benchmark-2026-12.md), [Dev 2 benchmark](./docs/benchmark-2026-12-dev2.md)). Instead of burning prompt caches on mid-session model switches, v0.2 defaults to **`strategy: "balanced"`**: holding the main thread on your baseline model while modulating live-verified **`turn.step` `effort` (`low` / `medium` / `high`)** with **100% prompt-cache preservation**, routing cache-cold **subagents** to the cheapest capable tier (`Haiku` / `Sonnet` / `Opus`), and firing active **context-hygiene nudges** before runaway sessions blow past 200k–1M tokens—with zero prompt text outside your Anthropic contract and an instant `mode: "off"` kill switch.

![Architecture Overview](./docs/assets/architecture.png)

---

## Why This Exists

- **Manual `/model` switching doesn't scale:** Routine tasks and subagents end up inheriting Opus/Fable tokens on top of Enterprise seats.
- **Naive mid-session model switching destroys prompt caches:** Across two independent real-session benchmarks (`1,686` turns), mid-session model downgrades burned `$76–$84` in cache rebuilds and cost `+24%` to `+92%` *more* than always-Sonnet, while `routine + low certainty → Opus` lock-in cost `+21%` to `+37%` more than always-Sonnet.
- **Cache-safe levers actually save money:** Live testing on Claude Code `2.1.333` confirmed that patching `effort` (`low` / `medium` / `high`) on `turn.step` suppresses thinking tokens on `low` with **100% prompt-cache hit** across switches, while cache-cold subagents (`34%` of real spend in Dev 2) save **`-60%+`** with zero cache-rebuild penalty.
- **LLM gateways add proxy ops & break seat billing:** Running an in-process Claude Code mod requires zero new servers and preserves Enterprise authentication and seat billing.

### Key Capabilities (v0.2)
- **Three Explicit Routing Strategies (`strategy`):**
  - `"balanced"` *(default)*: Holds main-thread model (zero cache rebuilds), modulates per-step `effort` (`low` / `medium` / `high`), escalates Turn-1 mutating `risk_action` to `Opus` at zero cache cost, and routes cache-cold subagents.
  - `"subagents-only"`: Zero main-thread classifier calls; routes subagents (`Explore`/read-only → `Haiku`, unspecified classified via Haiku) and still honors inline `#haiku` / `#sonnet` / `#opus` pins.
  - `"aggressive"`: Full Turn-1 / post-`/clear` `Haiku` / `Sonnet` / `Opus` main-thread routing with monotonic upward escalation, real `totalContextTokens < 100k` Haiku ceiling, and thinking-signature safety gate.
- **0 ms Deterministic Pre-Router:** Honors `/model` switches, CLI `--model` flags, `--resume` histories, `#haiku` / `#sonnet` / `#opus` inline pins, and short approvals (`"Yes, do it"` → `effort: "low"` at `0` classifier calls).
- **Context-Aware Hardened Haiku Classifier:** Lean structured JSON rubric (`tier`, `certainty`, `scope`, `risk_action`) with sanitized `<previous_assistant_reply>` context (last 1,000 chars), log-stripping, XML delimiters, prompt-injection anti-downgrade floor, and no `routine + low → Opus` inflation.
- **Guarded Subagent Routing (Primary Automatic Savings Engine):** Preserves explicit agent models (`opus` reviewers) at 0 ms overhead, routes `Explore` / read-only workers to `Haiku` at 0 classifier calls, and classifies unspecified coding/bash workers (with `description + prompt` context and `allowMediumHaiku: true` since subagents start cache-cold).
- **Active Context-Hygiene Nudges, Deferred MCP Discovery & `/context-audit`:** Tracks real `totalContextTokens = input + cacheRead + cacheWrite`, enforces `ENABLE_TOOL_SEARCH: "auto:5"` in the Enterprise managed baseline (measured live cutting Turn-1 context from `301k → 48k`, `-84.1%`), injects a zero-secret `Connected MCP Systems` capability directory via `SessionStart` (with optional `.claude/mcp-directory.json` domain descriptions so non-technical users don't need to know MCP names), and bundles `/context-audit` + `/handoff`.
- **Zero-Prompt-Text Telemetry:** Emits strictly non-PII metadata (`model_router_<event_type>` collector records via `$.telemetry.log({ to: "collector", event, attributes })` or local rotating JSONL) with recursive key scrubbing.
- **Enterprise Config-as-Code:** Non-merging group config generator, 6-rule CI security linter (`cc-plugin-sec-default@builtin` enforced at `prependPlugins[0]`), and Phase 0 fleet version floor checker (`>= 2.1.324`).

---

## Quick Start (Try Locally in 60 Seconds)

### Option 1: Load Directly with `--plugin-dir` (Zero Install)

```bash
git clone https://github.com/bagude/model-router.git
cd model-router

# Try live in a single Claude Code session
claude --plugin-dir ./plugins/model-router
```

### Option 2: Install via Marketplace (Claude Code `>= 2.1.275`)

```text
/plugin install model-router --marketplace bagude/model-router

# Optional sibling plugin: progressive-disclosure Meta-MCP gateway (~650 tokens constant)
/plugin install mcp-hub --marketplace bagude/model-router
```

### Runtime Modes (`pluginConfigs` / `userConfig`)

Configure under `pluginConfigs["model-router@<marketplace>"].options`:

| Option | Values | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `mode` | `"off"` \| `"shadow"` \| `"live"` | `"live"` | `"off"` is an instant kill switch (`0` classifier calls); `"shadow"` classifies & logs silently without changing models/effort; `"live"` applies routing |
| `strategy` | `"subagents-only"` \| `"balanced"` \| `"aggressive"` | `"balanced"` | `"balanced"` modulates cache-safe main-thread `effort` + routes subagents; `"subagents-only"` routes subagents only (`0` main classifier calls); `"aggressive"` adds Turn-1/post-`/clear` main-thread `Haiku`/`Sonnet`/`Opus` switching |
| `allowCrossModelThinkingSwitch` | `true` \| `false` | `false` | Gates mid-session model switches once thinking blocks appear in history (`aggressive` strategy) |
| `telemetry` | `"otel"` \| `"jsonl"` \| `"both"` \| `"none"` | `"otel"` | Metadata-only telemetry transport (never logs prompt text) |
| `jsonlPath` | absolute path | plugin data folder | JSONL file for `jsonl` / `both`; rotated to `<path>.1` at about 3.5 MB |

---

## Verified Results (Claude Code `2.1.333`, Live API + Offline CI)

| Suite | Command | Verified Result |
| :--- | :--- | :--- |
| **Strict Manifest & Mod Validation** | `npm run validate` | **PASS** (`0` errors, `0` strict warnings on marketplace & plugin) |
| **Claude Code Mod Integration Tests** | `npm run test:mod` | **22 / 22 PASS** (live `claude plugin test` harness, including `balanced`, `subagents-only`, `aggressive`, `totalContextTokens`, and hygiene nudges) |
| **Unit Tests (Policy + Enterprise Ops)** | `npm run test:unit` | **35 / 35 PASS** (`Node v26.3.0`, zero dependencies) |
| **Offline Benchmark & CI Safety Gates** | `npm run eval` | **42 / 42 (100%) PASS** · `0.00%` complex→Haiku · `0.00%` complex→Sonnet · `4/4` prompt-injection tests blocked |
| **Config-as-Code Security Lint** | `npm run config:build && npm run config:lint` | **PASS** (`4` non-merging group JSONs, `0` security violations) |
| **Live Headless Phase 0 + Effort Spike** | `npm run spike:live` | **PASS** (`turn.step` `effort: "low"` yielded `thinkingTok=0` and switched cleanly to `effort: "high"` with **100% prompt-cache hit**) |

See **[docs/phase0-live-spike.md](./docs/phase0-live-spike.md)**, **[docs/benchmark-2026-12.md](./docs/benchmark-2026-12.md)** (Dev 1, 958 turns), and **[docs/benchmark-2026-12-dev2.md](./docs/benchmark-2026-12-dev2.md)** (Dev 2, 728 turns + 194 subagents) for the empirical data behind v0.2.

---

## Repository Layout

```text
model-router/
├── .claude-plugin/marketplace.json          # Marketplace catalog ("model-router")
├── plugins/model-router/
│   ├── .claude-plugin/plugin.json           # Plugin manifest + userConfig schema
│   ├── hooks/
│   │   ├── hooks.json                       # Mod entry + SessionStart & PreCompact hooks
│   │   ├── register.ts                      # Mod lifecycle & routing hooks (zero node:* imports)
│   │   ├── policy.ts                        # Pre-router, sanitizer, JSON parser, rubric & subagent policy
│   │   ├── rubric.ts                        # Hardened ~300-token Haiku rubric & types
│   │   ├── state.ts                         # Monotonic RouteState & pure-JS FNV-1a session hashing
│   │   ├── telemetry.ts                     # Recursive zero-prompt-text metadata scrubber
│   │   └── scripts/                         # session-start.mjs & pre-compact.mjs
│   ├── skills/handoff/SKILL.md              # /handoff skill for clean task resets
│   ├── skills/context-audit/SKILL.md        # /context-audit skill for MCP/startup bloat
│   └── tests/                               # router.test.ts + policy.unit.mjs + session-start.unit.mjs
├── plugins/mcp-hub/                         # Optional sibling Meta-MCP plugin ("One MCP to Rule Them All")
│   ├── .claude-plugin/plugin.json           # Plugin manifest + userConfig.configPath
│   ├── .mcp.json                            # Registers mcp-hub stdio server
│   ├── src/                                 # Zero-dependency progressive-disclosure MCP gateway
│   └── tests/                               # End-to-end 150-tool bloat vs 4-tool hub test suite
├── infra/managed-settings/                  # Enterprise non-merging group configs, linter & fleet check
├── evals/                                   # 42-case scrubbed benchmark, live spike & telemetry reporter
├── docs/
│   ├── architecture.md                      # Hardened reference architecture
│   ├── phase0-live-spike.md                 # Empirical live Claude Code 2.1.333 spike results
│   └── assets/architecture.png              # System architecture diagram
├── .github/workflows/ci.yml                 # Automated CI (unit tests, config lint, eval gates)
├── CONTRIBUTING.md
├── SECURITY.md
└── LICENSE
```

---

## Enterprise Rollout & Instant Rollback

For organization-wide deployment via Claude Enterprise server-managed settings:

1. **Audit fleet version floor (`>= 2.1.324`):** `npm run fleet:check`
2. **Pull Phase 1 Admin Analytics spend by model** before rolling out routing (verify meaningful Opus/Fable spend to optimize).
3. **Soak Phase 2 Admin Baseline (`everyone-else.json`)** for 2 weeks (Sonnet default, effort caps, Fable gated) to capture free baseline savings independently.
4. **Shadow Mode (`pilot-shadow.json`) → Live Pilot (`pilot-live.json`) → Tagged Prod Rollout (`prod-rollout.json`)**:
   ```bash
   npm run config:build
   npm run config:lint
   ```
5. **Instant Rollback:** Set `"mode": "off"` in `pluginConfigs["model-router@<marketplace>"].options` and re-render (`npm run config:build && npm run config:lint`). Active sessions revert to the Admin Baseline immediately while keeping `cc-plugin-sec-default@builtin` intact.

---

## Documentation

- [Architecture Reference](./docs/architecture.md)
- [Real-Session Benchmark — Developer 1 (958 Turns)](./docs/benchmark-2026-12.md)
- [Real-Session Benchmark — Developer 2 (728 Turns + 194 Subagents)](./docs/benchmark-2026-12-dev2.md)
- [Phase 0 Live Spike Report & FinOps Caveats](./docs/phase0-live-spike.md)
- [Plugin Documentation (`model-router`)](./plugins/model-router/README.md)
- [Meta-MCP Gateway Documentation (`mcp-hub`)](./plugins/mcp-hub/README.md)
- [Security Policy](./SECURITY.md)
- [Contributing Guide](./CONTRIBUTING.md)
