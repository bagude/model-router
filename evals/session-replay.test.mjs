#!/usr/bin/env node
/**
 * Unit tests for session replay harness
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { 
  parseTranscript, 
  extractTurns, 
  calculateTurnCost 
} from './session-replay.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('parseTranscript - should parse valid JSONL', () => {
  const fixturePath = path.join(__dirname, 'fixtures/sessions/mechanical-session.jsonl');
  const records = parseTranscript(fixturePath);
  
  assert.ok(Array.isArray(records));
  assert.ok(records.length > 0);
  assert.strictEqual(records[0].role, 'user');
});

test('extractTurns - should group messages into turns', () => {
  const records = [
    { role: 'user', content: 'Hello', turnOrigin: 'human', uuid: 'turn-1' },
    { role: 'assistant', content: 'Hi!', model: 'claude-sonnet-5-5', usage: { input_tokens: 100, output_tokens: 50 }, id: 'msg-1' },
    { role: 'user', content: 'How are you?', turnOrigin: 'human', uuid: 'turn-2' },
    { role: 'assistant', content: 'Good!', model: 'claude-sonnet-5-5', usage: { input_tokens: 120, output_tokens: 30 }, id: 'msg-2' },
  ];
  
  const turns = extractTurns(records);
  
  assert.strictEqual(turns.length, 2);
  assert.strictEqual(turns[0].userMessage, 'Hello');
  assert.strictEqual(turns[0].assistantReplies.length, 1);
  assert.strictEqual(turns[0].assistantReplies[0], 'Hi!');
  assert.strictEqual(turns[0].usage.inputTokens, 100);
  assert.strictEqual(turns[1].userMessage, 'How are you?');
});

test('extractTurns - should handle array content blocks', () => {
  const records = [
    { 
      role: 'user', 
      content: [
        { type: 'text', text: 'Hello' }
      ], 
      turnOrigin: 'human',
      uuid: 'turn-1' 
    },
    { 
      role: 'assistant', 
      content: [
        { type: 'text', text: 'Hi there!' },
        { type: 'tool_use', name: 'read_file', id: 'tool-1' }
      ],
      model: 'claude-sonnet-5-5',
      usage: { input_tokens: 100, output_tokens: 50 },
      id: 'msg-1' 
    },
  ];
  
  const turns = extractTurns(records);
  
  assert.strictEqual(turns.length, 1);
  assert.strictEqual(turns[0].userMessage, 'Hello');
  assert.strictEqual(turns[0].assistantReplies[0], 'Hi there!');
  assert.strictEqual(turns[0].toolCalls.length, 1);
  assert.strictEqual(turns[0].toolCalls[0], 'read_file');
});

test('extractTurns - should accumulate cache tokens', () => {
  const records = [
    { role: 'user', content: 'Test', turnOrigin: 'human', uuid: 'turn-1' },
    { 
      role: 'assistant', 
      content: 'Response 1',
      model: 'claude-sonnet-5-5',
      usage: { 
        input_tokens: 100, 
        output_tokens: 50,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 100
      },
      id: 'msg-1'
    },
    { 
      role: 'assistant', 
      content: 'Response 2',
      model: 'claude-sonnet-5-5',
      usage: { 
        input_tokens: 20, 
        output_tokens: 30,
        cache_read_input_tokens: 6000,
        cache_creation_input_tokens: 0
      },
      id: 'msg-2'
    },
  ];
  
  const turns = extractTurns(records);
  
  assert.strictEqual(turns.length, 1);
  assert.strictEqual(turns[0].usage.inputTokens, 120);
  assert.strictEqual(turns[0].usage.outputTokens, 80);
  assert.strictEqual(turns[0].usage.cacheReadTokens, 11000);
  assert.strictEqual(turns[0].usage.cacheWriteTokens, 100);
});

test('calculateTurnCost - should calculate basic execution cost', () => {
  const usage = {
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 5000,
    cacheWriteTokens: 1000,
  };
  
  const result = calculateTurnCost('sonnet', usage, null, {});
  
  assert.ok(result.executionCost > 0);
  assert.strictEqual(result.cacheRebuildCost, 0); // No model switch
  assert.strictEqual(result.totalCost, result.executionCost);
  assert.strictEqual(result.model, 'sonnet');
});

test('calculateTurnCost - should calculate cache rebuild cost on model switch', () => {
  const usage = {
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 5000,
    cacheWriteTokens: 1000,
  };
  
  const result = calculateTurnCost('opus', usage, 'sonnet', {});
  
  assert.ok(result.executionCost > 0);
  assert.ok(result.cacheRebuildCost > 0); // Model switch incurs rebuild cost
  assert.strictEqual(result.totalCost, result.executionCost + result.cacheRebuildCost);
  assert.strictEqual(result.model, 'opus');
});

test('calculateTurnCost - should handle same model (no rebuild)', () => {
  const usage = {
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 5000,
    cacheWriteTokens: 0,
  };
  
  const result = calculateTurnCost('sonnet', usage, 'sonnet', {});
  
  assert.strictEqual(result.cacheRebuildCost, 0); // Same model, no rebuild
});

test('extractTurns - should skip tool result messages', () => {
  const records = [
    { role: 'user', content: 'Read file', turnOrigin: 'human', uuid: 'turn-1' },
    { role: 'assistant', content: [{ type: 'tool_use', name: 'read_file' }], model: 'claude-sonnet-5-5', usage: {}, id: 'msg-1' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'file contents' }], uuid: 'turn-1-tool' },
    { role: 'assistant', content: 'Here is the file', model: 'claude-sonnet-5-5', usage: { input_tokens: 100, output_tokens: 50 }, id: 'msg-2' },
  ];
  
  const turns = extractTurns(records);
  
  // Tool results should not create new turns
  assert.strictEqual(turns.length, 1);
  assert.strictEqual(turns[0].userMessage, 'Read file');
  assert.strictEqual(turns[0].assistantReplies.length, 2);
});

test('extractTurns - should handle empty content gracefully', () => {
  const records = [
    { role: 'user', content: '', turnOrigin: 'human', uuid: 'turn-1' },
    { role: 'assistant', content: null, model: 'claude-sonnet-5-5', usage: {}, id: 'msg-1' },
  ];
  
  const turns = extractTurns(records);
  
  assert.strictEqual(turns.length, 1);
  assert.strictEqual(turns[0].userMessage, '');
  assert.strictEqual(turns[0].assistantReplies.length, 1);
  assert.strictEqual(turns[0].assistantReplies[0], '');
});

test('parseTranscript - should handle malformed lines gracefully', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  
  const tmpFile = path.join(os.tmpdir(), `test-${Date.now()}.jsonl`);
  fs.writeFileSync(tmpFile, 
    '{"role":"user","content":"valid"}\n' +
    'invalid json line\n' +
    '{"role":"assistant","content":"also valid"}\n'
  );
  
  try {
    const records = parseTranscript(tmpFile);
    
    // Should parse valid lines and skip invalid ones
    assert.strictEqual(records.length, 2);
    assert.strictEqual(records[0].role, 'user');
    assert.strictEqual(records[1].role, 'assistant');
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

test('extractTurns - should track API call IDs', () => {
  const records = [
    { role: 'user', content: 'Test', turnOrigin: 'human', uuid: 'turn-1' },
    { role: 'assistant', content: 'Response', model: 'claude-sonnet-5-5', usage: {}, id: 'msg-001' },
    { role: 'assistant', content: 'More', model: 'claude-sonnet-5-5', usage: {}, id: 'msg-002' },
  ];
  
  const turns = extractTurns(records);
  
  assert.strictEqual(turns.length, 1);
  assert.deepStrictEqual(turns[0].apiCalls, ['msg-001', 'msg-002']);
});

// Runs the real CLI, so it also covers the entry-point check on every OS: on Windows the
// old check never matched and the command printed nothing.
test('CLI - balanced on the fixtures matches the shipped strategy', async () => {
  const { execFileSync } = await import('node:child_process');
  const stdout = execFileSync(process.execPath, [
    path.join(__dirname, 'session-replay.mjs'),
    '--input', path.join(__dirname, 'fixtures', 'sessions'),
    '--cache', path.join(__dirname, 'fixtures', 'classifier-cache.json'),
    '--strategies', 'balanced,always-sonnet',
    '--json',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

  assert.ok(stdout.trim().length > 0, 'the CLI should print a report');
  const report = JSON.parse(stdout);
  const balanced = report.aggregate.strategies.find((s) => s.strategy === 'balanced').summary;

  // Shipped balanced holds the main-thread model: no Haiku turns, no cache rebuild.
  assert.strictEqual(balanced.modelDistribution.haiku, 0);
  assert.strictEqual(balanced.totalCacheRebuildCost, 0);
  // It classifies every turn except short approvals.
  assert.ok(balanced.classifierCalls > balanced.totalTurns / 2, `classifier ran on ${balanced.classifierCalls} of ${balanced.totalTurns} turns`);
  assert.ok(balanced.classifierCalls <= balanced.totalTurns);
  // The only model change is the Turn-1 Opus promotion in the session that starts with a risk action.
  assert.strictEqual(balanced.modelDistribution.opus, 4);
});
