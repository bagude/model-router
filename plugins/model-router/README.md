# model-router Plugin

`model-router` v0.2 is an open-source Claude Code plugin/mod that combines cache-safe `turn.step` effort modulation (`low` / `medium` / `high`), guarded subagent model routing (`Haiku` / `Sonnet` / `Opus`), active context-hygiene nudges, zero-prompt-text telemetry, context hooks (`SessionStart` / `PreCompact`), and a `/handoff` skill.

## Install

On Claude Code `2.1.275+` (mods require `2.1.287+`; remote org-managed mods require `2.1.324+`):

```text
/plugin install model-router --marketplace bagude/model-router
```

Or try locally without installing:

```bash
claude --plugin-dir ./plugins/model-router
```

## Components

| Component | Path | Purpose |
| :--- | :--- | :--- |
| Plugin manifest | `.claude-plugin/plugin.json` | Metadata + `userConfig` declarations (`mode`, `strategy`, `allowCrossModelThinkingSwitch`, `telemetry`, `jsonlPath`). |
| Hook registry | `hooks/hooks.json` | Registers the TypeScript mod (`register.ts`) plus `SessionStart` and `PreCompact` scripts. |
| Model router mod | `hooks/register.ts` | Lifecycle hooks, 0 ms pre-router, context-aware Haiku classifier, cache-safe `effort` modulation, active context-hygiene nudges, and guarded `Agent` subagent routing. |
| SessionStart hook | `hooks/scripts/session-start.mjs` | Injects `.claude/brief.md` (or `BRIEF.md`), `.claude/handoff/latest.md`, and a zero-secret `Connected MCP Systems` discovery directory (optional `.claude/mcp-directory.json`), capped safely at 4,000 characters. |
| PreCompact hook | `hooks/scripts/pre-compact.mjs` | Preserves goal, decisions, modified files & test status, blockers, and active routing rationale across compaction. |
| Handoff skill | `skills/handoff/SKILL.md` | Writes concise task state to `.claude/handoff/latest.md` and prompts `/clear` for a clean next-task boundary. |
| Context Audit skill | `skills/context-audit/SKILL.md` | Audits Turn-1 MCP/plugin/`CLAUDE.md` bloat and proposes `ENABLE_TOOL_SEARCH=auto:5` + `.mcp.json` + `.claude/mcp-directory.json` cleanup. |

## Configuration (`userConfig` / `pluginConfigs`)

| Key | Type | Values / Default | Description |
| :--- | :--- | :--- | :--- |
| `mode` | `string` | `"off"` \| `"shadow"` \| `"live"` *(default: `"live"`)* | `"off"` disables routing and classifier calls; `"shadow"` classifies silently; `"live"` applies routing |
| `strategy` | `string` | `"subagents-only"` \| `"balanced"` \| `"aggressive"` *(default: `"balanced"`)* | `"balanced"` holds main-thread model (zero cache rebuilds), modulates `effort` (`low`/`medium`/`high`), escalates Turn-1 mutating `risk_action` to `Opus`, and routes subagents; `"subagents-only"` routes subagents only (`0` main classifier calls); `"aggressive"` enables Turn-1/post-`/clear` main-thread `Haiku`/`Sonnet`/`Opus` switching |
| `allowCrossModelThinkingSwitch` | `boolean` | `false` *(default)* \| `true` | Permits mid-session upward model switching after thinking blocks appear in history (`aggressive` strategy) |
| `enableLocalPreClassifier` | `boolean` | `false` *(default)* \| `true` | Enables the local pre-classifier: when the whole prompt is one small mechanical action (for example a typo fix, a named rename or an import sort), it is labelled `mechanical` without calling Haiku. Everything else, including any prompt with extra clauses, risk keywords or a large context, still goes to Haiku. It saves little: 1 of 42 prompts in `evals/dataset.jsonl` and 13 of 37 mechanical prompts in `evals/classifier-accuracy-dataset.jsonl` are handled locally (`node evals/eval-local-classifier.mjs`) |
| `telemetry` | `string` | `"otel"` *(default)* \| `"jsonl"` \| `"both"` \| `"none"` | `otel` sends metadata-only `model_router_*` records to the operator's telemetry collector via `$.telemetry.log({ to: "collector", event, attributes })`; `jsonl` appends them to a local file; never logs prompt text |
| `jsonlPath` | `string` | absolute path *(default: `model-router-metrics.jsonl` in the plugin's data folder)* | Where `jsonl` / `both` write. Keeps the latest whole records in one file up to 3.5 MB (Claude Code 2.1.333+). Any old `<path>.1` archive is left untouched; use OTEL for durable collection. Read it with `npm run telemetry:report -- --input <path>` |

Options are read only from `userConfig` / `pluginConfigs`. A mod runs with no Node `process`, so environment variables cannot set them. To try a mode with `--plugin-dir`, pass it in settings:

```bash
claude --plugin-dir ./plugins/model-router \
  --settings '{"pluginConfigs":{"model-router":{"options":{"mode":"shadow","telemetry":"jsonl"}}}}'
```

`turn_complete` reports `modelUsed` as the model the turn ran on (the engine's resolved id when the router left it alone, the routed alias such as `haiku` when live routing rewrote it), never the router's pick, so shadow data shows the real model.

Shadow mode also evaluates Agent launches when telemetry is enabled. The
`subagent_shadow_decision` records report the proposed `candidateModel`, not a
model the worker was assigned or ran on. Agent calls and explicit model pins
stay untouched. Unspecified workers can incur a Haiku classifier call even
in shadow; set telemetry to `none` to skip worker shadow evaluation.

## Inline Developer Controls

- **Inline pins:** Include `#haiku`, `#sonnet`, or `#opus` in a prompt to lock the session to that model with 0 classifier calls.
- **Manual `/model` switch:** Always wins and locks the session until `/clear`.
- **Clean reset:** Run `/handoff` then `/clear` between unrelated tasks.

## Validation & Local Testing

From the repository root:

```bash
claude plugin validate --strict plugins/model-router
npm run test:unit
npm run test:mod
```

Smoke-test the context scripts directly:

```bash
echo '{"cwd":"."}' | node plugins/model-router/hooks/scripts/session-start.mjs
node plugins/model-router/hooks/scripts/pre-compact.mjs
```

## Rollback

Set `"mode": "off"` in `pluginConfigs["model-router@<marketplace>"].options` to stop all routing and classifier calls immediately without uninstalling the plugin or altering `cc-plugin-sec-default@builtin`.
