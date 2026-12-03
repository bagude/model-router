# Routing benchmark on real Claude Code sessions (December 2026)

What model-router v0.1.x would pick on one developer's real Claude Code sessions, what that
would cost, and which parts of the policy decide it. Decisions only: no session was rerun on the
picked model. Run 2026-12-02 against `main` at `466ba39`.

**Read this first.** The dataset and the benchmark scripts are not in this repository. The
transcripts hold private prompt text, so they stay on the machine they came from, and the scripts
live beside them. This document gives the method and aggregate counts only. You can review it
and check its claims against the router's code here, but you cannot rerun it from this repo.

## Conclusion

As shipped, the router almost never uses Haiku, sends about a third of prompts to Opus (mostly
through lock-in), and costs an estimated 16-21% more than leaving Sonnet 5.5 as the default.
Changing the classifier helps the classification but not the cost. Switching models mid-session
costs more in cache rebuilds than a cheaper model saves, because most of a session's cost is
reading its cached context.

The next experiment worth running (untested): route only where a switch is free (the first
prompt of a session, subagent spawns, and after `/clear`), with no mid-session switching, and
stop Opus from locking the rest of a session.

## Data and method

**Source.** Every main-thread transcript under `~/.claude/projects/*/*.jsonl` on one machine,
2026-09-15 to 2026-12-02 (snapshot `2026-12-02-173426`).

**Turns.** One record per turn: a user message that is not a tool result, up to the next one.
Each turn carries what it took: API calls (deduped by `message.id`, since assistant records
repeat once per content block), tokens by model, tool calls, files edited, the context of its
first and last request, and the end of the previous assistant reply.

- Who started the turn comes from `turnOrigin` / `origin.kind`: `human` (typed), `peer` (another
  session), `scheduled`, task slash commands, and excluded kinds (task notifications, host
  messages, `!` shell lines, session controls such as `/compact` and `/model`).
- Resumed sessions write earlier records into the same file again: deduped by `uuid`. Forked
  sessions copy the parent's records into a new file: deduped by the starting uuid, keeping the
  copy with the most API calls. Without this, about a fifth of typed prompts counted twice.
- Messages queued mid-turn are attached to their turn, not counted as turns.

**Counts.** 3,424 turns, 2,969 eligible (human 2,558, peer 330, scheduled 44, slash 37). Only
typed (`human`) prompts drive the replay below. Human and peer turns are never added: when one
session hands another a task, both count the same work.

**Split.** About 20% of sessions are held out as `test` by a hash of the session id, so a
session and its forks fall on one side: 2,445 train / 524 test eligible turns.

**Replay, step 1: classify.** Each typed prompt is sent as the mod sends it (`RUBRIC_PROMPT`
plus `buildClassifierPayload` from `hooks/policy.ts`) to `claude -p --model haiku`, stripped
down (no tools, MCP servers, project settings or saved session), and parsed with
`parseClassifierJson`. `haiku` resolved to `claude-haiku-5-5`. About $0.0004 and 4-5 seconds
per prompt; 0 unparsed replies.

**Replay, step 2: decide.** Each session is replayed in order through the router's rules,
mirroring `hooks/register.ts`: control commands (`/clear` resets, `/model` locks), inline pins,
resumed or forked sessions start locked, locked or already-complex sessions are not classified
(`register.ts:364`), short approvals keep the tier (`isShortApproval`), `evaluateJudgment`
(`policy.ts:202`) turns a judgment into a candidate, `maxTier` ratchets up only
(`register.ts:401`), and an escalation is deferred once the session has thinking history
(`register.ts:404`). The replay assumes routine and complex turns think and Haiku turns do not.

**Samples.** Three, and each number below names its own:

| Sample | Prompts | Sessions | Used for |
| :--- | ---: | ---: | :--- |
| A. test split, all eligible typed prompts | 443 | 48 | the router as shipped, held out |
| B. train + test, every prompt classified so far | 958 | 88 | the router as shipped, larger sample (nothing was tuned for it) |
| C. 40 random train sessions | 515 | 40 | the classifier variant and the step-down rules; **train only, never checked on test** |

## The router as shipped

