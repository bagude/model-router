# Contributing

Contributions are welcome—especially classifier rubric improvements, scrubbed benchmark cases, and Claude Code runtime compatibility updates as the Mods API evolves.

## Prerequisites

- **Node.js `>= 22.18.0`** (zero external npm dependencies; native TypeScript type-stripping and `node:test`)
- **Claude Code `>= 2.1.324`** (CI pins `2.1.337`) for `claude plugin validate --strict` and `claude plugin test`

## Claude Code Mod Constraints (Important!)

The Claude Code `2.1.333+` mod compiler enforces three strict rules inside `plugins/*/hooks/*.ts` (such as `plugins/router/hooks/*.ts`):

1. **Pass `$` only to top-level functions:** `$` may be passed as an argument only to a function declared at the top level of the same file (a function declaration, or a `const` bound to one) or imported from one of the module's own files. It cannot be bound to a variable, captured in a closure, spread, or returned. Engine calls are spelled `$.noun.event(...)` (`$.model.complete(...)`, `$.ui.log(...)`, `$.telemetry.log(...)`). `register.ts` routes every metric through the top-level `emit($, sinks, metric)`.
2. **Zero `node:*` built-in imports in hooks modules:** Files imported by `hooks/register.ts` may only import relative files and `"claude-code"`. Keep hashing (`state.ts`) and telemetry sanitization (`telemetry.ts`) 100% pure JS/TS.
3. **Declare all `pluginConfigs` keys in `plugin.json` under `userConfig`:** Undeclared options are silently stripped by Claude Code at runtime, and unset string options arrive as `""` rather than `undefined`—always normalize option strings with fallback resolvers.
4. **Keep `hooks/*.ts` compatible with Node.js native type stripping:** Use `import type`, `const` objects + union types (no TS `enum` or constructor parameter properties), and explicit `.ts` relative extensions so both `claude plugin test` and `node --test` execute without a bundler.

## Verification Checklist Before Opening a PR

Run all checks locally from the repository root:

```bash
# 1. Unit tests (policy, sanitizer, telemetry, managed-settings render/lint/fleet)
npm run test:unit

# 2. Managed-settings config-as-code build & security linter
npm run config:build
npm run config:lint

# 3. Offline benchmark & CI safety gates (<1% complex->mechanical, <5% complex->routine)
npm run eval
npm run telemetry:report -- --demo

# 4. Real Claude Code strict manifest & mod integration tests (requires Claude Code >= 2.1.324)
npm run validate
npm run test:mod
```

### What CI runs

CI runs all four groups above. Groups 1 to 3 run on Linux (Node 26 and the minimum Node) and on Windows. Group 4 runs on Linux and Windows with the Claude Code CLI pinned by `CLAUDE_CODE_VERSION` in `.github/workflows/ci.yml`; both commands are offline and need no login. To move to a newer CLI, change that one value in its own PR.

A new test file must be listed in `test:unit` (for `*.unit.mjs` and `*.test.mjs`), and a plugin with `tests/*.test.ts` must be named in `test:mod`. `infra/test-inventory.test.mjs` fails the build otherwise, so a test cannot be added and then never run.

## Contributing Benchmark Cases (`evals/dataset.jsonl`)

- **Never commit proprietary code, internal URLs, customer data, credentials, or real employee prompts.**
- All added prompts must be synthetic or scrubbed generic engineering tasks.
- Every PR modifying `rubric.ts` or `policy.ts` must keep CI safety gates green:
  - Gate 1: `complex → mechanical` misrouting `< 1%`
  - Gate 2: `complex → routine` misrouting `< 5%`
  - Adversarial Anti-Downgrade Floor: `100%` of complex injection tests blocked from `mechanical`.
