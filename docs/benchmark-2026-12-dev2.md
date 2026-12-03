# Routing benchmark on real Claude Code sessions — Developer 2 (December 2026)

Second independent replay benchmark against `model-router` v0.1.x (`466ba39`), pairing with
[docs/benchmark-2026-12.md](./benchmark-2026-12.md) (Developer 1: 958 turns / 88 sessions) to
test whether the v0.1 findings hold on a very different usage profile (longer, heavier sessions
and heavy subagent usage) and to guide the **v0.2** design.

**Read this first.** Just like [docs/benchmark-2026-12.md](./benchmark-2026-12.md), the raw
session transcripts and replay scripts are not in this repository. They contain private prompt
text and stay on the machine they came from. This document publishes method and aggregate counts
only.

---

## Executive Takeaway

Across **728 real typed turns (28 main sessions, 8,219 API calls)** and **194 subagent runs**
(`$3,086.15` total list-equivalent spend), Developer 2's transcripts independently replicate every
structural issue identified in Developer 1's benchmark—and pinpoint where **zero-cache-penalty
savings** actually live:

1. **v0.1 as shipped never selected Haiku (`0 / 728` turns)**, sent **`50.4%` (`367/728`)** of
   turns to Opus, and cost **`+37.3%` more than always-Sonnet 5.5** (`$733.62` vs `$534.24`)—even
   though it saved **`-64.0%`** against the machine's historical Fable/Opus spend (`$2,039.26`).
2. **Real sessions grow very long and open with short prompts:** The top 6 sessions account for
   **68.4% of turns (`498/728`)** and **80.3% of API calls (`6,597/8,219`)**, growing to
   **800k–1.18M total context tokens** with almost no `/clear` commands. Opening Turn-1 prompts
   were short (`28–184` chars) and returned **`0` high-certainty judgments out of 28 sessions**
   (`0` high / `8` medium / `20` low).
3. **Turn-1-only Haiku routing is dangerous on long sessions:** A variant that locks Turn 1 onto
   Haiku on `mechanical + medium` (`v0.2c` below) appeared `-17.1%` cheaper than always-Sonnet
   (`$442.98`), but **100% of that saving came from one 76-turn, 2,207-API-call session (975k
   context) that opened with a 184-char mechanical prompt**—locking a massive session onto Haiku.
4. **Mid-session step-down still loses to prompt-cache rebuilds:** Stepping down mid-session
   (`v0.2d`) caused **91 model switches** and burned **`$83.84`** in cache rebuilds (`+24.0%` over
   always-Sonnet, only 9 Haiku turns).
5. **The biggest real-world savings have ZERO cache-rebuild penalty:**
   - **Admin Baseline (Sonnet 5.5 default, Fable gated):** `$2,039.26 → $534.24` (`-73.8%`,
     saving `$1,505.02`) on main sessions alone.
   - **Subagent Routing (194 subagents = `$1,046.89`, empty cache at spawn):** Routing read-only
     subagents (`38`) to Haiku (`$18.45 → $2.66`), bash-check subagents (`61`) to Sonnet/Haiku
     (`$79.82 → $7.92–$42.04`), and coding subagents (`95`) to Sonnet instead of Fable/Opus
     (`$948.63 → $357.90`) cuts subagent spend **`-60.5%` to `-65%` (`~$633–$678` saved)** with
     zero cache rebuilds and zero main-session lock-in.
   - **Live-verified `turn.step` `effort` modulation (`low` / `medium` / `high`):** Verified live
     on Claude Code `2.1.333` (`sonnet`), patching `effort` suppresses thinking tokens on `low`
     (`thinkingTok=0`) while preserving **100% of the prompt cache** across `low ↔ high` switches.

---

## Side-by-Side Comparison: Developer 1 vs. Developer 2 (1,686 Total Real Turns)

| Signal | Developer 1 (`benchmark-2026-12.md`) | Developer 2 (this study) | Convergent Finding |
| :--- | :---: | :---: | :--- |
| **Typed turns / sessions** | `958` / `88` | `728` / `28` (+ `194` subagents) | **1,686 total real turns** |
| **Actual historical models** | Mostly Sonnet 5.5 (~25% manual Opus) | `62.6%` Fable 5.2 / `37.4%` Opus 5.5 (`0%` Sonnet) | Baseline determines ROI vs. Admin Default |
| **Raw classifier tier mix** | `71%` mech / `21%` rout / `8%` comp | `69.1%` mech / `24.9%` rout / `6.0%` comp | Nearly identical classifier distribution |
| **Raw classifier certainty** | `2%` high / `18%` med / `79%` low | `2.6%` high / `13.5%` med / `83.9%` low | **~80–84% low certainty breaks `high`-only gates** |
| **Prompts `<= 60` chars** | `47%` (`90%` low certainty) | `64%` (`91.8%` low certainty) | Short conversational turns dominate |
| **Total context (`p10 / p50 / p90`)** | `78.7k / 146k / 301k` | `78.2k / 203.5k / 691k` *(Turn 1: `53k–68k`)* | Mid-session exceeds Haiku's `100k` 5× price cliff |
| **Uncached `input_tokens` (`p50 / max`)** | `2 / 18,865` | `4 / 8` | **v0.1's `24k` context ceiling was dead code** |
| **`v0.1` Haiku share** | `0.6%` | **`0.0%`** (`0 / 728`) | Haiku unreachable in v0.1 |
| **`v0.1` cost vs. Always Sonnet** | **`+21%`** | **`+37.3%`** (`-64.0%` vs actual Fable/Opus) | `routine + low → Opus` + lock-in inflates cost |
| **Step-down cache rebuild tax** | `$76–$78` (`+92%` vs Sonnet) | `$83.84` (`+24%` vs Sonnet) | Mid-session model switching burns prompt caches |

