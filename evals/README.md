# Model Router Evaluations

This directory contains evaluation suites for the model-router plugin.

## Evaluations

### 1. Routing Policy Evaluation (`run-eval.mjs`)

The main routing evaluation that runs in CI. Tests routing decisions and enforces safety gates.

**Run**: `npm run eval`

### 2. Classifier Accuracy Evaluation (`classifier-accuracy-eval.mjs`)

Measures raw classifier accuracy on individual fields (tier, certainty, scope, risk_action) with detailed metrics including cost-weighted errors and certainty calibration.

**Documentation**: See [CLASSIFIER_ACCURACY.md](./CLASSIFIER_ACCURACY.md)

**Run offline** (using cached results):
```bash
node evals/classifier-accuracy-eval.mjs --cache evals/classifier-accuracy-cache.jsonl
```

**Run live** (requires API key):
```bash
ANTHROPIC_API_KEY=... node evals/classifier-accuracy-eval.mjs --live --cache evals/classifier-accuracy-cache.jsonl
```

**Run through the Claude Code CLI** (no API key, uses your Claude Code login):
```bash
node evals/classifier-accuracy-eval.mjs --via-cli --max-cost-usd 0.25 --cache evals/classifier-accuracy-cache.jsonl
```

**Dataset**: `classifier-accuracy-dataset.jsonl` (188 labeled prompts). A recorded run is committed in `classifier-accuracy-cache.jsonl`, so the offline command above works on a fresh checkout; see `CLASSIFIER_ACCURACY.md` for the results and their limits.

---

# Pricing in evaluation reports

The offline policy eval and telemetry report share a versioned snapshot of
[standard first-party Claude API list prices](https://platform.claude.com/docs/en/about-claude/pricing).
Figures are estimates, not billed spend, and exclude batch, fast-mode, geography,
and negotiated price differences.

- The offline eval models one execution request per row (70% cache reads, no
  cache writes, and modeled output length). The classifier estimate uses fixed
  token counts, even with `--live`. Live evaluation defaults to
  `claude-haiku-5-5`; `ORG_ROUTER_EVAL_MODEL` can override it.
- The telemetry summary prices main-turn execution and observed classifier
  calls; it does not estimate worker execution spend. It uses reported model
  IDs where available and assumes the snapshot's versions for bare aliases.
  Classifier records with no model use the snapshot classifier. Cache writes
  assume a 5-minute TTL when no split is available.
- Haiku 5.5's 100,000-input-token boundary includes cache reads and writes.
  Aggregated turn usage cannot reveal which requests crossed it. The report
  uses base rates and flags this ambiguity for aggregate or unknown-step turns
  over the boundary.
- If an explicit model ID isn't priced in the snapshot, affected totals and
  savings are unavailable, rather than silently substituting a different
  model's price.
