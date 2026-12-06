# Telemetry Dashboard - Quick Reference

## 🚀 Quick Start

```bash
# View the demo dashboard
open demo-dashboard.html

# Generate from demo data
npm run dashboard -- --demo

# Generate from your local telemetry log
npm run dashboard -- --jsonl ~/.claude/plugins/data/model-router-model-router/model-router-metrics.jsonl

# Watch mode (regenerates on changes)
npm run dashboard -- --jsonl ~/.claude/plugins/data/model-router-model-router/model-router-metrics.jsonl --watch
```

## 📊 What You Get

The dashboard provides a self-contained HTML report (zero dependencies, no CDN) with:

### Main Metrics Cards

1. **Model Distribution**: Haiku/Sonnet/Opus breakdown with percentages
2. **Effort Distribution**: Low/medium/high effort modulation
3. **Cost Analysis**: Routed spend vs always-Sonnet baseline, net savings %
4. **Cache Performance**: Read/write tokens, cache hit rate
5. **Classifier Performance**: Latency (median, P95), timeouts, fail-opens
6. **Control & Overrides**: Manual commands, inline pins, user locks
7. **Quality Signals**: Haiku struggles, hygiene nudges
8. **Subagent Routing**: Tier distribution for subagent calls

### Interactive Features

- **Session Filter**: Dropdown to filter events by session hash
- **Event Type Filter**: Show only routes, overrides, nudges, or struggles
- **Event Timeline**: Chronological log of all routing decisions with full details

## 📁 Files

- `demo-dashboard.html` - Pre-generated sample (82KB)
- `dashboard-screenshot.png` - Screenshot for reference
- `evals/dashboard.mjs` - Dashboard generator (1141 lines)
- `evals/dashboard.test.mjs` - Test suite (205 lines, 9 tests)
- `evals/DASHBOARD.md` - Full documentation (211 lines)

## ✅ Verification

All tests passing:

```bash
npm run ci
# Dashboard telemetry processing: ✓ 7 tests
# Dashboard HTML generation: ✓ 2 tests
```

## 📖 Full Documentation

See `evals/DASHBOARD.md` for:
- Complete usage guide
- Configuration examples
- Watch mode details
- Privacy & security notes
- Metrics explanation
- Architecture overview

## 🔗 Pull Request

https://github.com/bagude/model-router/pull/23

---

**Zero npm dependencies | Privacy-safe | Self-contained HTML | Real-time monitoring**
