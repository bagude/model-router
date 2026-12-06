# Changelog

## 0.3.0 (unreleased)

Changes since [v0.2.2](https://github.com/bagude/model-router/tree/v0.2.2). The existing production pin remains unchanged until a release is tagged and approved for rollout.

- Added Golden Path for approved stacks and App Builder Guard for app planning, verification, and handoff ([#8](https://github.com/bagude/model-router/pull/8), [#9](https://github.com/bagude/model-router/pull/9)).
- Improved Windows support, config loading, and per-step context reporting ([#10](https://github.com/bagude/model-router/pull/10)).
- Require a passing verification result before deployment, restore saved worktree and staging separately, and report shadow worker decisions separately from applied routes ([#11](https://github.com/bagude/model-router/pull/11)).
- MCP Hub 0.1.1 isolates downstream disconnects and startup failures without automatically replaying interrupted calls ([#16](https://github.com/bagude/model-router/pull/16)).
- Added a pre-upload check for placeholder Enterprise marketplaces and omitted ref fields ([#14](https://github.com/bagude/model-router/pull/14))
- Aligned the live eval model ID and shared cost estimates ([#18](https://github.com/bagude/model-router/pull/18))
- Kept local JSONL telemetry bounded without competing archive writes ([#19](https://github.com/bagude/model-router/pull/19))
- Lowered the tested minimum Node.js version to 22.18.0 ([#20](https://github.com/bagude/model-router/pull/20))
- Added the opt-in `enableLocalPreClassifier` option: a prompt that is, in full, one small mechanical action (a typo fix, a named rename, an import sort and similar) is labelled `mechanical` locally and skips the Haiku classifier call; every other prompt still goes to Haiku
