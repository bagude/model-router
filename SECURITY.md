# Security Policy

## Threat Model Overview

A Claude Code **mod** runs inside the Claude Code client process with the local user's permissions and sees prompt and lifecycle events. Treat any mod deployed across an engineering organization as production, security-sensitive code.

This repository enforces five security invariants by design:

1. **Built-in Security Guard Strictly First (`prependPlugins[0]`):**
   - Defining `prependPlugins` in Claude Code managed settings replaces the default loading chain.
   - `cc-plugin-sec-default@builtin` **must always sit at index `0`**, strictly ahead of `model-router`, with `allowManagedModsOnly: true`.
   - Enforced automatically by `npm run config:lint` (`infra/managed-settings/lint.mjs`).
2. **Zero Prompt Egress Outside Anthropic:**
   - Classification uses `$.model.complete({ model: 'haiku', ... })` on the user's existing Anthropic plan/contract—never a third-party external routing API.
   - Telemetry emits strictly non-sensitive metadata (`tier`, `certainty`, `scope`, `riskAction`, token counts, latency, override/abort flags). Raw prompt text, file paths, and code snippets are recursively stripped by `buildSafeMetric()` and audited by `evals/telemetry-export.mjs`.
3. **Prompt-Injection Defense on the Classifier Boundary:**
   - Untrusted user prompts have long code blocks stripped, are truncated to 1,500 chars, and are wrapped inside `<untrusted_user_prompt>...</untrusted_user_prompt>` delimiters (with breakout tag neutralization).
   - A deterministic structural complexity floor prevents adversarial text from steering complex tasks down to `mechanical` (Haiku).
4. **Channel-Pinned Supply Chain:**
   - Production managed-settings overlays (`prod-*`) must pin marketplace sources to immutable semver tags (`vX.Y.Z`) with `autoUpdate: false`—never a moving `main` branch.
   - Enforced automatically by `npm run config:lint`.
5. **Instant, Guard-Preserving Kill Switch:**
   - Setting `pluginConfigs["model-router@<marketplace>"].options.mode = "off"` halts all routing and classifier calls immediately without uninstalling the plugin or altering `prependPlugins`.

## Supported Versions

Current source is tested on Node.js 22.18.0 and 26. The table also records the minimum that shipped with the previous tagged versions.

| Version | Supported | Minimum Claude Code | Minimum Node.js |
| :--- | :---: | :---: | :---: |
| `0.3.x` | Yes | `2.1.324+` (tested on `2.1.333`) | `22.18.0+` |
| `0.2.x` | Yes | `2.1.324+` (tested on `2.1.333`) | `26.0.0+` |
| `0.1.x` | No | `2.1.324+` | `26.0.0+` |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (especially prompt-injection bypasses, telemetry leakage, or managed-settings guard bypasses).

Instead, report vulnerabilities privately via **GitHub Security Advisories** ("Report a vulnerability" in the repository's **Security** tab) with:
- Affected file(s) and commit SHA / tag,
- Minimal reproduction steps (using scrubbed, non-proprietary prompts), and
- Expected vs. observed behavior.
