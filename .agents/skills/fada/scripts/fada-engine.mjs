#!/usr/bin/env node
/**
 * Workday Auto FADA (Filtered & Application Diagnostics Analyzer)
 * Read-only diagnostic script for Workday Supabase tables.
 * Strictly obeys Zero Local Screenshots Policy (never writes screenshots to disk).
 */

import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const TRACKING_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'source', 'src'];

export function normalizeWorkdayUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl.trim());
    for (const key of TRACKING_PARAMS) {
      parsed.searchParams.delete(key);
    }
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '').toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

export function parseSinceWindow(since = 'today', now = new Date()) {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const yyyy = istNow.getUTCFullYear();
  const mm = String(istNow.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(istNow.getUTCDate()).padStart(2, '0');

  let targetDateStr = `${yyyy}-${mm}-${dd}`;
  let fullDay = false;

  if (since === 'yesterday') {
    const y = new Date(istNow.getTime() - 24 * 60 * 60 * 1000);
    targetDateStr = `${y.getUTCFullYear()}-${String(y.getUTCMonth() + 1).padStart(2, '0')}-${String(y.getUTCDate()).padStart(2, '0')}`;
    fullDay = true;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    targetDateStr = since;
    fullDay = since !== `${yyyy}-${mm}-${dd}`;
  }

  const startUtc = new Date(`${targetDateStr}T00:00:00.000+05:30`);
  const endUtc = fullDay ? new Date(`${targetDateStr}T23:59:59.999+05:30`) : now;

  return {
    sinceInput: since,
    startIso: startUtc.toISOString(),
    endIso: endUtc.toISOString(),
  };
}

export function summarizeDistributions(rows = []) {
  const byStatus = {};
  const byCompany = {};

  for (const row of rows) {
    const status = row?.status || 'unknown';
    byStatus[status] = (byStatus[status] || 0) + 1;

    const company = row?.company || row?.company_name || 'unknown';
    if (!byCompany[company]) {
      byCompany[company] = { total: 0, submitted: 0, ready_for_review: 0, failed: 0, applying: 0 };
    }
    byCompany[company].total += 1;
    if (status in byCompany[company]) {
      byCompany[company][status] += 1;
    }
  }

  return { total: rows.length, byStatus, byCompany };
}

export function summarizeFailedJobs(rows = []) {
  const byStep = {};
  const byReason = {};
  const cloudProofs = [];

  for (const row of rows) {
    const step = row?.failed_at_step || 'unknown_step';
    byStep[step] = (byStep[step] || 0) + 1;

    const reason = (row?.failure_reason || 'unknown_reason').slice(0, 120);
    byReason[reason] = (byReason[reason] || 0) + 1;

    if (row?.screenshot_path) {
      cloudProofs.push({
        applywizz_id: row.applywizz_id || null,
        company: row.company || null,
        failed_at_step: step,
        screenshot_path: row.screenshot_path,
      });
    }
  }

  return {
    total: rows.length,
    byStep,
    byReason,
    cloudProofsCount: cloudProofs.length,
    cloudProofs: cloudProofs.slice(0, 25),
  };
}

function parseCliArgs(argv) {
  const args = { action: 'all', since: 'today' };
  for (const token of argv) {
    if (token.startsWith('--action=')) args.action = token.slice('--action='.length);
    if (token.startsWith('--since=')) args.since = token.slice('--since='.length);
  }
  return args;
}

async function runDiagnostics() {
  const { action, since } = parseCliArgs(process.argv.slice(2));
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error('FADA Error: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for live DB diagnostics.');
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } });
  const window = parseSinceWindow(since);
  const report = { mode: action, window };

  if (action === 'all' || action === 'filter') {
    const { data: distRows, error: distErr } = await supabase
      .from('job_distributions')
      .select('id, applywizz_id, job_url, status, company, updated_at')
      .gte('updated_at', window.startIso)
      .lte('updated_at', window.endIso)
      .limit(2000);

    if (distErr) throw new Error(`job_distributions query failed: ${distErr.message}`);
    report.distributions = summarizeDistributions(distRows || []);
  }

  if (action === 'all' || action === 'failed') {
    const { data: failedRows, error: failErr } = await supabase
      .from('failed_jobs')
      .select('id, applywizz_id, job_url, company, failed_at_step, failure_reason, screenshot_path, created_at')
      .gte('created_at', window.startIso)
      .lte('created_at', window.endIso)
      .limit(1000);

    if (failErr) throw new Error(`failed_jobs query failed: ${failErr.message}`);
    report.failedJobs = summarizeFailedJobs(failedRows || []);
  }

  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDiagnostics().catch((err) => {
    console.error('FADA execution failed:', err.message);
    process.exit(1);
  });
}
