import test from 'node:test';
import assert from 'node:assert/strict';
import { getModelPricing, calculateTokenCost } from '../lib/tokenUsage.mjs';

test('getModelPricing returns Haiku rates for claude-haiku-5-5', () => {
  const pricing = getModelPricing('claude-haiku-5-5');
  assert.equal(pricing.prompt, 0.80);
  assert.equal(pricing.completion, 4.00);
  assert.equal(pricing.cache_read, 0.08);
  assert.equal(pricing.cache_write, 1.00);
});

test('calculateTokenCost computes accurate USD cost for claude-haiku-5-5', () => {
  const res = calculateTokenCost({
    model: 'claude-haiku-5-5',
    prompt_tokens: 1_000_000,
    completion_tokens: 500_000,
    cache_read_tokens: 1_000_000,
    cache_write_tokens: 0,
  });
  assert.equal(res.total_tokens, 1_500_000);
  assert.equal(res.prompt_cost, 0.80);
  assert.equal(res.completion_cost, 2.00);
  assert.equal(res.cache_read_cost, 0.08);
  assert.equal(res.total_cost, 2.88);
});
