# Architecture Reference: Model Routing for Claude Code

This document describes the hardened reference architecture implemented in this repository for automatic, policy-driven Claude model routing inside Claude Code (`>= 2.1.324`, tested live on `2.1.333`), paired with an Enterprise Admin Baseline for surfaces where mods do not execute.

---

## Design Goals

1. **Cheapest capable model without retry loops:** Route routine and mechanical work away from Opus/Fable automatically—without degrading coding quality or triggering multi-step Haiku retry loops.
2. **Hard tasks & user intent protected:** Every tie breaks upward; explicit `/model` switches, CLI `--model` flags, `--resume` sessions, and inline `#haiku` / `#sonnet` / `#opus` pins always win.
3. **Zero proxy infrastructure:** Run as a managed in-process Claude Code mod that preserves Enterprise login and seat billing—no gateway servers to host, secure, or scale.
4. **Zero prompt egress outside Anthropic:** Classification uses `$.model.complete({ model: 'haiku', ... })` on the existing Anthropic plan/contract, and telemetry emits strictly metadata (zero prompt text, file paths, or code).

**Explicitly out of scope:** Routing to non-Claude models, per-message routing in claude.ai Chat/Projects, third-party external classifiers (e.g., hosted Jev), and auto-routing to **Fable** (which remains manual and entitlement-gated).

---

## System Architecture

![Architecture diagram: built-in security guard first, 0 ms deterministic pre-router, hardened Haiku classifier, asymmetric monotonic policy, guarded subagents, and zero-prompt-text telemetry](./assets/architecture.png)

| Component | Mechanism | Responsibility |
| :--- | :--- | :--- |
| **Admin Baseline** | Enterprise org/role settings (`infra/managed-settings/`) | Sonnet default, per-role effort caps, Fable entitlement gating on Chat, Projects, Cowork, and Claude Code |
| **Built-In Security Guard** | `prependPlugins[0]` (`cc-plugin-sec-default@builtin`) | Enforces enterprise policy boundaries and `allowManagedModsOnly: true` strictly ahead of `model-router` |
| **Deterministic Pre-Router** | `prompt.submit` handler (`hooks/policy.ts`, 0 ms) | Honors `/model` locks, `--model` flags, `#pins`, short approvals (`"Yes, do it"` → `effort: "low"`), control commands, `--resume`, and the real `100k`-token Haiku total-context ceiling |
| **Context-Aware Haiku Classifier** | `$.model.complete` (`hooks/rubric.ts`) | Structured JSON rubric over truncated, XML-delimited input plus sanitized `<previous_assistant_reply>` (last 1,000 chars) returning `{ tier, certainty, scope, risk_action }` |
| **Strategy Engine (`balanced` / `subagents-only` / `aggressive`)** | `turn.step`, `turn.complete`, `command.run`, `config.set`, `classic.PostModelSwitch`, `session.start` (`hooks/register.ts`) | Default `balanced` holds baseline model (zero cache rebuilds), modulates live-verified `turn.step` `effort` (`low`/`medium`/`high`), promotes Turn-1 mutating `risk_action` to Opus, and emits active context-hygiene nudges; `aggressive` adds Turn-1/post-`/clear` main-thread `Haiku`/`Sonnet`/`Opus` monotonic escalation |
| **Guarded Subagent Router** | `tool.call` on `Agent` tool (`hooks/policy.ts`) | Preserves explicit agent `model` declarations at 0 ms overhead, routes `Explore` / read-only workers to `Haiku`, and classifies unspecified workers (`description + prompt`, cache-cold `allowMediumHaiku: true`) |
| **Context Hygiene & `/handoff`** | `SessionStart` & `PreCompact` scripts + `skills/handoff/SKILL.md` | Loads project brief + latest handoff file (capped `<= 4,000` chars), guides compaction, and makes clean `/handoff` + `/clear` habitual |
| **Zero-Prompt Telemetry** | `$.telemetry.log({ to: "collector", event, attributes })` (`hooks/telemetry.ts`) | Recursively strips all forbidden prompt-text keys; emits `model_router_<event_type>` collector records with snake_case metadata attributes only |

---

## Policy & Safety Invariants

### 1. Asymmetric Monotonic Escalation (Eliminates Both Classic Router Failure Modes)
- **Warm-up lookup trap solved:** Developers often start sessions with a quick lookup (`"Find every caller of acquireLock"`) before introducing the real architecture task. Because the router re-evaluates *substantive* follow-ups while below `complex`, a session started on Haiku escalates cleanly to Sonnet or Opus when real complexity arrives.
- **Short approval trap solved:** A 0 ms deterministic pre-router skips short approvals (`"Yes, do it"`, `"lgtm"`, `"run tests"`) and the state machine **never downgrades** within an un-cleared conversation (`maxTier(current, candidate)`).
- **Clean resets only:** Tier resets happen strictly on `/clear`, `/new`, or a fresh session—never on mid-task compaction or idle gaps.

### 2. Rubric-Based Gating (Replaces Uncalibrated LLM Floats)
Instead of borrowing external probability thresholds (`0.85 / 0.60 / 0.30`) for self-reported LLM floats, Haiku returns four discrete, auditable fields:

