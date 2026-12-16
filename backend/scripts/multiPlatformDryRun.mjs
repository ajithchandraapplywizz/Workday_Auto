/**
 * multiPlatformDryRun.mjs — Isolated multi-platform dry-run & error-recovery runner.
 *
 * Usage:
 *   node backend/scripts/multiPlatformDryRun.mjs --csv path/to/jobs.csv --limit 10
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hydrateProfileFromApplyWizz } from '../lib/applyWizzClient.mjs';
import { fillForm } from '../lib/engine.mjs';
import { chromium } from '../lib/stealthBrowser.mjs';
import { classifyUrlPlatform, isExcludedUrl } from '../lib/multiPlatform/platformClassifier.mjs';
import {
  classifyStepError,
  loadLearnedRules,
  recordLearnedPattern,
  saveLearnedRules,
} from '../lib/multiPlatform/recoveryLearner.mjs';
import { runGenericAtsDryRun } from '../lib/multiPlatform/genericAtsRunner.mjs';
import { writeCumulativeSummary, writeTenLinkReport } from '../lib/multiPlatform/batchReporter.mjs';

function parseArgs(argv) {
  const args = {
    csv: process.env.DRY_RUN_CSV || path.join(os.homedir(), 'Downloads', 'scoring_check_202612081839.csv'),
    applywizzId: 'AWL-43949',
    start: 0,
    limit: 20,
    platform: '',
    maxRetries: 2,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--csv' && argv[i + 1]) args.csv = argv[++i];
    else if (k === '--applywizz-id' && argv[i + 1]) args.applywizzId = argv[++i];
    else if (k === '--start' && argv[i + 1]) args.start = Number(argv[++i]) || 0;
    else if (k === '--limit' && argv[i + 1]) args.limit = Number(argv[++i]) || 20;
    else if (k === '--platform' && argv[i + 1]) args.platform = String(argv[++i]).toLowerCase();
    else if (k === '--max-retries' && argv[i + 1]) args.maxRetries = Number(argv[++i]) || 2;
  }
  return args;
}

function loadCsvUrls(csvPath) {
  const raw = fs.readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).map((l) => l.replace(/^"|"$/g, '').trim()).filter(Boolean);
  if (lines.length === 0) return [];
  const startIdx = /^url$/i.test(lines[0]) ? 1 : 0;
  return lines.slice(startIdx);
}

async function runSingleLinkWithRecovery(browser, url, profile, learnedStore, { index, maxRetries }) {
  const initialPlatform = classifyUrlPlatform(url);
  const host = (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } })();

  let attempts = 0;
  let lastOutcome = null;

  while (attempts <= maxRetries) {
    attempts += 1;
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      if (initialPlatform === 'workday') {
        const workdayEmail = profile?.personal?.company_email || profile?.personal?.email || profile?.email || '';
        const res = await fillForm(url, {}, {
          dryRun: true,
          confirmSubmit: false,
          workdayEmail,
          workdayPassword: process.env.WORKDAY_PASSWORD || '',
          profile,
          headless: true,
          browser,
          context,
          page,
        });
        const reached = Boolean(res?.reachedReview || res?.dryRunCompleted || res?.status === 'dry_run_complete' || res?.submitted === false && !res?.error);
        lastOutcome = {
          index,
          url,
          platform: 'workday',
          status: res?.error ? 'workday_error' : (reached ? 'reached_last_step' : 'workday_partial'),
          reachedLastStep: reached,
          attempts,
          learnedActions: res?.error ? [`err:${classifyStepError(res.error)}`] : ['workday_dry_run'],
        };
        if (reached || !res?.error) break;
        recordLearnedPattern(learnedStore, { platform: 'workday', host, errorType: classifyStepError(res.error) });
      } else {
        const res = await runGenericAtsDryRun(page, url, profile, learnedStore);
        lastOutcome = {
          index,
          url,
          platform: res.platform,
          status: res.status,
          reachedLastStep: Boolean(res.reachedLastStep),
          attempts,
          learnedActions: res.learnedActions || [],
        };
        if (res.reachedLastStep || ['excluded_redirect', 'expired', 'bot_blocked', 'auth_gate'].includes(res.status)) {
          break;
        }
      }
    } catch (err) {
      const errType = classifyStepError(err?.message || String(err));
      recordLearnedPattern(learnedStore, { platform: initialPlatform, host, errorType: errType });
      lastOutcome = {
        index,
        url,
        platform: initialPlatform,
        status: `error:${errType}`,
        reachedLastStep: false,
        attempts,
        learnedActions: [`retry_after:${errType}`],
      };
    } finally {
      await context.close().catch(() => {});
    }
  }

  return lastOutcome;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const allUrls = loadCsvUrls(args.csv);
  const filtered = allUrls.filter((u) => {
    if (isExcludedUrl(u)) return false;
    if (args.platform && classifyUrlPlatform(u) !== args.platform) return false;
    return true;
  });

  const slice = filtered.slice(args.start, args.start + args.limit);
  console.log(`[MULTI-DRYRUN] Total CSV=${allUrls.length}, Eligible=${filtered.length}, Running=${slice.length} (start=${args.start}, limit=${args.limit})`);

  const profile = await hydrateProfileFromApplyWizz({}, { applywizzId: args.applywizzId });
  const learnedStore = loadLearnedRules();
  const browser = await chromium.launch({ headless: true });

  const allResults = [];
  let batchBuffer = [];
  let batchIndex = 1;

  try {
    for (let i = 0; i < slice.length; i++) {
      const url = slice[i];
      const globalIdx = args.start + i + 1;
      console.log(`[${i + 1}/${slice.length}] Testing (${classifyUrlPlatform(url)}): ${url}`);
      const outcome = await runSingleLinkWithRecovery(browser, url, profile, learnedStore, {
        index: globalIdx,
        maxRetries: args.maxRetries,
      });
      allResults.push(outcome);
      batchBuffer.push(outcome);
      saveLearnedRules(learnedStore);

      console.log(`  -> platform=${outcome.platform} status=${outcome.status} lastStep=${outcome.reachedLastStep} attempts=${outcome.attempts}`);

      if (batchBuffer.length === 10 || i === slice.length - 1) {
        const rep = writeTenLinkReport(batchBuffer, { batchIndex });
        writeCumulativeSummary(allResults, learnedStore);
        console.log(`[REPORT] Batch ${batchIndex} written: ${rep.mdPath} (Last Step: ${rep.reachedLastStepCount}/${batchBuffer.length})`);
        batchBuffer = [];
        batchIndex += 1;
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const { jsonPath, summary } = writeCumulativeSummary(allResults, learnedStore);
  console.log(`[DONE] Processed=${summary.totalProcessed}, ReachedLastStep=${summary.reachedLastStepTotal}, Summary=${jsonPath}`);
}

main().catch((err) => {
  console.error('[MULTI-DRYRUN FATAL]', err);
  process.exit(1);
});
