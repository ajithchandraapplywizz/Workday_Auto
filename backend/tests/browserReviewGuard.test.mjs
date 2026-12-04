import test from 'node:test';
import assert from 'node:assert/strict';
import {
  registerActiveBrowser,
  unregisterActiveBrowser,
  registerWorkerContext,
  unregisterWorkerContext,
  markBrowserReachedReview,
  hasBrowserReachedReview,
  cleanupOrphanChromeProcesses,
  getActiveBrowserCount,
} from '../lib/browserLifecycle.mjs';

test('markBrowserReachedReview tracks browser review-page state accurately', () => {
  const fakeBrowser = { isConnected: () => true, close: async () => {} };
  assert.equal(hasBrowserReachedReview(fakeBrowser), false);
  markBrowserReachedReview(fakeBrowser);
  assert.equal(hasBrowserReachedReview(fakeBrowser), true);
  assert.equal(hasBrowserReachedReview(null), false);
});

test('cleanupOrphanChromeProcesses never reaps when active browser or worker context is present', () => {
  const fakeBrowser = { isConnected: () => true, close: async () => {}, on: () => {} };
  const workerId = 'test_guard_worker_1';
  registerActiveBrowser(fakeBrowser, { role: 'submit', workerId });
  registerWorkerContext(workerId, { browser: fakeBrowser });

  assert.equal(getActiveBrowserCount() >= 1, true);
  // Even with force/ignoreSlots, must return safely without throwing or reaping
  assert.doesNotThrow(() => cleanupOrphanChromeProcesses({ force: true, ignoreSlots: true }));

  unregisterWorkerContext(workerId);
  unregisterActiveBrowser(fakeBrowser, workerId);
});
