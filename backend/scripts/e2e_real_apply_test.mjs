#!/usr/bin/env node

/**
 * e2e_real_apply_test.mjs
 *
 * Strict, non-agentic end-to-end test script that runs a real Workday application
 * through the exact production pipeline:
 *   Stage 1: Scan (discover & cache form fields)
 *   Stage 2: Resolve (load candidate profile & pre-resolve answers)
 *   Stage 3: Submit / Review Gate (fill & verify up to Review & Submit, or submit with --confirm-submit)
 *
 * Usage:
 *   node backend/scripts/e2e_real_apply_test.mjs [--url <jobUrl>] [--awl <AWL-ID>] [--confirm-submit] [--headless]
 */

import 'dotenv/config';
import { existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '../..');

// Ensure local execution is allowed BEFORE importing workerPool / envConfig
process.env.RUN_LOCAL_WORKERS = process.env.RUN_LOCAL_WORKERS || 'true';

function parseArgs(argv) {
  const args = argv.slice(2);
  let url = '';
  let awl = '';
  let confirmSubmit = false;
  let headless = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url' && args[i + 1]) url = args[++i];
    else if (args[i] === '--awl' && args[i + 1]) awl = args[++i];
    else if (args[i] === '--confirm-submit') confirmSubmit = true;
    else if (args[i] === '--headless') headless = true;
    else if (args[i] === '--headed') headless = false;
  }
  return { url, awl, confirmSubmit, headless };
}

