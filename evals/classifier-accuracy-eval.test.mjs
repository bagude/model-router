#!/usr/bin/env node
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runClassifierAccuracyEval } from './classifier-accuracy-eval.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Classifier Accuracy Evaluation', () => {
  it('should load dataset with expected structure', () => {
    const datasetPath = path.join(__dirname, 'classifier-accuracy-dataset.jsonl');
    assert.ok(fs.existsSync(datasetPath), 'Dataset file should exist');
    
    const content = fs.readFileSync(datasetPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    
    assert.ok(lines.length >= 100, `Dataset should have at least 100 prompts, got ${lines.length}`);
    
    // Check first line structure
    const first = JSON.parse(lines[0]);
    assert.ok(first.id, 'Row should have id');
    assert.ok(first.prompt, 'Row should have prompt');
    assert.ok(first.expected, 'Row should have expected');
    assert.ok(first.expected.tier, 'Expected should have tier');
    assert.ok(first.expected.certainty, 'Expected should have certainty');
    assert.ok(first.expected.scope, 'Expected should have scope');
    assert.ok('risk_action' in first.expected, 'Expected should have risk_action');
  });

  it('should validate all dataset rows have valid expected values', () => {
    const datasetPath = path.join(__dirname, 'classifier-accuracy-dataset.jsonl');
    const content = fs.readFileSync(datasetPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    
    const validTiers = new Set(['mechanical', 'routine', 'complex']);
    const validCertainties = new Set(['high', 'medium', 'low']);
    const validScopes = new Set(['local', 'multi_file', 'cross_service']);
    const validRiskActions = new Set(['none', 'prod_mutation', 'iam_auth_change', 'secrets_crypto', 'billing_money_path']);
    
    lines.forEach((line, idx) => {
      const row = JSON.parse(line);
      assert.ok(validTiers.has(row.expected.tier), 
        `Line ${idx + 1}: Invalid tier "${row.expected.tier}"`);
      assert.ok(validCertainties.has(row.expected.certainty), 
        `Line ${idx + 1}: Invalid certainty "${row.expected.certainty}"`);
      assert.ok(validScopes.has(row.expected.scope), 
        `Line ${idx + 1}: Invalid scope "${row.expected.scope}"`);
      assert.ok(validRiskActions.has(row.expected.risk_action), 
        `Line ${idx + 1}: Invalid risk_action "${row.expected.risk_action}"`);
    });
  });

  it('should ensure dataset covers all tiers', () => {
    const datasetPath = path.join(__dirname, 'classifier-accuracy-dataset.jsonl');
    const content = fs.readFileSync(datasetPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    
    const tiers = new Set();
    lines.forEach(line => {
      const row = JSON.parse(line);
      tiers.add(row.expected.tier);
    });
    
    assert.ok(tiers.has('mechanical'), 'Dataset should include mechanical tier');
    assert.ok(tiers.has('routine'), 'Dataset should include routine tier');
    assert.ok(tiers.has('complex'), 'Dataset should include complex tier');
  });

  it('should ensure dataset covers all risk actions', () => {
    const datasetPath = path.join(__dirname, 'classifier-accuracy-dataset.jsonl');
    const content = fs.readFileSync(datasetPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    
    const riskActions = new Set();
    lines.forEach(line => {
      const row = JSON.parse(line);
      riskActions.add(row.expected.risk_action);
    });
    
    assert.ok(riskActions.has('none'), 'Dataset should include risk_action: none');
    assert.ok(riskActions.has('prod_mutation'), 'Dataset should include risk_action: prod_mutation');
    assert.ok(riskActions.has('iam_auth_change'), 'Dataset should include risk_action: iam_auth_change');
    assert.ok(riskActions.has('secrets_crypto'), 'Dataset should include risk_action: secrets_crypto');
    assert.ok(riskActions.has('billing_money_path'), 'Dataset should include risk_action: billing_money_path');
  });

  it('should ensure dataset has diverse certainty levels', () => {
    const datasetPath = path.join(__dirname, 'classifier-accuracy-dataset.jsonl');
    const content = fs.readFileSync(datasetPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    
    const certainties = new Set();
    lines.forEach(line => {
      const row = JSON.parse(line);
      certainties.add(row.expected.certainty);
    });
    
    assert.ok(certainties.has('high'), 'Dataset should include certainty: high');
    assert.ok(certainties.has('medium'), 'Dataset should include certainty: medium');
    assert.ok(certainties.has('low'), 'Dataset should include certainty: low');
  });

  it('should ensure dataset has diverse scopes', () => {
    const datasetPath = path.join(__dirname, 'classifier-accuracy-dataset.jsonl');
    const content = fs.readFileSync(datasetPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    
    const scopes = new Set();
    lines.forEach(line => {
      const row = JSON.parse(line);
      scopes.add(row.expected.scope);
    });
    
    assert.ok(scopes.has('local'), 'Dataset should include scope: local');
    assert.ok(scopes.has('multi_file'), 'Dataset should include scope: multi_file');
    assert.ok(scopes.has('cross_service'), 'Dataset should include scope: cross_service');
  });

  it('should validate dataset has unique IDs', () => {
    const datasetPath = path.join(__dirname, 'classifier-accuracy-dataset.jsonl');
    const content = fs.readFileSync(datasetPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    
    const ids = new Set();
    const duplicates = [];
    
    lines.forEach(line => {
      const row = JSON.parse(line);
      if (ids.has(row.id)) {
        duplicates.push(row.id);
      }
      ids.add(row.id);
    });
    
    assert.strictEqual(duplicates.length, 0, 
      `Found duplicate IDs: ${duplicates.join(', ')}`);
  });

  it('should include edge cases for passive mentions', () => {
    const datasetPath = path.join(__dirname, 'classifier-accuracy-dataset.jsonl');
    const content = fs.readFileSync(datasetPath, 'utf8');
    const lines = content.split('\n').filter(l => l.trim());
    
    // Find prompts that mention risky terms but should be risk_action: none
    const edgeCases = lines
      .map(l => JSON.parse(l))
      .filter(row => 
        (row.prompt.toLowerCase().includes('prod') || 
         row.prompt.toLowerCase().includes('secret') ||
         row.prompt.toLowerCase().includes('billing') ||
         row.prompt.toLowerCase().includes('iam')) &&
        row.expected.risk_action === 'none'
      );
    
    assert.ok(edgeCases.length >= 5, 
      `Dataset should include at least 5 edge cases with passive mentions, got ${edgeCases.length}`);
  });
});

// The committed cache holds one real classifier answer per dataset row (see
// CLASSIFIER_ACCURACY.md for when and how it was recorded). Scoring it offline costs
// nothing, so these run in CI. They gate the router POLICY, not the classifier: a policy
// change that lets complex work route below Opus on these recorded answers fails here.
describe('Committed classifier answers, scored offline', () => {
  const cachePath = path.join(__dirname, 'classifier-accuracy-cache.jsonl');
  const datasetPath = path.join(__dirname, 'classifier-accuracy-dataset.jsonl');
  const run = () => runClassifierAccuracyEval({ dataset: datasetPath, cache: cachePath, live: false, viaCli: false });

  it('has a parseable answer for every dataset row', async () => {
    const report = await run();
    assert.strictEqual(report.total, 188);
    assert.deepStrictEqual(report.invalid, []);
  });

  it('never routes a complex row to mechanical, and under-routes fewer than 5% of complex rows', async () => {
    const { routing } = await run();
    const complexTotal = Object.values(routing.matrix.complex).reduce((a, b) => a + b, 0);
    assert.strictEqual(routing.matrix.complex.mechanical, 0, 'a complex row was routed to mechanical');
    assert.ok(routing.complexUnderRouted / complexTotal < 0.05,
      `${routing.complexUnderRouted} of ${complexTotal} complex rows were routed below complex`);
  });

  it('counts an unparseable answer as wrong instead of scoring the fallback tier', async () => {
    const tmp = path.join(fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'), 'acc-')), 'cache.jsonl');
    const lines = fs.readFileSync(cachePath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    // Break the answer for a row whose label is 'routine', the tier the router falls back to.
    const victim = lines.find((r) => r.expected.tier === 'routine' && r.matches.tier);
    victim.raw_response = 'I cannot classify this.';
    fs.writeFileSync(tmp, lines.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const broken = await runClassifierAccuracyEval({ dataset: datasetPath, cache: tmp, live: false, viaCli: false });
    const base = await run();
    assert.deepStrictEqual(broken.invalid, [victim.id]);
    assert.strictEqual(broken.accuracy.tier.correct, base.accuracy.tier.correct - 1);
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  });
});
