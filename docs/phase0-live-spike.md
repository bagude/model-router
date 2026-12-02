# Phase 0 Live Headless Spike — Empirical Results

This report summarizes live headless runs of `plugins/model-router` executed against Anthropic's live API using **Claude Code `2.1.333`** (`--plugin-dir plugins/model-router --output-format stream-json --verbose --include-hook-events`).

Reproduce these measurements anytime on your own machine with:

```bash
npm run spike:live
```

Raw machine-readable output is stored in [`evals/phase0-live-results.json`](../evals/phase0-live-results.json).

---

## 1. Live Single-Turn Routing & Pinning

All scenarios started from a `claude-fable-5-2` session with `--tools ""` and a concise system prompt to isolate model routing and classifier overhead cleanly:

| Scenario | Prompt Summary | Routed Model | UI Router Log | Haiku Classifier Called? | API Errors | Wall Time | Real Cost |
| :--- | :--- | :--- | :--- | :---: | :---: | ---: | ---: |
| **A. Mechanical** | Rename `foo` → `bar` in 2-line JS snippet | `claude-haiku-5-5` | `[model-router] haiku (mechanical)` | Yes | `0` | `3.1 s` | **`$0.0003`** |
| **B. Routine** | Write `paginateCursor` TS helper + 3 unit test cases | `claude-sonnet-5-5` | `[model-router] sonnet (routine)` | Yes | `0` | `4.7 s` | **`$0.0083`** |
| **C. Complex / Risk** | Update prod AWS IAM deploy role policy | `claude-opus-5-5` | `[model-router] opus (complex)` | Yes | `0` | `7.5 s` | **`$0.0181`** |
| **D. Passive Risk Keyword** | Fix typo `"billling"` → `"billing"` in unit test mock | `claude-haiku-5-5` | `[model-router] haiku (mechanical)` | Yes | `0` | `4.5 s` | **`$0.0003`** |
| **E. Inline `#opus` Pin** | `#opus Reply with only the word OK.` | `claude-opus-5-5` | `[model-router] pinned to opus (complex)` | **No (`0`)** | `0` | `1.6 s` | **`$0.0078`** |

**Highlights:**
- **Scoped risk precision:** Scenario D kept a unit-test typo mentioning `"billing"` on **Haiku** (`$0.0003`) while Scenario C escalated a real production IAM policy mutation to **Opus** (`$0.0181`).
- **Zero-overhead pins:** Scenario E bypassed Haiku completely (`modelUsage` billed only `claude-opus-5-5`).

---

## 2. Live Multi-Turn Escalation & Prompt Cache Reuse

Executed in a single live `--input-format stream-json` session (`allowCrossModelThinkingSwitch: true`):

| Turn | Prompt | Executed Model | Thinking | Cache Read Tokens | API Errors | Cumulative Cost |
| :---: | :--- | :--- | :---: | ---: | :---: | ---: |
| **1** | *"Where would a `retryBackoffMs` helper normally live?"* | `claude-haiku-5-5` | No | `0` | `0` | `$0.0010` |
| **2** | *"Checkout deadlocks under load across two services. Redesign queue."* | `claude-opus-5-5` *(escalated)* | Yes | `0` | `0` | `$0.0466` |
| **3** | *"Yes, do it — state only step 1 in one short sentence."* | `claude-opus-5-5` *(0 ms pre-router)* | Yes | **`4,774`** | `0` | `$0.0530` (`+$0.0064`) |

With the default conservative setting (`allowCrossModelThinkingSwitch: false`):
- When Turn 1 (`claude-haiku-5-5`) emitted an adaptive thinking block, Turn 2 cleanly triggered the safety gate (`Escalation to opus deferred due to active thinking history. Run /handoff + /clear to switch models cleanly.`) with `0` API errors and `3,293` cache-read tokens.

---

## 3. Live `pluginConfigs` Kill Switch & Mode Verification

Verified live with `--model sonnet` and `--settings '{"pluginConfigs": {"model-router@inline": {"options": {"mode": ...}}}}'`:

| Mode | Assistant Model | Models Billed (`modelUsage`) | UI Router Log | Verified Behavior |
| :--- | :--- | :--- | :--- | :--- |
| **`off`** | `claude-sonnet-5-5` | `["claude-sonnet-5-5"]` | `[]` | Instant kill switch; `0` Haiku classifier calls |
| **`shadow`** | `claude-sonnet-5-5` | `["claude-haiku-5-5", "claude-sonnet-5-5"]` | `[]` | Silent classification & telemetry; live model untouched |
| **`live`** | `claude-sonnet-5-5` | `["claude-haiku-5-5", "claude-sonnet-5-5"]` | `["[model-router] sonnet (routine)"]` | Active routing + transcript notice |

---

## 4. FinOps Takeaways & Caveats Before Deploying to an Org

1. **The Sonnet Baseline Paradox:**
   - Against an **Opus/Fable-heavy baseline** (e.g. 50/50 Sonnet–Opus), offline + live benchmarks project **~30–36% net savings**.
   - Against a **100% Sonnet baseline**, auto-escalating ~15% of complex prompts *up* to Opus can increase spend unless Haiku offsets it without extra retry loops.
   - **Action:** Always export **Admin Console Analytics spend by model (Phase 1)** and soak **Phase 2 Admin Baseline** first so the router proves genuine incremental ROI.
2. **Startup Context Bloat Is a Co-Equal Cost Lever:**
   - On a workstation with 9 MCP servers, 210 tools, and 15 plugins loaded globally, Turn 1 wrote **302,335 cache-creation tokens** (`$0.30` on Haiku vs ~$3+ on Opus/Fable)—compared to **986 tokens** (`$0.0003`) in a lean session.
   - **Action:** Pair model routing with **project-scoped MCP/plugin hygiene** and `/handoff` + `/clear` discipline.
3. **Real Multi-Step Agentic Coding Still Needs Pilot Validation:**
   - Single-turn `--tools ""` probes verify mechanics, latency, and kill switches—not whether Haiku triggers extra edit/test retry loops on real repositories. Phase 3 Shadow Mode + Phase 4 Pilot rework metrics (`turnSteps`, `/rewind`, `isAborted`, dev pulse) close that gap before org-wide rollout.
