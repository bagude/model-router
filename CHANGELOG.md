# Changelog

## Unreleased

## 0.3.1 (2026-12-07)

Changes since [v0.3.0](https://github.com/bagude/model-router/tree/v0.3.0).

- Renamed all four marketplace plugins to plain-English single-word IDs for clarity:
  - `model-router` → `router` (v0.3.1; UI prefix `[router]`, collector events `router_*`, default JSONL `router-metrics.jsonl`)
  - `mcp-hub` → `gateway` (v0.2.0; config `gateway.config.json` / `GATEWAY_CONFIG`, keeps `mcp-hub.config.json` / `MCP_HUB_CONFIG` fallback)
  - `golden-path` → `standards` (v0.2.0; pack folders `.standards/packs/` and `~/.claude/standards/packs/`, `STANDARDS_PACKS_DIR` with `GOLDEN_PATH_PACKS_DIR` fallback, collector events `standards_*`)
  - `app-builder-guard` → `guardrails` (v0.2.0; config folders `.guardrails/` and `~/.claude/guardrails/`, `GUARDRAILS_CONFIG_DIR` with `APP_BUILDER_GUARD_DIR` fallback, checkpoints under `refs/guardrails/checkpoints`, collector events `guardrails_*`)
- Updated Enterprise managed-settings templates (`infra/managed-settings/groups/*.overlay.json`) to reference `router@*` and pin `prod-rollout` to `v0.3.1`; `lint.mjs` validates both `router@*` and legacy `model-router@*` entries. (Template change in the repository only; an organization still has to render and upload it for a rollout to take effect.)
- The telemetry dashboard reads real plugin logs: it counts turns by the model that ran (with a bar for models outside the three tiers), shows what the classifier proposed separately, counts effort once per turn, and no longer prints `NaN` on an empty section ([#32](https://github.com/bagude/model-router/pull/32)). Regenerated `demo-dashboard.html` to match.
- The classifier accuracy eval can run through the Claude Code CLI (`--via-cli`, no API key), reports invalid answers instead of scoring the fallback tier, and shows the tier after the router policy is applied ([#31](https://github.com/bagude/model-router/pull/31)). First recorded run: 84.0% routed agreement with the labels on 188 prompts, 1 under-routed row, no complex row under-routed. The recorded answers are committed, so the eval scores offline for free and gates policy changes in CI.

## 0.3.0 (2026-12-06)

Changes since [v0.2.2](https://github.com/bagude/model-router/tree/v0.2.2). Tagged as [v0.3.0](https://github.com/bagude/model-router/tree/v0.3.0). The production rollout template stays pinned to v0.2.2 until this release is approved for rollout.

- Added Golden Path for approved stacks and App Builder Guard for app planning, verification, and handoff ([#8](https://github.com/bagude/model-router/pull/8), [#9](https://github.com/bagude/model-router/pull/9)).
- Improved Windows support, config loading, and per-step context reporting ([#10](https://github.com/bagude/model-router/pull/10)).
- Require a passing verification result before deployment, restore saved worktree and staging separately, and report shadow worker decisions separately from applied routes ([#11](https://github.com/bagude/model-router/pull/11)).
- MCP Hub 0.1.1 isolates downstream disconnects and startup failures without automatically replaying interrupted calls ([#16](https://github.com/bagude/model-router/pull/16)).
- Added a pre-upload check for placeholder Enterprise marketplaces and omitted ref fields ([#14](https://github.com/bagude/model-router/pull/14))
- Aligned the live eval model ID and shared cost estimates ([#18](https://github.com/bagude/model-router/pull/18))
- Kept local JSONL telemetry bounded without competing archive writes ([#19](https://github.com/bagude/model-router/pull/19))
- Lowered the tested minimum Node.js version to 22.18.0 ([#20](https://github.com/bagude/model-router/pull/20))
- Added a classifier accuracy evaluation with a 188-row labelled dataset; no live run has been made yet ([#22](https://github.com/bagude/model-router/pull/22))
- Added a local telemetry dashboard, `npm run dashboard`, that renders the router's JSONL log as one self-contained HTML report ([#23](https://github.com/bagude/model-router/pull/23))
- Added a session replay harness, `npm run replay`, that compares strategy costs on saved transcripts ([#27](https://github.com/bagude/model-router/pull/27))
- CI now runs the Claude Code plugin checks (`validate`, `test:mod`) on Linux and Windows with a pinned CLI, runs the offline checks on Windows, and fails when a test file is not listed in the test scripts ([#28](https://github.com/bagude/model-router/issues/28))
