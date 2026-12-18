import test from 'node:test';
import assert from 'node:assert/strict';
import { getReplicaSuffix, withReplicaSuffix } from '../lib/browserLifecycle.mjs';

test('getReplicaSuffix returns empty string in single-instance / local environments', () => {
  assert.equal(getReplicaSuffix(''), '');
  assert.equal(getReplicaSuffix(null), '');
});

test('withReplicaSuffix generates unique non-colliding worker IDs across Railway replicas', () => {
  const repA = withReplicaSuffix('scanning_worker_1', 'a1b2c3d4-9999-4000');
  const repB = withReplicaSuffix('scanning_worker_1', 'f9e8d7c6-1111-4000');

  assert.equal(repA, 'scanning_worker_1_ra1b2c3');
  assert.equal(repB, 'scanning_worker_1_rf9e8d7');
  assert.notEqual(repA, repB);
  // Idempotent if called twice
  assert.equal(withReplicaSuffix(repA, 'a1b2c3d4-9999-4000'), repA);
});

test('withReplicaSuffix preserves exact base ID when no replica ID is set', () => {
  assert.equal(withReplicaSuffix('submitting_worker_1', ''), 'submitting_worker_1');
});
