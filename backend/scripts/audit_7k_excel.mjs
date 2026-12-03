/**
 * audit_7k_excel.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Standalone, zero-DB-mutation Workday capability audit runner.
 *
 * - Reads job links from a CSV file (e.g. wd_jobs_last_90days_*.csv)
 * - Uses AWL-9999 profile + Lokesh.matla@applywizard.ai + specified S3 resume
 * - Blocks ALL Supabase REST/DB writes (POST/PATCH/PUT/DELETE on /rest/v1/*)
 * - Strictly runs in dryRun mode (confirmSubmit: false) — NEVER clicks Submit
 * - Captures in-memory screenshots and uploads to isolated Storage bucket
 *   `test-audit-screenshots` (Zero Local Screenshots Policy compliant)
 * - Writes results incrementally to `*_results.csv` with columns:
 *   `Reached Review`, `Reason`, `Screenshot`
 *
 * Usage:
 *   node backend/scripts/audit_7k_excel.mjs --input "C:\path\to\file.csv" --limit 25 --unique-companies
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname, basename, extname } from 'path';
import dotenv from 'dotenv';

dotenv.config({ path: resolve(process.cwd(), '.env'), quiet: true });
process.env.RUN_LOCAL_WORKERS = 'true';
if (!process.argv.includes('--run-local-workers')) {
  process.argv.push('--run-local-workers');
}

// ── 1. Strict Zero-DB-CRUD Guard (installed before importing engine modules) ─
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const originalFetch = globalThis.fetch.bind(globalThis);

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input?.url || '';
  const method = String(init?.method || (typeof input !== 'string' ? input?.method : 'GET') || 'GET').toUpperCase();

  // Block all Supabase PostgREST table mutations (no DB CRUD at any cost)
  if (SUPABASE_URL && url.startsWith(`${SUPABASE_URL}/rest/v1/`) && method !== 'GET' && method !== 'HEAD') {
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Block any Supabase Storage writes except our isolated test-audit-screenshots bucket
  if (
    SUPABASE_URL &&
    url.startsWith(`${SUPABASE_URL}/storage/v1/`) &&
    method !== 'GET' &&
    method !== 'HEAD' &&
    !url.includes(`/object/${'test-audit-screenshots'}`) &&
    !url.includes('/storage/v1/bucket')
  ) {
    return new Response(JSON.stringify({ Key: 'dryrun-blocked' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Block any CRM answer-save mutations to apply-wizz.me
  if (url.includes('apply-wizz.me') && method !== 'GET' && method !== 'HEAD') {
    return new Response(JSON.stringify({ ok: true, dryRunBlocked: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return originalFetch(input, init);
};

// Now safe to import project modules
const { chromium } = await import('../lib/stealthBrowser.mjs');
const { loadProfile, generatePlan } = await import('../lib/planner.mjs');
const { fillForm } = await import('../lib/engine.mjs');
const { uploadStorageScreenshot, isSupabaseConfigured } = await import('../lib/supabaseClient.mjs');

const TEST_AWL_ID = 'AWL-9999';
const TEST_EMAIL = 'Lokesh.matla@applywizard.ai';
const TEST_RESUME_URL = 'https://applywizz-prod-v2.s3.us-east-2.amazonaws.com/CRM/AWL-34133-03122026-0937-awl-34133-08102026-0625-resume_naga-dheeraj-sudanagunta_aiml-1.pdf';
const SCREENSHOT_BUCKET = 'test-audit-screenshots';
const PER_LINK_TIMEOUT_MS = 240_000;

function parseArgs(argv) {
  const args = {
    input: 'C:\\Users\\ajith\\Downloads\\wd_jobs_last_90days_202612031801.csv',
    output: '',
    limit: 0,
    offset: 0,
    headless: true,
    uniqueCompanies: false,
    sortNewest: false,
    reset: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--input' && argv[i + 1]) args.input = argv[++i];
    else if (k === '--output' && argv[i + 1]) args.output = argv[++i];
    else if (k === '--limit' && argv[i + 1]) args.limit = Number(argv[++i]) || 0;
    else if (k === '--offset' && argv[i + 1]) args.offset = Number(argv[++i]) || 0;
    else if (k === '--headless' && argv[i + 1]) args.headless = argv[++i] !== 'false';
    else if (k === '--unique-companies') args.uniqueCompanies = true;
    else if (k === '--sort-newest') args.sortNewest = true;
    else if (k === '--reset') args.reset = true;
  }
  if (!args.output) {
    const ext = extname(args.input) || '.csv';
    const base = basename(args.input, ext);
    args.output = resolve(dirname(args.input), `${base}_results${ext}`);
  }
  return args;
}

/**
 * RFC-4180 CSV parser supporting quoted fields, commas, and escaped quotes.
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, '');

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length === 0) return { headers: [], records: [] };

  const headers = rows[0].map((h) => h.trim());
  const records = rows.slice(1)
    .filter((r) => r.some((cell) => String(cell || '').trim() !== ''))
    .map((r) => {
      const obj = {};
      headers.forEach((h, idx) => {
        obj[h] = r[idx] ?? '';
      });
      return obj;
    });
  return { headers, records };
}

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function writeCsv(filePath, headers, records) {
  const lines = [headers.map(csvEscape).join(',')];
  for (const rec of records) {
    lines.push(headers.map((h) => csvEscape(rec[h] ?? '')).join(','));
  }
  const content = '\uFEFF' + lines.join('\r\n');
  try {
    writeFileSync(filePath, content, 'utf8');
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM') {
      const livePath = filePath.replace(/(\.[^.]+)$/, '.live$1');
      writeFileSync(livePath, content, 'utf8');
      console.warn(`   ⚠️  Main CSV locked (open in Excel?) — checkpointed to ${basename(livePath)}`);
    } else {
      throw err;
    }
  }
}

function extractTenantHost(url = '') {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
}

function classifyOutcome(rawResult, error = null) {
  if (error) {
    const msg = String(error.message || error);
    if (/timeout/i.test(msg)) return { reachedReview: 'No', category: 'Timeout / Slow Load', reason: `Timeout: ${msg.slice(0, 180)}` };
    return { reachedReview: 'No', category: 'Runtime / Browser Error', reason: msg.slice(0, 200) };
  }

  const statusStr = typeof rawResult === 'string'
    ? rawResult
    : String(rawResult?.status || '');
  const stepStr = typeof rawResult === 'object' ? String(rawResult?.stoppedAtStep || '') : '';
  const detailStr = typeof rawResult === 'object'
    ? String(rawResult?.failureReason || rawResult?.reason || rawResult?.error || '')
    : '';
  const combined = `${statusStr} ${stepStr} ${detailStr}`.toLowerCase();

  const isReview =
    statusStr === 'reached-review' ||
    statusStr === 'reached_review' ||
    statusStr === 'ready_for_review' ||
    statusStr === 'submitted' ||
    stepStr.toLowerCase().includes('review') ||
    (statusStr === 'human-required' && stepStr.toLowerCase().includes('review'));

  if (isReview) {
    return { reachedReview: 'Yes', category: 'Automated (Reached Review)', reason: '' };
  }
  if (statusStr === 'job_not_found' || /expired|not found|404|closed|no longer/i.test(combined)) {
    return { reachedReview: 'No', category: 'Expired / Closed Job', reason: detailStr || statusStr || 'Job page not found or expired' };
  }
  if (statusStr === 'already_applied' || /already\s*applied/i.test(combined)) {
    return { reachedReview: 'No', category: 'Already Applied (Test Account)', reason: 'Already applied with test email' };
  }
  if (/zoho|mailbox/i.test(combined)) {
    return { reachedReview: 'No', category: 'Zoho / Email Verification', reason: detailStr || statusStr };
  }
  if (/captcha|cloudflare|bot|human verification|blocked/i.test(combined)) {
    return { reachedReview: 'No', category: 'CAPTCHA / Bot Protection (Critical)', reason: detailStr || statusStr };
  }
  if (/auth|sign\s*in|login|password|sso|2fa|mfa/i.test(combined)) {
    return { reachedReview: 'No', category: 'Auth / SSO / Login Blocker', reason: detailStr || statusStr };
  }
  if (/non-workday|unsupported|not workday/i.test(combined)) {
    return { reachedReview: 'No', category: 'Non-Workday / Unsupported ATS', reason: detailStr || statusStr };
  }
  return {
    reachedReview: 'No',
    category: 'Form Validation / Unmapped Step',
    reason: [statusStr, stepStr ? `step=${stepStr}` : '', detailStr].filter(Boolean).join(' | ').slice(0, 220) || 'Stopped before Review',
  };
}

async function buildTestProfile() {
  const profile = await loadProfile(null, { applywizzId: TEST_AWL_ID });
  profile.applywizz_id = TEST_AWL_ID;
  profile._applyWizzId = TEST_AWL_ID;
  profile.company_email = TEST_EMAIL;
  profile.personal = { ...(profile.personal || {}), email: TEST_EMAIL };
  profile._resumeUrl = TEST_RESUME_URL;
  profile.resume_url = TEST_RESUME_URL;
  profile.resumeUrl = TEST_RESUME_URL;

  // Download the exact requested S3 resume AFTER loadProfile so identity-mismatch cache purge doesn't overwrite it
  const resumeDir = resolve(process.cwd(), 'data', 'client-resumes');
  mkdirSync(resumeDir, { recursive: true });
  const targetResumePath = resolve(resumeDir, `${TEST_AWL_ID}.pdf`);
  const res = await originalFetch(TEST_RESUME_URL);
  if (!res.ok) throw new Error(`Failed to fetch test resume PDF (${res.status})`);
  const pdfBuf = Buffer.from(await res.arrayBuffer());
  writeFileSync(targetResumePath, pdfBuf);
  profile._resumePath = targetResumePath;
  console.log(`  📄 Enforced exact test resume (${(pdfBuf.length / 1024).toFixed(1)} KB) -> ${targetResumePath}`);

  return profile;
}

async function main() {
  const args = parseArgs(process.argv);
  console.log(`📂 Input CSV : ${args.input}`);
  console.log(`📄 Output CSV: ${args.output}`);
  console.log(`🧪 Profile   : ${TEST_AWL_ID} | Email: ${TEST_EMAIL}`);
  console.log(`🔒 DB Writes : BLOCKED (Zero CRUD mode) | Submit: DISABLED (dryRun=true)`);

  if (!existsSync(args.input)) {
    throw new Error(`Input file not found: ${args.input}`);
  }

  const rawCsv = readFileSync(args.input, 'utf8');
  const { headers, records } = parseCsv(rawCsv);
  const urlCol = headers.find((h) => /^(url|job_url)$/i.test(h)) || 'url';
  const companyCol = headers.find((h) => /company/i.test(h)) || 'company name';
  const roleCol = headers.find((h) => /role|title/i.test(h)) || 'job role';

  const outHeaders = [...headers];
  for (const col of ['Reached Review', 'Stopped At Step', 'Reason', 'Category', 'Same Flow Across Roles?', 'Screenshot']) {
    if (!outHeaders.includes(col)) outHeaders.push(col);
  }

  // Load existing results for checkpoint resume (checking .live.csv as well in case Excel locked main file)
  const existingMap = new Map();
  const liveOutput = args.output.replace(/(\.[^.]+)$/, '.live$1');
  if (!args.reset) {
    for (const candidatePath of [args.output, liveOutput]) {
      if (existsSync(candidatePath)) {
        const prev = parseCsv(readFileSync(candidatePath, 'utf8'));
        for (const r of prev.records) {
          if (r[urlCol] && (r['Reached Review'] === 'Yes' || r['Reached Review'] === 'No')) {
            existingMap.set(r[urlCol], r);
          }
        }
      }
    }
    if (existingMap.size > 0) {
      console.log(`♻️  Resuming: found ${existingMap.size} already-processed rows in output CSV.`);
    }
  }

  // Build candidate slice
  let targetIndices = records.map((_, i) => i);
  if (args.sortNewest) {
    const dateCol = headers.find((h) => /ingested/i.test(h)) || 'ingestedAt';
    targetIndices.sort((a, b) => {
      const da = Date.parse(records[a][dateCol] || '') || 0;
      const db = Date.parse(records[b][dateCol] || '') || 0;
      return db - da;
    });
    console.log('📅 Sorted newest-first by ingestedAt.');
  }
  if (args.uniqueCompanies) {
    const seenHosts = new Set();
    targetIndices = targetIndices.filter((i) => {
      const host = extractTenantHost(records[i][urlCol]);
      if (seenHosts.has(host)) return false;
      seenHosts.add(host);
      return true;
    });
    console.log(`🏢 Unique-companies filter active: ${targetIndices.length} unique Workday tenant hosts.`);
  }
  if (args.offset > 0) targetIndices = targetIndices.slice(args.offset);
  // Filter out already-processed rows BEFORE applying --limit so --limit N runs N fresh links
  targetIndices = targetIndices.filter((i) => {
    const r = existingMap.get(records[i][urlCol]);
    return !(r && (r['Reached Review'] === 'Yes' || r['Reached Review'] === 'No'));
  });
  if (args.limit > 0) targetIndices = targetIndices.slice(0, args.limit);

  // Merge existing results into working records array
  const outRecords = records.map((r) => {
    const prev = existingMap.get(r[urlCol]);
    return prev ? { ...r, ...prev } : { ...r };
  });

  const baseProfile = await buildTestProfile();
  const workdayPassword = process.env.WORKDAY_PASSWORD || '';
  if (!workdayPassword) {
    console.warn('⚠️  WORKDAY_PASSWORD is empty in .env — account creation/sign-in may fail.');
  }

  let browser = await chromium.launch({ headless: args.headless });
  let processedInBrowser = 0;

  const stats = {
    totalRun: 0,
    reachedReview: 0,
    failed: 0,
    categories: new Map(),
    companiesAutomated: new Set(),
    companiesFailed: new Set(),
  };

  try {
    for (let pos = 0; pos < targetIndices.length; pos++) {
      const idx = targetIndices[pos];
      const row = outRecords[idx];
      const url = String(row[urlCol] || '').trim();
      const company = String(row[companyCol] || extractTenantHost(url)).trim();
      const role = String(row[roleCol] || '').trim();

      if (!url) continue;
      if (row['Reached Review'] === 'Yes' || row['Reached Review'] === 'No') {
        continue;
      }

      // Fast-fail non-Workday URLs without launching a browser context
      if (!/myworkdayjobs\.com/i.test(url)) {
        row['Reached Review'] = 'No';
        row['Category'] = 'Non-Workday / Unsupported ATS';
        row['Reason'] = `Non-Workday URL: ${extractTenantHost(url)}`;
        row['Screenshot'] = '';
        stats.totalRun++;
        stats.failed++;
        stats.companiesFailed.add(extractTenantHost(url));
        stats.categories.set(row['Category'], (stats.categories.get(row['Category']) || 0) + 1);
        writeCsv(args.output, outHeaders, outRecords);
        continue;
      }

      if (!browser || !browser.isConnected() || processedInBrowser >= 10) {
        await browser?.close().catch(() => {});
        browser = await chromium.launch({ headless: args.headless });
        processedInBrowser = 0;
      }

      console.log(`\n[${pos + 1}/${targetIndices.length}] 🏢 ${company} | 💼 ${role}`);
      console.log(`   🔗 ${url}`);

      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      });
      const page = await context.newPage();

      // Clone profile per link so transient _submissionScreenshotUrl / _jobTitle don't bleed
      const linkProfile = {
        ...baseProfile,
        personal: { ...(baseProfile.personal || {}) },
        _company: company,
        _jobTitle: role,
        _canonicalJobUrl: url,
        _jobUrl: url,
      };
      const plan = await generatePlan({ fields: [] }, linkProfile, {
        resumePath: linkProfile._resumePath,
        url,
      }).catch(() => ({ company, role, fills: [], fields: [], resumePath: linkProfile._resumePath }));

      let outcome;
      let stoppedAtStep = '';
      let screenshotUrl = '';
      let timedOut = false;

      try {
        const resultPromise = fillForm(url, plan, {
          workdayEmail: TEST_EMAIL,
          workdayPassword,
          mode: 'signin',
          browser,
          context,
          page,
          confirmSubmit: false,
          dryRun: true,
          isBatch: true,
          profile: linkProfile,
          headless: args.headless,
        });

        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => {
            timedOut = true;
            reject(new Error(`Exceeded ${PER_LINK_TIMEOUT_MS / 1000}s per-link timeout`));
          }, PER_LINK_TIMEOUT_MS),
        );

        const rawResult = await Promise.race([resultPromise, timeoutPromise]);
        if (rawResult && typeof rawResult === 'object') {
          stoppedAtStep = String(rawResult.stoppedAtStep || rawResult.step || rawResult.status || '');
        } else {
          stoppedAtStep = String(rawResult || '');
        }
        outcome = classifyOutcome(rawResult);
      } catch (err) {
        stoppedAtStep = timedOut ? 'Timeout' : 'Error';
        outcome = classifyOutcome(null, err);
      }

      // Capture in-memory screenshot (fullPage when Review & Submit is reached) and stream to isolated Supabase Storage bucket
      try {
        if (!page.isClosed() && isSupabaseConfigured()) {
          const isFullPage = outcome.reachedReview === 'Yes';
          const buf = await page.screenshot({ fullPage: isFullPage, type: 'jpeg', quality: 75, timeout: 12000 })
            .catch(() => page.screenshot({ fullPage: false, type: 'jpeg', quality: 70, timeout: 8000 }).catch(() => null));
          if (buf) {
            const safeHost = extractTenantHost(url).replace(/[^a-z0-9.-]/g, '_').slice(0, 40);
            const filename = `audit_${idx}_${safeHost}_${Date.now()}.jpg`;
            screenshotUrl = (await uploadStorageScreenshot(SCREENSHOT_BUCKET, filename, buf, 'image/jpeg')) || '';
          }
        }
      } catch {
        // Non-fatal
      }

      await context.close().catch(() => {});
      if (timedOut) {
        // Force-recycle browser after timeout so background fillForm promises cannot corrupt next link
        await browser.close().catch(() => {});
        browser = null;
      }
      processedInBrowser++;

      row['Reached Review'] = outcome.reachedReview;
      row['Stopped At Step'] = stoppedAtStep || outcome.category;
      row['Category'] = outcome.category;
      row['Reason'] = outcome.reason;
      row['Screenshot'] = screenshotUrl;

      // Update cross-role flow consistency column for this company
      const compRows = outRecords.filter((r) => (r[companyCol] || '').trim().toLowerCase() === company.toLowerCase() && (r['Reached Review'] === 'Yes' || r['Reached Review'] === 'No'));
      if (compRows.length <= 1) {
        row['Same Flow Across Roles?'] = '1 Role Only';
      } else {
        const flowSignatures = new Set(compRows.map((r) => `${r['Reached Review']}|${r['Stopped At Step']}|${r['Category']}`));
        const label = flowSignatures.size === 1 ? 'Yes - Same Flow' : 'No - Different Flow';
        for (const cr of compRows) cr['Same Flow Across Roles?'] = label;
      }

      stats.totalRun++;
      if (outcome.reachedReview === 'Yes') {
        stats.reachedReview++;
        stats.companiesAutomated.add(extractTenantHost(url));
        console.log(`   ✅ REACHED REVIEW | SS: ${screenshotUrl ? 'uploaded' : 'none'}`);
      } else {
        stats.failed++;
        stats.companiesFailed.add(extractTenantHost(url));
        console.log(`   ❌ FAILED (${outcome.category}): ${outcome.reason}`);
      }
      stats.categories.set(outcome.category, (stats.categories.get(outcome.category) || 0) + 1);

      // Incremental checkpoint write
      writeCsv(args.output, outHeaders, outRecords);
    }
  } finally {
    await browser.close().catch(() => {});
  }

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log('📊 WORKDAY 7K AUDIT SUMMARY');
  console.log('══════════════════════════════════════════════════════════════');
  console.log(`Links Tested       : ${stats.totalRun}`);
  console.log(`Reached Review     : ${stats.reachedReview} (${stats.totalRun ? ((stats.reachedReview / stats.totalRun) * 100).toFixed(1) : 0}%)`);
  console.log(`Failed / Blocked   : ${stats.failed}`);
  console.log(`Companies Automated: ${stats.companiesAutomated.size}`);
  console.log(`Companies Failed   : ${stats.companiesFailed.size}`);
  console.log('Breakdown by Category:');
  for (const [cat, count] of stats.categories.entries()) {
    console.log(`  - ${cat}: ${count}`);
  }
  console.log(`Output saved to: ${args.output}`);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
