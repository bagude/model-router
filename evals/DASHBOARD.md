# Telemetry Dashboard

A zero-dependency local telemetry dashboard for the model-router plugin. Visualizes routing decisions, model distribution, estimated spend, cache performance, classifier latency, manual overrides, and hygiene nudges across live or shadow sessions.

## Quick Start

Generate a dashboard from demo data:

```bash
npm run dashboard -- --demo
```

Generate from your local telemetry log:

```bash
npm run dashboard -- --jsonl ~/.claude/plugins/data/model-router-model-router/model-router-metrics.jsonl
```

Watch mode (regenerates on file changes):

```bash
npm run dashboard -- --jsonl ~/.claude/plugins/data/model-router-model-router/model-router-metrics.jsonl --watch
```

The log lives in the plugin's data folder: `~/.claude/plugins/data/<plugin>-<marketplace>/model-router-metrics.jsonl`. The path above is for an install from the `model-router` marketplace; set the `jsonlPath` option to write somewhere else. The router only writes this file when its `telemetry` option is `jsonl` or `both`.

The **Model Distribution** card counts finished turns by the model that actually ran, including models outside the three tiers. The **Proposed Tier** card counts what the classifier proposed; in shadow mode, and for the main thread under the `balanced` strategy, the proposal is not applied, so the two cards differ.

Custom output path:

```bash
npm run dashboard -- --demo --output my-report.html
```

## Usage

```
node evals/dashboard.mjs [options]

Options:
  --jsonl <path>    Path to JSONL telemetry log (automatically reads .1 rotation)
  --demo            Use synthetic demo data instead of real logs
  -o, --output <path>  Output HTML file path (default: dashboard-<timestamp>.html)
  -w, --watch       Watch the JSONL file and regenerate on changes
  -h, --help        Show help message
```

## Features

### Self-Contained HTML Report

The dashboard generates a fully self-contained static HTML file with inline CSS and JavaScript. No external CDN dependencies, no network requests. Open it directly in any browser.

### Visualizations

- **Model Distribution**: Tier breakdown (Haiku/Sonnet/Opus) with percentages
- **Effort Distribution**: Low/medium/high effort modulation across turns
- **Cost Analysis**: Routed spend vs always-Sonnet baseline, net savings percentage
- **Cache Performance**: Cache read/write tokens, cache hit rate
- **Classifier Performance**: Median/P95 latency, timeout and fail-open counts
- **Control & Overrides**: Manual `/model` commands, inline pins (`#haiku`), user locks
- **Quality Signals**: Haiku struggle events (high step count or aborts)
- **Hygiene Nudges**: Startup context bloat, context runaway, Haiku ceiling warnings
- **Subagent Routing**: Tier distribution for subagent calls
- **Event Timeline**: Chronological log of all routing events

### Filtering

- Filter by session (dropdown of all session hashes)
- Filter by event type (route decisions, manual overrides, hygiene nudges, struggles)
- Real-time filtering with no page reload

### Watch Mode

Use `--watch` to monitor a JSONL log file and automatically regenerate the dashboard whenever the file changes. Useful for observing live sessions in shadow or live mode.

## Telemetry Privacy

The dashboard reads only the sanitized metadata already stripped by `hooks/telemetry.ts`. No prompt text, file paths, code, or user content is included in the telemetry log or dashboard. All telemetry passes the privacy audit in `telemetry-export.mjs`.

## Log Rotation

The dashboard automatically reads both the active log file and its `.1` rotation (e.g., `model-router-metrics.jsonl` and `model-router-metrics.jsonl.1`). Rotated records are merged chronologically.

## Example Workflow

### Local Development / Shadow Mode

1. Enable telemetry in your plugin config:
   ```json
   {
     "telemetry": "jsonl",
     "jsonlPath": "~/.claude/router-dev.jsonl"
   }
   ```

2. Use Claude Code with the router active

3. Generate dashboard:
   ```bash
   npm run dashboard -- --jsonl ~/.claude/router-dev.jsonl
   ```

4. Open the generated HTML in your browser

### Live Production Monitoring

1. Enable telemetry in production config:
   ```json
   {
     "mode": "live",
     "telemetry": "both",
     "jsonlPath": "/var/log/router/metrics.jsonl"
   }
   ```

2. Watch in real time:
   ```bash
   npm run dashboard -- --jsonl /var/log/router/metrics.jsonl --output router-live.html --watch
   ```

3. Refresh `router-live.html` in your browser to see updated metrics

## Demo Dashboard

A pre-generated sample dashboard from synthetic demo data is included:

```bash
open demo-dashboard.html
```

The demo includes:
- 50 main turns (20 Haiku, 22 Sonnet, 8 Opus)
- 12 subagent calls
- 2 manual overrides
- 1 thinking-gate block
- Classifier latency distribution
- Cache performance metrics
- Cost vs baseline comparison

## Metrics Explained

### Cost Analysis

- **Routed spend**: Estimated API cost for the actual model routing decisions
- **All-Sonnet baseline**: Hypothetical cost if every turn used Sonnet
- **Net savings**: Percentage difference (positive = savings, negative = increased cost)

Pricing uses the snapshot from `pricing.mjs` and is not billed spend. Cache writes assume 5-minute TTL. Ambiguous multi-request Haiku turns use base rates.

### Cache Performance

- **Cache read tokens**: Tokens served from prompt cache (10x cheaper than input)
- **Cache read %**: Percentage of total input that was cached
- High cache read % (>60%) indicates good context reuse

### Classifier Performance

- **Median latency**: Typical time for the Haiku classifier to run
- **P95 latency**: 95th percentile (worst 5% of calls are slower)
- **Timeouts**: Classifier exceeded 6s timeout (balanced) or 4s (subagents)
- **Failures (fail-open)**: Classifier failed, router fell back to default tier

### Quality Signals

- **Haiku struggles**: Turns with ≥6 steps or aborts while on Haiku (may indicate under-routing)
- **Startup bloat**: Session started with >100k context tokens (reduce global MCP scope)
- **Context hygiene**: Session crossed 200k tokens or 25 turns (consider `/handoff` + `/clear`)
- **Haiku ceiling**: Haiku session crossed 100k tokens (long-context Haiku pricing cliff)

## Testing

Run dashboard tests:

```bash
node --test evals/dashboard.test.mjs
```

Or via the full CI suite:

```bash
npm run ci
```

Tests verify:
- Telemetry processing correctness
- Cost calculation accuracy
- Classifier performance tracking
- HTML generation validity
- Self-contained output (no external resources)
- All required sections present

## Architecture

The dashboard is a single-file Node.js script (`evals/dashboard.mjs`) with zero npm dependencies:

- **Input**: JSONL telemetry log (with optional `.1` rotation)
- **Processing**: Pure JavaScript aggregation and analysis
- **Output**: Self-contained HTML with inline CSS/JS

It reuses pricing logic from `pricing.mjs` and demo data generation from `telemetry-export.mjs`, but has no runtime dependencies.

## Comparison with telemetry-export.mjs

| Feature | `telemetry-export.mjs` | `dashboard.mjs` |
|---------|------------------------|-----------------|
| Output format | Text report (stdout) | Interactive HTML |
| Visualizations | None | Charts, timeline, filters |
| Session filtering | No | Yes (dropdown) |
| Event timeline | No | Yes (chronological) |
| Watch mode | No | Yes (`--watch`) |
| Privacy audit | Yes (enforced) | Reads already-sanitized data |
| Use case | CI gating, quick stats | Deep investigation, live monitoring |

Both tools share the same telemetry source and privacy guarantees.
