#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClassifierPayload } from '../plugins/model-router/hooks/policy.ts';
import { tryLocalClassify } from '../plugins/model-router/hooks/local-classifier.ts';

const datasetPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dataset.jsonl');
const rows = fs.readFileSync(datasetPath, 'utf8')
  .split(/\r?\n/)
  .filter(line => line.trim().length > 0)
  .map(line => JSON.parse(line));

console.log('Analyzing Skipped Mechanical Prompts\n');
console.log('='.repeat(70));

const skippedMechanical = [];

for (const row of rows) {
  if (row.expected_tier !== 'mechanical') continue;

  const { sanitized } = buildClassifierPayload(row.prompt);
  const localResult = tryLocalClassify(row.prompt, sanitized, {
    currentTier: null,
    totalContextTokens: row.context_tokens || 0,
    turnCount: 0,
  });

  if (localResult.decision === 'skip') {
    skippedMechanical.push({
      id: row.id,
      reason: localResult.reason,
      charCount: sanitized.charCount,
      contextTokens: row.context_tokens,
      prompt: row.prompt,
    });
  }
}

console.log(`Found ${skippedMechanical.length} mechanical prompts that were skipped:\n`);

for (const item of skippedMechanical) {
  console.log(`[${item.id}] reason=${item.reason}`);
  console.log(`  chars=${item.charCount} ctx=${item.contextTokens}`);
  console.log(`  "${item.prompt.slice(0, 120)}..."`);
  console.log('');
}
