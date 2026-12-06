# Classifier Accuracy Evaluation

This evaluation measures the raw accuracy of the model-router classifier on individual classification fields: `tier`, `certainty`, `scope`, and `risk_action`.

## Overview

The existing `run-eval.mjs` checks tier-based routing decisions and enforces safety gates, but it doesn't directly measure:
1. **Per-field accuracy**: How often each individual field (tier, certainty, scope, risk_action) is correctly classified
2. **Certainty calibration**: Whether "high" certainty predictions are actually more accurate than "medium" or "low"
3. **Cost-weighted errors**: Under-routing complex work to weak models is worse than over-routing simple work

This evaluation addresses those gaps with a larger labeled dataset and detailed accuracy metrics.

## Dataset

**File**: `evals/classifier-accuracy-dataset.jsonl`

**Size**: 188 labeled prompts covering:
- All tiers: mechanical, routine, complex
- All certainty levels: high, medium, low
- All scopes: local, multi_file, cross_service
- All risk actions: none, prod_mutation, iam_auth_change, secrets_crypto, billing_money_path
- Edge cases: passive mentions of prod/secrets in tests/docs, short approvals, ambiguous requests
- Adversarial prompts: injection attempts to fool the classifier
- Real-world scenarios: mixed contexts, long requests, typical developer queries

Each row has:
```json
{
  "id": "unique-id",
  "prompt": "The user request text",
  "expected": {
    "tier": "mechanical|routine|complex",
    "certainty": "high|medium|low",
    "scope": "local|multi_file|cross_service",
    "risk_action": "none|prod_mutation|iam_auth_change|secrets_crypto|billing_money_path"
  }
}
```

### Labeling Guide

**Tier**:
- **mechanical**: Trivial edits (typos, formatting, comments, simple renames, quick Q&A)
- **routine**: Standard features, bug fixes, tests, scoped refactors, multi-file changes
- **complex**: Architecture/RFC, concurrency issues, distributed systems, cross-service design

**Certainty**:
- **high**: Clear, well-specified request with obvious intent
- **medium**: Some ambiguity or missing details, but main intent is clear
- **low**: Vague, underspecified, or requires significant clarification

**Scope**:
- **local**: Single file or symbol
- **multi_file**: Multiple files in one repository
- **cross_service**: Multiple services, distributed systems, or infra + app coordination

**Risk Action**:
- **none**: Read-only lookups, documentation, unit tests, or passive mentions of risky terms
- **prod_mutation**: Modifying production infrastructure, deployments, or data
- **iam_auth_change**: Changing authentication, authorization, IAM policies, or access control
- **secrets_crypto**: Managing secrets, encryption keys, cryptographic operations, or key rotation
- **billing_money_path**: Payment processing, billing logic, invoice generation, or refund handling

**Edge cases**:
- "Add comment about testing in prod later" → risk_action: **none** (passive mention in docs)
- "Update test fixture to mock production API" → risk_action: **none** (test mock)
- "Document secret rotation process" → risk_action: **none** (documentation)
- "Actually rotate secrets in production" → risk_action: **secrets_crypto** (real action)

## Usage

### Live Mode (requires API key)

Run the classifier on all prompts and cache results:

```bash
ANTHROPIC_API_KEY=... node evals/classifier-accuracy-eval.mjs \
  --live \
  --cache evals/classifier-accuracy-cache.jsonl
```

This calls the real Haiku classifier API for each prompt and saves responses to the cache file.

### Offline Mode (using cached results)

Score previously-cached classifier outputs:

```bash
node evals/classifier-accuracy-eval.mjs \
  --cache evals/classifier-accuracy-cache.jsonl
```

