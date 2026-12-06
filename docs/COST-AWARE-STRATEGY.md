# Cost-Aware Routing Strategy

## Overview

The `cost-aware` strategy routes like `aggressive` and adds one thing: a downward move (for example Sonnet to Haiku) happens only when the estimated saving over the expected remaining turns beats the cost of rebuilding the prompt cache on the cheaper model. Cost never blocks an upward move.

## Motivation

`aggressive` is a monotonic upward ratchet: it never moves down mid-session, so it keeps paying for a larger model after a task turns mechanical. `balanced` avoids cache rebuilds by never switching the main-thread model, which also means it only reaches Opus on a Turn-1 risk action. `cost-aware` keeps `aggressive`'s escalation and tries to recover some of the cost of running on a bigger model than the current task needs.

An earlier draft of this strategy applied the cost rule to upward moves as well. A pricier model can never win that comparison, so it never escalated and lost the classifier's risk and scope signals. That is fixed: the rule below is the shipped one.

## Decision Algorithm

The decision is one pure function, `decideCostAwareTier` in `plugins/model-router/hooks/cost-aware.ts`. Both `hooks/register.ts` and `evals/compare-strategies.mjs` call it.

Everything before it in the handler is unchanged: pins, user locks, the hold while the session is on Opus (`state.tier === 'complex'`), short approvals, and the thinking-history gate for upward moves.

1. **No previous tier** (turn 1 or after `/clear`): take the classifier's candidate. Nothing is cached yet.
2. **Candidate higher than previous**: escalate, exactly as `aggressive` does. Cost never blocks it.
3. **Candidate equal**: stay.
4. **Candidate lower than previous**: the only cost-gated case. Hold the current tier unless both hold:
   - the thinking-history gate allows a cross-model switch (no thinking blocks in history, or `allowCrossModelThinkingSwitch` is on). A downward cross-model switch after thinking blocks is unverified, so it is blocked by the same gate as an upward one;
   - `(stay turn cost - switch turn cost) x remaining turns - cache rebuild cost > $0.0001`.
   If a price is unknown, hold.

Remaining turns are guessed from the candidate tier: `complex` 5, `routine` 3, `mechanical` 1, halved (rounded, minimum 1) above 50k context tokens.

## Cost Model

### Turn Cost (Steady State)
Assumes 70% cache read rate, 30% fresh input, no cache writes:
```
turn_cost = (input × 0.3 × input_rate) + (input × 0.7 × cache_read_rate) + (output × output_rate)
```

### Switch Cost
When switching models, the entire prompt cache must be rebuilt:
```
switch_cost = context_tokens × new_model_cache_write_rate
```

### Pricing (as of 2026-12-06)
Centralized in `plugins/model-router/hooks/pricing.ts`:

| Model | Input | Output | Cache Read | Cache Write |
|-------|--------|--------|------------|-------------|
| Haiku (<100k) | $0.10 | $0.50 | $0.01 | $0.125 |
| Haiku (≥100k) | $0.50 | $2.50 | $0.05 | $0.625 |
| Sonnet | $2.00 | $10.00 | $0.10 | $2.50 |
| Opus | $4.00 | $20.00 | $0.20 | $5.00 |

**Note**: Haiku's pricing jumps 5× at 100k tokens, making cache rebuilds above that threshold particularly expensive.

## Expected Output Tokens by Tier

Fixed guesses (no measured data behind them):
- `mechanical`: 260 tokens
- `routine`: 900 tokens
- `complex`: 1850 tokens

## Evaluation Results

`node evals/compare-strategies.mjs` replays 18 hand-written turns in 6 sessions (`evals/dataset-multiturn.jsonl`) with a canned classifier answer per turn.

| Strategy | Total cost | vs Balanced | vs Aggressive |
|----------|-----------|-------------|---------------|
| Balanced | $0.375361 | - | 52% cheaper |
| Aggressive | $0.781952 | 108% dearer | - |
| Cost-Aware | $0.737902 | 97% dearer | 5.63% cheaper |

### What the numbers say

1. **Against `aggressive`, cost-aware saves 5.63% ($0.044 over 18 turns).** The whole saving comes from two sessions (mt-01 and mt-02) where a routine task is followed by a mechanical turn and the session moves from Sonnet to Haiku. In the other four sessions cost-aware and aggressive cost the same.
2. **Against `balanced`, cost-aware is 97% dearer in total.** Two sessions (mt-03 and mt-06) escalate to Opus under both `aggressive` and `cost-aware` because the classifier calls them complex. `balanced` stays on Sonnet there because it moves to Opus only on a Turn-1 risk action. That is a cost of routing complex work to Opus, not an inefficiency. On the four sessions that do not escalate, cost-aware costs $0.131970 against $0.187956 for `balanced` (30% cheaper) and $0.176020 for `aggressive` (25% cheaper).
3. **Once it is safe, the strategy saves little.** An earlier draft reported 53% against `balanced` and 77% against `aggressive`. Those figures came from a rule that never escalated, so it ran complex sessions on Sonnet. They are withdrawn.

