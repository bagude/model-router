---
name: init-guard
description: Interactive wizard to scaffold a company .app-builder-guard/ configuration folder (intake questions, SSO/data rules, secret patterns, and deploy contract) with zero TypeScript code changes.
---

# `/init-guard` — Configure App Builder Guard for Your Company

Walk the user through creating a plug-and-play company guardrail folder so every non-dev app builder gets your organization's exact rules automatically.

## Steps

1. Ask 3 quick questions:
   - **Scope:** Repo-local (`.app-builder-guard/`) or user/org-wide (`~/.claude/app-builder-guard/`)?
   - **Company Auth & Data Standards:** What SSO provider (e.g., Entra ID, Okta, Google OAuth) and approved database/hosting targets do you use?
   - **Custom Deploy / Secret Rules:** Any internal token prefixes, required deployment files (e.g., `Dockerfile`, `render.yaml`), or intake questions to add?
2. Write the 5 plain-text config files into the chosen folder:
   - `config.json` (toggles for `specFirst`, `secretShield`, `autoCheckpoint`, `verifyAndShip`)
   - `intake-questions.md` (Phase 1 plain-English questions)
   - `auth-and-data.md` (Phase 2 company SSO & data storage rules)
   - `secret-rules.json` (Phase 2 custom secret/fake-auth/file regexes)
   - `deploy-contract.json` (Phase 3 build/health checks & required files for `/ship`)
3. Explain that starting a new session (or `/clear`) loads the new company config automatically with zero plugin rebuilds.
