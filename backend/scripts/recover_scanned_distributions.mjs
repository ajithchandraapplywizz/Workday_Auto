#!/usr/bin/env node
/**
 * recover_scanned_distributions.mjs
 * -----------------------------------------------------------------------------
 * Explicit on-demand recovery tool. NEVER invoked automatically by any daemon,
 * scanner, or resolver. Run ONLY when the developer explicitly instructs to
 * recover previously scanned jobs from `scanned_jobs` back into `job_distributions`.
 *
 * Usage:
 *   node backend/scripts/recover_scanned_distributions.mjs --confirm
 */

import { _legacyDistributeScannedJobsToQueueCandidates } from '../lib/supabaseClient.mjs';
import { runResolvingWorkerPool } from '../lib/resolvingWorkerPool.mjs';

async function main() {
  if (!process.argv.includes('--confirm')) {
    console.log('ℹ️ Refusing to run without --confirm. This script is strictly on-demand.');
    process.exit(1);
  }

  console.log('🔄 [RECOVERY] Explicitly recovering deleted distributions from scanned_jobs...');
  const distRes = await _legacyDistributeScannedJobsToQueueCandidates({ maxJobs: 500 });
  console.log('✅ [RECOVERY] Distribution result:', JSON.stringify(distRes));

  const resolveRes = await runResolvingWorkerPool({ recoverScanned: true });
  console.log('✅ [RECOVERY] Resolver result:', JSON.stringify(resolveRes));
}

main().catch((err) => {
  console.error('❌ [RECOVERY] Failed:', err.message);
  process.exit(1);
});