async function fetchFirstPendingTarget() {
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const { data, error } = await supabase
    .from('batch_job_queue')
    .select('id, applywizz_id, job_url, status')
    .eq('status', 'pending')
    .limit(5);

  if (error) throw new Error(`Supabase query failed: ${error.message}`);
  const row = (data || []).find((r) => r.job_url && r.applywizz_id);
  if (!row) throw new Error('No pending rows found in batch_job_queue. Pass --url and --awl explicitly.');

  const firstAwl = String(row.applywizz_id).split(',')[0].replace(/["'\[\]]/g, '').trim();
  return { jobUrl: row.job_url, applywizzId: firstAwl };
}

async function main() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment.');
  }

  await import('../config/envConfig.mjs');
  process.env.RUN_LOCAL_WORKERS = 'true';
  process.env.IGNORE_CLOUD_SIGNALS = 'true';

  const { normalizeWorkdayLocaleUrl } = await import('../lib/applicationHistory.mjs');
  const { extractWorkdayCompanyName } = await import('../lib/discovery.mjs');
  const { loadProfile } = await import('../lib/planner.mjs');
  const { checkAndPreResolveJobForClient } = await import('../lib/jobFormCache.mjs');
  const { executeWorkerTask } = await import('../lib/workerPool.mjs');

  const opts = parseArgs(process.argv);
  process.env.HEADLESS = opts.headless ? 'true' : 'false';
  let jobUrl = opts.url;
  let applywizzId = opts.awl;

  if (!jobUrl || !applywizzId) {
    console.log('🔎 Picking first pending real application from Supabase batch_job_queue...');
    const target = await fetchFirstPendingTarget();
    jobUrl = jobUrl || target.jobUrl;
    applywizzId = applywizzId || target.applywizzId;
  }

  jobUrl = normalizeWorkdayLocaleUrl(jobUrl);
  const company = extractWorkdayCompanyName(jobUrl) || 'Workday';
  const dryRun = !opts.confirmSubmit;

  console.log('\n============================================================');
  console.log('🧪 STRICT REAL-APPLICATION E2E TEST (Scan → Resolve → Submit)');
  console.log(`   Candidate : ${applywizzId}`);
  console.log(`   Company   : ${company}`);
  console.log(`   Job URL   : ${jobUrl}`);
  console.log(`   Mode      : ${opts.confirmSubmit ? 'LIVE SUBMIT (--confirm-submit)' : 'STRICT REVIEW GATE (dryRun)'}`);
  console.log(`   Browser   : ${opts.headless ? 'Headless' : 'Headed'}`);
  console.log('============================================================\n');

  // ── STAGE 1: SCAN ─────────────────────────────────────────────────────────
  console.log('▶ [STAGE 1/3] Running Form Scan...');
  const scanRes = await executeWorkerTask({
    workerId: 'e2e_scanner',
    task: {
      id: `e2e_scan_${Date.now()}`,
      applywizz_id: applywizzId,
      job_url: jobUrl,
      company,
      isScanOnly: true,
      isClusterBlueprint: true,
    },
    options: {
      isScanOnly: true,
      isClusterBlueprint: true,
      skipJobDistribution: true,
      headless: opts.headless,
      dryRun: true,
      confirmSubmit: false,
      keepBrowserOpen: false,
    },
  });

  console.log(`   Scan Result: status=${scanRes?.status}, scrapedQuestions=${scanRes?.scrapedQuestionsCount || 0}, screenshot=${scanRes?.screenshotUrl || 'none'}`);
  const validScanStatuses = new Set(['reached-review', 'reached_review', 'ready_for_review', 'already_applied']);
  assert.ok(
    validScanStatuses.has(scanRes?.status),
    `[STRICT STAGE 1 FAIL] Expected scan to reach Review or Already Applied, got "${scanRes?.status}" (reason: ${scanRes?.error || scanRes?.reason || 'unknown'})`
  );

  if (scanRes.status === 'already_applied') {
    console.log('ℹ️  Candidate already applied to this job on Workday. Strict E2E verified (already_applied).');
    process.exit(0);
  }

  // ── STAGE 2: RESOLVE ──────────────────────────────────────────────────────
  console.log('\n▶ [STAGE 2/3] Running Answer Resolution...');
  const profilePath = resolve(ROOT_DIR, 'config/profile.yml');
  const profile = await loadProfile(existsSync(profilePath) ? profilePath : null, { applywizzId });
  assert.ok(profile && profile.personal?.email, `[STRICT STAGE 2 FAIL] Failed to load candidate profile for ${applywizzId}`);
  profile._applyWizzId = applywizzId;
  profile._canonicalJobUrl = jobUrl;
  profile._jobUrl = jobUrl;
  profile._company = company;

  const cacheResult = await checkAndPreResolveJobForClient({ jobUrl, profile });
  const resolvedCount = profile._resolvedAnswersMap?.size || Object.keys(profile._answers || {}).length || 0;
  console.log(`   Resolve Result: cacheHit=${Boolean(cacheResult?.hit)}, resolvedAnswers=${resolvedCount}`);
  assert.ok(
    cacheResult?.hit || resolvedCount > 0 || (scanRes?.resolvedAnswers?.length || 0) > 0,
    '[STRICT STAGE 2 FAIL] Zero answers resolved and no cached schema found after Stage 1 scan.'
  );

  // ── STAGE 3: SUBMIT / REVIEW GATE ─────────────────────────────────────────
  console.log(`\n▶ [STAGE 3/3] Running ${opts.confirmSubmit ? 'Live Submission' : 'Review-Gate Fill'}...`);
  const submitRes = await executeWorkerTask({
    workerId: 'e2e_submitter',
    task: {
      id: `e2e_submit_${Date.now()}`,
      applywizz_id: applywizzId,
      job_url: jobUrl,
      company,
      isDirectSubmission: true,
      isApprovedForSubmission: true,
    },
    options: {
      isDirectSubmission: true,
      isApprovedForSubmission: true,
      confirmSubmit: opts.confirmSubmit,
      dryRun,
      headless: opts.headless,
      keepBrowserOpen: false,
    },
  });

  console.log(`   Submit Result: status=${submitRes?.status}, screenshot=${submitRes?.screenshotUrl || 'none'}`);
  const expectedSubmitStatuses = opts.confirmSubmit
    ? new Set(['submitted', 'already_applied'])
    : new Set(['reached-review', 'reached_review', 'ready_for_review', 'already_applied', 'submitted']);

  assert.ok(
    expectedSubmitStatuses.has(submitRes?.status),
    `[STRICT STAGE 3 FAIL] Expected ${[...expectedSubmitStatuses].join('/')}, got "${submitRes?.status}" (reason: ${submitRes?.error || submitRes?.reason || 'unknown'})`
  );
  assert.ok(
    submitRes?.screenshotUrl && String(submitRes.screenshotUrl).startsWith('http'),
    `[STRICT STAGE 3 FAIL] Expected cloud proof screenshot URL, got "${submitRes?.screenshotUrl || 'none'}"`
  );

  console.log('\n✅ STRICT E2E REAL-APPLICATION TEST PASSED (Scan → Resolve → Submit/Review Verified).');
  process.exit(0);
}

main().catch((err) => {
  console.error(`\n❌ ${err.message}`);
  process.exit(1);
});
