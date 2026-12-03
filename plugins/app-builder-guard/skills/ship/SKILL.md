---
name: ship
description: Phase 3 Live Verification & IT Deployment Readiness Audit — verifies the app builds and passes /health, checks .env.example and secret hygiene, updates .claude/brief.md, and prepares a clean IT handoff summary.
---

# `/ship` — Verify & Package App for IT / Team Deployment

Run a complete Phase 3 readiness audit so the app works reliably and can be deployed by engineering/IT on the first try.

## Steps

1. **Read the active deploy contract** (check `.app-builder-guard/deploy-contract.json`, `~/.claude/app-builder-guard/deploy-contract.json`, or plugin defaults).
2. **Build & Typecheck Verification:** Run the project's build/test/typecheck command (`npm run build`, `npx tsc --noEmit`, `pytest`, etc.) and fix any errors until green.
3. **Live Runtime & Health Check:** Start the app briefly, probe `/health` (or `/api/health`) and the main page to confirm HTTP `200` with zero server/runtime errors, then stop the background server cleanly.
4. **Secret & Env Audit:**
   - Verify `.env` is in `.gitignore` and NOT staged in git.
   - Verify every `process.env.*` / `os.environ` variable referenced in code is documented with safe placeholders in `.env.example`.
   - Confirm zero hardcoded secrets, fake passwords, or raw customer `.csv`/`.xlsx` files exist in tracked paths.
5. **IT Handoff Brief (`.claude/brief.md`):** Create or update `.claude/brief.md` with:
   - App purpose, owner, and target users
   - Chosen framework & dependencies
   - Data sensitivity & auth/SSO status
   - Required environment variables (names only, never values!)
   - Exact local run, build, and `/health` verification commands
6. Present a concise plain-English **Ready to Ship** checklist (pass/fail per item) so the user can hand off the repo/PR confidently.
