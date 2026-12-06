#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const datasetPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dataset.jsonl');
const rows = fs.readFileSync(datasetPath, 'utf8')
  .split(/\r?\n/)
  .filter(line => line.trim().length > 0)
  .map(line => JSON.parse(line));

const stats = {
  total: rows.length,
  byTier: { mechanical: 0, routine: 0, complex: 0 },
  byRisk: { none: 0, prod_mutation: 0, iam_auth_change: 0, secrets_crypto: 0, billing_money_path: 0 },
  lengths: { mechanical: [], routine: [], complex: [] },
  contextTokens: { mechanical: [], routine: [], complex: [] },
};

console.log('Dataset Analysis for Local Pre-Classifier Design\n');
console.log('='.repeat(70));

for (const row of rows) {
  const tier = row.expected_tier;
  const risk = row.expected_risk_action;
  const len = row.prompt.length;
  const ctx = row.context_tokens || 0;
  
  stats.byTier[tier]++;
  stats.byRisk[risk]++;
  stats.lengths[tier].push(len);
  stats.contextTokens[tier].push(ctx);
}

console.log('\n1. TIER DISTRIBUTION:');
for (const [tier, count] of Object.entries(stats.byTier)) {
  console.log(`   ${tier.padEnd(12)} ${count} (${(count / stats.total * 100).toFixed(1)}%)`);
}

console.log('\n2. RISK ACTION DISTRIBUTION:');
for (const [risk, count] of Object.entries(stats.byRisk)) {
  if (count > 0) {
    console.log(`   ${risk.padEnd(20)} ${count}`);
  }
}

console.log('\n3. PROMPT LENGTH STATISTICS (chars):');
for (const tier of ['mechanical', 'routine', 'complex']) {
  const lens = stats.lengths[tier];
  if (lens.length === 0) continue;
  lens.sort((a, b) => a - b);
  const min = lens[0];
  const max = lens[lens.length - 1];
  const median = lens[Math.floor(lens.length / 2)];
  const avg = Math.round(lens.reduce((a, b) => a + b, 0) / lens.length);
  console.log(`   ${tier.padEnd(12)} min=${min} max=${max} median=${median} avg=${avg}`);
}

console.log('\n4. CONTEXT TOKEN STATISTICS:');
for (const tier of ['mechanical', 'routine', 'complex']) {
  const ctxs = stats.contextTokens[tier];
  if (ctxs.length === 0) continue;
  ctxs.sort((a, b) => a - b);
  const min = ctxs[0];
  const max = ctxs[ctxs.length - 1];
  const median = ctxs[Math.floor(ctxs.length / 2)];
  const avg = Math.round(ctxs.reduce((a, b) => a + b, 0) / ctxs.length);
  console.log(`   ${tier.padEnd(12)} min=${min} max=${max} median=${median} avg=${avg}`);
}

// Analyze keyword patterns
console.log('\n5. KEYWORD PATTERNS:');

const riskKeywords = {
  'IAM/auth': /\b(?:iam|auth(?:entication|orization)?|oauth|oidc|jwt|token|session|cookie|credentials?|role|permission|trust|policy|least[- ]privilege)\b/i,
  'secrets/crypto': /\b(?:secret|kms|encrypt(?:ion|ed)?|decrypt|crypto|key|vault|rotation|signing)\b/i,
  'billing/money': /\b(?:billing|invoice|charge|payment|refund|ledger|settlement|money|revenue)\b/i,
  'prod/deploy': /\b(?:prod(?:uction)?|deploy(?:ment)?|canary|rollout|rollback|release|live)\b/i,
};

const complexityKeywords = {
  'distributed': /\b(?:distributed|cross[- ]service|multi[- ]service|microservices?)\b/i,
  'concurrency': /\b(?:deadlock|race\s+condition|concurrent|locking|lease|consensus)\b/i,
  'migration': /\b(?:migration|migrate|schema|backfill|zero[- ]downtime|dual[- ]read)\b/i,
  'architecture': /\b(?:architect(?:ure)?|design|refactor(?:ing)?|redesign|saga|orchestrat(?:or|ion))\b/i,
};

const mechanicalKeywords = {
  'formatting': /\b(?:format|prettier|sort|rename|typo|fix|update)\b/i,
  'simple_ops': /\b(?:add|remove|delete|change|replace|extract|inline)\b/i,
  'docs': /\b(?:readme|changelog|docs?|documentation|comment|jsdoc)\b/i,
};

for (const [category, patterns] of Object.entries({ risk: riskKeywords, complexity: complexityKeywords, mechanical: mechanicalKeywords })) {
  console.log(`\n   ${category.toUpperCase()} KEYWORDS:`);
  for (const [name, pattern] of Object.entries(patterns)) {
    const matches = {
      mechanical: rows.filter(r => r.expected_tier === 'mechanical' && pattern.test(r.prompt)).length,
      routine: rows.filter(r => r.expected_tier === 'routine' && pattern.test(r.prompt)).length,
      complex: rows.filter(r => r.expected_tier === 'complex' && pattern.test(r.prompt)).length,
    };
    const total = matches.mechanical + matches.routine + matches.complex;
    if (total > 0) {
      console.log(`      ${name.padEnd(18)} mech=${matches.mechanical} rout=${matches.routine} comp=${matches.complex} (total=${total})`);
    }
  }
}

// Very short prompts analysis
console.log('\n6. VERY SHORT PROMPTS (<100 chars):');
const veryShort = rows.filter(r => r.prompt.length < 100);
for (const tier of ['mechanical', 'routine', 'complex']) {
  const count = veryShort.filter(r => r.expected_tier === tier).length;
  if (count > 0) {
    console.log(`   ${tier.padEnd(12)} ${count}`);
    veryShort.filter(r => r.expected_tier === tier).forEach(r => {
      console.log(`      "${r.prompt.slice(0, 80)}..."`);
    });
  }
}

// Very long prompts analysis
console.log('\n7. VERY LONG PROMPTS (>500 chars):');
const veryLong = rows.filter(r => r.prompt.length > 500);
for (const tier of ['mechanical', 'routine', 'complex']) {
  const count = veryLong.filter(r => r.expected_tier === tier).length;
  if (count > 0) {
    console.log(`   ${tier.padEnd(12)} ${count}`);
  }
}

console.log('\n' + '='.repeat(70));
console.log('\nSUGGESTED LOCAL PRE-CLASSIFIER RULES:');
console.log('  1. Very short questions (<100 chars, vague) -> defer to Haiku');
console.log('  2. Risk keywords present -> defer to Haiku (conservative)');
console.log('  3. Simple mechanical (typo, format, rename single file, <200 chars) -> mechanical');
console.log('  4. Cross-service or distributed keywords -> defer to Haiku');
console.log('  5. Large context (>100k tokens) -> automatically promote to routine/complex');
console.log('  6. Otherwise -> defer to Haiku');
