import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerCircuitBreaker } from '../lib/reliabilityGuards.mjs';

test('WorkerCircuitBreaker trips after max failures and auto-resets after cooldown', async () => {
  const cb = new WorkerCircuitBreaker(3, 50); // 3 failures, 50ms cooldown
  const workerId = 'submitting_worker_test';

  assert.equal(cb.isTripped(workerId), false);

  cb.recordFailure(workerId, 'err 1');
  cb.recordFailure(workerId, 'err 2');
  assert.equal(cb.isTripped(workerId), false);

  const third = cb.recordFailure(workerId, 'err 3');
  assert.equal(third.tripped, true);
  assert.equal(cb.isTripped(workerId), true);
  assert.ok(cb.getCooldownRemainingMs(workerId) > 0);

  await new Promise((r) => setTimeout(r, 70));

  assert.equal(cb.isTripped(workerId), false);
  assert.equal(cb.getCooldownRemainingMs(workerId), 0);
});

test('WorkerCircuitBreaker recordSuccess clears failure count and tripped state', () => {
  const cb = new WorkerCircuitBreaker(2, 60000);
  const workerId = 'submitting_worker_success';

  cb.recordFailure(workerId, 'err 1');
  cb.recordFailure(workerId, 'err 2');
  assert.equal(cb.isTripped(workerId), true);

  cb.recordSuccess(workerId);
  assert.equal(cb.isTripped(workerId), false);
  assert.equal(cb.getCooldownRemainingMs(workerId), 0);
});
