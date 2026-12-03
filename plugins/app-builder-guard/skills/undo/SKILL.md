---
name: undo
description: Plain-English rollback to the last automatic save-point captured by app-builder-guard before Claude edited files (zero git jargon required).
---

# `/undo` — Roll Back to Your Last Working Save-Point

Restore the user's app files to a previous automatic checkpoint in plain English without requiring any git knowledge.

## Steps

1. Run `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/checkpoint.mjs" --list .` to inspect available automatic save-points.
2. If no checkpoints exist, explain gently that automatic save-points are captured inside git-initialized app folders and offer to inspect `git status` / `git diff` instead.
3. If checkpoints exist:
   - If the user asked to undo the last change directly, restore the most recent save-point via:
     `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/checkpoint.mjs" --restore .`
   - If the user wants to pick from earlier save-points, show the numbered list with timestamps in plain English and restore the chosen ref via:
     `node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/checkpoint.mjs" --restore . <ref>`
4. Summarize in 2 plain-English sentences what was restored and remind the user they can keep iterating safely.
