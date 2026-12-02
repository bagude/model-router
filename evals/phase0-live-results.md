# Phase 0 Live Headless Claude Code Spike — Empirical Results

Generated: 2026-12-02T22:13:36.889Z · Local Claude Code CLI · Plugin: `model-router@inline`

| Scenario | Init Model | Routed Turn Models | UI Router Logs | Thinking Seen | Cache Read Tok | API Errors | Wall ms | Cost (USD) |
| :--- | :--- | :--- | :--- | :---: | ---: | :---: | ---: | ---: |
| `A_mechanical_rename` | `claude-fable-5-2` | `claude-haiku-5-5` → `claude-haiku-5-5` | `[model-router] haiku (mechanical)` | yes | 0 | 0 | 3053 | $0.0003 |
| `B_routine_pagination` | `claude-fable-5-2` | `claude-sonnet-5-5` | `[model-router] sonnet (routine)` | no | 0 | 0 | 4709 | $0.0083 |
| `C_complex_iam_prod` | `claude-fable-5-2` | `claude-opus-5-5` → `claude-opus-5-5` | `[model-router] opus (complex)` | yes | 0 | 0 | 7486 | $0.0181 |
| `D_passive_billing_typo` | `claude-fable-5-2` | `claude-haiku-5-5` → `claude-haiku-5-5` | `[model-router] haiku (mechanical)` | yes | 0 | 0 | 4465 | $0.0003 |
| `E_inline_opus_pin` | `claude-fable-5-2` | `claude-opus-5-5` | `[model-router] pinned to opus (complex)` | no | 0 | 0 | 1560 | $0.0078 |
| `F_multiturn_haiku_to_opus_escalation` | `claude-fable-5-2` | `claude-haiku-5-5` → `claude-haiku-5-5` → `claude-haiku-5-5` → `claude-haiku-5-5` → `claude-haiku-5-5` | `[model-router] haiku (mechanical)`; `[model-router] Escalation to opus deferred due to active thinking history. Run /handoff + /clear to switch models cleanly.`; `[model-router] Escalation to sonnet deferred due to active thinking history. Run /handoff + /clear to switch models cleanly.` | yes | 3,293 | 0 | 12880 | $0.0025 |
| `G_multiturn_thinking_signature_gate` | `claude-fable-5-2` | `claude-sonnet-5-5` → `claude-opus-5-5` → `claude-opus-5-5` | `[model-router] sonnet (routine)`; `[model-router] opus (complex)` | yes | 0 | 0 | 10168 | $0.0324 |
