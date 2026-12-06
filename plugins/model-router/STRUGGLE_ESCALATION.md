# Struggle Escalation (experiment)

An opt-in experiment, off by default. While a session's main thread is running on Haiku, it
counts signs that Haiku is struggling and, at the end of a turn, moves the session to Sonnet
when the signs add up. **Whether this helps is unmeasured.** No command in this repository
estimates its cost or benefit; the tests below check that the mechanism does what is described
here, not that the policy is a good one.

## Configuration

```json
{ "pluginConfigs": { "model-router": { "options": { "enableStruggleEscalation": true } } } }
```

`enableStruggleEscalation` (boolean, default `false`). With it off, no struggle code runs: no
counting, no switching, no struggle telemetry, and `tool.call` is passed straight through.

## Reach: when it can act

The check runs at `turn.complete` and only after a turn that ran on Haiku. So it can act only
in a session whose main thread is on Haiku:

- under `strategy: "aggressive"`, when the classifier sent the work to Haiku; or
- under the default `strategy: "balanced"`, only when the session's own base model is Haiku
  (balanced never switches the main model to Haiku itself).

In a session on Sonnet or Opus the option does nothing. It never moves a session to Opus, and
it never acts on a session the user has pinned (`#haiku`, `#sonnet`, `#opus`), set with
`/model`, or resumed. `mode: "off"` disables it. In `shadow` mode it records what it would
decide without applying it.

## Signals

All counters are per session and reset on `/clear` and on session start.

| Signal | Counted when | Weight |
| :--- | :--- | :--- |
| Tool error | A non-Agent tool call's outcome is an error (see below) and it is not a failing test run | 1.0 each |
| Consecutive tool error | A failed call directly follows another failed call | 2.0 each |
| Test failure | A shell call (`Bash` / `PowerShell`) whose command is a test run (`npm test`, `node --test`, `pytest`, `go test`, `cargo test`, `jest`, `vitest`, ...) has an error outcome | 1.5 each |
| User correction | A prompt that opens by rejecting the previous result, sent after a reply of more than 50 characters | 2.0 each |
| File churn | An edit tool (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) has succeeded 3 or more times on one file path | 1.0 per such file |
| Abort | A turn completes with `isAborted` | 3.0 each |

How the real event shapes are read:

- `await next(e)` in a `tool.call` handler returns an outcome `{ result, deny?, isError? }`.
  An outcome is an error when it has `deny`, or `isError: true`, or its `result` object has
  `isError` / `is_error`, `interrupted`, `timedOutAfterMs`, or a non-zero `exitCode`. A
  background acknowledgement (`backgroundTaskId`) is not an error. A non-zero exit that the
  shell tool already explained with `returnCodeInterpretation` (for example grep finding no
  match) is not counted either; that last rule is not confirmed against a live session.
- Parameters are read flat from the event (`e.command`, `e.file_path`, as Claude Code 2.1.333+
  sends them) or from `e.input` (older and mock harnesses).
- Test runs are recognised by the command text, never by the tool name.
- A correction is a rejection, not a request. It must open with something like "no", "that's
  wrong", "that didn't work", "still failing", "undo that" or "try again". A new request that
  merely contains `fix`, `retry`, `instead` or `actually` is not a correction.

## Policy

After a Haiku turn, the session escalates when **either**

1. the weighted score is at least **5.0**, or
2. at least **3 distinct signal types** have reached their threshold. The types are tool errors
   (3 errors, or 2 in a row), test failures (2), user corrections (2), file churn (1 file) and
   aborts (1). Consecutive errors are not a separate type. Given the weights, reaching three
   types always also reaches 5.0, so in practice rule 1 decides; rule 2 is kept as stated.

and it is not within the **3-turn cooldown** after the last escalation or deferral.

On escalation the main thread's tier becomes `routine` (Sonnet) with effort `medium`, starting
with the next step. One abort, one churned file, or two corrections alone do not escalate.

## Thinking-history gate

Like every other upward move in this router, an escalation is **deferred** when the
conversation has thinking history and `allowCrossModelThinkingSwitch` is `false`. The model
stays on Haiku; effort is raised to `high` for the next turn; a notice is logged; and an
`escalation_blocked_thinking` metric with reason `struggle_thinking_lock` is emitted. The
cooldown applies to the deferral too, so the notice does not repeat every turn. Run `/handoff`
and `/clear` to switch models cleanly.

## Telemetry

Metadata only. Every string value is a single token of letters, digits, `_` and `-` of at most
36 characters, so the collector does not redact it; detail goes in numeric fields.

- `struggle_escalation`: `fromTier`, `toTier`, `modelRequested`, `reason` (`score_threshold` or
  `signal_types`), `struggleScore`, `signalTypeCount`, `toolErrorCount`,
  `consecutiveToolErrors`, `testFailureCount`, `userCorrectionCount`, `fileChurnCount`,
  `abortCount`.
- `struggle_detected_no_escalation`: the same counts, `reason: below_threshold`, emitted after a
  Haiku turn when some score exists but the policy did not fire (including during cooldown).
- `escalation_blocked_thinking` (existing event) with `reason: struggle_thinking_lock`.

## Tests

- `tests/struggle-detection.unit.mjs` (in `npm run test:unit`): the detectors and the policy,
  including a held-out check that none of the 188 prompts in
  `evals/classifier-accuracy-dataset.jsonl` is classed as a correction.
- `tests/struggle-escalation.test.ts` (in `claude plugin test`, via `npm run test:mod`):
  whole sessions through the hooks, each asserting the model the next `turn.step` receives.
  Positive: failed attempts plus a rejection; failing tests plus churn plus a correction;
  consecutive shell errors; balanced with a Haiku base. Negative: smooth session, single abort,
  ordinary requests, pinned model, option off, non-Haiku base, thinking-history deferral and its
  cooldown.

## Not done

- No measurement of cost, quality or user satisfaction. Weights and thresholds are unvalidated.
- Signals do not decay; they reset only on `/clear` or a new session.
- Sonnet to Opus escalation is not implemented.
