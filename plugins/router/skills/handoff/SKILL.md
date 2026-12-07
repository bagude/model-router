---
name: handoff
description: Write a concise, structured session handoff summary to .claude/handoff/latest.md before running /clear so the next task starts with a clean context and fresh model-routing decision.
---

# Session Handoff

Use this skill when switching tasks, wrapping up a milestone, or resetting a long conversation so the next session starts cleanly without stale context bloating model selection.

## Instructions

1. **Gather current session state** from your working memory and repository state (`git status` / `git diff --stat` if helpful). Do not invent details; mark unknowns explicitly.
2. **Ensure `.claude/handoff/` exists** in the project root, then write (or overwrite) `.claude/handoff/latest.md`.
3. **Keep the handoff concise** (aim for <= 2,500 characters, strictly under 4,000 characters) so the `SessionStart` hook injects the full note without truncation.
4. **Use this exact structure** in `.claude/handoff/latest.md`:

```markdown
# Handoff

## Goal
- One-to-two sentence statement of the task objective and success criteria.

## Decisions
- Key architectural, policy, or implementation decisions made and why.

## Files Changed
- `path/to/file` — brief summary of what changed.

## Verification State
- Commands/tests run and exact pass/fail results (or "Not yet run").

## Open Items
- Remaining work, known bugs, blockers, or follow-up questions.

## Next Step
- The single most concrete first action for the next session.
```

5. **Confirm and prompt `/clear`**:
   - Tell the user `.claude/handoff/latest.md` has been written and summarize the next step in one line.
   - Explicitly remind the user to run `/clear` now so the next task starts with a clean context window and a fresh model-routing decision. Mention that `SessionStart` will automatically reload `.claude/handoff/latest.md` (along with `.claude/brief.md` or `BRIEF.md` if present).