---

## Policy Replay Table (728 Main-Thread Turns, Live Haiku Classifier)

All 728 prompts were classified with `RUBRIC_PROMPT` + `buildClassifierPayload` via stripped
`claude -p --model haiku` (`$0.1544` total classifier spend, `$0.00021` / prompt, `0` unparsed)
and replayed with Claude Code `2.1.334` list prices plus 1-hour cache-rebuild pricing on model
switches:

| Policy | Haiku | Sonnet | Opus | Fable | Switches | Cls Calls | Cache Rebuild | Est. Cost | vs Actual | vs Sonnet |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **1. Actual historical (Fable/Opus)** | 0 | 0 | 272 | 456 | 0 | 0 | $0.00 | **$2,039.26** | `0.0%` | `+281.7%` |
| **2. Always Sonnet 5.5 (Admin Baseline)** | 0 | 728 | 0 | 0 | 0 | 0 | $0.00 | **$534.24** | `-73.8%` | `0.0%` |
| **3. v0.1 as shipped (thinking gate ON)** | 0 | 361 | 367 | 0 | 0 | 294 | $0.00 | **$733.62** | `-64.0%` | `+37.3%` |
| **4. v0.1 no thinking gate** | 0 | 107 | 621 | 0 | 12 | 80 | $9.70 | **$978.02** | `-52.0%` | `+83.1%` |
| **5. Turn-1/clear only (shipped rubric)** | 0 | 318 | 410 | 0 | 0 | 28 | $0.00 | **$821.21** | `-59.7%` | `+53.7%` |
| **6. Turn-1/clear + no low-rout→Opus + Haiku<100k** | 76 | 282 | 370 | 0 | 0 | 28 | $0.00 | **$634.02** | `-68.9%` | `+18.7%` |
| **7. Turn-1/clear + strict Opus + Haiku<100k** *(1 session = 76 Haiku turns)* | 76 | 652 | 0 | 0 | 0 | 28 | $0.00 | **$442.98** | `-78.3%` | `-17.1%` |
| **8. Step-down no gate (cache stress test)** | 9 | 666 | 53 | 0 | 91 | 665 | $83.84 | **$662.39** | `-67.5%` | `+24.0%` |

---

## Subagent Spend Breakdown (194 Subagent Runs = `$1,046.89`)

Subagents start with an **empty prompt cache** (`0` cache-rebuild cost on model selection) and
accounted for **34% of Developer 2's `$3,086.15` total spend**:

| Subagent Profile (by Tools Used) | Count | Actual Spend | If Sonnet 5.5 | If Haiku 5.5 |
| :--- | ---: | ---: | ---: | ---: |
| **Pure Read-Only** (`Read`/`Grep`/`Glob`/`Web*`, no `Bash`/`Edit`/`Write`) | `38` | `$18.45` | `$13.81` | **`$2.66`** (`-85.6%`) |
| **Check / Command Only** (`Bash` + reads, no `Edit`/`Write`) | `61` | `$79.82` | **`$42.04`** (`-47.3%`) | `$7.92` (`-90.1%`) |
| **Mutating Coding Workers** (`Edit` / `Write`) | `95` | `$948.63` | **`$357.90`** (`-62.3%`) | `$115.58` |
| **Total Subagents** | **`194`** | **`$1,046.89`** | **`$413.75`** (`-60.5%`) | **`$126.16`** |

---

## Live Verification: Replaying `model-router` v0.2 on the Exact Same 728 Turns + 194 Subagents

After implementing v0.2, all 728 real typed turns were re-classified live via `claude -p --model haiku`
using v0.2's `<previous_assistant_reply>` payload (`$0.2334` total, `0` unparsed) and replayed
through v0.2's exact `evaluateEffort`, `evaluateJudgment`, strategy engine, and hygiene-nudge logic:

### Impact of `<previous_assistant_reply>` on Classifier Quality (728 Real Turns)

