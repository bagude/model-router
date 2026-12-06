import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  STRUGGLE_THRESHOLDS,
  detectFileEdit,
  detectStruggle,
  detectTestFailure,
  detectToolError,
  detectUserCorrection,
} from '../hooks/struggle-detection.ts';
import { createInitialState } from '../hooks/state.ts';

const LONG_REPLY =
  'I added the logger import and replaced the console.log calls in the user service module.';

describe('detectToolError: reads the outcome of await next(e)', () => {
  it('flags error outcomes', () => {
    assert.equal(detectToolError({ result: 'Exit code 1', isError: true }), true);
    assert.equal(detectToolError({ result: 'blocked', deny: 'policy says no' }), true);
    assert.equal(detectToolError({ deny: true }), true);
  });

  it('flags failing shell results', () => {
    assert.equal(detectToolError({ result: { stdout: '', exitCode: 2 } }), true);
    assert.equal(detectToolError({ result: { stdout: '', isError: true } }), true);
    assert.equal(detectToolError({ result: { stdout: '', is_error: true } }), true);
    assert.equal(detectToolError({ result: { stdout: 'x', interrupted: true } }), true);
    assert.equal(detectToolError({ result: { stdout: '', timedOutAfterMs: 500 } }), true);
  });

  it('does not flag successes or acknowledgements', () => {
    assert.equal(detectToolError({ result: 'ok' }), false);
    assert.equal(detectToolError({ result: { stdout: 'x', interrupted: false } }), false);
    assert.equal(detectToolError({ result: { stdout: 'x', exitCode: 0 } }), false);
    assert.equal(detectToolError({ result: { stdout: '', backgroundTaskId: 'bg1' } }), false);
    assert.equal(detectToolError(undefined), false);
    assert.equal(detectToolError(null), false);
  });

  it('ignores the pre-outcome shapes the first draft looked for', () => {
    assert.equal(detectToolError({ error: 'Tool failed' }), false);
    assert.equal(detectToolError({ result: { status: 'error' } }), false);
    assert.equal(detectToolError({ result: { failed: true } }), false);
  });

  it('treats a nonzero exit with a return-code interpretation as an answer, not a failure', () => {
    assert.equal(
      detectToolError({
        result: { stdout: '', exitCode: 1, returnCodeInterpretation: 'No matches found' },
      }),
      false
    );
  });
});

describe('detectTestFailure: a failing shell call whose command is a test run', () => {
  const failed = { result: { stdout: 'FAIL', exitCode: 1 } };
  const passed = { result: { stdout: 'ok', exitCode: 0 } };
  const commands = [
    'npm test',
    'npm run test:unit',
    'node --test plugins/model-router/tests/',
    'pytest -x tests/',
    'python -m pytest',
    'go test ./...',
    'cargo test',
    'npx vitest run',
  ];

  for (const command of commands) {
    it(`flags a failing "${command}" (flat params)`, () => {
      assert.equal(detectTestFailure({ tool: 'Bash', command }, failed), true);
    });
    it(`does not flag a passing "${command}"`, () => {
      assert.equal(detectTestFailure({ tool: 'Bash', command }, passed), false);
    });
  }

  it('reads nested input and PowerShell', () => {
    assert.equal(
      detectTestFailure({ tool: 'PowerShell', input: { command: 'npm test' } }, failed),
      true
    );
    assert.equal(
      detectTestFailure({ name: 'Bash', input: { command: 'cargo test' } }, { result: 'x', isError: true }),
      true
    );
  });

  it('a failing non-test command is a tool error, not a test failure', () => {
    assert.equal(detectTestFailure({ tool: 'Bash', command: 'ls nope' }, failed), false);
    assert.equal(detectToolError(failed), true);
  });

  it('the tool name alone does not make a test run', () => {
    assert.equal(
      detectTestFailure({ tool: 'RunTests', command: 'npm test' }, failed),
      false
    );
    assert.equal(
      detectTestFailure({ tool: 'Read', file_path: 'tests/check.ts' }, { result: 'x', isError: true }),
      false
    );
  });
});

