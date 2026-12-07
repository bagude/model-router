---
name: stack-check
description: Audit the current repository against the active company standards pack (approved framework, deploy essentials, health checks) and create or update .claude/brief.md persistent project memory.
---

# Standards Stack Check & Persistent Memory Sync

Use this skill to verify that the current repository complies with company deployment standards and to stamp `.claude/brief.md` so future sessions automatically connect the dots.

## Instructions

1. **Inspect the workspace** (`package.json`, `pyproject.toml`, config files, routes, and existing `.claude/brief.md`).
2. **Check compliance** against the active `<company_standards>` pack:
   - Approved framework/stack used (flag any unapproved framework or non-deployable config).
   - Health-check endpoint present (`/api/health` or `/health`).
   - Secrets/config externalized via environment variables (no hardcoded credentials).
   - Test command verified.
3. **Create or update `.claude/brief.md`** (concise, under 2,000 chars) with:
   - **Goal:** What this project does.
   - **Approved Stack:** Chosen framework & runtime.
   - **Deploy Contract:** Health endpoint, required env vars, deployment target.
   - **Key Decisions & Current State:** Architecture notes so the next session picks up seamlessly.
4. **Report a concise pass/gap summary** to the user.
