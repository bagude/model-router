# Session Replay Harness

The session replay harness ingests real Claude Code session transcripts and replays them through model-router's policy/state code to compare costs across different routing strategies.

## Overview

This harness was built to answer: **"Does v0.2 `balanced` save money vs always-Sonnet and vs v0.1 on real multi-turn sessions?"**

It addresses a gap in the existing evaluation suite:
- The offline eval in `evals/dataset.jsonl` uses 42 single-prompt scenarios
- The real-session benchmarks in `docs/benchmark-2026-12*.md` were produced by external scripts not in this repo
- Real transcripts contain private data and cannot be committed

The replay harness bridges this by:
1. **Accepting real transcripts** from `~/.claude/projects/` (kept private)
2. **Replaying deterministically** with cached classifier responses (or `--live`)
3. **Modeling costs accurately** including prompt-cache reads/writes and cache invalidation on model switches
4. **Comparing strategies** head-to-head on the same sessions

## Features

- ✅ **Deterministic replays**: Mock/cache classifier responses for reproducibility
- ✅ **Live mode**: Optional `--live` flag for real Haiku classifier calls
- ✅ **Accurate cost modeling**: Includes prompt-cache reads/writes and cache rebuild costs on model switches
- ✅ **Multi-strategy comparison**: balanced, aggressive, subagents-only, v0.1, always-Sonnet, always-Opus
- ✅ **Per-session and aggregate reports**: JSON and Markdown output formats
- ✅ **CI-ready**: Synthetic fixtures in `evals/fixtures/sessions/` with pre-computed classifier cache

## Usage

### Basic Usage

```bash
# Replay with cached classifier responses (fast, deterministic)
node evals/session-replay.mjs --input ~/.claude/projects/my-project/session.jsonl \
  --cache evals/fixtures/classifier-cache.json \
  --markdown

# Replay with live classifier (requires ANTHROPIC_API_KEY)
node evals/session-replay.mjs --input sessions/ --live --markdown

# Compare specific strategies
node evals/session-replay.mjs --input session.jsonl \
  --strategies balanced,always-sonnet,v0.1 \
  --json --output results.json
```

### Running on Real Transcripts

Real Claude Code session transcripts are stored in `~/.claude/projects/*/` as JSONL files. To replay your own sessions:

```bash
# Single session
node evals/session-replay.mjs \
  --input ~/.claude/projects/my-workspace/20261201-session.jsonl \
  --live \
  --save-cache my-classifier-cache.json \
  --markdown

# All sessions in a directory
node evals/session-replay.mjs \
  --input ~/.claude/projects/my-workspace/ \
  --cache my-classifier-cache.json \
  --json --output my-results.json
```

**Privacy**: Real transcripts contain private prompt text and should **never** be committed to version control. Keep them local or use the synthetic fixtures for CI.

### Running in CI

The repo includes synthetic multi-turn fixtures that run in CI:

```bash
npm run replay:fixtures
```

This uses pre-computed classifier responses from `evals/fixtures/classifier-cache.json` for deterministic, fast replays.

## Command-Line Options

```
--input, -i <path>         Path to JSONL transcript file or directory
--output, -o <path>        Output path for reports (default: stdout)
--strategies, -s <list>    Comma-separated list of strategies to test
                           Valid: subagents-only, balanced, aggressive, 
                                  v0.1, always-sonnet, always-opus
--live                     Use live Haiku classifier instead of cached
--cache <path>             Path to classifier cache file for deterministic replays
--save-cache <path>        Save classifier responses to cache file
--json                     Output JSON report
--markdown, --md           Output Markdown report (default if no format specified)
--help, -h                 Show help
```

## Strategies

The harness compares these routing strategies:

### `balanced` (v0.2 default)
- Holds main-thread model to protect prompt cache
- Modulates `turn.step` effort (`low` / `medium` / `high`)
- Turn-1 Opus escalation for `risk_action` prompts only
- Routes subagents aggressively
- **Goal**: Zero cache-rebuild cost on main thread

### `aggressive`
- Allows Turn-1 or low-context model switches
- Routes main thread to Haiku/Sonnet/Opus based on classifier
- Includes effort modulation
- **Goal**: Route to cheaper models when safe

### `subagents-only`
- No main-thread classification or routing
- Routes subagents only
- Main thread stays on baseline (Sonnet)
- **Goal**: Zero main-thread classifier calls

### `v0.1`
- Original v0.1 behavior for comparison
- `routine + low` certainty promotes to Opus (removed in v0.2)
- Thinking gate prevents downgrades
- **Goal**: Reproduce v0.1 cost inflation

### `always-sonnet`
- Baseline: all turns on Sonnet 5.5
- No routing, no classifier calls
- **Goal**: Cost comparison baseline

### `always-opus`
- All turns on Opus 5.5
- No routing, no classifier calls
- **Goal**: Upper bound cost comparison

## Cost Model

The harness uses Claude API list prices from `evals/pricing.mjs` and models:

1. **Execution cost**: `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens` at current model rates
2. **Cache rebuild cost**: On model switches, cached reads become cache writes (invalidation)
3. **Classifier overhead**: One Haiku call per classified turn (tracked separately)

### Cache Invalidation

When the model changes mid-session:
- The new model has no warm cache
- Tokens previously read from cache must be rewritten
- This adds `(cacheRead × CACHE_WRITE_MULTIPLIER)` cost
- Real benchmarks show this can exceed the savings from cheaper models

Example:
```
Turn 5: Sonnet with 100k cached tokens → $0.10 cache read cost
Turn 6: Switch to Haiku → 100k must be rewritten → $5.00 cache write cost
```

