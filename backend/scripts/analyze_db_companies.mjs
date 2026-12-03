/**
 * analyze_db_companies.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Strictly READ-ONLY (GET only) Supabase DB analyzer.
 * Computes:
 *   1. Unique companies & roles automated (submitted / ready_for_review / scanned)
 *   2. Cross-role form similarity within each company (Jaccard overlap of scraped_questions + step_names)
 *   3. Alphabetical CSV report saved to ~/Downloads/company_role_form_similarity_report.csv (or REPORT_OUT_PATH)
 */

import { writeFileSync } from 'fs';
import { homedir } from 'os';
import { resolve } from 'path';
import dotenv from 'dotenv';

dotenv.config({ path: resolve(process.cwd(), '.env'), quiet: true });

const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');

if (!SUPABASE_URL || !SUPABASE_KEY) {
  throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env');
}

async function fetchAll(table, select = '*') {
  const rows = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const url = `${SUPABASE_URL}/rest/v1/${table}?select=${encodeURIComponent(select)}&limit=${pageSize}&offset=${offset}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
    });
    if (!res.ok) {
      throw new Error(`GET ${table} failed (${res.status}): ${await res.text()}`);
    }
    const batch = await res.json();
    rows.push(...batch);
    if (batch.length < pageSize) break;
  }
  return rows;
}

function normStr(s = '') {
  return String(s || '')
    .toLowerCase()
    .replace(/[*#?:!.,;'"()\[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTenantFromUrl(rawUrl = '') {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host.split('.')[0] || host;
  } catch {
    return '';
  }
}

function extractQuestionSet(scraped) {
  const set = new Set();
  if (!scraped) return set;
  const arr = Array.isArray(scraped)
    ? scraped
    : Array.isArray(scraped?.questions)
      ? scraped.questions
      : typeof scraped === 'object'
        ? Object.keys(scraped)
        : [];
  for (const item of arr) {
    const label = typeof item === 'string'
      ? item
      : item?.question || item?.label || item?.questionLabel || item?.name || '';
    const n = normStr(label);
    if (!n) continue;
    // Ignore dynamic Workday UUIDs, UI buttons, and filled-value echoes so we compare true form questions
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(n)) continue;
    if (/^(language selector|settings selector|sign in|sign out|close|button|current value is |united states of america \+1|press delete to clear)/.test(n)) continue;
    if (/(press delete to clear value|current value is \d)/.test(n)) continue;
    set.add(n);
  }
  return set;
}

function jaccard(setA, setB) {
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const x of setA) {
    if (setB.has(x)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 1 : inter / union;
}

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

async function main() {
  console.log('🔍 Fetching read-only snapshots from Supabase...');
  const [scannedJobs, distributions, failedJobs] = await Promise.all([
    fetchAll('scanned_jobs', 'id,job_url,company,role_title,scraped_questions,question_count,step_names,scan_status'),
    fetchAll('job_distributions', 'id,job_url,company,role_title,status,question_count,scraped_questions'),
    fetchAll('failed_jobs', 'id,job_url,company,role_title,failure_reason,failed_at_step'),
  ]);

  console.log(`   scanned_jobs: ${scannedJobs.length} | job_distributions: ${distributions.length} | failed_jobs: ${failedJobs.length}`);

  // Group by canonical company name (fallback to Workday tenant)
  const companies = new Map();

  function getCompanyBucket(rawCompany, jobUrl) {
    const cleanName = String(rawCompany || '').trim() || extractTenantFromUrl(jobUrl) || 'Unknown';
    const key = cleanName.toLowerCase();
    if (!companies.has(key)) {
      companies.set(key, {
        displayName: cleanName,
        tenants: new Set(),
        roles: new Set(),
        urls: new Set(),
        formsByUrl: new Map(), // url -> { role, qSet, qCount, steps }
        distCounts: { submitted: 0, ready_for_review: 0, failed: 0, other: 0 },
        failedOnlyUrls: new Set(),
      });
    }
    const b = companies.get(key);
    if (rawCompany && rawCompany.trim().length > b.displayName.length && !b.displayName.includes(' ')) {
      b.displayName = rawCompany.trim();
    }
    const tenant = extractTenantFromUrl(jobUrl);
    if (tenant) b.tenants.add(tenant);
    return b;
  }

  for (const sj of scannedJobs) {
    const b = getCompanyBucket(sj.company, sj.job_url);
    const role = String(sj.role_title || '').trim() || 'Unknown Role';
    b.roles.add(role);
    if (sj.job_url) {
      b.urls.add(sj.job_url);
      const qSet = extractQuestionSet(sj.scraped_questions);
      const steps = Array.isArray(sj.step_names) ? sj.step_names.join(' -> ') : String(sj.step_names || '');
      b.formsByUrl.set(sj.job_url, {
        role,
        qSet,
        qCount: Number(sj.question_count) || qSet.size,
        steps,
        scanStatus: sj.scan_status || '',
      });
    }
  }

  for (const d of distributions) {
    const b = getCompanyBucket(d.company, d.job_url);
    const role = String(d.role_title || '').trim();
    if (role) b.roles.add(role);
    if (d.job_url) b.urls.add(d.job_url);

    const st = String(d.status || '').toLowerCase();
    if (st === 'submitted' || st === 'completed') b.distCounts.submitted++;
    else if (st === 'ready_for_review' || st === 'reached_review') b.distCounts.ready_for_review++;
    else if (st === 'failed') b.distCounts.failed++;
    else b.distCounts.other++;

    if (d.job_url && !b.formsByUrl.has(d.job_url) && d.scraped_questions) {
      const qSet = extractQuestionSet(d.scraped_questions);
      if (qSet.size > 0) {
        b.formsByUrl.set(d.job_url, {
          role: role || 'Unknown Role',
          qSet,
          qCount: Number(d.question_count) || qSet.size,
          steps: '',
          scanStatus: st,
        });
      }
    }
  }

  for (const fj of failedJobs) {
    const b = getCompanyBucket(fj.company, fj.job_url);
    const role = String(fj.role_title || '').trim();
    if (role) b.roles.add(role);
    if (fj.job_url) {
      b.urls.add(fj.job_url);
      b.failedOnlyUrls.add(fj.job_url);
    }
  }

  // Sort companies alphabetically
  const sorted = Array.from(companies.values()).sort((a, b) =>
    a.displayName.localeCompare(b.displayName, 'en', { sensitivity: 'base' }),
  );

  const summary = {
    totalCompanies: sorted.length,
    automatedCompanies: 0,
    submittedCompanies: 0,
    readyForReviewCompanies: 0,
    failedOnlyCompanies: 0,
    multiRoleCompanies: 0,
    multiRoleComparable: 0,
    identicalForms: 0,
    mostlySimilarForms: 0,
    differentForms: 0,
    totalUniqueRoles: 0,
    totalUniqueUrls: 0,
  };

  const csvHeaders = [
    'Company Name',
    'Workday Tenant',
    'Automation Status',
    'Unique Roles Count',
    'Unique Job URLs Count',
    'Roles',
    'Forms Similar Across Roles?',
    'Avg Form Overlap %',
    'Question Count Range',
    'Submitted Count',
    'Ready For Review Count',
    'Failed Count',
    'Form Difference Notes',
  ];

  const csvRows = [];

  for (const b of sorted) {
    summary.totalUniqueRoles += b.roles.size;
    summary.totalUniqueUrls += b.urls.size;

    const isSubmitted = b.distCounts.submitted > 0;
    const isReady = b.distCounts.ready_for_review > 0;
    const hasScannedForms = b.formsByUrl.size > 0;

    let autoStatus = 'Failed / Not Automated';
    if (isSubmitted) {
      autoStatus = 'Automated (Submitted)';
      summary.submittedCompanies++;
      summary.automatedCompanies++;
    } else if (isReady) {
      autoStatus = 'Automated (Ready for Review)';
      summary.readyForReviewCompanies++;
      summary.automatedCompanies++;
    } else if (hasScannedForms) {
      autoStatus = 'Scanned (No Dist)';
      summary.automatedCompanies++;
    } else {
      summary.failedOnlyCompanies++;
    }

    const forms = Array.from(b.formsByUrl.values()).filter((f) => f.qSet.size > 0);
    const qCounts = forms.map((f) => f.qCount).filter((n) => n > 0);
    const qRange = qCounts.length === 0
      ? 'N/A'
      : Math.min(...qCounts) === Math.max(...qCounts)
        ? String(Math.min(...qCounts))
        : `${Math.min(...qCounts)} - ${Math.max(...qCounts)}`;

    let similarityLabel = 'N/A (1 Form Only)';
    let avgOverlapPct = '';
    let diffNotes = '';

    if (b.roles.size > 1) summary.multiRoleCompanies++;

    if (forms.length >= 2) {
      summary.multiRoleComparable++;
      let sumSim = 0;
      let pairs = 0;
      const stepSets = new Set(forms.map((f) => f.steps).filter(Boolean));
      const allQs = new Map(); // q -> count of forms

      for (const f of forms) {
        for (const q of f.qSet) {
          allQs.set(q, (allQs.get(q) || 0) + 1);
        }
      }
      for (let i = 0; i < forms.length; i++) {
        for (let j = i + 1; j < forms.length; j++) {
          sumSim += jaccard(forms[i].qSet, forms[j].qSet);
          pairs++;
        }
      }
      const avgSim = pairs > 0 ? sumSim / pairs : 1;
      avgOverlapPct = `${(avgSim * 100).toFixed(1)}%`;

      const varyingQs = Array.from(allQs.entries())
        .filter(([, cnt]) => cnt < forms.length)
        .map(([q]) => q);

      if (avgSim >= 0.999 && stepSets.size <= 1) {
        similarityLabel = 'Yes - Identical (100%)';
        summary.identicalForms++;
        diffNotes = `All ${forms.length} scanned forms have identical questions & steps`;
      } else if (avgSim >= 0.70) {
        similarityLabel = 'Mostly Similar (>=70% overlap)';
        summary.mostlySimilarForms++;
        diffNotes = `${varyingQs.length} role-specific question(s) differ: ${varyingQs.slice(0, 4).join('; ')}`;
      } else {
        similarityLabel = 'No - Different (<70% overlap)';
        summary.differentForms++;
        diffNotes = `${varyingQs.length} differing question(s); steps variants: ${Math.max(1, stepSets.size)}`;
      }
    } else if (b.roles.size >= 2 && forms.length === 1) {
      similarityLabel = 'Only 1 Role Scanned (Others Failed/Unscanned)';
    }

    csvRows.push({
      'Company Name': b.displayName,
      'Workday Tenant': Array.from(b.tenants).join('; '),
      'Automation Status': autoStatus,
      'Unique Roles Count': b.roles.size,
      'Unique Job URLs Count': b.urls.size,
      'Roles': Array.from(b.roles).sort().join(' | '),
      'Forms Similar Across Roles?': similarityLabel,
      'Avg Form Overlap %': avgOverlapPct,
      'Question Count Range': qRange,
      'Submitted Count': b.distCounts.submitted,
      'Ready For Review Count': b.distCounts.ready_for_review,
      'Failed Count': b.distCounts.failed,
      'Form Difference Notes': diffNotes,
    });
  }

  const outPath = process.env.REPORT_OUT_PATH || resolve(homedir(), 'Downloads', 'company_role_form_similarity_report.csv');
  const lines = [csvHeaders.map(csvEscape).join(',')];
  for (const r of csvRows) {
    lines.push(csvHeaders.map((h) => csvEscape(r[h])).join(','));
  }
  writeFileSync(outPath, '\uFEFF' + lines.join('\r\n'), 'utf8');

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log('📊 DB COMPANY & MULTI-ROLE FORM SIMILARITY SUMMARY');
  console.log('══════════════════════════════════════════════════════════════');
  console.log(JSON.stringify(summary, null, 2));
  console.log(`\n📄 CSV saved to: ${outPath}`);

  // Print multi-role comparable companies for quick inspection
  console.log('\n--- MULTI-ROLE COMPARABLE COMPANIES ---');
  for (const r of csvRows.filter((x) => x['Avg Form Overlap %'] !== '')) {
    console.log(
      `${r['Company Name']} | Roles=${r['Unique Roles Count']} | URLs=${r['Unique Job URLs Count']} | ${r['Forms Similar Across Roles?']} (${r['Avg Form Overlap %']}) | Q=${r['Question Count Range']} | ${r['Form Difference Notes']}`,
    );
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
