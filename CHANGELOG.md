# Changelog

## Unreleased

- The production rollout template (`infra/managed-settings/groups/prod-rollout.overlay.json`) now pins `v0.3.0` (was `v0.2.2`), approved 2026-12-06. This changes the template in the repository; an organization still has to render and upload it for the rollout to take effect.
- The telemetry dashboard reads real plugin logs: it counts turns by the model that ran (with a bar for models outside the three tiers), shows what the classifier proposed separately, counts effort once per turn, and no longer prints `NaN` on an empty section.
- The classifier accuracy eval can run through the Claude Code CLI (`--via-cli`, no API key), reports invalid answers instead of scoring the fallback tier, and shows the tier after the router policy is applied. First recorded run: 84.0% routed agreement with the labels on 188 prompts, 1 under-routed row, no complex row under-routed. The recorded answers are committed, so the eval scores offline for free and gates policy changes in CI.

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
