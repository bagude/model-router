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
| **Deterministic Pre-Router** | `prompt.submit` handler (`hooks/policy.ts`, 0 ms) | Honors `/model` locks, `--model` flags, `#pins`, short approvals (`"Yes, do it"`), control commands, `--resume`, and the `24k`-token Haiku context ceiling |
| **Hardened Haiku Classifier** | `$.model.complete` (`hooks/rubric.ts`) | Lean ~300-token rubric over truncated, XML-delimited input returning `{ tier, certainty, scope, risk_action }` |
| **Asymmetric Monotonic Policy** | `turn.step`, `turn.complete`, `command.run`, `config.set`, `classic.PostModelSwitch`, `session.start` (`hooks/register.ts`) | Ratchets upward only (`Haiku → Sonnet → Opus`), resets downward only on `/clear` / `/new`, enforces thinking-signature safety gate, tracks Haiku struggle loops |
| **Guarded Subagent Router** | `tool.call` on `Agent` tool (`hooks/policy.ts`) | Preserves explicit agent `model` declarations (`Explore`, pinned Opus reviewers) at 0 ms overhead; exempts read-only workers from `risk_action → Opus` |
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
1. Active `/model`, `--model`, `--resume`, or inline `#pin` wins unconditionally.
2. Any mutating `risk_action !== "none"` escalates to `complex` (Opus). Passive mentions of `"billing"`, `"prod"`, or `"iam"` in unit-test mocks, docs, or read-only lookups stay `"none"`.
3. `mechanical` (Haiku) is accepted **only** when `certainty === "high"`, `scope === "local"`, `lastInputTokens < 24_000`, and the deterministic structural complexity anti-downgrade floor does not trigger.
4. `routine` with `certainty === "low"` or `scope === "cross_service"` promotes to `complex` (Opus).
5. Any timeout, API error, or unparseable JSON fails open to `maxTier(currentTier, 'routine')` (Sonnet).

### 3. Verified Claude Code `2.1.333` Runtime Constraints
Live testing against Claude Code `2.1.333` verified four critical platform behaviors reflected in the implementation:
- **`$` passes only to top-level functions:** The mod static compiler accepts `$` as an argument only to a function declared at the top level of the same file or imported from the module's own files; it refuses `$` bound, captured in a closure, spread or returned. Engine calls are spelled `$.noun.event(...)`.
- **Telemetry is a collector record:** `$.telemetry.log` without `to: "collector"` is read as an Anthropic first-party row, which a third-party plugin cannot send. The event name and attribute keys must be lowercase snake_case (at most 64 chars), at most 32 attributes, and a string over 36 chars or with characters outside `[A-Za-z0-9_-]` is sent as `<REDACTED>`.
- **No append in `$.fs`:** The JSONL sink appends by stat, read and a whole-file write conditioned on the version read (`ifVersion`), and rotates to `<path>.1` before the file nears the 4 MiB `$.fs.read` limit.
- **Zero `node:*` imports in mods:** Hook modules can only import relative files and `"claude-code"`. Session hashing (`state.ts`) and telemetry scrubbing (`telemetry.ts`) are 100% pure JS/TS.
- **`userConfig` declaration mandatory:** Every `pluginConfigs["model-router@..."].options` key (`mode`, `allowCrossModelThinkingSwitch`, `telemetry`) must be declared in `.claude-plugin/plugin.json` under `userConfig`, and unset string options arrive as `""` rather than `undefined`.
- **Adaptive thinking on `claude-haiku-5-5`:** Passing `{ thinking: false }` on `turn.step` is ignored by `claude-haiku-5-5`, which may still emit adaptive thinking blocks. Accordingly, `allowCrossModelThinkingSwitch` defaults to `false`, safely deferring mid-session switches after thinking blocks appear with a `/handoff + /clear` hint rather than risking HTTP `400 Invalid signature in thinking block`.

---

## Enterprise Config-as-Code & Rollout

Claude Enterprise server-managed group configurations **do not merge** at runtime, and multi-group users inherit only their **highest-ranked** group. `infra/managed-settings/` solves this cleanly:
- `base.json` + `groups/*.overlay.json` render into complete, self-contained group JSONs (`npm run config:build`).
- `lint.mjs` (`npm run config:lint`) enforces 6 hard security rules in CI: `cc-plugin-sec-default@builtin` at `prependPlugins[0]`, `allowManagedModsOnly: true`, valid `mode` enum (`off | shadow | live`), immutable semver tags with `autoUpdate: false` on `prod-*` configs, zero Fable auto-routing, and multi-group precedence checks.
- Rollout follows 6 gated stages: **Phase 0** (Spike & Fleet `>= 2.1.324`) → **Phase 1** (Spend Baseline & Scrubbed Eval Suite) → **Phase 2** (Isolated 2-Week Admin Baseline Soak) → **Phase 3** (Shadow Mode) → **Phase 4** (Live Pilot vs. Control) → **Phase 5** (Phased Org Rollout).