| | Sample A (test) | Sample B (all) |
| :--- | ---: | ---: |
| Classifier alone: mechanical / routine / complex | 70% / 21% / 9% | 71% / 21% / 8% |
| Router picks: Haiku / Sonnet / Opus | 1% / 60% / 39% | 0.6% / 65.7% / 33.7% |
| Sessions that reach Opus | 19 of 48 (17 on the first prompt) | 27 of 88 |
| Prompts after a session reaches Opus (held there) | 154 (35%) | 296 (31%) |

With the thinking gate off (`allowCrossModelThinkingSwitch: true`), Opus rises to 83% of
sample A: the gate is what keeps escalations from compounding.

Reasons for each pick, sample B: classified 504, already on Opus 296, escalation deferred by the
thinking gate 129, short approval 9, locked by `/model` 8, resumed session locked 6, escalated 6.

### Why Haiku is almost never picked

`evaluateJudgment` keeps a prompt on Haiku only if the judgment is mechanical with **high**
certainty, local scope, no structural-complexity words, a prompt under 1,500 characters, and
`lastInputTokens` under 24,000.

1. **Certainty.** In sample A, 288 of 309 mechanical judgments were not high-certainty. In
   sample B, 548 of 684 were low. Short follow-ups drive it: prompts of 60 characters or less are
   47% of sample A, and 187 of those 208 came back low-certainty. The classifier sees the prompt
   alone, so a reply like "Yes, do it" has no referent.
2. **Session state.** Once a session's tier is routine it never comes back to mechanical, and
   once it is complex it is never classified again.
3. **The context ceiling never triggers.** `lastInputTokens` is `usage.input_tokens`
   (`register.ts:515-523`), which with prompt caching is only the uncached part. Across 2,558
   eligible typed prompts, the first request's uncached input was 2 tokens at the median (max
   18,865), while total context was 78.7k at p10, 146k at p50, 301k at p90 (smallest in sample
   B: about 35k; largest single request: 828k). Read as total context, the 24k ceiling would
   rule out Haiku on every turn. `claude-haiku-5-5` has a 1M window, so fitting is not the
   issue; its price is ($0.50 / $2.50 per MTok above 100k-token prompts, versus $0.10 / $0.50
   below), and most turns are above 100k.

### Picks do not track turn size

Sample B, share of prompts sent to Opus by how many API calls the turn took: 1-2 calls 32%,
3-6 calls 34%, 7-15 calls 36%, 16-40 calls 39%. Turn size was measured on the model that really
ran (mostly Sonnet 5.5, the default), so it is a proxy for difficulty, not a label.

## Experiment 1: classifier that sees the previous reply (sample C, train only)

Same rubric plus one paragraph saying that `<previous_assistant_reply>`, when present, is data
used only to understand what a short follow-up refers to. The payload adds the last 1,000
characters of the previous assistant reply, passed through `sanitizeForClassifier`.

| | Shipped classifier | With previous reply |
| :--- | ---: | ---: |
| Certainty high / medium / low | 2% / 18% / 79% | 12% / 52% / 36% |
| Low certainty on prompts of 60 chars or less | 238 of 265 | 109 of 265 |
| Mechanical / routine / complex | 73% / 20% / 7% | 48% / 42% / 10% |
| Median API calls of mechanical prompts | 3 | 2 |
| Mechanical prompts in turns of 16+ calls | 19 | 4 |
| Router picks Haiku / Sonnet / Opus | 1% / 70% / 29% | 1% / 79% / 19% |
| Sessions that reach Opus | 8 | 11 |
| Prompts after Opus is reached | 142 | 88 |
| Cost per classification | $0.00038 | $0.00049 |

The tiers track turn size better, and fewer prompts end up on Opus. Haiku does not move: 25
prompts now pass every Haiku condition (7 before), and 21 of them stay on Sonnet because the
session's tier only ratchets up. Deferred escalations rise from 79 to 132.

## Experiment 2: letting the tier step down (sample C, train only)

Rules the mod does not have, added to the replay. Short approvals keep the tier in all of them.

- `step_down`: the tier follows the classifier down as well as up, and complex sessions keep
  being classified. The thinking gate applies to any switch, down included.