This is why `balanced` avoids mid-session switches.

## Output Formats

### JSON Output

```json
{
  "metadata": {
    "generatedAt": "2026-12-06T...",
    "transcriptPaths": [...],
    "strategies": [...],
    "liveMode": false,
    "classifierModel": "claude-haiku-5-5"
  },
  "aggregate": {
    "totalSessions": 4,
    "strategies": [
      {
        "strategy": "balanced",
        "summary": {
          "totalCost": 12.34,
          "totalCacheRebuildCost": 0.00,
          "classifierCalls": 15,
          "totalTurns": 42,
          "modelDistribution": { "haiku": 0, "sonnet": 42, "opus": 0 }
        }
      },
      ...
    ]
  },
  "sessions": [...]
}
```

### Markdown Output

```markdown
## Aggregate Summary

| Strategy | Total Cost | Cache Rebuild Cost | Classifier Calls | Haiku | Sonnet | Opus | vs Always-Sonnet |
|----------|------------|-------------------|------------------|-------|--------|------|------------------|
| balanced | $12.34 | $0.00 | 15 | 0 | 42 | 0 | -18.5% |
| v0.1     | $18.76 | $0.94 | 18 | 0 | 20 | 22 | +24.1% |
| always-sonnet | $15.12 | $0.00 | 0 | 0 | 42 | 0 | 0.0% |

## Per-Session Results
...
```

## Transcript Format

Claude Code stores session transcripts as JSONL (one JSON object per line). Key fields:

```jsonl
{"role":"user","content":"Fix typo in README","turnOrigin":"human","uuid":"turn-001","timestamp":"..."}
{"role":"assistant","content":"I'll fix that","model":"claude-sonnet-5-5","usage":{"input_tokens":1234,"output_tokens":567,"cache_read_input_tokens":8900,"cache_creation_input_tokens":1234},"id":"msg-001"}
```

### Required Fields

- `role`: "user" or "assistant"
- `content`: Message text (string or array of content blocks)
- `model`: Claude model ID (for assistant messages)
- `usage`: Token usage (for assistant messages)
  - `input_tokens`: Uncached input
  - `output_tokens`: Generated tokens
  - `cache_read_input_tokens`: Read from prompt cache
  - `cache_creation_input_tokens`: Written to prompt cache
- `turnOrigin`: "human", "peer", "scheduled", etc.

Tool use/results and multi-part content blocks are also supported.

## Creating Synthetic Fixtures

To add a new synthetic session for CI:

1. Create a `.jsonl` file in `evals/fixtures/sessions/` with realistic token counts
2. Run with `--live --save-cache` to generate classifier responses:
   ```bash
   node evals/session-replay.mjs \
     --input evals/fixtures/sessions/my-session.jsonl \
     --live \
     --save-cache evals/fixtures/classifier-cache.json
   ```
3. The classifier cache will be updated with new responses

## Implementation Notes

### Turn Extraction

A "turn" is defined as:
- One user message (`role: "user"`, not a tool result)
- All subsequent assistant messages and tool calls until the next user message

Tool result messages are attached to their turn, not counted as new turns.

### State Tracking

The harness maintains `RouteState` across turns, mirroring `hooks/state.ts`:
- `tier`: current tier (mechanical/routine/complex)
- `effort`: current effort level (low/medium/high)
- `turnCount`: total turns in session
- `hasThinkingHistory`: whether thinking has appeared (for v0.1 gate)
- `lastAssistantTail`: last 1000 chars of assistant reply (for classifier context)

### Classifier Mocking

By default, classifier responses are cached by `payload` hash. This ensures:
- Deterministic replays (same input → same classification)
- Fast execution (no API calls)
- Offline CI testing

Use `--live` for real classifier calls, `--save-cache` to persist new responses.

## Examples

### Compare v0.2 vs v0.1 on Your Sessions

```bash
# First run: collect classifier responses
node evals/session-replay.mjs \
  --input ~/.claude/projects/my-workspace/ \
  --strategies balanced,v0.1,always-sonnet \
  --live \
  --save-cache my-cache.json \
  --json --output my-comparison.json

# Subsequent runs: use cached responses
node evals/session-replay.mjs \
  --input ~/.claude/projects/my-workspace/ \
  --strategies balanced,v0.1,always-sonnet \
  --cache my-cache.json \
  --markdown
```

### Test on Fixtures Only

```bash
npm run replay:fixtures
```

Equivalent to:
```bash
node evals/session-replay.mjs \
  --input evals/fixtures/sessions/ \
  --cache evals/fixtures/classifier-cache.json \
  --markdown
```

## Limitations

1. **Ground truth unknown**: We know what the router *would* pick, not what the turn *needed*
2. **Token estimates**: Real turns would use different token counts on different models
3. **Cost estimates**: Based on list prices; actual spend may differ
4. **Haiku 5.5 tokenizer**: Uses a different tokenizer, so token counts are approximate
5. **Effort trim not modeled**: The harness estimates but doesn't apply effort's token-trim effect

Despite these, the harness is useful for:
- Comparing strategies head-to-head on the same sessions
- Understanding cache rebuild impact
- Validating that v0.2 avoids v0.1's Opus inflation
- Testing policy changes before deployment

## See Also

- [docs/benchmark-2026-12.md](./benchmark-2026-12.md) - Original real-session benchmark (Dev 1)
- [docs/benchmark-2026-12-dev2.md](./benchmark-2026-12-dev2.md) - Follow-up benchmark (Dev 2)
- [evals/README.md](../evals/README.md) - Offline policy eval (42 single prompts)
- [evals/fixtures/README.md](../evals/fixtures/README.md) - Synthetic session fixtures