| Signal | v0.1 Classifier (prompt alone) | v0.2 Classifier (`+ <previous_assistant_reply>`) | Delta |
| :--- | :---: | :---: | :---: |
| **`high` certainty** | `19` (`2.6%`) | **`104` (`14.3%`)** | **5.5× increase** |
| **`medium` certainty** | `98` (`13.5%`) | **`309` (`42.4%`)** | **3.1× increase** |
| **`low` certainty** | `611` (`83.9%`) | **`315` (`43.3%`)** | **`-40.6 pp`** |
| **Short prompts (`<= 60` chars) returning `low`** | `428/466` (`91.8%`) | **`219/466` (`47.0%`)** | **`-44.8 pp`** |
| **Raw tier mix (`mech` / `rout` / `comp`)** | `69.1%` / `24.9%` / `6.0%` | **`40.5%` / `47.5%` / `12.0%`** | Far fewer misclassified short follow-ups |

### v0.1 vs. v0.2 End-to-End Replay (728 Main Turns + 194 Subagents)

| Policy | Haiku | Sonnet | Opus | Effort (`L / M / H`) | Switches | Rebuild | Main Cost | vs Sonnet | Main + Subagents (vs `$3,086`) |
| :--- | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: |
| **Actual historical (Fable/Opus)** | 0 | 0 | 272 *(+456 Fable)* | — | 0 | `$0.00` | `$2,039.26` | `+281.7%` | `$3,086.16` (`0.0%`) |
| **Always Sonnet 5.5 (Admin Baseline)** | 0 | 728 | 0 | `0 / 728 / 0` | 0 | `$0.00` | `$534.24` | `0.0%` | `$947.99` (`-69.3%`) |
| **v0.1 as shipped (thinking gate ON)** | 0 | 361 | 367 | — | 0 | `$0.00` | `$733.62` | `+37.3%` | `$1,136.22` (`-63.2%`) |
| **v0.2 `subagents-only`** | 0 | 728 | 0 | `0 / 728 / 0` | 0 | `$0.00` | **`$534.24`** | **`0.0%`** | **`$936.84` (`-69.6%`)** |
| **v0.2 `balanced` (NEW DEFAULT)** | 0 | 728 | 0 | **`185 / 464 / 79`** | **0** | **`$0.00`** | **`$534.44`** *(est. `$524.68` w/ low-effort trim)* | **`0.0%`** *(`-1.8%` w/ trim)* | **`$937.04` (`-69.6%`)** |
| **v0.2 `aggressive`** | 3 | 480 | 245 | `56 / 384 / 288` | 3 | `$0.81` | `$594.81` | `+11.3%` | `$997.41` (`-67.7%`) |

- **`balanced` (default) saves `~$199` (`-27.1%`) vs. v0.1** on main sessions alone, eliminates mid-session cache rebuilds (`$0.00`), puts **`25.4%` (`185/728`)** of turns on `effort: "low"` and **`10.9%` (`79/728`)** on `effort: "high"`, and saves **`$2,149` (`-69.6%`)** combined with subagent routing (`$937.04` vs `$3,086.16`).
- **Active hygiene nudges** fired on **`7/28` sessions** for Turn-1 startup bloat (`> 100k` tokens) and **`19/28` sessions** for runaway context (`>= 200k` tokens or `25` turns).
- **`aggressive`** cut v0.1's `+37.3%` inflation down to `+11.3%` (`$594.81`) with only `$0.81` in cache rebuilds across 3 clean Turn-1 Haiku starts (`totalContextTokens < 100k` cleanly prevented long-session Haiku lock-in).

---

## How Both Benchmarks Shaped `model-router` v0.2

Every change in **v0.2.0** directly addresses a finding confirmed across both developers:

1. **Default `strategy: "balanced"` (zero main-thread cache rebuilds):** Holds the main session on
   the baseline model (`Sonnet`), dynamically modulates cache-safe `turn.step` `effort`
   (`low` / `medium` / `high`), promotes Turn-1 mutating `risk_action` to `Opus` only at a
   zero-cache-penalty boundary, and routes cache-cold subagents aggressively.
2. **Optional `strategy: "subagents-only"` and `strategy: "aggressive"`:** Lets teams choose zero
   main-thread classification (`subagents-only`) or opt into full Turn-1 Haiku/Sonnet/Opus main-thread
   model switching (`aggressive`).
3. **Removed `routine + low certainty → Opus` inflation:** Ambiguous turns stay on `Sonnet` /
   `medium` effort instead of locking sessions onto Opus.
4. **Fixed `totalContextTokens` (`input + cacheRead + cacheWrite`) & `100,000`-token Haiku cliff:**
   Replaces v0.1's dead `usage.input_tokens < 24_000` check with real total context tracking.
5. **Conversational `<previous_assistant_reply>` context:** Passes the sanitized last 1,000 chars
   of the previous assistant reply to the classifier so short follow-ups have a referent.
6. **Active Context-Hygiene Nudges:** Non-blocking one-time-per-window `$.ui.log` + telemetry nudges
   for Turn-1 startup bloat (`> 100k`), runaway context (`>= 200k` or `25` turns), and Haiku
   long-context cliff (`>= 100k` or `6` Haiku turns), resetting cleanly on `/clear`.
