# `app-builder-guard` — End-to-End Non-Dev App Builder Guardrail Suite

Built for teams where **non-developers (PMs, Ops, Finance, Analysts, HR) build internal apps with Claude Code**.

`app-builder-guard` combines **all 3 phases of safe app building** into one plug-and-play plugin—configured entirely through plain JSON + Markdown files with **zero TypeScript code edits**:

1. **Phase 1 — Plain-English Spec-First Plan Gate (`specFirst`):** On a fresh app prompt, guides Claude to ask 3–5 jargon-free business questions, write a 1-page `.claude/plan.md`, and wait for user confirmation (*"looks good"*) before writing app code or scaffolding packages.
2. **Phase 2 — Real-Time Secret/PII/Auth Shield (`secretShield`) + Automatic Undo Checkpoints (`autoCheckpoint`):**
   - Scans incoming prompts for pasted API keys/tokens and warns immediately.
   - Hard-blocks hardcoded secrets (`sk-ant-...`, `AKIA...`, `ghp_...`, DB URLs with passwords), fake hardcoded passwords (`password === "admin123"`), writing `.env` directly, committing `.env`, or dropping raw `.csv`/`.xlsx` files into tracked app paths.
   - Silently captures out-of-band git snapshots before edits (never polluting `git log` or staging!) so non-devs can roll back anytime with `/undo`.
3. **Phase 3 — Live Verify & Deploy-Ready Gate (`verifyAndShip`):** Tracks edited source files, blocks `git push` / `gh pr create` / deploy commands until a build, test, or `/health` verification passes, and ships `/ship` to package a clean IT handoff summary in `.claude/brief.md`. Verification must complete successfully in the foreground after the latest tracked source edit. Use checks that return a nonzero exit status on failure (for example, `curl --fail`). Keep independent CI checks on the revision you deploy; this session guardrail is not a CI gate.

Pairs seamlessly with [`golden-path`](../golden-path/README.md) (approved frameworks) and [`mcp-hub`](../mcp-hub/README.md) (plain-English company data access).

---

## Install

```text
/plugin install app-builder-guard --marketplace bagude/model-router
```

Or test locally with zero install:

```bash
claude --plugin-dir ./plugins/app-builder-guard
```

---

## Plug-and-Play Customization at Work (Zero Code Changes)

Drop any subset of these 5 plain files into one of the auto-discovered config layers (**lowest → highest precedence**):

1. **Built-in defaults:** `plugins/app-builder-guard/defaults/`
2. **User / org-wide config:** `~/.claude/app-builder-guard/`
3. **Custom folder (`configDir`):** Set `configDir` in plugin `userConfig` (or `APP_BUILDER_GUARD_DIR` env var)
4. **Repo-local override:** `<repo>/.app-builder-guard/`

```text
.app-builder-guard/
├── config.json           # Toggle phases (specFirst, secretShield, autoCheckpoint, verifyAndShip)
├── intake-questions.md   # Phase 1: Your company's plain-English discovery questions
├── auth-and-data.md      # Phase 2: Your company's SSO snippet & approved DB/storage rules
├── secret-rules.json     # Phase 2: Custom secret/PII/fake-auth regexes & blocked file paths
└── deploy-contract.json  # Phase 3: Build/health verification patterns & /ship checklist
```

Command rules (`blockedBashPatterns`, `verifyBashPatterns`, `pushOrDeployBashPatterns`) and the plan gate's scaffold check apply to commands run through both the `Bash` and the `PowerShell` tool, despite the `Bash` in their names. `deploy-contract.json`'s `pushOrDeployToolNames` puts non-shell tools behind the same push gate, such as an MCP deploy tool: exact names, or `*` as a wildcard (`mcp__*__deploy_app`), because an MCP tool's name prefix depends on how its server was added.

Or run **`/init-guard`** inside Claude Code to generate a starter `.app-builder-guard/` folder interactively.

---

## Bundled Skills

- **`/init-guard`** — Interactive wizard that creates your company's `.app-builder-guard/` or `~/.claude/app-builder-guard/` config folder.
- **`/undo`** — Plain-English rollback to the last automatic save-point (zero git knowledge required).
- **`/ship`** — Runs Phase 3 build + `/health` verification, audits `.env.example` & secret hygiene, updates `.claude/brief.md`, and prints an IT handoff summary.

---

## Runtime Options (`pluginConfigs["app-builder-guard@<marketplace>"].options`)

| Option | Values | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `mode` | `"off"` \| `"advise"` \| `"enforce"` | `"enforce"` | `"off"` kill switch; `"advise"` injects guidance & logs UI warnings without blocking; `"enforce"` hard-blocks violations via `tool.call` |
| `configDir` | absolute path | *(optional)* | Custom directory of company guardrail files |
| `specFirst` | `true` \| `false` | `true` | Enable/disable Phase 1 plain-English plan gate |
| `secretShield` | `true` \| `false` | `true` | Enable/disable Phase 2 secret, PII & fake-auth shield |
| `autoCheckpoint` | `true` \| `false` | `true` | Enable/disable Phase 2 silent automatic undo snapshots |
| `verifyAndShip` | `true` \| `false` | `true` | Enable/disable Phase 3 build/verify gate before push/deploy |
| `telemetry` | `"otel"` \| `"none"` | `"otel"` | Metadata-only collector events (`app_builder_guard_*`); **never logs prompt text or secret values** |

### Example Settings Override

```bash
# Pilot in advise-only mode (warn without blocking)
claude --plugin-dir ./plugins/app-builder-guard \
  --settings '{"pluginConfigs":{"app-builder-guard":{"options":{"mode":"advise"}}}}'

# Enable only Phase 2 Secret Shield (disable Phase 1 & 3)
claude --plugin-dir ./plugins/app-builder-guard \
  --settings '{"pluginConfigs":{"app-builder-guard":{"options":{"specFirst":false,"verifyAndShip":false}}}}'
```
