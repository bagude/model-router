# Local Pre-Classifier Evaluation Results

Reproduce every number below with `node evals/eval-local-classifier.mjs`.

## Summary

`enableLocalPreClassifier` (off by default) lets `tryLocalClassify()` label a prompt `mechanical` without calling Haiku. It does so only when the **whole prompt** is one small mechanical action. It saves little, by design.

| Dataset | Result |
| --- | --- |
| `evals/dataset.jsonl` (42 rows, the dataset the first version was tuned on) | 1 of 42 prompts classified locally (2.4%); 1 of 1 correct; 0 under-routed |
| `evals/classifier-accuracy-dataset.jsonl` (188 rows, held out: not written for this classifier) | 13 of 37 mechanical rows classified locally; 0 of 151 non-mechanical rows classified locally |

Before the rework the same script reported 10 of 42 classified locally (23.8%, 10 of 10 correct) on the 42-row dataset. Those numbers came from a rule that labelled any 80-119 character prompt containing a common verb (`fix`, `add`, `update`, ...) as mechanical, and from patterns that matched a fragment of a larger request. They did not hold up: routine and complex requests such as "Add cursor pagination to the users endpoint and update the client and its unit tests to match" were routed as mechanical. The 42-row dataset was too small and too close to the rules to show it. The held-out dataset and the regression tests in `plugins/model-router/tests/local-classifier.unit.mjs` and `plugins/model-router/tests/router.test.ts` now guard against it.

## What counts as evidence

A local `mechanical` decision needs positive evidence that the entire request is one small action. A keyword, or a matching fragment inside a longer request, is not evidence.

1. The prompt is a single line of at most 160 characters, with no code fence and no question mark.
2. It starts with one action from a short list: typo fix, rename of one named function/variable/constant, import sort, format a named file, add a semicolon/newline/trailing comma, change `const` to `let`, swap quote style, add a JSDoc/TODO comment for one named thing, add type annotations, extract one numbered magic number into a named constant, "where is X defined", list exported functions.
3. After the action, only locators may remain: file paths, `line N`, quoted strings, `<name> function`, and a few connecting words (`in`, `at`, `the`, `to`, `should be`, ...). Any other word means we do not know what the rest of the request asks for, so the prompt goes to Haiku.
4. The earlier guards still apply and run first: session ratchet (complex or routine), context over 100k tokens, vague prompts, risk keywords (IAM, auth, secrets, billing, production, deploy, ...), distributed-system keywords. Mechanical also requires under 25k context tokens.

Everything else is deferred to Haiku (`default_defer_to_haiku`).

## 42-row dataset (`evals/dataset.jsonl`)

- Classified locally: 1 (2.4%); deferred: 41 (97.6%)
- Accuracy when classified: 1 / 1; under-routed: 0
- Mechanical rows: 1 of 14 classified locally. Most of the rest contain risk keywords in their text or extra clauses.
- Routine: 0 of 12 classified locally. Complex: 0 of 16.
- Classifier-only cost saving: 2.4% (the script's per-call estimate; about $0.00008 on 42 prompts). Latency saving: 2.4% (the script assumes 1.5 s per Haiku call; this is an estimate, not a measurement).

## Held-out dataset (`evals/classifier-accuracy-dataset.jsonl`, 188 rows)

- Of the 37 mechanical rows, 13 are classified locally; 24 still go to Haiku.
- Of the 151 non-mechanical rows, 0 are classified locally.

The same check runs as a test (`npm run test:unit`) at 5000 and at 0 context tokens, and fails with the offending ids if any non-mechanical row is labelled mechanical.

## Limits of these numbers

- 188 and 42 rows are small. 0 of 151 means no failure was found, not that none exists.
- The local rate depends on how many real prompts are one short action. On the datasets here that is a small share, so the option saves little classifier cost. Whether it is worth enabling is the operator's call.
- Cost and latency figures are estimates from `evals/pricing.mjs` and an assumed 1.5 s per call.

## Telemetry

With the option off, no `local_pre_classifier*` attributes are emitted. With it on, metrics carry `local_pre_classifier_enabled`, `local_pre_classifier_skipped` and `local_pre_classifier_reason`, and a locally classified turn has `reason` = `local_pre_classifier`. All values are within the collector bound (36 characters of letters, digits, `_`, `-`).

## Running the eval

```bash
node evals/eval-local-classifier.mjs
npm run test:unit
claude plugin test plugins/model-router
```