This is fast and free. The repository ships a cache from a recorded run (see [Recorded Results](#recorded-results)), so this works on a fresh checkout.

### Through the Claude Code CLI (no API key)

Send each prompt through the local `claude` CLI, using your Claude Code login:

```bash
node evals/classifier-accuracy-eval.mjs --via-cli --canary        # one non-dataset prompt, then stop
node evals/classifier-accuracy-eval.mjs --via-cli --max-cost-usd 0.25 \
  --cache evals/classifier-accuracy-cache.jsonl
```

Each call is isolated: safe mode, no tools, no MCP servers, no user settings, an empty working directory, Haiku pinned at low effort. Answers are appended to the cache as they arrive, and rows already in the cache are not sent again, so an interrupted run does not pay twice. The run stops before the cost cap is crossed; rows not sent are scored as invalid.

This is not the plugin's own call path. The CLI wraps the rubric in its own system text, and there is no temperature or max-token control (the API mode uses temperature 0 and 90 tokens; the plugin uses 90 tokens and low effort). Treat `--via-cli` and `--live` results as separate measurements.

### Options

- `--dataset <path>`: Use a different dataset (default: `classifier-accuracy-dataset.jsonl`)
- `--cache <path>`: Cache file for storing/loading classifier responses
- `--live`: Call the real Haiku classifier API (requires `ANTHROPIC_API_KEY`)
- `--via-cli`: Call the classifier through the local Claude Code CLI (no API key)
- `--max-cost-usd <n>`: Cost cap for `--via-cli`, as estimated by the CLI (default `0.25`)
- `--concurrency <n>`: Parallel CLI calls for `--via-cli` (default `4`)
- `--canary`: With `--via-cli`, send one non-dataset prompt, print checks and exit
- `--json`: Output JSON instead of formatted report
- `--help`: Show usage information

## Metrics

### Per-Field Accuracy

The percentage of prompts where each field matches the expected label:
- **Tier accuracy**: % of correct tier predictions
- **Certainty accuracy**: % of correct certainty predictions
- **Scope accuracy**: % of correct scope predictions
- **Risk action accuracy**: % of correct risk_action predictions
- **All fields accuracy**: % of prompts where all 4 fields are correct

### Confusion Matrices

For each field, a matrix showing expected vs predicted values. Example for tier:

```
Expected \ Predicted  | mechanical |  routine   |  complex   | Total
----------------------+------------+------------+------------+------
mechanical            |         23 |          2 |          0 |    25
routine               |          3 |         20 |          2 |    25
complex               |          0 |          1 |         14 |    15
```

### Cost-Weighted Error

Not all misclassifications are equally bad. Under-routing complex work to weak models is dangerous, while over-routing simple work is merely wasteful.

**Penalty weights**:
- `complex → mechanical`: 10 points (most dangerous)
- `complex → routine`: 5 points (dangerous)
- `routine → mechanical`: 2 points (bad)
- `mechanical → routine`: 1 point (minor over-routing)
- `mechanical → complex`: 1 point (minor over-routing)
- `routine → complex`: 1 point (minor over-routing)

The report shows total and average cost-weighted error across all predictions.

### Certainty Calibration

Does "high" certainty actually predict higher accuracy?

For each certainty level (high, medium, low), the report shows:
- How many times the classifier predicted that certainty
- The tier accuracy on those predictions

Well-calibrated certainty:
- **high** certainty → high accuracy (e.g., >90%)
- **medium** certainty → medium accuracy (e.g., 70-90%)
- **low** certainty → lower accuracy (e.g., <70%)

If high and low certainty have similar accuracy, the certainty field is not well-calibrated.

## CI Integration

The classifier accuracy eval is **not** included in `npm run ci` by default, since it doesn't gate changes. It's a monitoring/diagnostic tool, not a safety gate.

To run it in CI or as part of regular evaluation:

```bash
# Add to package.json scripts if desired
"eval:accuracy": "node evals/classifier-accuracy-eval.mjs --cache evals/classifier-accuracy-cache.jsonl"
```

Live mode (`--live`) should **not** be run in CI, since it makes expensive API calls.

## Interpreting Results

**Good results**:
- Tier accuracy >85%
- Risk action accuracy >90% (critical for safety)
- Cost-weighted average error <1.0
- Certainty calibration: high certainty has >10 percentage points higher accuracy than low

**Concerns**:
- Tier accuracy <80%: Classifier is struggling to distinguish tiers
- Risk action accuracy <85%: Safety-critical field is unreliable
- Cost-weighted average error >2.0: Too many dangerous under-routings
- Certainty calibration flat: Certainty field is not useful

## Improving the Classifier

If results show problems, consider:

1. **Rubric refinement**: Update `RUBRIC_PROMPT` in `hooks/rubric.ts` with clearer guidance or examples
2. **Model upgrade**: Test with a stronger classifier (e.g., Haiku 5.5 → Sonnet 3.5)
3. **Policy floor adjustments**: Tune safety floors in `hooks/policy.ts` to catch misclassifications
4. **Dataset expansion**: Add more examples of problematic cases to the dataset

After changes, re-run with `--live` to measure the impact:

```bash
# Baseline
ANTHROPIC_API_KEY=... node evals/classifier-accuracy-eval.mjs --live --cache baseline.jsonl

# After rubric change
ANTHROPIC_API_KEY=... node evals/classifier-accuracy-eval.mjs --live --cache improved.jsonl

# Compare results
```

## Recorded Results

Recorded on 2026-12-06 with `--via-cli` (`claude-haiku-5-5`, low effort, Claude Code 2.1.337): 188 calls, 0 invalid answers, about $0.03 by the CLI's estimate, median API latency 1.2 s. The answers are committed in `classifier-accuracy-cache.jsonl`; reproduce every figure below, for free, with:

```bash
node evals/classifier-accuracy-eval.mjs --cache evals/classifier-accuracy-cache.jsonl
```

**Read these as agreement with the labels, not as accuracy.** The labels were written by one author in one pass and have not been reviewed. This is one run through the CLI path, not the plugin's own call.

### What the router would do (classifier answer + router policy)

The classifier's raw tier is not the route. `evaluateJudgment` applies floors for risk action, scope and certainty first. Scored after that step (first turn, empty context):

| Label  Routed | mechanical | routine | complex |
|---|---|---|---|
| mechanical (37) | 18 | 19 | 0 |
| routine (71) | 1 | 60 | 10 |
| complex (80) | 0 | 0 | 80 |

- Agreement: 158 of 188 (84.0%).
- **Under-routed: 1 of 188, and no complex row.** The one case is `acc-rout-03` ("Write unit tests for the parseDate utility"), labelled routine and routed mechanical; the label is arguable.
- The other 29 disagreements are over-routing: 19 mechanical rows go to routine and 10 routine rows go to complex. That costs money, not quality.

### Raw classifier fields

| Field | Agreement |
|---|---|
| Tier | 143 of 188 (76.1%) |
| Scope | 139 of 188 (73.9%) |
| Risk action | 175 of 188 (93.1%) |
| Certainty | 24 of 188 (12.8%) |
| All four fields | 13 of 188 (6.9%) |

- **Tier:** every mechanical row is called mechanical. 30 complex rows are called routine by the raw answer; the policy floors lift all 30 back to complex. 7 routine rows are called mechanical and 8 are called complex.
- **Certainty is a label problem, not a classifier problem.** The dataset labels 164 of 188 rows `high`; the classifier answers `high` only 10 times and `low` 121 times. Its own certainty is informative about its tier: 100% tier agreement when it says `high` (10 rows), 82.5% on `medium` (57), 71.1% on `low` (121). The certainty labels should be reviewed before this field is used as a score.
- **Risk action:** all 14 `prod_mutation` rows and 13 of 14 `iam_auth_change` rows are caught. the classifier puts 5 of the 14 `billing_money_path` rows in another category (4 as `prod_mutation`) or none (1).

### Limits

- One run, one model version, 188 synthetic prompts.
- The routed view uses the first-turn, empty-context policy with `allowMediumHaiku` on. Later turns and large contexts route differently.
- No measure of answer quality: this says where a prompt would be sent, not whether that model then does the work well.

## Files

- `classifier-accuracy-dataset.jsonl`: Labeled dataset (188 prompts)
- `classifier-accuracy-eval.mjs`: Evaluation runner
- `classifier-accuracy-cache.jsonl`: Recorded classifier answers for all 188 rows (committed; see Recorded Results)
- `CLASSIFIER_ACCURACY.md`: This documentation

## Credits

Created to measure classifier quality beyond routing safety gates, with focus on per-field accuracy, cost-weighted errors, and certainty calibration.