describe('detectFileEdit: the path an edit tool writes', () => {
  for (const tool of ['Edit', 'Write', 'MultiEdit']) {
    it(`${tool} flat file_path`, () => {
      assert.equal(detectFileEdit({ tool, file_path: 'src/a.ts' }), 'src/a.ts');
    });
    it(`${tool} nested input.file_path`, () => {
      assert.equal(detectFileEdit({ tool, input: { file_path: 'src/a.ts' } }), 'src/a.ts');
      assert.equal(detectFileEdit({ name: tool, input: { file_path: 'Makefile' } }), 'Makefile');
    });
  }

  it('NotebookEdit uses notebook_path', () => {
    assert.equal(
      detectFileEdit({ tool: 'NotebookEdit', notebook_path: 'nb/x.ipynb' }),
      'nb/x.ipynb'
    );
    assert.equal(
      detectFileEdit({ tool: 'NotebookEdit', input: { notebook_path: 'nb/x.ipynb' } }),
      'nb/x.ipynb'
    );
  });

  it('non-edit tools yield null', () => {
    assert.equal(detectFileEdit({ tool: 'Read', file_path: 'src/a.ts' }), null);
    assert.equal(detectFileEdit({ tool: 'Bash', command: 'echo hi > a.ts' }), null);
    assert.equal(detectFileEdit({ tool: 'Agent', prompt: 'edit a.ts' }), null);
    assert.equal(detectFileEdit({ tool: 'Edit' }), null);
    assert.equal(detectFileEdit(undefined), null);
  });
});

describe('detectUserCorrection: a reply that rejects the previous result', () => {
  const rejections = [
    'No, that is wrong. Use the logger module',
    'no',
    "That's wrong, the import is missing",
    "that didn't work",
    'It still fails with the same error',
    'Still failing on line 12',
    'Undo that',
    'Try again',
    'Nope, not what I asked for',
    'That is not right',
    "You broke the build",
  ];
  for (const text of rejections) {
    it(`rejection: "${text}"`, () => {
      assert.equal(detectUserCorrection(text, LONG_REPLY), true);
    });
  }

  const requests = [
    'Fix the failing unit tests',
    'Actually, can you also add a README section?',
    'Please correct the typo in the header and then retry the deploy script',
    'Now add error handling instead of returning null',
    'Rather than a loop, write a helper that maps the rows',
    'No new dependencies please, just use the standard library',
    'Different approach to the cache: add a TTL option',
    'Retry logic for the HTTP client needs exponential backoff',
  ];
  for (const text of requests) {
    it(`request, not a correction: "${text}"`, () => {
      assert.equal(detectUserCorrection(text, LONG_REPLY), false);
    });
  }

  it('is never a correction without a substantive previous reply', () => {
    assert.equal(detectUserCorrection('No, that is wrong', undefined), false);
    assert.equal(detectUserCorrection('No, that is wrong', ''), false);
    assert.equal(detectUserCorrection('No, that is wrong', 'Done.'), false);
    assert.equal(detectUserCorrection('', LONG_REPLY), false);
  });

  it('held-out gate: none of the 188 fresh task prompts is a correction', () => {
    const file = fileURLToPath(
      new URL('../../../evals/classifier-accuracy-dataset.jsonl', import.meta.url)
    );
    const rows = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    assert.ok(rows.length >= 188, `expected 188 rows, got ${rows.length}`);
    const offenders = rows
      .filter((row) => detectUserCorrection(row.prompt, LONG_REPLY))
      .map((row) => row.id);
    assert.deepEqual(offenders, [], `flagged as corrections: ${offenders.join(', ')}`);
  });
});