- `step_down_no_gate`: the same with the gate off.
- `step_down_damped_no_gate`: step down only after two lower judgments in a row, gate off.

**Cost model.** Each typed-prompt turn's recorded tokens (input, cache read, cache write,
output) are priced on the model the rule picked. On a model switch, the new model has no cached
context: the first request's cached prefix is billed as a cache write instead of a cache read,
less any prefix still warm on that model from earlier in the session (1-hour TTL). Prices per
MTok, from the API reference bundled with Claude Code 2.1.334: Sonnet 5.5 $2 in / $0.10 cache
read / $10 out; Opus 5.5 $4 / $0.20 / $20; Haiku 5.5 $0.10 / $0.50 out up to 100k-token prompts,
$0.50 / $2.50 above; cache writes 2x input (1-hour TTL). Haiku's cache-read price is not listed;
0.1x input is assumed. "Always Sonnet" is the old behavior: the default model, never switched.

| Rule | Classifier | Haiku | Sonnet | Opus | Switches | Est. cost | Of which cache rebuilds | vs always Sonnet |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| always Sonnet | - | 0 | 515 | 0 | 0 | $143.27 | $0 | 0% |
| as shipped | shipped | 3 | 362 | 150 | 3 | $173.50 | $0.94 | +21% |
| as shipped | previous reply | 4 | 412 | 99 | 3 | $166.14 | $1.18 | +16% |
| no thinking gate | shipped | 3 | 95 | 417 | 19 | $280.22 | $19.64 | +96% |
| no thinking gate | previous reply | 4 | 73 | 438 | 21 | $286.78 | $17.67 | +100% |
| step_down | shipped | 3 | 362 | 150 | 3 | $173.50 | $0.94 | +21% |
| step_down | previous reply | 4 | 412 | 99 | 3 | $166.14 | $1.18 | +16% |
| step_down_no_gate | shipped | 13 | 371 | 131 | 180 | $274.90 | $76.25 | +92% |
| step_down_no_gate | previous reply | 37 | 306 | 172 | 216 | $274.40 | $77.83 | +92% |
| step_down_damped_no_gate | shipped | 3 | 297 | 215 | 123 | $285.43 | $62.24 | +99% |
| step_down_damped_no_gate | previous reply | 13 | 243 | 259 | 136 | $281.68 | $59.89 | +97% |

- With the gate on, step-down changes nothing: every step-down is deferred (84-102 prompts).
- With it off, Haiku reaches 7% of prompts, but sessions switch 216 times, and cache rebuilds
  (about $78) cost about as much as the Opus time saved against `no_gate`.
- Every rule costs more than leaving Sonnet as the default, mainly because of Opus picks.

This matches the README's case for the ratchet (downgrades break prompt caches). The README's
other case, thinking-signature 400s, may be dated: the bundled API reference says thinking blocks
a model cannot read are dropped, unbilled, after a model switch. Not checked in Claude Code.

## Open questions and limits

- **No ground truth.** Nothing here says which model a turn needed. A turn that went fine on
  Sonnet does not show Haiku would have managed it. A hindsight label (prompt plus what the turn
  took, judged after the fact) would let the router's prompt-only call be scored.
- **Costs are estimates.** Tokens were recorded on the model that ran, mostly Sonnet. Another
  model would have used different numbers of tokens and turns, and Haiku 5.5 uses a different
  tokenizer. Turns between typed prompts (peer, scheduled) are not priced.
- **The actual model mix was not priced.** The comparison point is always-Sonnet. The developer
  chose Opus by hand for about a quarter of these prompts, and that real spend was not costed.
- **Haiku 5.5 thinks by default.** `docs/architecture.md` notes `thinking: false` may be
  ignored by Haiku. If so, Haiku turns also create thinking history, and the gate would hold a
  session on Haiku when a later prompt should escalate. The replay does not model this; with
  Haiku at about 1% of picks it changes little here.
- **Experiments 1 and 2 are train-only.** Check any rule chosen from them on the test split
  before relying on it.
- **Untested next experiment:** route only at session start, subagent spawn and `/clear`, with
  no mid-session switching and no Opus lock-in; score it with the same cost model.
