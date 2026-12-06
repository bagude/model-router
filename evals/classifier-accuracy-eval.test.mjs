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