function stateWith(signals, turnCount = 5) {
  const state = createInitialState();
  state.turnCount = turnCount;
  const { fileEdits, ...counts } = signals;
  Object.assign(state.struggleSignals, counts);
  for (const [path, n] of Object.entries(fileEdits ?? {})) {
    state.struggleSignals.fileEditMap.set(path, n);
  }
  return state;
}

describe('detectStruggle: the stated policy', () => {
  it('escalates at score >= 5.0', () => {
    // 3 tool errors (3.0) + 2 failing test runs (3.0) = 6.0
    const result = detectStruggle(stateWith({ toolErrorCount: 3, testFailureCount: 2 }));
    assert.equal(result.score, 6);
    assert.equal(result.shouldEscalate, true);
  });

  it('escalates when 3+ distinct signal types are present', () => {
    const result = detectStruggle(
      stateWith({ toolErrorCount: 3, testFailureCount: 2, fileEdits: { 'a.ts': 3 } })
    );
    assert.deepEqual(result.reasons.sort(), ['file_churn', 'test_failures', 'tool_errors']);
    assert.equal(result.shouldEscalate, true);
  });

  it('counts consecutive errors and plain errors as one signal type', () => {
    const result = detectStruggle(stateWith({ toolErrorCount: 3, consecutiveToolErrors: 2 }));
    assert.deepEqual(result.reasons, ['tool_errors']);
  });

  it('a single abort does not escalate', () => {
    const result = detectStruggle(stateWith({ abortCount: 1 }));
    assert.equal(result.score, 3);
    assert.equal(result.shouldEscalate, false);
  });

  it('a single churned file does not escalate', () => {
    const result = detectStruggle(stateWith({ fileEdits: { 'a.ts': 6 } }));
    assert.equal(result.score, 1);
    assert.equal(result.shouldEscalate, false);
  });

  it('two corrections alone do not escalate', () => {
    const result = detectStruggle(stateWith({ userCorrectionCount: 2 }));
    assert.equal(result.score, 4);
    assert.equal(result.shouldEscalate, false);
  });

  it('two corrections plus an abort escalate', () => {
    const result = detectStruggle(stateWith({ userCorrectionCount: 2, abortCount: 1 }));
    assert.equal(result.score, 7);
    assert.equal(result.shouldEscalate, true);
  });

  it('is blocked during the 3-turn cooldown and free after it', () => {
    const signals = { abortCount: 1, userCorrectionCount: 2 };
    const during = stateWith(signals, 6);
    during.struggleSignals.lastEscalationTurn = 4; // 2 turns ago
    assert.equal(detectStruggle(during).shouldEscalate, false);

    const after = stateWith(signals, 7);
    after.struggleSignals.lastEscalationTurn = 4; // 3 turns ago
    assert.equal(STRUGGLE_THRESHOLDS.ESCALATION_COOLDOWN_TURNS, 3);
    assert.equal(detectStruggle(after).shouldEscalate, true);
  });

  it('reports every reason as a single telemetry-safe token', () => {
    const result = detectStruggle(
      stateWith({ toolErrorCount: 3, testFailureCount: 2, userCorrectionCount: 2, abortCount: 1 })
    );
    assert.ok(result.reasons.length >= 4);
    for (const reason of result.reasons) {
      assert.match(reason, /^[a-z_]{1,36}$/);
    }
  });
});

describe('detectUserCorrection: a hyphenated compound is not a rejection', () => {
  it('does not count compounds that begin with a rejection word', () => {
    for (const text of [
      'No-op the logger in the test environment',
      'Wrong-password attempts should be rate limited; add that',
      'Not-found pages need a link back to the dashboard',
    ]) {
      assert.equal(detectUserCorrection(text, LONG_REPLY), false, text);
    }
  });

  it('still counts a rejection followed by a spaced dash', () => {
    assert.equal(detectUserCorrection('No - that is not what I asked for', LONG_REPLY), true);
  });
});