```json
{
  "tier": "mechanical" | "routine" | "complex",
  "certainty": "high" | "medium" | "low",
  "scope": "local" | "multi_file" | "cross_service",
  "risk_action": "none" | "prod_mutation" | "iam_auth_change" | "secrets_crypto" | "billing_money_path"
}
```

Deterministic code enforces:
1. Active `/model`, `--model`, `--resume`, or inline `#pin` wins unconditionally across every strategy.
2. Any mutating `risk_action !== "none"` escalates to `complex` (`Opus`, `effort: "high"` on Turn 1 / fresh session; `effort: "high"` without cache rebuild mid-session in `balanced` mode). Passive mentions of `"billing"`, `"prod"`, or `"iam"` in unit-test mocks, docs, or read-only lookups stay `"none"`.
3. `mechanical` (Haiku) is accepted **only** when `scope === "local"`, `certainty === "high"` (or `"medium"` when `allowMediumHaiku` is enabled on cache-cold subagents / Turn 1), `totalContextTokens < 100_000` (computed from `input + cacheRead + cacheWrite`, aligned to Haiku 5.5's 100k 5× pricing cliff), and the deterministic structural complexity anti-downgrade floor does not trigger.
4. `routine` with `certainty === "low"` **stays `routine` (`Sonnet` / `effort: "medium"`)**—v0.2 removed v0.1's `routine + low → Opus` inflation after both real-session benchmarks showed ~80% low certainty on conversational prompts caused `+21%` to `+37%` spend inflation. Only `scope === "cross_service"` promotes routine to `complex`.
5. Any timeout, API error, or unparseable JSON fails open to `routine` (`Sonnet` / `effort: "medium"`).

### 3. Verified Claude Code `2.1.333` Runtime Constraints
Live testing against Claude Code `2.1.333` verified critical platform behaviors reflected in v0.2:
- **`$` passes only to top-level functions:** The mod static compiler accepts `$` as an argument only to a function declared at the top level of the same file or imported from the module's own files; it refuses `$` bound, captured in a closure, spread or returned. Engine calls are spelled `$.noun.event(...)`.
- **Telemetry is a collector record:** `$.telemetry.log` without `to: "collector"` is read as an Anthropic first-party row, which a third-party plugin cannot send. The event name and attribute keys must be lowercase snake_case (at most 64 chars), at most 32 attributes, and a string over 36 chars or with characters outside `[A-Za-z0-9_-]` is sent as `<REDACTED>`.
- **No append in `$.fs`:** The JSONL sink appends by stat, read and a whole-file write conditioned on the version read (`ifVersion`), using the compare-and-set API in Claude Code 2.1.333 or later. Append and retention are one write: at 3.5 MB it drops the oldest whole records to make roughly 0.5 MB of room, below the 4 MiB read limit. It does not create or update archives; previous `<path>.1` files remain untouched. Local telemetry is best-effort if a path is unavailable or retries are exhausted; use OTEL for durable collection.
- **Zero `node:*` imports in mods:** Hook modules can only import relative files and `"claude-code"`. Session hashing (`state.ts`) and telemetry scrubbing (`telemetry.ts`) are 100% pure JS/TS.
- **`userConfig` declaration mandatory:** Every `pluginConfigs["model-router@..."].options` key (`mode`, `strategy`, `allowCrossModelThinkingSwitch`, `telemetry`, `jsonlPath`) must be declared in `.claude-plugin/plugin.json` under `userConfig`, and unset string options arrive as `""` rather than `undefined`.
- **Live-verified `turn.step` `effort` patching (replacing dead `thinking: false`):** Live probing on Claude Code `2.1.333` confirmed `turn.step` exposes `{ turnId, index, model, effort, messageCount }`. While `{ thinking: false }` is ignored on `claude-haiku-5-5`, patching `effort: "low"` suppresses thinking tokens (`thinkingTok=0`) and switching `effort: "low"` ↔ `"high"` preserves **100% of the prompt cache** across turns. Meanwhile, `allowCrossModelThinkingSwitch` remains `false` by default in `aggressive` mode to defer cross-model switches once thinking blocks appear (raising `effort` to `"high"` instead).

---

## Enterprise Config-as-Code & Rollout

Claude Enterprise server-managed group configurations **do not merge** at runtime, and multi-group users inherit only their **highest-ranked** group. `infra/managed-settings/` solves this cleanly:
- `base.json` + `groups/*.overlay.json` render into complete, self-contained group JSONs (`npm run config:build`).
- `lint.mjs` (`npm run config:lint`) enforces 6 hard security rules in CI: `cc-plugin-sec-default@builtin` at `prependPlugins[0]`, `allowManagedModsOnly: true`, valid `mode` enum (`off | shadow | live`), immutable semver tags with `autoUpdate: false` on `prod-*` configs, zero Fable auto-routing, and multi-group precedence checks.
- Rollout follows 6 gated stages: **Phase 0** (Spike & Fleet `>= 2.1.324`) → **Phase 1** (Spend Baseline & Scrubbed Eval Suite) → **Phase 2** (Isolated 2-Week Admin Baseline Soak) → **Phase 3** (Shadow Mode) → **Phase 4** (Live Pilot vs. Control) → **Phase 5** (Phased Org Rollout).
