# Cost-Aware Routing Strategy

## Overview

The `cost-aware` strategy is a cache-aware model switching algorithm that estimates the expected cost per turn for staying on the current model versus switching to a new one. It only switches models when the expected savings over the remaining turns exceed the cost of rebuilding the prompt cache on the new model.

## Motivation

Previous strategies had trade-offs:
- **v0.1 (aggressive)**: Lost money (+21-37% vs always-Sonnet) because mid-session model switches invalidated the prompt cache, requiring expensive cache rebuilds
- **v0.2 (balanced)**: Avoided cache invalidation by mostly never switching the main-thread model, leaving savings on the table

The cost-aware strategy addresses both issues by:
1. Explicitly modeling cache rebuild costs
2. Making switching decisions based on expected savings over remaining turns
3. Respecting all existing safety rules

## Decision Algorithm

For each prompt, the cost-aware strategy:

1. **Classifies the prompt** using the Haiku classifier (same as aggressive)
2. **Evaluates the candidate tier** using existing safety rules (risk_action → Opus, cross_service, etc.)
3. **Estimates remaining turns** in the session using simple heuristics:
   - `complex`: 5 turns
   - `routine`: 3 turns
   - `mechanical`: 1 turn
   - Adjusted by context size (longer context suggests closer to end)
4. **Calculates expected costs**:
   - **Stay cost**: `(turn cost on current model) × (remaining turns)`
   - **Switch cost**: `(cache rebuild cost) + (turn cost on new model) × (remaining turns)`
5. **Switches only if**: `stay cost - switch cost > $0.0001` (threshold to avoid churn)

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

Based on historical data:
- `mechanical`: 260 tokens
- `routine`: 900 tokens
- `complex`: 1850 tokens

## Safety Rules

The cost-aware strategy respects all existing safety rules:
- **User pins** (`#haiku`, `#sonnet`, `#opus`): Always honored
- **Manual model selection**: Locks the model
- **Thinking history**: Blocks escalation to prevent cross-model thinking issues
- **Risk actions** (prod_mutation, iam_auth_change, etc.): Escalates to Opus
- **Cross-service scope**: Routes to Opus
- **Haiku context ceiling**: Blocks Haiku above 100k tokens

## Evaluation Results

Comparison on 18 multi-turn prompts (6 sessions):

| Strategy | Total Cost | vs Balanced | vs Aggressive |
|----------|-----------|-------------|---------------|
| Balanced | $0.375361 | — | +108% |
| Aggressive | $0.781952 | -108% | — |
| **Cost-Aware** | **$0.176365** | **+53%** | **+77%** |

### Key Findings

1. **Cost-aware beats balanced by 53%**: Switches to cheaper models when savings justify the rebuild cost
2. **Cost-aware beats aggressive by 77%**: Avoids expensive cache rebuilds when savings don't justify the cost
3. **Wins in all 6 test sessions**: Consistently makes better decisions than both baselines
4. **Handles Haiku cliff correctly**: Accounts for 5× price increase above 100k tokens

## Usage

### Enable in Claude Code

Set `strategy: "cost-aware"` in your router configuration:

```typescript
register(on, {
  mode: 'live',
  strategy: 'cost-aware',
  telemetry: 'otel',
});
```

### Enable via Managed Settings

Add to your managed settings config:

```json
{
  "modelRouter": {
    "strategy": "cost-aware"
  }
}
```

## Assumptions & Caveats

### Assumptions

1. **70% cache read rate**: Based on typical multi-turn conversations after warmup
2. **Expected output tokens**: Historical averages by tier
3. **Remaining turns heuristic**: Simple estimator (complex=5, routine=3, mechanical=1)
4. **5-minute cache TTL**: Standard Anthropic prompt cache behavior
5. **No mixed cache states**: Assumes cache is fully warm or fully cold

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
- `plugins/model-router/hooks/register.ts`: Strategy implementation
- `plugins/model-router/hooks/rubric.ts`: RouterStrategy type definition
- `evals/compare-strategies.mjs`: Multi-turn evaluation script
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
