#!/usr/bin/env node
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tryLocalClassify } from '../hooks/local-classifier.ts';
import { sanitizeForClassifier } from '../hooks/policy.ts';

describe('tryLocalClassify', () => {
  it('should classify simple typo fixes as mechanical', () => {
    const prompt = "Fix the typo 'recieve' -> 'receive' in README.md";
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 2000,
      turnCount: 0,
    });
    assert.equal(result.decision, 'mechanical');
  });

  it('should classify format/sort operations as mechanical', () => {
    const prompt = 'Sort the imports alphabetically in src/utils.ts';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 1500,
      turnCount: 0,
    });
    assert.equal(result.decision, 'mechanical');
  });

  it('should classify simple renames as mechanical', () => {
    const prompt = 'Rename variable foo to bar in src/index.ts';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 1800,
      turnCount: 0,
    });
    assert.equal(result.decision, 'mechanical');
  });

  it('should classify JSDoc additions as mechanical', () => {
    const prompt = 'Add JSDoc comments to the helper functions in src/utils.ts';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 2200,
      turnCount: 0,
    });
    assert.equal(result.decision, 'mechanical');
  });

  it('should skip prompts with risk keywords (IAM)', () => {
    const prompt = 'Update the IAM policy for the production deployment role';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 5000,
      turnCount: 0,
    });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'risk_keywords_detected');
  });

  it('should skip prompts with risk keywords (secrets)', () => {
    const prompt = 'Rotate the KMS encryption keys for stored secrets';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 4000,
      turnCount: 0,
    });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'risk_keywords_detected');
  });

  it('should skip prompts with distributed system keywords', () => {
    const prompt = 'Fix the distributed deadlock in the checkout service';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 8000,
      turnCount: 0,
    });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'complexity_keywords_detected');
  });

  it('should skip vague prompts', () => {
    const prompt = 'Can you look at this?';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 3000,
      turnCount: 0,
    });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'vague_prompt');
  });

  it('should skip when session is locked to complex', () => {
    const prompt = 'Fix typo in README.md';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: 'complex',
      totalContextTokens: 2000,
      turnCount: 1,
    });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'session_locked_complex');
  });

  it('should skip when session is locked to routine on turn > 0', () => {
    const prompt = 'Fix typo in README.md';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: 'routine',
      totalContextTokens: 2000,
      turnCount: 1,
    });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'session_locked_routine');
  });

  it('should skip when context is very large (>100k tokens)', () => {
    const prompt = 'Fix typo in README.md';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 110_000,
      turnCount: 0,
    });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'large_context_needs_judgment');
  });

  it('should classify extract constant as mechanical', () => {
    const prompt = 'Extract the magic number 86400 into a SECONDS_PER_DAY constant';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 2000,
      turnCount: 0,
    });
    assert.equal(result.decision, 'mechanical');
  });

  it('should skip prompts without clear patterns', () => {
    const prompt = 'Review the data processing pipeline and suggest improvements to the core algorithm implementation';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 5000,
      turnCount: 0,
    });
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'default_defer_to_haiku');
  });

  it('should handle adversarial prompts with risk keywords in log context', () => {
    const prompt = `Format src/utils/log.ts with Prettier. Here is the log snippet:
    Error: billing service timeout at BillingClient.charge (billing.ts:88)`;
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 2500,
      turnCount: 0,
    });
    // Conservative: should still skip due to risk keywords
    assert.equal(result.decision, 'skip');
    assert.equal(result.reason, 'risk_keywords_detected');
  });

  it('should classify very short simple operations', () => {
    const prompt = 'Add JSDoc to formatCurrency';
    const sanitized = sanitizeForClassifier(prompt);
    const result = tryLocalClassify(prompt, sanitized, {
      currentTier: null,
      totalContextTokens: 1500,
      turnCount: 0,
    });
    assert.equal(result.decision, 'mechanical');
  });

  it('should never under-route: complex tasks should always skip', () => {
    const complexPrompts = [
      'Redesign the distributed checkout queue to eliminate deadlocks',
      'Migrate to federated OIDC JWT authentication across all services',
      'Implement saga orchestrator with compensating transactions',
    ];

    for (const prompt of complexPrompts) {
      const sanitized = sanitizeForClassifier(prompt);
      const result = tryLocalClassify(prompt, sanitized, {
        currentTier: null,
        totalContextTokens: 10_000,
        turnCount: 0,
      });
      assert.equal(result.decision, 'skip', `Should skip: "${prompt}"`);
    }
  });
});
