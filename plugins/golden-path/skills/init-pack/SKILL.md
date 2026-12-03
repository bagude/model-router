---
name: init-pack
description: Interactive wizard to create a new plug-and-play company Golden-Path pack folder (pack.json + guidelines.md) with approved frameworks, deployment rules, and unapproved-scaffold guards.
---

# Create a Company Golden-Path Pack

Use this skill to add a new company standard (for example `web-app`, `mobile-app`, `ml-service`, or `terraform-module`) as a plug-and-play folder without writing any plugin code.

## Instructions

1. **Ask the user 4 concise questions** (if not already stated):
   - Pack ID & title (e.g., `web-app` / `"Internal Web Application"`).
   - Approved deployable stacks and starter scaffold commands (1–3 options).
   - Unapproved frameworks/tools to block or warn on (e.g., `create-vite`, `flask`, `express`).
   - Mandatory deployment & architecture requirements (health check, SSO, Terraform/Helm contract, logging).
2. **Choose the target folder:**
   - Repo-level override: `.golden-path/packs/<pack-id>/`
   - User/org global pack: `~/.claude/golden-path/packs/<pack-id>/`
   - Or inside a forked plugin's `plugins/golden-path/packs/<pack-id>/`
3. **Write two clean files** in `<target>/<pack-id>/`:
   - `pack.json` with `id`, `title`, `intentDescription`, `requireUserChoiceOnNew`, `detect` (`files`, `packageDeps`), `approvedStacks`, and `guards` (`blockBashPatterns`, `blockWriteFiles`).
   - `guidelines.md` (concise, under 2,400 chars) detailing approved frameworks, deployment essentials, and `.claude/brief.md` conventions.
4. **Confirm** that `golden-path` will auto-discover the new pack on the very next session with zero code changes.
