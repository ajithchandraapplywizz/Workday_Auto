import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FAIL_FAST_TIMEOUT_MS,
  DYNAMIC_LOAD_TIMEOUT_MS,
  MAX_LINK_ATTEMPTS,
  applyFailFastTimeouts,
  classifyWorkdayError,
  WorkerCircuitBreaker,
  WorkerRateLimiter,
  FailureStatsTracker,
} from '../lib/reliabilityGuards.mjs';

describe('reliabilityGuards', () => {
  it('sets 15s action timeout and 60s dynamic navigation timeout', () => {
    let defaultT = 0;
    let navT = 0;
    const mockPage = {
      setDefaultTimeout: (ms) => { defaultT = ms; },
      setDefaultNavigationTimeout: (ms) => { navT = ms; },
    };
    applyFailFastTimeouts(mockPage);
    assert.equal(FAIL_FAST_TIMEOUT_MS, 15000);
    assert.equal(DYNAMIC_LOAD_TIMEOUT_MS, 60000);
    assert.equal(MAX_LINK_ATTEMPTS, Math.max(1, Number(process.env.MAX_LINK_ATTEMPTS || 3)));
    assert.equal(defaultT, 15000);
    assert.equal(navT, 60000);
  });

  it('classifies transient vs non-transient Workday errors accurately', () => {
    assert.equal(classifyWorkdayError('Timeout 15000ms exceeded').transient, true);
    assert.equal(classifyWorkdayError('net::ERR_CONNECTION_RESET').transient, true);
    assert.equal(classifyWorkdayError('Target page, context or browser has been closed').transient, true);
    assert.equal(classifyWorkdayError('HTTP 503 Service Unavailable').transient, true);

    assert.equal(classifyWorkdayError('Job posting has expired or is no longer available').transient, false);
    assert.equal(classifyWorkdayError('zoho mailbox_not_connected').transient, false);
    assert.equal(classifyWorkdayError('The field Date is required and must have a value').transient, false);
    assert.equal(classifyWorkdayError('Verify you are human captcha').transient, false);
  });

  it('trips circuit breaker after 5 consecutive failures and resets on success', () => {
    const cb = new WorkerCircuitBreaker(5);
    for (let i = 1; i <= 4; i++) {
      const res = cb.recordFailure('w1', `err ${i}`);
      assert.equal(res.tripped, false);
      assert.equal(res.consecutiveFailures, i);
    }
    cb.recordSuccess('w1');
    assert.equal(cb.isTripped('w1'), false);

    for (let i = 1; i <= 5; i++) {
      const res = cb.recordFailure('w1', `fail ${i}`);
      assert.equal(res.tripped, i === 5);
    }
    assert.equal(cb.isTripped('w1'), true);
    cb.reset('w1');
    assert.equal(cb.isTripped('w1'), false);
  });

  it('enforces hourly rate cap and 15-30s pacing delay', () => {
    const rl = new WorkerRateLimiter({ maxPerHour: 3, minDelayMs: 15000, maxDelayMs: 30000 });
    const now = Date.now();
    assert.equal(rl.canProceed('w1', now).allowed, true);
    rl.recordAttempt('w1', now);
    rl.recordAttempt('w1', now + 1000);
    rl.recordAttempt('w1', now + 2000);
    const check = rl.canProceed('w1', now + 3000);
    assert.equal(check.allowed, false);
    assert.equal(check.countInLastHour, 3);
    assert.ok(check.waitMs > 0);

    const delay = rl.getNextDelayMs();
    assert.ok(delay >= 15000 && delay <= 30000);
  });

  it('tracks and ranks top 3 failure causes by step and reason', () => {
    const stats = new FailureStatsTracker();
    stats.record('My Experience', 'Date spinbutton timeout');
    stats.record('My Experience', 'Date spinbutton timeout');
    stats.record('My Experience', 'Date spinbutton timeout');
    stats.record('Voluntary Disclosures', 'Dropdown missing');
    stats.record('Voluntary Disclosures', 'Dropdown missing');
    stats.record('Login', 'Invalid password');
    stats.record('Review', 'Submit timeout');

    const top3 = stats.getTopCauses(3);
    assert.equal(top3.length, 3);
    assert.equal(top3[0].count, 3);
    assert.match(top3[0].cause, /My Experience/);
    assert.equal(top3[1].count, 2);
  });
});
