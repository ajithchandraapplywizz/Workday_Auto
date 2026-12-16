import test from 'node:test';
import assert from 'node:assert/strict';
import { purgePreviousPageMemory, snapshotWorkerMemoryMB } from '../lib/pageMemoryManager.mjs';

test('purgePreviousPageMemory discards per-page bloat and keeps bounded buffer cache', async () => {
  const profile = {
    _lastOrchestrator: { records: new Array(500).fill({ big: 'x'.repeat(1000) }) },
    _discoveredFields: [{ label: 'a' }, { label: 'b' }],
    _formErrors: ['err1'],
    _humanRequired: ['q1'],
    _harvestedFields: new Array(100).fill({ label: 'Field', options: ['A', 'B', 'C'] }),
    _filledValues: {
      'First Name': 'Alex',
      'Long Essay': 'Z'.repeat(500),
    },
    _dynamicRetryNorms: new Map([['k', 1]]),
  };

  const stats = await purgePreviousPageMemory(null, profile, {
    stepName: 'My Information',
    isScan: false,
  });

  assert.equal('_lastOrchestrator' in profile, false);
  assert.deepEqual(profile._discoveredFields, []);
  assert.deepEqual(profile._formErrors, []);
  assert.deepEqual(profile._humanRequired, []);
  assert.equal(profile._harvestedFields.length, 0);
  assert.equal(profile._dynamicRetryNorms.size, 0);
  assert.equal(profile._filledValues['First Name'], 'Alex');
  assert.equal(profile._filledValues['Long Essay'].length, 200);
  assert.equal(profile._pageBufferCache.length, 1);
  assert.equal(profile._pageBufferCache[0].step, 'My Information');
  assert.ok(stats.nodeRssMB > 0);
  assert.ok(stats.nodeHeapUsedMB > 0);
});

test('snapshotWorkerMemoryMB returns valid numeric MB metrics', () => {
  const snap = snapshotWorkerMemoryMB(null);
  assert.equal(typeof snap.nodeRssMB, 'number');
  assert.equal(typeof snap.nodeHeapUsedMB, 'number');
  assert.equal(typeof snap.totalWorkerMB, 'number');
  assert.ok(snap.totalWorkerMB >= snap.nodeRssMB);
});
