import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireSharedTab,
  getSharedBrowserPoolStats,
  closeAllSharedBrowsers,
} from '../lib/sharedBrowserPool.mjs';
import { measureBrowserProcessMB, snapshotWorkerMemoryMB } from '../lib/pageMemoryManager.mjs';

test('sharedBrowserPool exports expected pool management functions', () => {
  assert.equal(typeof acquireSharedTab, 'function');
  assert.equal(typeof getSharedBrowserPoolStats, 'function');
  assert.equal(typeof closeAllSharedBrowsers, 'function');
  const stats = getSharedBrowserPoolStats();
  assert.equal(typeof stats.totalBrowsers, 'number');
  assert.equal(typeof stats.totalActiveTabs, 'number');
  assert.ok(Array.isArray(stats.browsers));
});

test('measureBrowserProcessMB safely handles playwright-extra proxies without browser.process()', () => {
  const fakePage = {
    context: () => ({
      browser: () => ({}),
    }),
  };
  const mb = measureBrowserProcessMB(fakePage);
  assert.equal(typeof mb, 'number');
  assert.ok(mb >= 0);

  const snap = snapshotWorkerMemoryMB(fakePage);
  assert.equal(typeof snap.nodeRssMB, 'number');
  assert.equal(typeof snap.browserRssMB, 'number');
  assert.ok(snap.totalWorkerMB >= snap.nodeRssMB);
});
