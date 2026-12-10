# `standards` — Company Technology Standards & Scaffolding Enforcer

Prevent teams (and Claude) from starting projects on unapproved or un-deployable technology stacks.

`standards` turns any folder of plain JSON + Markdown **Standards Packs** into an active Claude Code enforcement layer — without writing or editing any TypeScript:

1. **Repo Auto-Detection (`SessionStart`):** Scans the workspace for stack files and dependencies, then loads the matching pack's guidelines whole, along with `.claude/brief.md` and `.claude/handoff/latest.md` (those two capped at `4,000` chars together). Claude Code (2.1.336, measured) turns SessionStart hook context over about 10,000 characters into a short preview and a file path.
2. **Turn-1 Intent Routing (`prompt.submit`):** On a fresh/greenfield prompt, runs a fast `Haiku` (`effort: "low"`) intent check (~$0.00003/call) and automatically injects `<company_standards>` constraints before Claude writes a single line of code — even if the user never invoked a skill.
3. **Hard Scaffold Guardrails (`tool.call`):** In `enforce` mode *(default)*, intercepts unapproved scaffold commands (e.g., `create-vite`, `flask`, `express`) or forbidden config files (`vite.config.ts`) and returns a clear redirect pointing Claude straight to your approved stacks.
4. **Persistent Project Memory (`.claude/brief.md` + `PreCompact`):** Nudges Claude to stamp `.claude/brief.md` with the chosen stack and deployment target and preserves the active standards across compaction.

---

## Install

```text
/plugin install standards --marketplace bagude/model-router
```

Or test locally with zero install:

```bash
claude --plugin-dir ./plugins/standards
```

---

## Plug-and-Play Customization (Zero Code Changes)

Every organization's deployment rules are different. To customize `standards` for your company, drop one folder per workload type containing two files:

```text
<pack-id>/
├── pack.json       # Intent matching, repo detection, approved stacks, and tool guardrails
└── guidelines.md   # Plain-English architecture, auth, health check, and deploy constraints
```

### Where to Put Your Packs (Auto-Discovered, Lowest → Highest Precedence)

1. **Built-in starter packs:** `plugins/standards/packs/` (`web-app`, `api-service`, `data-pipeline`)
2. **User / org-wide packs:** `~/.claude/standards/packs/<pack-id>/`
3. **Custom folder (`packsDir`):** Set `packsDir` in plugin config (or `STANDARDS_PACKS_DIR` env var)
4. **Repo-local override:** `<repo>/.standards/packs/<pack-id>/`

Drop a folder with the same `id` (for example `web-app`) into any higher-precedence directory to completely replace the built-in starter pack, or drop a brand-new folder (for example `terraform-module` or `slack-bot`) to add a new company standard automatically.

### Minimal `pack.json` Example

```json
{
  "id": "web-app",
  "title": "Acme Web Application",
  "intentDescription": "Building a browser-based web app, internal dashboard, or customer portal",
  "requireUserChoiceOnNew": true,
  "detect": {
    "files": ["next.config.ts", "next.config.mjs"],
    "packageDeps": ["next", "fastapi"]
  },
  "approvedStacks": [
    {
      "name": "Next.js (TypeScript App Router)",
      "whenToUse": "Interactive React dashboards and portals",
      "scaffold": "npx create-next-app@latest . --ts --tailwind --eslint --app --no-src-dir"
    },
    {
      "name": "FastAPI + Jinja2/HTMX (Python)",
      "whenToUse": "Python-first internal admin tools",
      "scaffold": "uv init && uv add fastapi uvicorn jinja2"
    }
  ],
  "guards": {
    "blockBashPatterns": [
      {
        "pattern": "\\bcreate-vite\\b|\\bvite@|\\bcreate-react-app\\b",
        "reason": "Vite and CRA are not deployable on Acme infrastructure. Use Next.js or FastAPI + HTMX."
      }
    ],
    "blockWriteFiles": [
      {
        "pattern": "(^|[\\\\/])vite\\.config\\.(js|ts|mjs|cjs)$",
        "reason": "Vite configs are outside the Acme deployment contract."
      }
    ]
  }
}
```

`blockBashPatterns` apply to commands run through both the `Bash` and the `PowerShell` tool.

### Interactive Pack Generator (`/init-pack`) & Compliance Check (`/stack-check`)

- **`/init-pack`** — Interactive wizard that generates a ready-to-use `<pack-id>/pack.json` + `guidelines.md` folder for your company's approved stacks in `.standards/packs/` or `~/.claude/standards/packs/`.
- **`/stack-check`** — Audits the current repo against the active company standards pack (health endpoint, approved dependencies, deployment contract) and creates or updates `.claude/brief.md`.

---

## Runtime Options (`pluginConfigs["standards@<marketplace>"].options`)

| Option | Values | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `mode` | `"off"` \| `"advise"` \| `"enforce"` | `"enforce"` | `"off"` is an instant kill switch (`0` classifier calls); `"advise"` injects guidelines and logs warnings on unapproved scaffolds without blocking; `"enforce"` injects guidelines and hard-blocks unapproved scaffolds/files via `tool.call` |
| `packsDir` | absolute path | *(optional)* | Custom directory of company `<pack-id>/pack.json` + `guidelines.md` folders |
| `autoMemory` | `true` \| `false` | `true` | Prompts Claude to create and maintain `.claude/brief.md` so future sessions inherit stack & deploy decisions |
| `telemetry` | `"otel"` \| `"none"` | `"otel"` | Metadata-only collector events (`standards_pack_activated`, `standards_guard_triggered`, `standards_intent_skipped`); **never logs prompt text** |

### Example Settings Override

```bash
# Run in advise-only mode (inject constraints + warn, never hard-block)
claude --plugin-dir ./plugins/standards \
  --settings '{"pluginConfigs":{"standards":{"options":{"mode":"advise"}}}}'

# Instant kill switch
claude --plugin-dir ./plugins/standards \
  --settings '{"pluginConfigs":{"standards":{"options":{"mode":"off"}}}}'
```