### What the numbers do not show

- **No quality measure.** Dollars only. A Haiku turn that should have been Sonnet counts as a saving.
- **Canned classifier answers.** Each turn's tier is a hand-written `simulated_haiku_json`. The numbers say nothing about the real classifier's accuracy.
- **Small and hand-built.** 6 sessions of 3 turns each, and 2 of them produce the whole saving.
- **Remaining turns are guesses.** The function's guesses (above), not the real count, drive every downward decision.
- **No thinking blocks** in the simulated sessions, so the thinking-history hold never fires. Real sessions with thinking history would see fewer downward moves and less saving.

## Safety Rules

- **User pins and manual model selection**: honored first, as for other strategies.
- **Upward moves**: never cost-gated. Risk actions and cross-service scope reach Opus as under `aggressive`.
- **Thinking history**: blocks a cross-model switch in both directions (unless `allowCrossModelThinkingSwitch`).
- **Opus hold**: once on Opus the session stays there until `/clear`.
- **Haiku context ceiling**: Haiku is blocked above 100k tokens (classifier-side rule, unchanged).

## Usage

The strategy is a plugin option. Options are read only from `userConfig` / `pluginConfigs`
(see the plugin README); there is no environment variable and no separate settings key.

### For one session

```bash
claude --plugin-dir ./plugins/model-router \
  --settings '{"pluginConfigs":{"model-router":{"options":{"mode":"live","strategy":"cost-aware"}}}}'
```

### In a settings file

```json
{
  "pluginConfigs": {
    "model-router": {
      "options": { "mode": "live", "strategy": "cost-aware" }
    }
  }
}
```

In managed settings the key carries the marketplace name, as in the templates under
`infra/managed-settings/` (for example `"model-router@model-router-pilot"`).
`infra/managed-settings/lint.mjs` accepts `cost-aware` as a valid strategy.

## Assumptions & Caveats

### Assumptions

1. **70% cache read rate**: a fixed assumption for every non-switch turn, not measured. It sets the stay-versus-switch turn cost
2. **Expected output tokens**: fixed per-tier guesses, applied to both the stay and the switch side
3. **Remaining turns**: a guess from the candidate tier (complex=5, routine=3, mechanical=1, halved above 50k context)
4. **5-minute cache TTL**: Standard Anthropic prompt cache behavior
5. **Cache rebuild model**: a model switch writes the whole context once at the new model's cache-write rate. The first turn pays full input price. No partial cache hits, no cache expiry

### Caveats

1. **Remaining turns are estimates**: Real sessions vary significantly
2. **Short sessions**: May switch less aggressively than optimal if heuristic overestimates remaining turns
3. **Long sessions**: May miss savings if heuristic underestimates remaining turns
4. **Context growth**: Doesn't model growing context size across turns
5. **User behavior**: Assumes users continue sessions as estimated

### When Cost-Aware May Not Help

- **Single-turn sessions**: No multi-turn savings to capture
- **Very short contexts**: Cache rebuild costs are minimal regardless
- **All prompts same tier**: No switching opportunities
- **High context volatility**: Rapid context growth reduces cache effectiveness

## Future Improvements

Potential enhancements for v0.4+:

1. **Adaptive heuristics**: Learn remaining turns from historical session data
2. **Context growth model**: Project future context size
3. **User session patterns**: Personalize estimates based on user behavior
4. **Confidence intervals**: Model uncertainty in remaining turns
5. **Multi-turn classifier**: Use conversation history to improve tier predictions
6. **Dynamic threshold**: Adjust switching threshold based on session state

## Implementation Details

### File Structure

- `plugins/model-router/hooks/pricing.ts`: Centralized pricing module
- `plugins/model-router/hooks/cost-aware.ts`: The pure decision function (shared by the hook and the simulator)
- `plugins/model-router/hooks/register.ts`: Strategy wiring
- `plugins/model-router/hooks/rubric.ts`: RouterStrategy type definition
- `evals/compare-strategies.mjs`: Multi-turn evaluation script (calls the decision function)
- `evals/dataset-multiturn.jsonl`: Multi-turn test fixtures

### Testing

```bash
# Unit tests
npm run test:unit

# Multi-turn comparison
node evals/compare-strategies.mjs

# Full CI
npm run ci
```

## References

- [Anthropic Pricing](https://platform.claude.com/docs/en/about-claude/pricing)
- [Prompt Caching](https://platform.claude.com/docs/en/about-claude/prompt-caching)
- [model-router v0.1 retrospective](https://github.com/anysphere/model-router/issues/1)
- [v0.2 balanced strategy](https://github.com/anysphere/model-router/pull/2)
