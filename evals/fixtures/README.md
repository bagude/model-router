# Session Replay Fixtures

This directory contains synthetic multi-turn Claude Code session transcripts for testing the session replay harness.

## Files

- **sessions/**: Directory containing JSONL transcript files
  - `mechanical-session.jsonl`: Simple mechanical tasks (typo fixes, documentation updates)
  - `routine-refactor.jsonl`: Standard refactoring work with multiple turns
  - `complex-migration.jsonl`: Complex cross-service authentication migration
  - `mixed-complexity.jsonl`: Session that escalates from exploration to complex work

- **classifier-cache.json**: Pre-computed classifier responses for deterministic replays

## Transcript Format

Each JSONL file contains one JSON record per line, following Claude Code's transcript format:

```jsonl
{"role":"user","content":"...","timestamp":"...","turnOrigin":"human","uuid":"..."}
{"role":"assistant","content":"...","model":"...","usage":{...},"id":"...","timestamp":"..."}
```

### Key Fields

- `role`: "user" or "assistant"
- `content`: Message text (or array of content blocks)
- `model`: Claude model used (e.g., "claude-sonnet-5-5")
- `usage`: Token usage statistics
  - `input_tokens`: Uncached input tokens
  - `output_tokens`: Generated tokens
  - `cache_read_input_tokens`: Tokens read from prompt cache
  - `cache_creation_input_tokens`: Tokens written to prompt cache
- `turnOrigin`: Source of the turn ("human", "peer", "scheduled", etc.)
- `uuid`: Unique turn identifier

## Usage

Run the replay harness on these fixtures:

```bash
# Run with cached classifier responses (deterministic, fast)
node evals/session-replay.mjs --input evals/fixtures/sessions/ \
  --cache evals/fixtures/classifier-cache.json \
  --markdown

# Compare specific strategies
node evals/session-replay.mjs --input evals/fixtures/sessions/ \
  --cache evals/fixtures/classifier-cache.json \
  --strategies balanced,always-sonnet \
  --json

# Run in CI
npm run replay:fixtures
```

## Creating New Fixtures

To add a new fixture:

1. Create a new `.jsonl` file in `sessions/`
2. Follow the format above with realistic token counts
3. Run with `--live --save-cache` to generate classifier responses:
   ```bash
   node evals/session-replay.mjs --input evals/fixtures/sessions/my-session.jsonl \
     --live --save-cache evals/fixtures/classifier-cache.json
   ```
4. The classifier responses will be added to `classifier-cache.json`

## Privacy Note

**Never commit real Claude Code transcripts** from `~/.claude/projects/`. These fixtures are synthetic and contain no private information. Real transcripts should only be replayed locally.
