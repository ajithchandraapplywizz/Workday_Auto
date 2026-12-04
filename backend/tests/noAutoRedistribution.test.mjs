import test from 'node:test';
import assert from 'node:assert/strict';
import { distributeScannedJobsToQueueCandidates } from '../lib/supabaseClient.mjs';
import { runResolvingWorkerPool } from '../lib/resolvingWorkerPool.mjs';

test('distributeScannedJobsToQueueCandidates never auto-resurrects deleted job_distributions', async () => {
  const res = await distributeScannedJobsToQueueCandidates({ maxJobs: 200 });
  assert.deepEqual(res, { distributedCandidates: 0, distributedJobs: 0 });
});

test('runResolvingWorkerPool goes idle when ready_for_review is 0 and no newly scanned URLs exist', async () => {
  const res = await runResolvingWorkerPool({
    checkReadyCountFn: async () => 0,
  });
  assert.equal(res.success, true);
  assert.equal(res.processedCount, 0);
  assert.equal(res.idle, true);
});
