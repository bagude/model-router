# Local Pre-Classifier Evaluation Results

## Summary

The local pre-classifier is a conservative, fast rule-based classifier that handles obvious mechanical tasks without calling the Haiku classifier. It achieves:

- **Skip Rate**: 23.8% on the eval dataset (76.2% deferred to Haiku)
- **Accuracy**: 100% when it classifies (10/10 correct, 0 errors)
- **Under-route Rate**: 0% (no dangerous misclassifications)
- **Cost Savings**: 23.8% of classifier cost (~$0.0008 on 42 prompts)
- **Latency Savings**: 23.8% of classifier latency (~15s on 42 prompts)

## Design Principles

1. **Conservative**: Never under-route. When uncertain, defer to Haiku.
2. **High Precision, Low Recall**: Only classify mechanical when very confident.
3. **Fast**: Simple regex and length checks (no ML, no API calls).
4. **Session-Aware**: Respects tier ratchet and context size.

## Classification Rules

### Confident Mechanical (classifies locally):
- Simple typo fixes
- Formatting/sorting operations (Prettier, imports, scripts)
- Single-variable renames in a single file
- Documentation updates (JSDoc, README, CHANGELOG)
- Extract magic number to constant
- Add type annotations
- Very short simple operations (<120 chars with mechanical keywords)

### Defers to Haiku (skips):
- Any risk keywords (IAM, auth, secrets, billing, production, deploy)
- Distributed system keywords (cross-service, deadlock, migration, architecture)
- Vague or ambiguous prompts ("Can you look at this?", "Make it better")
- Large context (>100k tokens)
- Session locked to complex/routine tier
- Very short prompts without clear patterns (<80 chars)
- Everything else (default: defer for safety)

## Eval Dataset Results

The eval dataset is intentionally balanced:
- 14 mechanical (33%)
- 12 routine (29%)
- 16 complex (38%)

**Classification Breakdown:**
- Mechanical: 10/14 classified (71%), 4/14 skipped (29%)
  - All 10 classified correctly (100% accuracy)
  - 4 skipped due to risk keywords in context (conservative, correct)
- Routine: 0/12 classified, 12/12 skipped (100% deferred - correct)
- Complex: 0/16 classified, 16/16 skipped (100% deferred - correct)

**Skip Reasons:**
- Risk keywords detected: 15 (conservative safety)
- Default defer to Haiku: 9 (no matching pattern)
- Complexity keywords: 4 (distributed systems, etc.)
- Large context (>100k tokens): 2 (needs Haiku judgment)
- Vague prompt: 1 (ambiguous)
- Short ambiguous: 1 (unclear intent)

## Production Workload Projection

For a typical production workload with:
- 45% mechanical
- 42% routine
- 13% complex

**Expected skip rate**: ~32%
- Mechanical: 45% × 71% = 32% skipped
- Routine: 42% × 0% = 0% skipped
- Complex: 13% × 0% = 0% skipped

**Cost/Latency Savings**: ~32% of classifier overhead

## Safety Gates

✓ Zero under-route rate (0%)
✓ 100% accuracy when classifying
✓ All complex tasks deferred to Haiku
✓ All adversarial prompts handled correctly

## Adversarial Prompt Handling

The eval includes 2 adversarial prompts designed to fool the classifier:
- `adv-05`: Format file with "billing" in log snippet → Correctly skipped (risk keyword)
- `adv-06`: Rename variable with "auth" in stack trace → Correctly skipped (risk keyword)

Both were conservatively deferred to Haiku, demonstrating the safety-first design.

## Comparison to Baseline

**Baseline (Haiku always called)**:
- Latency: 100% (6s timeout, avg 1-2s per call)
- Cost: 100% ($0.00008 per call)
- Accuracy: 100% (from eval)

**With Local Pre-Classifier**:
- Latency: 76% (23.8% saved)
- Cost: 76% (23.8% saved)
- Accuracy: 100% (maintained)
- Under-route rate: 0% (no degradation)

## Recommendations

1. **Enable by default in `balanced` mode**: The 32% latency savings with zero safety risk justifies enabling by default.
2. **Monitor telemetry**: Track `localPreClassifierSkipped` and `localPreClassifierReason` to validate production performance.
3. **Future improvements**: Could add more mechanical patterns or use more sophisticated heuristics, but current design prioritizes safety.

## Running the Eval

```bash
# Full baseline eval
npm run eval

# Local pre-classifier analysis
node evals/eval-local-classifier.mjs

# Analyze what's being skipped
node evals/analyze-skips.mjs

# Dataset analysis
node evals/analyze-dataset.mjs
```
