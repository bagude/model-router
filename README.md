# Claude Code Model Router (`model-router`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 26](https://img.shields.io/badge/Node.js-%3E%3D26-339933.svg)](https://nodejs.org/)
[![Claude Code >= 2.1.324](https://img.shields.io/badge/Claude%20Code-%3E%3D2.1.324-C85A32.svg)](https://code.claude.com/)

**Zero-infrastructure, policy-driven model tier routing, context hygiene, and Enterprise config-as-code governance for Claude Code.**

`model-router` is an open-source Claude Code plugin/mod that routes each coding task to the cheapest capable Claude model (`Haiku`, `Sonnet`, or `Opus`)—escalating upward safely when complexity increases, preserving prompt caches and explicit `/model` overrides, keeping **zero prompt text outside your Anthropic contract**, and shipping with an instant `mode: "off"` kill switch.

![Architecture Overview](./docs/assets/architecture.png)

---

## Why This Exists

- **Manual `/model` switching doesn't scale:** Routine renames and lookups end up burning Opus/Fable tokens on top of Enterprise seats.
- **Naive per-message routers break real coding sessions:** Freezing after Turn 1 traps warm-up lookup sessions on Haiku; downgrading mid-session breaks prompt caches, misreads `"Yes, do it"`, and risks HTTP `400 Invalid signature in thinking block` errors.
- **LLM gateways add proxy ops & break seat billing:** Running an in-process Claude Code mod requires zero new servers and preserves Enterprise authentication and seat billing.

### Key Capabilities
- **0 ms Deterministic Pre-Router:** Honors `/model` switches, CLI `--model` flags, `--resume` histories, `#haiku` / `#sonnet` / `#opus` inline pins, short approvals (`"Yes, do it"`), and a `24,000`-token Haiku context ceiling before calling any classifier.
- **Hardened Haiku Rubric Judge:** Lean ~300-token structured JSON rubric (`tier`, `certainty`, `scope`, `risk_action`) with log-stripping, XML delimiters, prompt-injection anti-downgrade floor, and scoped high-blast-radius risk detection (a unit-test typo mentioning `"billing"` stays on Haiku; a prod IAM policy mutation escalates to Opus).
- **Asymmetric Monotonic Escalation:** Ratchets upward only (`Haiku → Sonnet → Opus`), resets downward strictly on `/clear` or a new session, and guards against cross-model thinking-signature collisions.
- **Guarded Subagent Routing:** Preserves explicit agent models (`Explore`, pinned Opus reviewers) at 0 ms overhead and exempts read-only workers from mutating risk escalation.
- **Zero-Prompt-Text Telemetry:** Emits strictly non-PII metadata (`model_router_<event_type>` collector records via `$.telemetry.log({ to: "collector", event, attributes })`) with recursive key scrubbing.
- **Context Hygiene Bundled:** `SessionStart` brief/handoff injection (`<= 4,000` chars), `PreCompact` preservation rules, and a `/handoff` skill.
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
```

### Runtime Modes (`pluginConfigs` / `userConfig`)

Configure under `pluginConfigs["model-router@<marketplace>"].options`:

| Option | Values | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `mode` | `"off"` \| `"shadow"` \| `"live"` | `"live"` | `"off"` is an instant kill switch (`0` classifier calls); `"shadow"` classifies & logs silently without changing models; `"live"` routes requests |
| `allowCrossModelThinkingSwitch` | `true` \| `false` | `false` | Gates mid-session model switches once thinking blocks appear in history |
| `telemetry` | `"otel"` \| `"jsonl"` \| `"both"` \| `"none"` | `"otel"` | Metadata-only telemetry transport (never logs prompt text) |
| `jsonlPath` | absolute path | plugin data folder | JSONL file for `jsonl` / `both`; rotated to `<path>.1` at about 3.5 MB |

---

## Verified Results (Claude Code `2.1.333`, Live API + Offline CI)

| Suite | Command | Verified Result |
| :--- | :--- | :--- |
| **Strict Manifest & Mod Validation** | `npm run validate` | **PASS** (`0` errors, `0` strict warnings on marketplace & plugin) |
| **Claude Code Mod Integration Tests** | `npm run test:mod` | **15 / 15 PASS** (live `claude plugin test` harness, Claude Code `2.1.325` and `2.1.334`) |
| **Unit Tests (Policy + Enterprise Ops)** | `npm run test:unit` | **33 / 33 PASS** (`Node v26.3.0`, zero dependencies) |
| **Offline Benchmark & CI Safety Gates** | `npm run eval` | **42 / 42 (100%) PASS** · `0.00%` complex→Haiku · `0.00%` complex→Sonnet · `4/4` prompt-injection tests blocked |
| **Config-as-Code Security Lint** | `npm run config:build && npm run config:lint` | **PASS** (`4` non-merging group JSONs, `0` security violations) |
| **Live Headless Phase 0 Spike** | `npm run spike:live` | **PASS** (`Haiku $0.0003`, `Sonnet $0.0083`, `Opus $0.0181`, live `Haiku → Opus → "Yes, do it"` w/ `4,774` cache-read tokens, live `off/shadow/live` kill switch) |

See **[docs/phase0-live-spike.md](./docs/phase0-live-spike.md)** for the full empirical breakdown and FinOps caveats (including the **Sonnet Baseline Paradox** and **Startup MCP/Plugin Context Bloat**).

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
│   └── tests/                               # router.test.ts (claude plugin test) + policy.unit.mjs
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
- [Phase 0 Live Spike Report & FinOps Caveats](./docs/phase0-live-spike.md)
- [Plugin Documentation](./plugins/model-router/README.md)
- [Security Policy](./SECURITY.md)
- [Contributing Guide](./CONTRIBUTING.md)
