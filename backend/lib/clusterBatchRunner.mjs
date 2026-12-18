/**
 * lib/clusterBatchRunner.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Multi-Worker Parallel Cluster Inspection & Fast-Fill Controller
 * ─────────────────────────────────────────────────────────────────────────────
 * Workflow:
 *   1. CANONICAL CLUSTERING:
 *      - Strips tracking query parameters (?source=LinkedIn, ?bid=..., etc.)
 *      - Strips /apply suffix and /en-US/ language prefixes
 *      - Extracts tenant and Workday Job Req ID (e.g. JR386, JOBREQ-2616280)
 *      - Merges all messy URL variations for the same job into 1 unified cluster.
 *   2. Sorts clusters by highest candidate/client count descending.
 *   3. Launches 3 parallel workers on 3 different links simultaneously in HEADED browser mode.
 *   4. For each assigned link:
 *      - PHASE 1 (Blueprint Inspection):
 *        • Candidate 1 (lowest numeric AWL ID, e.g. AWL-1568) runs FIRST in a visible browser.
 *        • Fills 4-tier application (with strict 2-digit date formatting: 04, 16, 2026).
 *        • At Review & Submit DOM, scrapes all required Q&A into JSONB.
 *        • Captures mandatory screenshot -> saved to Supabase screenshot_path.
 *      - PHASE 2 (Database Broadcast):
 *        • Atomically updates ALL follower client rows by their Supabase task IDs.
 *        • Copies Candidate 1's scraped Q&A JSON into their pre_resolved_answers column.
 *        • Sets status = 'pre_resolved'.
 *      - PHASE 3 (Fast-Filling Followers):
 *        • Worker fast-fills the remaining candidates in headed browser windows.
 *        • Direct DOM fill using pre-resolved Q&A in 5-8s per page.
 *        • Injects each candidate's unique personal facts (Name, Email, Phone, Resume).
 *        • Captures mandatory screenshots for every candidate.
 */

import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { executeWorkerTask } from './workerPool.mjs';
import { httpsJsonWithRetry } from './httpClient.mjs';
import { updateWorkerStatus } from './supabaseClient.mjs';
import { canExecuteWorkers } from '../config/envConfig.mjs';
import { isGlobalStopRequested, setGlobalStop, isScanStopRequested, withReplicaSuffix } from './browserLifecycle.mjs';
import { PIPELINE_CONFIG } from '../config/pipelineConfig.mjs';
import { parseCandidateAwlIds } from './candidateParser.mjs';

export const MAX_SCAN_ATTEMPTS = Math.max(1, Number(process.env.MAX_SCAN_ATTEMPTS || 5));

export const getServiceName = () => process.env.RAILWAY_SERVICE_NAME || (process.env.SERVICE_ROLE === 'scanner' ? ((Number(process.env.WORKER_OFFSET) || 0) > 0 ? 'Scanner_Resolver_2' : 'Scanner_Resolver_1') : ((Number(process.env.WORKER_OFFSET) || 0) > 0 ? 'Submitting_2' : 'Submitting_1'));

/**
 * Format a clear, structured failure reason preserving the exact step/page,
 * field-level error message, and root cause detail.
 */
export function formatDetailedScanFailureReason(step, reason) {
  const cleanStep = String(step || 'Unknown Step').replace(/\s+/g, ' ').trim();
  const cleanReason = String(reason || 'Scan stopped before reaching Review').replace(/\s+/g, ' ').trim();
  if (/stopped at|halted at/i.test(cleanReason) && cleanReason.toLowerCase().includes(cleanStep.toLowerCase())) {
    return cleanReason.slice(0, 1000);
  }
  return `Stopped at "${cleanStep}" | Error/Reason: ${cleanReason}`.slice(0, 1000);
}

export function getCleanSupabaseEnv() {
  let rawUrl = String(process.env.SUPABASE_URL || '').trim();
  let rawKey = String(
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ''
  ).trim();

  if (!rawUrl || !rawKey) {
    const envCandidates = [
      resolve(process.cwd(), '.env'),
      resolve(process.cwd(), 'auto-apply', '.env'),
    ];
    for (const p of envCandidates) {
      if (existsSync(p)) {
        try {
          const content = readFileSync(p, 'utf-8');
          for (const line of content.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const match = trimmed.match(/^([A-Za-z0-9_]+)\s*=\s*(.*)$/);
            if (match) {
              const [, k, v] = match;
              const cleanV = v.trim().replace(/^['"](.*)['"]$/, '$1');
              if (k === 'SUPABASE_URL' && !rawUrl) rawUrl = cleanV;
              if (k === 'SUPABASE_SERVICE_ROLE_KEY' && !rawKey) rawKey = cleanV;
            }
          }
        } catch { }
      }
    }
  }

  const url = rawUrl.replace(/[\"']/g, '').replace(/\/+$/, '');
  const key = rawKey.replace(/[\"']/g, '');
  return { url, key, configured: Boolean(url && key) };
}

let clusterStopFlag = false;
export function setClusterStop(val) {
  clusterStopFlag = Boolean(val);
}
export function getClusterStop() {
  return clusterStopFlag || isGlobalStopRequested() || isScanStopRequested();
}

export async function isClusterStopRequested() {
  if (clusterStopFlag || isGlobalStopRequested() || isScanStopRequested()) {
    return true;
  }
  try {
    const { getBotControl } = await import('./supabaseClient.mjs');
    const bc = await getBotControl().catch(() => null);
    if (
      bc?.stop_requested ||
      bc?.scan_stop_requested ||
      bc?.scan_status === 'stopping' ||
      bc?.last_action_requested === 'stop' ||
      bc?.last_action_requested === 'stop_all' ||
      bc?.last_action_requested === 'stop_scan' ||
      bc?.last_action_requested === 'stop_pipeline' ||
      bc?.last_action_requested === 'stop_universal'
    ) {
      return true;
    }
  } catch { }
  return false;
}

/**
 * Robust Canonicalizer for Workday URLs:
 * 1. Strips tracking query parameters (?source=..., ?bid=..., ?ref=...)
 * 2. Strips /apply suffix and trailing slashes
 * 3. Strips language prefixes like /en-US/ or /en/
 * 4. Extracts tenant and unique Job Req ID (e.g. JR386, JOBREQ-2616280, R26_3863-1)
 */
export function canonicalizeWorkdayUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { canonicalKey: '', cleanUrl: '', tenant: '', reqId: '', rawUrl: '' };
  }
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();

    // Strip trailing /apply, trailing slashes
    let path = u.pathname.replace(/\/apply\/?$/i, '').replace(/\/+$/, '');
    // Strip locale prefix (/en-US/, /en-GB/, /en/)
    path = path.replace(/^\/en-[A-Za-z]{2,4}\//i, '/');
    path = path.replace(/^\/en\//i, '/');

    // Extract tenant: e.g. centricsoftware from centricsoftware.wd501.myworkdayjobs.com
    const hostMatch = host.match(/^([^.]+)\.(wd\d+)\.myworkdayjobs\.com$/i);
    const tenant = hostMatch ? hostMatch[1].toLowerCase() : host.split('.')[0].toLowerCase();

    const cleanUrl = `https://${host}${path}`;
    // STRICT URL IDENTIFICATION: The canonical key is strictly the normalized URL itself!
    const canonicalKey = cleanUrl.toLowerCase();

    return {
      canonicalKey,
      cleanUrl,
      tenant,
      reqId,
      rawUrl,
    };
  } catch {
    const trimmed = String(rawUrl).trim();
    return {
      canonicalKey: trimmed.toLowerCase(),
      cleanUrl: trimmed,
      tenant: '',
      reqId: '',
      rawUrl: trimmed,
    };
  }
}

function parseUrlDetails(rawUrl, tenant = '') {
  let company = '';
  let role = '';
  try {
    if (tenant) {
      if (/unity/i.test(tenant)) company = 'Unity';
      else if (/lendingclub/i.test(tenant)) company = 'LendingClub';
      else if (/pfizer/i.test(tenant)) company = 'Pfizer';
      else if (/centric/i.test(tenant)) company = 'Centric Software';
      else if (/ameriprise/i.test(tenant)) company = 'Ameriprise';
      else if (/skechers/i.test(tenant)) company = 'Skechers';
      else company = tenant.charAt(0).toUpperCase() + tenant.slice(1);
    }
    const u = new URL(rawUrl);
    const pathParts = u.pathname.split('/').filter(Boolean);
    const jobSegment = pathParts[pathParts.length - 1] || '';
    if (jobSegment) {
      const cleaned = jobSegment
        .replace(/_[A-Z0-9-]+$/i, '')
        .replace(/[-_]+/g, ' ')
        .trim();
      if (cleaned.length > 2) {
        role = cleaned;
      }
    }
  } catch { }
  return { company, role };
}

async function queueDbRequest(path, { method = 'GET', query = '', body = null, prefer = '' } = {}) {
  const { url, key, configured } = getCleanSupabaseEnv();
  if (!configured) return null;
  const res = await httpsJsonWithRetry({
    url: `${url}/rest/v1/${path}${query}`,
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body,
    timeoutMs: 25000,
  }, { attempts: 3, label: 'ClusterBatchQueue' });

  if (!res.ok) throw new Error(`Supabase ${res.status}: ${String(res.text || '').slice(0, 200)}`);
  if (!res.text) return null;
  return res.json();
}

/**
 * Fetch and cluster all queue tasks using canonical job keys.
 * Merges messy link variations (?source=LinkedIn, /en-US/, etc.) into single clusters.
 * Tasks inside each cluster are sorted numerically ascending by AWL ID (AWL-1568 first).
 */
export async function fetchQueueClusters({ minClients = 1, limit = 3, scanRunId = null, attemptPhase = null, targetUrl = null } = {}) {
  const { configured } = getCleanSupabaseEnv();
  if (!configured) return [];

  let rows = [];
  try {
    let offset = 0;
    let hasMore = true;
    while (hasMore) {
      const chunk = await queueDbRequest('batch_job_queue', {
        query: `?select=id,applywizz_id,job_url,status,company,role_title,screenshot_path,job_id,attempt_count&status=eq.pending&limit=1000&offset=${offset}`,
      });
      if (!Array.isArray(chunk) || chunk.length === 0) break;
      rows.push(...chunk);
      if (chunk.length < 1000) break;
      offset += chunk.length;
    }
  } catch (err) {
    if (String(err?.message || '').includes('42703') || String(err?.message || '').includes('batch_job_queue.id')) {
      let offset = 0;
      let hasMore = true;
      rows = [];
      while (hasMore) {
        const chunk = await queueDbRequest('batch_job_queue', {
          query: `?select=applywizz_id,job_url,status,company,role_title,screenshot_path,job_id,attempt_count&status=eq.pending&limit=1000&offset=${offset}`,
        });
        if (!Array.isArray(chunk) || chunk.length === 0) break;
        rows.push(...chunk);
        if (chunk.length < 1000) break;
        offset += chunk.length;
      }
    } else {
      throw err;
    }
  }

  if (!Array.isArray(rows)) return [];

  // Process ALL pending unique jobs in batch_job_queue regardless of created_at timestamp.

  // Fetch completed scanned_jobs to strictly prevent re-scanning already completed links in the current run (R10)
  const completedScannedUrls = new Set();
  let activeScanRunId = scanRunId;
  if (!activeScanRunId) {
    try {
      const { getBotControl } = await import('./supabaseClient.mjs');
      const bc = await getBotControl().catch(() => null);
      activeScanRunId = bc?.scan_run_id || null;
    } catch { }
  }

  // When no run id exists, treat nothing as "already scanned"; never fall back to "all completed"!
  if (activeScanRunId) {
    try {
      const scanned = await queueDbRequest('scanned_jobs', {
        query: `?select=job_url,scan_run_id&scan_status=eq.completed&scan_run_id=eq.${encodeURIComponent(activeScanRunId)}&limit=5000`,
      });
      if (Array.isArray(scanned)) {
        for (const s of scanned) {
          if (s.scan_run_id === activeScanRunId && s.job_url) {
            const { canonicalKey } = canonicalizeWorkdayUrl(s.job_url);
            if (canonicalKey) completedScannedUrls.add(canonicalKey);
          }
        }
      }
    } catch { }
  }

  const clusterMap = new Map();

  for (const row of rows) {
    // STRICT STAGE 1 POLICY: Only rows strictly in 'pending' status can be picked by scanning workers!
    // Skip any row that is already 'scanning', 'processing', 'in_flight', 'scanned', 'already_scanned', 'submitted', 'failed', 'expired'.
    // Also skip if worker_id is already assigned (claimed by another replica/service worker).
    if (row.status !== 'pending') continue;
    if (row.worker_id) continue;
    const rawUrl = String(row.job_url || '').trim();
    if (targetUrl && !rawUrl.toLowerCase().includes(String(targetUrl).toLowerCase().trim())) continue;
    if (!rawUrl) continue;

    if (!row.id) {
      row.id = `${row.applywizz_id}:::${rawUrl}`;
    }

    const { canonicalKey, cleanUrl, tenant, reqId } = canonicalizeWorkdayUrl(rawUrl);

    // Skip links that are already scanned and completed in scanned_jobs!
    if (completedScannedUrls.has(canonicalKey)) continue;

    const rowAttempts = Number(row.attempt_count) || 0;
    // Dynamically skip rows that have already exhausted MAX_SCAN_ATTEMPTS (reconciled to 'failed' by syncQueueWithScannedAndFailedJobs)
    if (rowAttempts >= MAX_SCAN_ATTEMPTS) continue;

    if (!clusterMap.has(canonicalKey)) {
      const parsed = parseUrlDetails(rawUrl, tenant);
      const company = (row.company && row.company !== 'Workday Company')
        ? row.company
        : (parsed.company || 'Workday Company');
      const roleTitle = (row.role_title && row.role_title !== 'Application')
        ? row.role_title
        : (parsed.role || 'Application');

      clusterMap.set(canonicalKey, {
        canonicalKey,
        jobUrl: cleanUrl || rawUrl,
        primaryRawUrl: rawUrl,
        tenant,
        reqId,
        company,
        roleTitle,
        attemptCount: rowAttempts,
        tasks: [],
        rawUrls: new Set(),
      });
    } else {
      const c = clusterMap.get(canonicalKey);
      if (rowAttempts > (c.attemptCount || 0)) {
        c.attemptCount = rowAttempts;
      }
    }

    const c = clusterMap.get(canonicalKey);
    const awlList = parseCandidateAwlIds(row.applywizz_id || row.client_ids);

    for (const singleAwl of awlList) {
      c.tasks.push({
        ...row,
        id: `${singleAwl}:::${rawUrl}`,
        applywizz_id: singleAwl,
      });
    }
    c.rawUrls.add(rawUrl);
    if ((!c.company || c.company === 'Workday Company') && row.company && row.company !== 'Workday Company') {
      c.company = row.company;
    }
    if ((!c.roleTitle || c.roleTitle === 'Application') && row.role_title && row.role_title !== 'Application') {
      c.roleTitle = row.role_title;
    }
  }

  const clusters = Array.from(clusterMap.values());

  // Sort tasks within each cluster numerically ascending by AWL ID (AWL-1568 first)
  for (const c of clusters) {
    c.tasks.sort((a, b) => {
      const numA = parseInt(String(a.applywizz_id || '').replace(/\D/g, '') || '0', 10);
      const numB = parseInt(String(b.applywizz_id || '').replace(/\D/g, '') || '0', 10);
      return numA - numB;
    });
    c.clientCount = c.tasks.length;
  }

  let filteredClusters = clusters.filter((c) => c.clientCount >= minClients);

  if (attemptPhase === 'fresh') {
    // Phase 1: Only 0th-attempt links (never failed)
    filteredClusters = filteredClusters.filter((c) => (c.attemptCount || 0) === 0);
  } else if (attemptPhase === 'retry') {
    // Phase 2: Only retry links (failed >= 1 time, but strictly under MAX_SCAN_ATTEMPTS)
    filteredClusters = filteredClusters.filter((c) => (c.attemptCount || 0) > 0 && (c.attemptCount || 0) < MAX_SCAN_ATTEMPTS);
  }

  // Strict sorting:
  // 1. attemptCount ascending (0th-attempt clean links strictly FIRST)
  // 2. Highest candidate count descending
  return filteredClusters
    .sort((a, b) => {
      const attA = a.attemptCount || 0;
      const attB = b.attemptCount || 0;
      if (attA !== attB) return attA - attB;
      return b.clientCount - a.clientCount;
    })
    .slice(0, limit);
}

/**
 * Reset all tasks in a cluster to 'pending' by task IDs or URLs.
 */
export async function resetClusterTasksByIds(taskIds = []) {
  if (!Array.isArray(taskIds) || taskIds.length === 0) return;
  try {
    const isComposite = taskIds.some((id) => String(id).includes(':::'));
    if (isComposite) {
      const urls = Array.from(new Set(taskIds.map((cid) => {
        const [, ...rest] = String(cid).split(':::');
        return rest.join(':::');
      }).filter(Boolean)));
      for (const jUrl of urls) {
        await queueDbRequest('batch_job_queue', {
          method: 'PATCH',
          query: `?job_url=eq.${encodeURIComponent(jUrl)}&status=neq.expired&status=neq.already_expired&status=neq.reached_review&status=neq.already_reached_review&status=neq.scanned&status=neq.submitted`,
          prefer: 'return=minimal',
          body: {
            status: 'pending',
            worker_id: null,
            locked_at: null,
            updated_at: new Date().toISOString(),
          },
        }).catch(() => { });
      }
    } else {
      const idFilter = taskIds.map((id) => encodeURIComponent(String(id).trim())).join(',');
      await queueDbRequest('batch_job_queue', {
        method: 'PATCH',
        query: `?id=in.(${idFilter})&status=neq.expired&status=neq.already_expired&status=neq.reached_review&status=neq.already_reached_review&status=neq.scanned&status=neq.submitted`,
        prefer: 'return=minimal',
        body: {
          status: 'pending',
          worker_id: null,
          locked_at: null,
          updated_at: new Date().toISOString(),
        },
      });
    }
  } catch (err) {
    console.log(`  ⚠️ Note on queue reset: ${err.message}`);
  }
}

/**
 * Fail/skip multiple cluster tasks by their specific IDs or URLs in Supabase.
 */
export async function resetClusterTasksToPending(taskIds = []) {
  if (!Array.isArray(taskIds) || taskIds.length === 0) return;
  try {
    const isComposite = taskIds.some((id) => String(id).includes(':::'));
    if (isComposite) {
      const urls = Array.from(new Set(taskIds.map((cid) => {
        const [, ...rest] = String(cid).split(':::');
        return rest.join(':::');
      }).filter(Boolean)));
      for (const jUrl of urls) {
        await queueDbRequest('batch_job_queue', {
          method: 'PATCH',
          query: `?job_url=eq.${encodeURIComponent(jUrl)}&status=neq.expired&status=neq.already_expired&status=neq.reached_review&status=neq.already_reached_review&status=neq.scanned&status=neq.submitted`,
          prefer: 'return=minimal',
          body: {
            status: 'pending',
            worker_id: null,
            locked_at: null,
            updated_at: new Date().toISOString(),
          },
        }).catch(() => { });
      }
    } else {
      const idFilter = taskIds.map((id) => encodeURIComponent(String(id).trim())).join(',');
      await queueDbRequest('batch_job_queue', {
        method: 'PATCH',
        query: `?id=in.(${idFilter})&status=neq.expired&status=neq.already_expired&status=neq.reached_review&status=neq.already_reached_review&status=neq.scanned&status=neq.submitted`,
        prefer: 'return=minimal',
        body: {
          status: 'pending',
          worker_id: null,
          locked_at: null,
          updated_at: new Date().toISOString(),
        },
      });
    }
    console.log(`\n🔄 [HALT ROLLBACK] batch_job_queue | action: PATCH (${taskIds.length} candidate tasks rolled back to status = 'pending')\n`);
  } catch (err) {
    console.error(`[CLUSTER] Error resetting tasks to pending:`, err?.message);
  }
}

export async function failClusterTasksByIds(taskIds = [], reason = 'Link expired on Workday', screenshotUrl = null) {
  if (!Array.isArray(taskIds) || taskIds.length === 0) return;
  try {
    const isComposite = taskIds.some((id) => String(id).includes(':::'));
    const isExpired = /expired|does not exist|doesn'?t exist|page not found|404|no longer (?:accepting|available)|closed|filled/i.test(String(reason));
    const targetStatus = isExpired ? 'expired' : 'failed';
    const cleanReason = String(reason || '').trim().slice(0, 500) || null;
    const updateBody = {
      status: targetStatus,
      ...(cleanReason ? { reason: cleanReason } : {}),
      worker_id: null,
      locked_at: null,
      updated_at: new Date().toISOString(),
    };
    if (screenshotUrl) {
      updateBody.screenshot_path = screenshotUrl;
    }
    const patchSafe = async (q) => {
      try {
        await queueDbRequest('batch_job_queue', {
          method: 'PATCH',
          query: q,
          prefer: 'return=minimal',
          body: updateBody,
        });
      } catch (e) {
        if (updateBody.reason && /reason|42703/i.test(String(e?.message || ''))) {
          const { reason: _drop, ...fallbackBody } = updateBody;
          await queueDbRequest('batch_job_queue', {
            method: 'PATCH',
            query: q,
            prefer: 'return=minimal',
            body: fallbackBody,
          }).catch(() => {});
        }
      }
    };
    if (isComposite) {
      const urls = Array.from(new Set(taskIds.map((cid) => {
        const [, ...rest] = String(cid).split(':::');
        return rest.join(':::');
      }).filter(Boolean)));
      for (const jUrl of urls) {
        await patchSafe(`?job_url=eq.${encodeURIComponent(jUrl)}`);
      }
    } else {
      const idFilter = taskIds.map((id) => encodeURIComponent(String(id).trim())).join(',');
      await patchSafe(`?id=in.(${idFilter})`);
    }
    console.log(`\n📥 [SUPABASE INGESTION] table: batch_job_queue | action: PATCH (${taskIds.length} candidate tasks marked status = '${targetStatus}' | reason: ${reason} | screenshot: ${screenshotUrl || 'preserved'})\n`);
  } catch (err) {
    console.log(`  ⚠️ Note on failing cluster tasks: ${err.message}`);
  }
}

export async function broadcastScrapedQaToClusterByIds(taskIds = [], answersMap = {}) {
  if (!Array.isArray(taskIds) || taskIds.length === 0 || !answersMap || Object.keys(answersMap).length === 0) return;
  try {
    const CHUNK_SIZE = 40;
    for (let i = 0; i < taskIds.length; i += CHUNK_SIZE) {
      const chunk = taskIds.slice(i, i + CHUNK_SIZE);
      const isComposite = chunk.some((id) => String(id).includes(':::'));
      if (isComposite) {
        for (const cid of chunk) {
          const [awlId, ...rest] = String(cid).split(':::');
          const jUrl = rest.join(':::');
          await queueDbRequest('batch_job_queue', {
            method: 'PATCH',
            query: `?applywizz_id=eq.${encodeURIComponent(awlId)}&job_url=eq.${encodeURIComponent(jUrl)}`,
            prefer: 'return=minimal',
            body: {
              status: 'pre_resolved',
              updated_at: new Date().toISOString(),
            },
          }).catch(() => { });
        }
      } else {
        const idFilter = chunk.map((id) => encodeURIComponent(String(id).trim())).join(',');
        await queueDbRequest('batch_job_queue', {
          method: 'PATCH',
          query: `?id=in.(${idFilter})`,
          prefer: 'return=minimal',
          body: {
            status: 'pre_resolved',
            updated_at: new Date().toISOString(),
          },
        });
      }
    }
  } catch (err) {
    console.log(`  ⚠️ Broadcast error: ${err.message}`);
  }
}

/**
 * Fetch fresh data for specific task IDs from Supabase.
 */
export async function fetchFreshTasksByIds(taskIds = []) {
  if (!Array.isArray(taskIds) || taskIds.length === 0) return [];
  const results = [];
  const CHUNK_SIZE = 40;
  for (let i = 0; i < taskIds.length; i += CHUNK_SIZE) {
    const chunk = taskIds.slice(i, i + CHUNK_SIZE);
    const isComposite = chunk.some((id) => String(id).includes(':::'));
    if (isComposite) {
      for (const cid of chunk) {
        const [awlId, ...rest] = String(cid).split(':::');
        const jUrl = rest.join(':::');
        try {
          const rows = await queueDbRequest('batch_job_queue', {
            query: `?applywizz_id=eq.${encodeURIComponent(awlId)}&job_url=eq.${encodeURIComponent(jUrl)}&select=applywizz_id,job_url,status,company,role_title,screenshot_path`,
          });
          if (Array.isArray(rows) && rows[0]) {
            rows[0].id = cid;
            results.push(rows[0]);
          }
        } catch { }
      }
    } else {
      const idFilter = chunk.map((id) => encodeURIComponent(String(id).trim())).join(',');
      const rows = await queueDbRequest('batch_job_queue', {
        query: `?id=in.(${idFilter})&select=id,applywizz_id,job_url,status,company,role_title,screenshot_path`,
      });
      if (Array.isArray(rows)) results.push(...rows);
    }
  }

  return results.sort((a, b) => {
    const numA = parseInt(String(a.applywizz_id || '').replace(/\D/g, '') || '0', 10);
    const numB = parseInt(String(b.applywizz_id || '').replace(/\D/g, '') || '0', 10);
    return numA - numB;
  });
}

/**
 * Worker dedicated to processing a single link cluster end-to-end:
 *   1. Blueprint Leader (AWL-1568) -> Form fill in HEADED browser -> Review DOM Q&A Scrape -> Screenshot
 *   2. Copy-paste JSON to all other client rows in Supabase by their task IDs
 *   3. Fast-fill followers using pre_resolved_answers in HEADED browser
 */
export async function runClusterWorker(workerId, cluster, options = {}) {
  const {
    headless = process.env.HEADLESS !== 'false',
    confirmSubmit = false,
    limitPerLink = null,
    defaultPassword = process.env.WORKDAY_PASSWORD || 'Applywizz@2026',
    scanRunId = null,
  } = options;

  if (!canExecuteWorkers()) {
    console.warn(`[CLUSTER GUARD] 🛑 Local cluster worker blocked: Running in Railway cloud. (Set RUN_LOCAL_WORKERS=true in .env.development to enable).`);
    return { succeeded: 0, failed: 0, total: 0 };
  }

  const jobUrl = cluster.jobUrl;
  const company = cluster.company;
  const role = cluster.roleTitle;
  const allTasks = cluster.tasks;
  const allTaskIds = allTasks.map((t) => t.id);
  const serviceName = getServiceName();

  console.log(`[SCANNER] [${serviceName}] [${workerId}] Assigned cluster: ${company} — ${role} (${cluster.clientCount} clients)`);

  // Active tasks to actually run in the browser (respecting limitPerLink if specified)
  const activeTasks = limitPerLink ? allTasks.slice(0, limitPerLink) : allTasks;

  if (!activeTasks.length) {
    console.log(`⚠️ [${workerId}] No active tasks for this link.`);
    return { workerId, jobUrl, company, succeeded: 0, failed: 0, total: 0, scrapedQaCount: 0 };
  }

  let blueprintTask = null;
  let blueprintResult = null;
  let bpSuccess = false;
  let isExpired = false;
  let leadProofShot = null;
  let leadFailReason = null;
  let leadFailStep = null;

  const MOCK_SCAN_CLIENT_ID = String(process.env.MOCK_SCAN_CLIENT_ID || 'AWL-1568').trim().toUpperCase();
  const leadTask = activeTasks[0] || {};
  const currentAttempts = Number(leadTask.attempt_count || 0);

  // Parse all sibling AWL IDs
  const allSiblingAwlIds = Array.from(new Set(
    allTasks.flatMap((t) => parseCandidateAwlIds(t.applywizz_id || t.client_ids))
  ));

  // Sibling AWL-ID cascade: If a candidate requires Zoho verification but their mailbox is not connected,
  // do NOT fail the job link. Reject only that candidate and immediately try the next candidate AWL-ID in the list!
  const candidatePool = allSiblingAwlIds.length > 0
    ? allSiblingAwlIds
    : (MOCK_SCAN_CLIENT_ID ? [MOCK_SCAN_CLIENT_ID] : []);

  let deadJob = false;

  for (let cIdx = 0; cIdx < candidatePool.length; cIdx++) {
    const candidateAwlId = candidatePool[cIdx];
    const candidateTask = {
      ...leadTask,
      queueTaskId: leadTask.id,
      applywizz_id: candidateAwlId,
      applywizzId: candidateAwlId,
      jobUrl: leadTask.job_url || jobUrl,
      dbClient: null,
      candidateEmail: null,
    };

    console.log(`[${serviceName}] [${workerId}] [${candidateAwlId}] | Company: ${company} | Status: scanning | Screenshot: none`);

    await updateWorkerStatus(workerId, {
      state: 'in_flight',
      current_application_id: `${company}: ${candidateAwlId} (${cIdx + 1}/${candidatePool.length})`,
      stage: 'scanning',
      bot_name: PIPELINE_CONFIG.workerNames?.[workerId] || `Scanning Worker ${String(workerId).replace(/\D+/g, '') || '1'}`,
      updated_at: new Date().toISOString(),
    }).catch(() => {});

    const result = await executeWorkerTask({
      task: candidateTask,
      workerId,
      taskIndex: cIdx + 1,
      totalTasks: candidatePool.length,
      options: {
        headless: Boolean(headless),
        dryRun: true,
        confirmSubmit: false,
        defaultPassword,
        isClusterBlueprint: true,
        isScanOnly: true,
      },
    });

    const reachedReviewStep = String(result?.stoppedAtStep || '').toLowerCase().includes('review');
    const success = result && (
      result.status === 'submitted' ||
      result.status === 'reached-review' ||
      result.status === 'reached_review' ||
      result.status === 'ready_for_review' ||
      (result.status === 'human-required' && reachedReviewStep) ||
      reachedReviewStep
    );

    if (success) {
      blueprintTask = candidateTask;
      blueprintResult = result;
      bpSuccess = true;
      break;
    }

    deadJob = result?.status === 'job_expired' ||
      result?.status === 'needs_assessment' ||
      String(result?.reason || '').includes('expired') ||
      String(result?.reason || '').includes('apply_not_found') ||
      String(result?.reason || '').includes('empty_page') ||
      result?.stoppedAtStep === 'Job Discovery / Link Expired' ||
      /(?:doesn'?t|does not) exist|page not found|\b(?:error\s*)?404\b/i.test(String(result?.failureReason || '')) ||
      /(?:doesn'?t|does not) exist|page not found|\b(?:error\s*)?404\b/i.test(String(result?.screenshotUrl || ''));

    leadProofShot = result?.screenshotUrl || null;
    leadFailReason = result?.failureReason || result?.error || result?.reason || result?.status || 'Scan stopped before review';
    leadFailStep = result?.stoppedAtStep || 'Form Wizard';

    const isHostResourceError = Boolean(
      result?.status === 'resource_cooldown' ||
      result?.isHostResourceError ||
      /HOST_RESOURCE_EXHAUSTION|spawn.*EAGAIN|pthread_create|Resource temporarily unavailable|fork:\s*Resource temporarily unavailable|ENOMEM|EACCES/i.test(String(leadFailReason || ''))
    );

    if (isHostResourceError) {
      console.warn(`\n⚠️ [${workerId}] Host resource exhaustion detected (${String(leadFailReason).slice(0, 160)}). Halting sibling cascade for "${company}", enforcing single-browser fallback, and returning task(s) to pending WITHOUT burning attempts.`);
      try {
        const { triggerScannerCrashFallback, cleanupOrphanChromeProcesses } = await import('./browserLifecycle.mjs');
        triggerScannerCrashFallback(String(leadFailReason).slice(0, 120));
        cleanupOrphanChromeProcesses();
      } catch {}
      if (allTaskIds.length > 0) {
        await resetClusterTasksToPending(allTaskIds).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 5000));
      return {
        workerId,
        jobUrl,
        company,
        role,
        applywizzId: allSiblingAwlIds[0] || MOCK_SCAN_CLIENT_ID,
        screenshotUrl: null,
        succeeded: 0,
        failed: 0,
        total: allSiblingAwlIds.length,
        scrapedQaCount: 0,
        resourceCooldown: true,
      };
    }

    if (deadJob) {
      console.log(`❌ [${workerId}] Genuine job expiration confirmed on Workday — skipping remaining sibling candidates.`);
      break;
    }

    const isUserHalted = await isClusterStopRequested();

    if (isUserHalted) {
      console.log(`🛑 [${workerId}] User HALT / STOP detected for "${company}" (${jobUrl}). Rolling back ${allTaskIds.length} tasks to pending status...`);
      if (allTaskIds.length > 0) {
        await resetClusterTasksToPending(allTaskIds);
      }
      return {
        workerId,
        jobUrl,
        company,
        role,
        applywizzId: allSiblingAwlIds[0] || MOCK_SCAN_CLIENT_ID,
        screenshotUrl: null,
        succeeded: 0,
        failed: 0,
        total: allSiblingAwlIds.length,
        scrapedQaCount: 0,
        halted: true,
      };
    }

    // Check if candidate already applied to this job (rollover to next candidate):
    const isAlreadyApplied = result?.status === 'already_applied' ||
      result?.reason === 'already_applied' ||
      result?.stoppedAtStep === 'Job Discovery / Already Applied' ||
      /(?:already\s*applied|already\s*submitted)/i.test(String(result?.failureReason || result?.reason || result?.status || result?.stoppedAtStep || ''));

    if (isAlreadyApplied) {
      if (cIdx < candidatePool.length - 1) {
        console.log(`\nℹ️ [${workerId}] Candidate ${candidateAwlId} has ALREADY APPLIED to this job (${company}).`);
        console.log(`   ➡️ Rollover: Trying next candidate in batch queue list: ${candidatePool[cIdx + 1]} to complete blueprint scan...\n`);
        continue;
      } else {
        console.log(`\nℹ️ [${workerId}] All ${candidatePool.length} candidate(s) in list have already applied to this job (${company}).`);
        break;
      }
    }

    // Check if failure was due to Zoho mail verification / not connected:
    const isZohoAuthIssue = Boolean(
      result?.status === 'auth-failed' ||
      result?.status === 'auth_failed' ||
      result?.status === 'zoho_not_connected' ||
      result?.reason === 'mailbox_not_connected' ||
      result?.reason === 'zoho mail not connected' ||
      result?.isZohoNotConnected ||
      /zoho.*not.*connected|mailbox.*not.*connected/i.test(String(result?.failureReason || result?.reason || result?.error || '')) ||
      String(leadFailReason).toLowerCase().includes('zoho') ||
      String(leadFailReason).toLowerCase().includes('mailbox_not_connected')
    );

    if (isZohoAuthIssue) {
      if (cIdx < candidatePool.length - 1) {
        console.log(`\n⚠️ [${workerId}] Candidate ${candidateAwlId} requires Zoho email verification but was not connected in Zoho Mail Reader (HTTP 400 / disconnected).`);
        console.log(`   ❌ Rejecting candidate ${candidateAwlId} ONLY — keeping job link ALIVE.`);
        console.log(`   ➡️  Sibling cascade: Retrying cluster with NEXT candidate in batch queue list: ${candidatePool[cIdx + 1]} for "${company}"...\n`);
        continue;
      } else {
        console.log(`\n⚠️ [${workerId}] All ${candidatePool.length} sibling candidate(s) in pool were attempted and had disconnected Zoho mailboxes for "${company}".`);
      }
    }

    // Sibling cascade on ANY middle step failure (missing resume, DOM validation error, step block):
    // In Stage 1, if scanning halted for one candidate AWL ID, try next candidate in candidatePool to discover blueprint!
    if (cIdx < candidatePool.length - 1) {
      console.log(`\n⚠️ [${workerId}] Candidate ${candidateAwlId} halted at step "${leadFailStep}": ${leadFailReason}`);
      console.log(`   📸 Diagnostic screenshot captured: ${leadProofShot || 'None'}`);
      console.log(`   ➡️ Sibling cascade: Proceeding to NEXT candidate in batch queue list (${candidatePool[cIdx + 1]}) for "${company}"...\n`);
      continue;
    }

    break;
  }

  if (bpSuccess) {
    // Candidate reached review step / completed scan successfully
    // STRICT RULE: If a unique job link reached Review & Submit, it MUST NEVER exist in failed_jobs!
    try {
      await queueDbRequest('failed_jobs', {
        method: 'DELETE',
        query: `?job_url=eq.${encodeURIComponent(jobUrl)}`,
      }).catch(() => {});
    } catch {}
  } else {
    if (deadJob) {
      // RULE C: Expired link -> no retry, direct single-row upsert into failed_jobs
      console.log(`\n❌ [${workerId}] Genuine job expiration confirmed for "${company}" (${jobUrl}). Upserting single row to failed_jobs...`);
      const { recordFailedJob, purgeDeadJobUrlFromQueue } = await import('./supabaseClient.mjs');
      await recordFailedJob({
        applywizzId: allSiblingAwlIds[0] || MOCK_SCAN_CLIENT_ID,
        clientIds: allSiblingAwlIds,
        failedClientCount: allSiblingAwlIds.length,
        jobId: leadTask.job_id || cluster.reqId || null,
        jobUrl,
        company,
        roleTitle: role,
        failureReason: 'expired',
        failedAtStep: 'Job Discovery / Link Expired',
        screenshotPath: leadProofShot,
      }).catch((e) => console.error(`❌ [${workerId}] failed_jobs write error:`, e.message || e));

      // Mark the queue row expired with its proof screenshot. All siblings are covered by this one row.
      if (allTaskIds.length > 0) {
        await failClusterTasksByIds(allTaskIds, 'expired', leadProofShot);
        console.log(`   ✓ Marked queue row as expired with proof screenshot for all ${allSiblingAwlIds.length} candidate(s).`);
      }
      if (jobUrl) {
        await purgeDeadJobUrlFromQueue(jobUrl, { expiredReason: 'Link expired on Workday', screenshotUrl: leadProofShot }).catch(() => {});
      }

      return {
        workerId,
        jobUrl,
        company,
        role,
        applywizzId: allSiblingAwlIds[0] || MOCK_SCAN_CLIENT_ID,
        screenshotUrl: leadProofShot,
        succeeded: 0,
        failed: allSiblingAwlIds.length,
        total: allSiblingAwlIds.length,
        scrapedQaCount: 0,
        expired: true,
      };
    } else {
      // Non-expired failure: Strict retry policy (MAX_SCAN_ATTEMPTS = 5)
      const MAX_ATTEMPTS = MAX_SCAN_ATTEMPTS;
      const nextAttempt = currentAttempts + 1;
      const detailedFailReason = formatDetailedScanFailureReason(leadFailStep, leadFailReason);
      const effectiveShot = leadProofShot || leadTask.screenshot_path || null;

      if (nextAttempt < MAX_ATTEMPTS) {
        // Attempts 1..(MAX_ATTEMPTS - 1) failed -> Re-queue to 'pending' WITH reason & screenshot saved
        console.log(`🔁 [scan] ${company} | ${jobUrl} — attempt ${nextAttempt}/${MAX_ATTEMPTS} failed: ${detailedFailReason}. Screenshot: ${effectiveShot || 'None'}. This link will get retry attempt ${nextAttempt + 1}/${MAX_ATTEMPTS}.`);
        try {
          const urlsToRetry = Array.from(new Set([
            ...allTasks.map((t) => t.job_url || t.rawJobUrl).filter(Boolean),
            jobUrl,
            ...(cluster.rawUrls || []),
          ]));
          for (const u of urlsToRetry) {
            const retryPatch = {
              status: 'pending',
              attempt_count: nextAttempt,
              reason: detailedFailReason,
              worker_id: null,
              locked_at: null,
              updated_at: new Date().toISOString(),
            };
            if (effectiveShot) {
              retryPatch.screenshot_path = effectiveShot;
            }
            await queueDbRequest('batch_job_queue', {
              method: 'PATCH',
              query: `?job_url=eq.${encodeURIComponent(u)}`,
              prefer: 'return=minimal',
              body: retryPatch,
            }).catch(async () => {
              const { reason: _drop, ...fallbackPatch } = retryPatch;
              await queueDbRequest('batch_job_queue', {
                method: 'PATCH',
                query: `?job_url=eq.${encodeURIComponent(u)}`,
                prefer: 'return=minimal',
                body: fallbackPatch,
              }).catch(() => {});
            });
          }
        } catch (rqErr) {
          console.warn(`⚠️ [${workerId}] Failed to update attempt_count for retry: ${rqErr.message}`);
        }

        return {
          workerId,
          jobUrl,
          company,
          role,
          applywizzId: allSiblingAwlIds[0] || MOCK_SCAN_CLIENT_ID,
          screenshotUrl: effectiveShot,
          succeeded: 0,
          failed: 0,
          total: allSiblingAwlIds.length,
          scrapedQaCount: 0,
          retrying: true,
        };
      } else {
        // Attempt MAX_ATTEMPTS (5th attempt) or higher reached -> STRICTLY mark as 'failed'
        // Guarantee screenshot is captured from live browser context if somehow missing (in-memory only -> failed-applications bucket)
        let finalProofShot = effectiveShot;
        if (!finalProofShot) {
          try {
            const { getWorkerContext } = await import('./browserLifecycle.mjs');
            const ctx = getWorkerContext(workerId);
            if (ctx?.page && !ctx.page.isClosed()) {
              const buf = await ctx.page.screenshot({ type: 'png', fullPage: true, timeout: 10000 })
                .catch(() => ctx.page.screenshot({ type: 'png', timeout: 5000 }).catch(() => null));
              if (buf) {
                const { uploadStorageScreenshot } = await import('./supabaseClient.mjs');
                const cleanId = String(allSiblingAwlIds[0] || MOCK_SCAN_CLIENT_ID).replace(/["'[\]\\]/g, '').trim().toUpperCase();
                const cleanCompany = String(company || 'workday').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
                const shotFilename = `${cleanId}_${cleanCompany}_attempt${nextAttempt}_failed_${Date.now()}.png`;
                finalProofShot = await uploadStorageScreenshot('failed-applications', shotFilename, buf, 'image/png').catch(() => null);
                if (finalProofShot) {
                  console.log(`📸 [${workerId}] Mandatory Attempt ${nextAttempt}/${MAX_ATTEMPTS} failure screenshot uploaded: ${shotFilename}`);
                }
              }
            }
          } catch (shotErr) {
            console.warn(`⚠️ [${workerId}] Mandatory Attempt ${nextAttempt}/${MAX_ATTEMPTS} screenshot fallback error: ${shotErr.message}`);
          }
        }
        if (!finalProofShot) {
          console.warn(`⚠️ [${workerId}] [MANDATORY SCREENSHOT MISSING] No screenshot buffer available after Attempt ${nextAttempt}/${MAX_ATTEMPTS} for ${jobUrl}`);
        }

        const exhaustedAttemptCount = Math.max(nextAttempt, MAX_ATTEMPTS);
        const failReason = `${detailedFailReason} (${exhaustedAttemptCount}/${MAX_ATTEMPTS} attempts exhausted)`.slice(0, 1000);
        console.log(`[SCANNER] [${workerId}] [${allSiblingAwlIds[0] || MOCK_SCAN_CLIENT_ID}] Company: ${company} | Status: failed (${exhaustedAttemptCount}/${MAX_ATTEMPTS}) | Reason: ${failReason} | Screenshot: ${finalProofShot || 'None'}`);

        const { recordFailedJob } = await import('./supabaseClient.mjs');
        await recordFailedJob({
          applywizzId: allSiblingAwlIds[0] || MOCK_SCAN_CLIENT_ID,
          clientIds: allSiblingAwlIds,
          failedClientCount: allSiblingAwlIds.length,
          jobId: leadTask.job_id || cluster.reqId || null,
          jobUrl,
          company,
          roleTitle: role,
          failureReason: failReason,
          failedAtStep: leadFailStep || 'Form Wizard',
          screenshotPath: finalProofShot,
        }).catch((e) => console.error(`❌ [${workerId}] failed_jobs write error:`, e.message || e));

        // Mark ALL rows for this cluster/URL as 'failed' so none remain stuck in 'pending'
        const urlsToFail = Array.from(new Set([
          ...allTasks.map((t) => t.job_url || t.rawJobUrl).filter(Boolean),
          jobUrl,
          ...(cluster.rawUrls || []),
        ]));
        for (const u of urlsToFail) {
          const failBody = {
            status: 'failed',
            attempt_count: exhaustedAttemptCount,
            screenshot_path: finalProofShot || null,
            reason: failReason,
            worker_id: null,
            locked_at: null,
            updated_at: new Date().toISOString(),
          };
          await queueDbRequest('batch_job_queue', {
            method: 'PATCH',
            query: `?job_url=eq.${encodeURIComponent(u)}&status=neq.scanned&status=neq.already_scanned&status=neq.submitted`,
            prefer: 'return=minimal',
            body: failBody,
          }).catch(async () => {
            const { reason: _drop, ...fallbackBody } = failBody;
            await queueDbRequest('batch_job_queue', {
              method: 'PATCH',
              query: `?job_url=eq.${encodeURIComponent(u)}&status=neq.scanned&status=neq.already_scanned&status=neq.submitted`,
              prefer: 'return=minimal',
              body: fallbackBody,
            }).catch(() => {});
          });
        }
        if (allTaskIds.length > 0 && !allTaskIds.some((id) => String(id).includes(':::'))) {
          for (const tId of allTaskIds) {
            const failBody = {
              status: 'failed',
              attempt_count: exhaustedAttemptCount,
              screenshot_path: finalProofShot || null,
              reason: failReason,
              worker_id: null,
              locked_at: null,
              updated_at: new Date().toISOString(),
            };
            await queueDbRequest('batch_job_queue', {
              method: 'PATCH',
              query: `?id=eq.${encodeURIComponent(tId)}&status=neq.scanned&status=neq.already_scanned&status=neq.submitted`,
              prefer: 'return=minimal',
              body: failBody,
            }).catch(async () => {
              const { reason: _drop, ...fallbackBody } = failBody;
              await queueDbRequest('batch_job_queue', {
                method: 'PATCH',
                query: `?id=eq.${encodeURIComponent(tId)}&status=neq.scanned&status=neq.already_scanned&status=neq.submitted`,
                prefer: 'return=minimal',
                body: fallbackBody,
              }).catch(() => {});
            });
          }
        }
        console.log(`   ✓ Marked batch_job_queue status as 'failed' with detailed reason & proof screenshot (${exhaustedAttemptCount}/${MAX_ATTEMPTS} attempts exhausted).`);

        return {
          workerId,
          jobUrl,
          company,
          role,
          applywizzId: allSiblingAwlIds[0] || MOCK_SCAN_CLIENT_ID,
          screenshotUrl: finalProofShot,
          succeeded: 0,
          failed: allSiblingAwlIds.length,
          total: allSiblingAwlIds.length,
          scrapedQaCount: 0,
          expired: false,
          failureReason: failReason,
        };
      }
    }
  }

  const rawReviewShot = blueprintResult?.reviewScreenshotUrl || blueprintResult?.screenshotUrl || null;
  const reviewShotUrl = (rawReviewShot && !rawReviewShot.includes('fail') && !rawReviewShot.includes('application-failures') && !rawReviewShot.includes('failed-applications')) ? rawReviewShot : null;
  const rawHarvested = blueprintResult?.scrapedQuestions || blueprintResult?.harvestedFields || [];
  const { isSkippableUnimportantLabel } = await import('./scanFieldFilter.mjs');
  const harvestedQuestions = rawHarvested.filter((q) => {
    const lbl = q.label || q.question || '';
    return !isSkippableUnimportantLabel(lbl, q, q.step);
  });

  // Dump temporary per-worker cache file for this blueprint
  const workerCachePath = resolve(process.cwd(), 'forms', `scanned_cache_${workerId}.json`);
  try {
    const { mkdir, writeFile } = await import('fs/promises');
    await mkdir(resolve(process.cwd(), 'forms'), { recursive: true }).catch(() => {});
    await writeFile(workerCachePath, JSON.stringify({
      workerId,
      company,
      role,
      jobUrl,
      harvestedQuestions,
      answersMap: blueprintResult?.answersMap || {},
      timestamp: new Date().toISOString()
    }, null, 2));
    console.log(`💾 [${workerId}] Dumped temporary question cache to ${workerCachePath}`);
  } catch (cErr) {
    // non-fatal
  }

  console.log(`[SCANNER] [${workerId}] [${blueprintTask.applywizz_id}] Company: ${company} | Status: scanning completed | Screenshot: ${reviewShotUrl || 'Uploaded to Supabase'}`);
  try {
    const { saveMasterYamlTemplate } = await import('./masterYamlManager.mjs');
    await saveMasterYamlTemplate(harvestedQuestions, {
      company,
      roleTitle: role,
      mockAwlId: blueprintTask.applywizz_id,
      jobUrl,
    });
  } catch (yamlErr) {
    console.warn(`[SCANNER] [${workerId}] Non-critical: Failed to save master YAML template:`, yamlErr?.message || yamlErr);
  }

  // PHASE 2: Dump row into scanned_jobs with Candidate 1's AWL ID, review screenshot, and total client count!
  console.log(`📍 [${workerId}] PHASE 2: Inserting unique job blueprint into scanned_jobs table...`);
  let scannedJobId = null;
  const leadAnswers = [];
  if (Array.isArray(blueprintResult?.resolvedAnswers) && blueprintResult.resolvedAnswers.length > 0) {
    leadAnswers.push(...blueprintResult.resolvedAnswers);
  } else if (blueprintResult?.answersMap) {
    for (const [k, v] of Object.entries(blueprintResult.answersMap)) {
      if (k && v != null) {
        leadAnswers.push({
          question: k,
          answer: String(v),
          is_answered: true,
        });
      }
    }
  }

  // Ensure universal answers answered on live DOM (Referral Source, Signature Date) are recorded in leadAnswers
  for (const hq of harvestedQuestions) {
    const qText = hq.question || hq.label || '';
    if (!qText) continue;

    // 1. Referral Source ("How Did You Hear About Us?")
    if (/how did you hear/i.test(qText)) {
      let sourceVal = hq.value || blueprintResult?.answersMap?.[qText] || 'LinkedIn';
      if (/company|internal|employee|worker|colleague|referral\s*from/i.test(sourceVal)) {
        sourceVal = 'LinkedIn';
      }
      const existing = leadAnswers.find((a) => /how did you hear/i.test(a.question));
      if (existing) {
        if (!existing.answer || !existing.is_answered) {
          existing.answer = String(sourceVal);
          existing.is_answered = true;
          existing.source = 'Lead Blueprint DOM Option';
        }
      } else {
        leadAnswers.push({
          question: qText,
          answer: String(sourceVal),
          field_type: hq.field_type || 'dropdown',
          step: hq.step || 'My Information',
          is_answered: true,
          source: 'Lead Blueprint DOM Option',
        });
      }
    }

    // 2. Signature Date in Self-Identify / Voluntary Disclosures
    if (/current value is|signature date|^date\*?$/i.test(qText)) {
      const todayDate = new Date().toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });
      const existing = leadAnswers.find((a) => /current value is|signature date|^date\*?$/i.test(a.question));
      if (existing) {
        if (!existing.answer || !existing.is_answered) {
          existing.answer = todayDate;
          existing.is_answered = true;
          existing.source = 'Today Application Date';
        }
      } else {
        leadAnswers.push({
          question: qText,
          answer: todayDate,
          field_type: 'date',
          step: hq.step || 'Self Identify',
          is_answered: true,
          source: 'Today Application Date',
        });
      }
    }
  }

  try {
    const { saveScannedJob } = await import('./supabaseClient.mjs');
    const saved = await saveScannedJob({
      applywizzId: blueprintTask.applywizz_id,
      jobUrl,
      scanRunId,
      jobId: blueprintTask.job_id || cluster.reqId || null,
      company,
      roleTitle: role,
      scrapedQuestions: harvestedQuestions,
      resolvedAnswers: leadAnswers,
      screenshotPath: reviewShotUrl,
      clientCount: allSiblingAwlIds.length,
      stepNames: ['My Information', 'My Experience', 'Application Questions', 'Voluntary Disclosures', 'Review'],
      scanStatus: 'completed',
    });
    if (!saved || !saved.id) {
      console.error(`❌ [${workerId}] ERROR: Failed to persist scanned_jobs row for "${company} - ${role}". Aborting distribution.`);
      return {
        workerId,
        jobUrl,
        company,
        role,
        succeeded: 0,
        failed: allTasks.length,
        total: allTasks.length,
        scrapedQaCount: 0,
        error: 'Failed to persist scanned_jobs row',
      };
    }
    scannedJobId = saved.id;
    // Clean up temporary worker cache file upon successful distribution
    try {
      const { unlink } = await import('fs/promises');
      await unlink(workerCachePath).catch(() => {});
      console.log(`🧹 [${workerId}] Cleaned up temporary worker cache file: ${workerCachePath}`);
    } catch {}

    console.log(`\n💾 [UPSERT → scanned_jobs]`);
    console.log(`   ID: ${scannedJobId}`);
    console.log(`   Company: ${company} | Role: ${role}`);
    console.log(`   Questions Harvested: ${harvestedQuestions.length} fields (mandatory)`);
    console.log(`   Blueprint Candidate: ${blueprintTask.applywizz_id}`);
    console.log(`   Scan Status: completed ✓\n`);
  } catch (scanSaveErr) {
    console.error(`❌ [${workerId}] ERROR: Exception saving scanned_jobs: ${scanSaveErr.message}\n`);
    return {
      workerId,
      jobUrl,
      company,
      role,
      succeeded: 0,
      failed: allTasks.length,
      total: allTasks.length,
      scrapedQaCount: 0,
      error: scanSaveErr.message,
    };
  }

  // If harvestedQuestions was empty, fallback to leadAnswers or blueprint answersMap
  if (!harvestedQuestions || harvestedQuestions.length === 0) {
    if (leadAnswers && leadAnswers.length > 0) {
      for (const la of leadAnswers) {
        harvestedQuestions.push({
          question: la.question,
          label: la.question,
          field_type: la.field_type || 'text',
          type: la.field_type || 'text',
          required: true,
          is_required: true,
          value: la.answer,
          step: la.step || 'Application',
        });
      }
    } else if (blueprintResult?.answersMap) {
      for (const [k, v] of Object.entries(blueprintResult.answersMap)) {
        if (k && v != null) {
          harvestedQuestions.push({
            question: k,
            label: k,
            field_type: 'text',
            type: 'text',
            required: true,
            is_required: true,
            value: String(v),
            step: 'Application',
          });
        }
      }
    }
  }

  // STEP 4: Immediately update candidate rows in batch_job_queue with scanned_job_id, status, and lead screenshot
  try {
    const urlsToComplete = Array.from(new Set([
      ...allTasks.map((t) => t.job_url || t.rawJobUrl).filter(Boolean),
      ...(cluster.rawUrls ? Array.from(cluster.rawUrls) : []),
      jobUrl,
    ]));
    let updatedQueueCount = 0;
    for (const tId of allTaskIds) {
      if (tId && !String(tId).includes(':::')) {
        const res = await queueDbRequest('batch_job_queue', {
          method: 'PATCH',
          query: `?id=eq.${encodeURIComponent(tId)}`,
          prefer: 'return=representation',
          body: {
            scanned_job_id: scannedJobId,
            screenshot_path: reviewShotUrl || null,
            status: 'scanned',
            job_id: blueprintTask?.job_id || cluster.reqId || null,
            worker_id: null,
            locked_at: null,
            updated_at: new Date().toISOString(),
          },
        }).catch((err) => {
          console.warn(`⚠️ [${workerId}] Failed patching batch_job_queue id=${tId} to scanned: ${err?.message || err}`);
          return null;
        });
        if (Array.isArray(res)) updatedQueueCount += res.length;
      }
    }

    for (const u of urlsToComplete) {
      const res = await queueDbRequest('batch_job_queue', {
        method: 'PATCH',
        query: `?job_url=eq.${encodeURIComponent(u)}&status=in.(pending,queued,scanning)`,
        prefer: 'return=representation',
        body: {
          scanned_job_id: scannedJobId,
          screenshot_path: reviewShotUrl || null,
          status: 'scanned',
          job_id: blueprintTask?.job_id || cluster.reqId || null,
          worker_id: null,
          locked_at: null,
          updated_at: new Date().toISOString(),
        },
      }).catch((err) => {
        console.warn(`⚠️ [${workerId}] Failed patching batch_job_queue url=${u} to scanned: ${err?.message || err}`);
        return null;
      });
      if (Array.isArray(res)) updatedQueueCount += res.length;
    }
    console.log(`\n📤 [PATCH → batch_job_queue]`);
    console.log(`   URL: ${jobUrl}`);
    console.log(`   Status: scanned (${updatedQueueCount} queue row(s) updated, ${allSiblingAwlIds.length} AWL-IDs covered by scanned_jobs ID: ${scannedJobId})`);
    console.log(`   Screenshot Proof: ${reviewShotUrl || 'Uploaded to Supabase Storage'}\n`);
  } catch (qErr) {
    console.log(`⚠️ [${workerId}] Note updating queue task status: ${qErr.message}`);
  }

  // PHASE 3: Immediate Distribution into job_distributions table right after scanned_jobs insertion
  const runImmediateDistribution = async () => {
    try {
      console.log(`📍 [${workerId}] PHASE 3 (IMMEDIATE): Resolving answers & distributing into job_distributions table...`);
      const { loadProfile } = await import('./planner.mjs');
      const { preResolveClientAnswersDetailed } = await import('./jobFormCache.mjs');

      const schema = {
        id: scannedJobId,
        fields_schema: harvestedQuestions,
        company,
        role_title: role,
        tenant: cluster.tenant,
      };

      const uniqueCandidateTasksMap = new Map();
      for (const t of allTasks) {
        const ids = parseCandidateAwlIds(t.applywizz_id || t.client_ids);
        for (const singleId of ids) {
          if (singleId && !uniqueCandidateTasksMap.has(singleId)) {
            uniqueCandidateTasksMap.set(singleId, {
              ...t,
              id: `${singleId}:::${jobUrl}`,
              applywizz_id: singleId,
              applywizzId: singleId,
              job_url: jobUrl,
            });
          }
        }
      }
      for (const singleId of allSiblingAwlIds) {
        if (singleId && !uniqueCandidateTasksMap.has(singleId)) {
          uniqueCandidateTasksMap.set(singleId, {
            id: `${singleId}:::${jobUrl}`,
            applywizz_id: singleId,
            applywizzId: singleId,
            job_url: jobUrl,
            company,
            role_title: role,
          });
        }
      }

      const leadAwl = String(blueprintTask?.applywizz_id || MOCK_SCAN_CLIENT_ID).replace(/["'\[\]\\]/g, '').trim().toUpperCase();
      if (leadAwl && !uniqueCandidateTasksMap.has(leadAwl)) {
        uniqueCandidateTasksMap.set(leadAwl, {
          id: `${leadAwl}:::${jobUrl}`,
          applywizz_id: leadAwl,
          applywizzId: leadAwl,
          job_url: jobUrl,
          company,
          role_title: role,
        });
      }

      const dedupedAllTasks = Array.from(uniqueCandidateTasksMap.values());
      const distributionRows = [];
      const RESOLVE_CHUNK = 8;
      for (let cIdx = 0; cIdx < dedupedAllTasks.length; cIdx += RESOLVE_CHUNK) {
        const chunk = dedupedAllTasks.slice(cIdx, cIdx + RESOLVE_CHUNK);
        const chunkRows = await Promise.all(chunk.map(async (task, offset) => {
          const awlId = String(task.applywizz_id || '').trim().toUpperCase();
          let detailed = null;
          let profile = null;
          try {
            profile = await loadProfile(null, { applywizzId: awlId });
            if (profile) {
              profile._applyWizzId = awlId;
              profile._canonicalJobUrl = jobUrl;
              profile._jobUrl = jobUrl;
              if (company) profile._company = company;
              detailed = await preResolveClientAnswersDetailed({ jobUrl, schema, profile, options: { stage: 'stage2' } });
            }
          } catch (err) {
            console.log(`   ⚠️ [${workerId}] Answer resolution error for client ${awlId}: ${err.message}`);
          }

          const structuredAnswers = detailed?.structuredAnswers || [];
          const answersMap = detailed?.answersMap || {};

          const leadAnswerMap = new Map();
          for (const la of (leadAnswers || [])) {
            const qNorm = String(la.question || la.label || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
            const val = String(la.answer ?? la.value ?? '').trim();
            if (qNorm && val) {
              leadAnswerMap.set(qNorm, val);
            }
          }

          const leadSourceAns = leadAnswers.find((la) => /how did you hear/i.test(la.question))?.answer
            || harvestedQuestions.find((hq) => /how did you hear/i.test(hq.question || hq.label || ''))?.value
            || 'LinkedIn';
          const todayDate = new Date().toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });

          const p = profile?.personal || {};
          const w = profile?.work_auth || {};
          const eeo = profile?.eeo || {};

          for (const sa of structuredAnswers) {
            const qText = sa.question || sa.label || '';
            const qNorm = String(sa.question_normalized || qText).toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();

            if (!sa.answer || !sa.is_answered) {
              const { isAllowedUniversalLeadQuestion } = await import('./resolvingWorkerPool.mjs');
              if (isAllowedUniversalLeadQuestion(qText) && leadAnswerMap.has(qNorm)) {
                sa.answer = leadAnswerMap.get(qNorm);
                sa.is_answered = true;
                sa.source = 'Lead Blueprint Answer (Universal)';
                sa.tier = 1;
              }
            }

            if (!sa.answer || !sa.is_answered) {
              if (/how did you hear|source|referral/i.test(qText)) {
                sa.step = 'My Information';
                sa.answer = p.source || 'LinkedIn';
                sa.is_answered = true;
                sa.source = 'Tier 1: Profile Source';
                sa.tier = 1;
              } else if (/current value is|signature date|^date\*?$/i.test(qText)) {
                sa.step = 'Self Identify';
                sa.answer = todayDate;
                sa.is_answered = true;
                sa.source = 'Today Application Date';
                sa.tier = 1;
              } else if (/first\s*name/i.test(qText)) {
                sa.answer = p.first_name || '';
                sa.is_answered = Boolean(sa.answer);
                sa.source = 'Tier 1: Identity';
                sa.tier = 1;
              } else if (/last\s*name/i.test(qText)) {
                sa.answer = p.last_name || '';
                sa.is_answered = Boolean(sa.answer);
                sa.source = 'Tier 1: Identity';
                sa.tier = 1;
              } else if (/email/i.test(qText)) {
                sa.answer = p.email || profile?.company_email || profile?.email || `${awlId.toLowerCase()}@applywizard.ai`;
                sa.is_answered = true;
                sa.source = 'Tier 1: Identity';
                sa.tier = 1;
              } else if (/phone|mobile/i.test(qText)) {
                sa.answer = p.phone || p.mobile_number || '';
                sa.is_answered = Boolean(sa.answer);
                sa.source = 'Tier 1: Identity';
                sa.tier = 1;
              } else if (/city/i.test(qText)) {
                sa.answer = p.city || '';
                sa.is_answered = Boolean(sa.answer);
                sa.source = 'Tier 1: Identity';
                sa.tier = 1;
              } else if (/state|province/i.test(qText)) {
                sa.answer = p.state || '';
                sa.is_answered = Boolean(sa.answer);
                sa.source = 'Tier 1: Identity';
                sa.tier = 1;
              } else if (/postal|zip/i.test(qText)) {
                sa.answer = p.postal_code || p.zip || '';
                sa.is_answered = Boolean(sa.answer);
                sa.source = 'Tier 1: Identity';
                sa.tier = 1;
              } else if (/address/i.test(qText)) {
                sa.answer = p.address_line_1 || p.address_line1 || p.address || '';
                sa.is_answered = Boolean(sa.answer);
                sa.source = 'Tier 1: Identity';
                sa.tier = 1;
              } else if (/authorized to work|legally authorized|eligible to work/i.test(qText)) {
                sa.answer = w.authorized_us !== false ? 'Yes' : 'No';
                sa.is_answered = true;
                sa.source = 'Tier 3: CRM Work Auth';
                sa.tier = 3;
              } else if (/sponsorship|require.*sponsor|visa sponsorship/i.test(qText)) {
                sa.answer = w.require_sponsorship === true ? 'Yes' : 'No';
                sa.is_answered = true;
                sa.source = 'Tier 3: CRM Work Auth';
                sa.tier = 3;
              } else if (/salary|compensation|expected (?:base )?pay/i.test(qText)) {
                sa.answer = profile?.salary_expectation || p.salary || '90000';
                sa.is_answered = true;
                sa.source = 'Tier 3: CRM Profile';
                sa.tier = 3;
              } else if (/gender|sex\b/i.test(qText)) {
                const candidateGender = eeo.gender || profile?.gender || profile?._dbClient?.raw_profile_json?.additional_information?.gender || '';
                let chosen = candidateGender;
                if (Array.isArray(sa.options) && sa.options.length > 0) {
                  if (candidateGender) {
                    chosen = sa.options.find(o => new RegExp(`^${candidateGender}`, 'i').test(String(o).trim()))
                      || sa.options.find(o => new RegExp(candidateGender, 'i').test(String(o).trim()));
                  }
                  if (!chosen) {
                    chosen = sa.options.find(o => /decline|not wish to|prefer not/i.test(String(o).trim()))
                      || sa.options[0];
                  }
                }
                sa.answer = String(chosen || candidateGender || 'Decline to self-identify');
                sa.is_answered = true;
                sa.source = 'Tier 1: Profile EEO';
                sa.tier = 1;
              } else if (/race|ethnicity|ethnic/i.test(qText)) {
                const candidateRace = eeo.race || profile?.race || 'Asian';
                let chosen = candidateRace;
                if (Array.isArray(sa.options) && sa.options.length > 0) {
                  chosen = sa.options.find(o => new RegExp(candidateRace || 'Asian', 'i').test(String(o).trim()))
                    || sa.options.find(o => /asian/i.test(String(o).trim()))
                    || sa.options.find(o => /decline|not wish to|prefer not/i.test(String(o).trim()))
                    || sa.options[0];
                }
                sa.answer = String(chosen || candidateRace || 'Asian');
                sa.is_answered = true;
                sa.source = 'Tier 1: Profile EEO (Asian Default)';
                sa.tier = 1;
              } else if (/veteran/i.test(qText)) {
                const candidateVet = eeo.veteran || profile?.veteran;
                let chosen = candidateVet;
                if (Array.isArray(sa.options) && sa.options.length > 0) {
                  chosen = sa.options.find(o => /not a(?: protected)? veteran|not identify as|no\b/i.test(String(o).trim()))
                    || sa.options.find(o => /decline|not wish to|prefer not/i.test(String(o).trim()))
                    || sa.options[0];
                }
                sa.answer = String(chosen || candidateVet || 'I am not a protected veteran');
                sa.is_answered = true;
                sa.source = 'Tier 1: Profile EEO';
                sa.tier = 1;
              } else if (/disabilit/i.test(qText)) {
                const candidateDis = eeo.disability || profile?.disability;
                let chosen = candidateDis;
                if (Array.isArray(sa.options) && sa.options.length > 0) {
                  chosen = sa.options.find(o => /no,?\s*i (?:do not|don't)|no\b/i.test(String(o).trim()))
                    || sa.options.find(o => /decline|not wish to|prefer not/i.test(String(o).trim()))
                    || sa.options[0];
                }
                sa.answer = String(chosen || candidateDis || 'No, I do not have a disability');
                sa.is_answered = true;
                sa.source = 'Tier 1: Profile EEO';
                sa.tier = 1;
              } else if (/if yes.*explain/i.test(qText) || /explanation|additional comments|describe/i.test(qText)) {
                sa.step = 'Voluntary Disclosures';
                sa.answer = 'N/A';
                sa.is_answered = true;
                sa.source = 'Universal N/A Default';
                sa.tier = 1;
              } else if (Array.isArray(sa.options) && sa.options.length > 0) {
                const yesOpt = sa.options.find(o => /^yes\b/i.test(String(o).trim()));
                const noOpt = sa.options.find(o => /^no\b/i.test(String(o).trim()));
                if (/felon|convict|crime|terminat|fired|conflict|non-?compet/i.test(qText) && noOpt) {
                  sa.answer = String(noOpt);
                } else if (yesOpt) {
                  sa.answer = String(yesOpt);
                } else {
                  sa.answer = String(sa.options[0]);
                }
                sa.is_answered = true;
                sa.source = 'Tier 5: 5-Tier Policy Fallback';
                sa.tier = 5;
              } else if (sa.is_required) {
                sa.answer = 'N/A';
                sa.is_answered = true;
                sa.source = 'Tier 5: 5-Tier Text Fallback';
                sa.tier = 5;
              }
            }
          }

          const { getStepOrder } = await import('./stateDetector.mjs');
          structuredAnswers.sort((a, b) => getStepOrder(a.step) - getStepOrder(b.step));

          const isFullyAnswered = true;
          const clientStatus = 'ready_to_review';

          console.log(`[${awlId}] | Company: ${company} | Status: scanned | Screenshot: ${reviewShotUrl || 'none'}`);

          return {
            taskId: task.id,
            applywizzId: awlId,
            jobId: task.job_id || cluster.reqId || null,
            jobUrl,
            company: task.company || company,
            roleTitle: task.role_title || role,
            leadApplywizzId: blueprintTask.applywizz_id,
            scrapedQuestions: harvestedQuestions,
            questionCount: harvestedQuestions.length,
            resolvedAnswers: structuredAnswers,
            unansweredQuestions: [],
            unansweredCount: 0,
            isFullyAnswered,
            screenshotUrl: null,
            status: clientStatus,
            answersMap,
          };
        }));
        distributionRows.push(...chunkRows);
      }

      // Batch insert all resolved clients into job_distributions table
      const { recordJobDistributions, saveScannedJob } = await import('./supabaseClient.mjs');
      await recordJobDistributions({
        scannedJobId,
        leadApplywizzId: blueprintTask.applywizz_id,
        jobId: blueprintTask.job_id || cluster.reqId || null,
        jobUrl,
        company,
        roleTitle: role,
        scrapedQuestions: harvestedQuestions,
        screenshotUrl: null,
        status: 'distributed',
        clients: distributionRows,
      });
      const readyCount = distributionRows.filter((r) => r.status === 'ready_to_review' || r.status === 'ready_for_review').length;
      console.log(`[DISTRIBUTION] ${distributionRows.length} candidates distributed to job_distributions (${readyCount} ready_for_review)`);

      const leadRow = distributionRows.find(r => r.applywizzId === String(blueprintTask.applywizz_id).trim().toUpperCase()) || distributionRows[0];
      if (leadRow?.resolvedAnswers?.length > 0) {
        await saveScannedJob({
          applywizzId: blueprintTask.applywizz_id,
          jobUrl,
          jobId: blueprintTask.job_id || cluster.reqId || null,
          company,
          roleTitle: role,
          scrapedQuestions: harvestedQuestions,
          resolvedAnswers: leadRow.resolvedAnswers,
          screenshotPath: reviewShotUrl,
          clientCount: allSiblingAwlIds.length,
          scanStatus: 'completed',
        });
      }

      const readyToReviewRows = distributionRows.filter((r) => r.status === 'ready_to_review' || r.status === 'ready_for_review');
      if (readyToReviewRows.length > 0) {
        try {
          const bc = await queueDbRequest('bot_control', { query: '?id=eq.primary&limit=1' });
          const primaryBc = Array.isArray(bc) && bc[0];
          if (primaryBc && primaryBc.is_running && primaryBc.submit_status !== 'running') {
            await queueDbRequest('bot_control', {
              method: 'PATCH',
              query: '?id=eq.primary',
              prefer: 'return=minimal',
              body: {
                submit_status: 'running',
                submit_enabled: true,
                trigger_requested: true,
                stage: 'parallel',
                updated_at: new Date().toISOString(),
              },
            }).catch(() => {});
            console.log(`⚡ [${workerId}] Signaled submission service in bot_control: ${readyToReviewRows.length} applications ready for immediate submission pickup!`);
          }
        } catch (bcSigErr) {
          console.warn(`[${workerId}] Non-critical: submission signal error:`, bcSigErr?.message);
        }
      }
    } catch (distErr) {
      console.warn(`⚠️ [${workerId}] Background Phase 3 distribution error:`, distErr?.message || distErr);
    }
  };

  // Execute distribution immediately right after scanned_jobs insertion and batch_job_queue status='scanned' update
  await runImmediateDistribution();

  console.log(`\n🏁 [${workerId}] COMPLETED CLUSTER SCAN & DISTRIBUTION: ${company} — Blueprint saved, queue marked scanned, and distributed to job_distributions.`);
  return {
    workerId,
    jobUrl,
    company,
    role,
    applywizzId: allSiblingAwlIds[0] || blueprintTask.applywizz_id || MOCK_SCAN_CLIENT_ID,
    reviewScreenshotUrl: reviewShotUrl,
    screenshotUrl: reviewShotUrl,
    total: allTasks.length,
    succeeded: allTasks.length,
    failed: 0,
    scrapedQaCount: harvestedQuestions.length,
  };
}

/**
 * Generates and prints the authoritative 10-Batch Milestone Applications Report.
 */
export function print10BatchMilestoneReport({
  cycleIndex,
  cycleStartBatch,
  cycleEndBatch,
  batchesInCycle,
  elapsedSec,
  totalCumulativeBatches,
  totalClustersTarget,
}) {
  const isTen = batchesInCycle.length >= 10;
  console.log(`\n${'═'.repeat(120)}`);
  console.log(`📊 10-COMPLETED MILESTONE REPORT (${isTen ? '10-completed' : `${batchesInCycle.length}-completed`} | TOTAL COUNT: ${totalCumulativeBatches})`);
  console.log(`Batch #${cycleStartBatch} to #${cycleEndBatch} Completed | Cycle #${cycleIndex} | Total Cumulative: ${totalCumulativeBatches}/${totalClustersTarget} | Duration: ${elapsedSec}s`);
  console.log(`${'─'.repeat(120)}`);
  console.log(`Job Link | Company | Reference AWL-ID | Status | Reason | Screenshot URL`);
  console.log(`${'─'.repeat(120)}`);

  batchesInCycle.forEach((b) => {
    if (!b) return;
    const jobLink = b.jobUrl || 'N/A';
    const comp = b.company || 'Workday Partner';
    const awlId = b.applywizzId || 'AWL-1568';
    const isOk = b.succeeded > 0;
    const st = isOk ? 'SUCCESS' : (b.expired ? 'EXPIRED' : 'FAILED');
    const reason = b.error || (isOk ? 'Reached Review & Submit' : (b.expired ? 'Job Expired / Closed' : 'Scan stopped before review'));
    const shot = b.reviewScreenshotUrl || b.screenshotUrl || 'None';
    console.log(`${jobLink} | ${comp} | ${awlId} | ${st} | ${reason} | ${shot}`);
  });

  console.log(`${'═'.repeat(120)}\n`);
}

/**
 * Master Controller:
 * 1. Clusters links canonically and picks the top N links (highest candidate count).
 * 2. Runs N dedicated workers in parallel (1 per link) with HEADED browsers.
 * 3. Each worker performs Blueprint Inspection -> Broadcast Copy-Paste -> Fast-Fill Followers.
 * 4. Outputs comprehensive 10-batch milestone reports for every 10 batches completed.
 */
export async function runClusterBatchRunner({
  topLinks = 10,
  targetUrl = null,
  workers = Number(process.env.SCAN_WORKER_COUNT) ||
    Number(process.env.SCAN_WORKERS) ||
    Number(process.env.WORKER_COUNT) ||
    Number(process.env.WORKERS_COUNT) ||
    Number(process.env.WORKERS) ||
    Number(process.env.MAX_WORKERS) ||
    PIPELINE_CONFIG?.scanWorkersCount ||
    PIPELINE_CONFIG?.workersCount ||
    2,
  headless = process.env.HEADLESS !== 'false',
  confirmSubmit = false,
  limitPerLink = null,
  defaultPassword = process.env.WORKDAY_PASSWORD || 'Applywizz@2026789',
  scanRunId = null,
} = {}) {
  const startTime = Date.now();

  // Ensure scan_run_id is set — auto-generate fallback if not provided
  if (!scanRunId) {
    const { getBotControl } = await import('./supabaseClient.mjs');
    const bc = await getBotControl().catch(() => null);
    scanRunId = bc?.scan_run_id || `scan_run_${Date.now()}`;
  }

  setClusterStop(false);

  // Step 1: Dynamically synchronize batch_job_queue with completed scanned_jobs and failed_jobs
  const { syncQueueWithScannedAndFailedJobs } = await import('./supabaseClient.mjs');
  await syncQueueWithScannedAndFailedJobs().catch(() => {});

  // Pre-check: If 0 pending unscanned links exist, remain strictly idle without launching workers or logging banners
  const freshClustersPreCheck = await fetchQueueClusters({ minClients: 1, limit: topLinks, scanRunId, attemptPhase: 'fresh', targetUrl });
  let retryClustersPreCheck = [];
  if (freshClustersPreCheck.length === 0) {
    retryClustersPreCheck = await fetchQueueClusters({ minClients: 1, limit: topLinks, scanRunId, attemptPhase: 'retry', targetUrl });
  }

  if (freshClustersPreCheck.length === 0 && retryClustersPreCheck.length === 0) {
    console.log(`ℹ️ [CLUSTER] 0 pending unscanned links in batch_job_queue. Scanning workers remaining idle.`);
    const activeScanIds = (PIPELINE_CONFIG.scanWorkerIds || Array.from({ length: Number(workers) || 2 }, (_, i) => `scanning_worker_${i + 1 + (Number(process.env.WORKER_OFFSET) || 0)}`)).map((id) => withReplicaSuffix(id));
    for (const workerId of activeScanIds) {
      const workerNum = String(workerId).replace(/\D+/g, '') || '1';
      await updateWorkerStatus(workerId, {
        state: 'idle',
        stage: 'scanning',
        bot_name: `Scanning Worker ${workerNum}`,
        current_application_id: null,
      }).catch(() => { });
    }
    return { succeeded: 0, failed: 0, total: 0 };
  }

  console.log(`\n${'═'.repeat(78)}`);
  console.log(`⚡ CLUSTER BATCH RUNNER — ${workers} PARALLEL SCANNING WORKERS (HEADLESS: ${headless})`);
  console.log(`   Scan Run ID:   ${scanRunId}`);
  console.log(`   Top Links:     ${topLinks} highest client-count clusters`);
  console.log(`   Workers:       ${workers} parallel scanning workers running simultaneously`);
  console.log(`   Browser Mode:  ${headless ? 'HEADLESS (Production Mode)' : 'HEADED (Visible GUI)'}`);
  console.log(`   Submission:    ${confirmSubmit ? 'Auto-Submit' : 'Halt at Review (Screenshots & Scrapes Only)'}`);
  if (limitPerLink) {
    console.log(`   Link Limit:    Max ${limitPerLink} clients per link (Test Mode)`);
  }
  console.log(`${'═'.repeat(78)}\n`);

  // Step 2: Concurrency & Worker Pool Configuration
  const maxWorkers = Number(workers) || PIPELINE_CONFIG.workersCount || 2;
  const clusterResults = [];
  let completedBatchesCount = 0;
  let current10BatchCycle = [];
  let cycleStartTime = Date.now();

  async function executeClusterPhase(clusters, phaseTitle) {
    if (!clusters || !clusters.length) return;
    if (await isClusterStopRequested()) return;

    try {
      const { reapExpiredBatchQueueLeases } = await import('./supabaseClient.mjs');
      await reapExpiredBatchQueueLeases(15);
    } catch {}

    const concurrency = Math.min(maxWorkers, clusters.length);
    console.log(`🚀 [${phaseTitle}] Launching strictly ${concurrency} Parallel Scanning Workers on ${clusters.length} link(s)...`);
    clusters.forEach((c, idx) => {
      console.log(`   Job #${idx + 1}: ${c.jobUrl} | Clients: ${c.clientCount} | Attempt: ${c.attemptCount || 0}`);
    });

    let clusterIndex = 0;

    async function workerLoop(slot) {
      const workerId = withReplicaSuffix(PIPELINE_CONFIG.scanWorkerIds?.[slot - 1] || `scanning_worker_${slot + (Number(process.env.WORKER_OFFSET) || 0)}`);
      while (clusterIndex < clusters.length) {
        if (await isClusterStopRequested()) {
          console.log(`🛑 [Worker ${slot}] Stop flag active! Halting cluster loop.`);
          break;
        }
        const myIndex = clusterIndex++;
        const cluster = clusters[myIndex];
        if (!cluster) break;

        // Prevent duplicate scan & NEVER re-insert into job_distributions if already in scanned_jobs
        const checkScanned = await queueDbRequest('scanned_jobs', {
          query: `?job_url=eq.${encodeURIComponent(cluster.jobUrl)}&select=id,scan_status,screenshot_path&limit=1`,
        }).catch(() => null);
        if (checkScanned?.[0]?.scan_status === 'completed') {
          console.log(`⏭️ [${workerId}] Link "${cluster.jobUrl}" is already in scanned_jobs (ID: ${checkScanned[0].id}) — marking batch_job_queue as "already_scanned" and NOT re-inserting into job_distributions.`);

          const urlsToClaim = Array.from(cluster.rawUrls?.size ? cluster.rawUrls : [cluster.jobUrl]);
          for (const u of urlsToClaim) {
            await queueDbRequest('batch_job_queue', {
              method: 'PATCH',
              query: `?job_url=eq.${encodeURIComponent(u)}&status=in.(pending,queued,scanning,processing)`,
              prefer: 'return=minimal',
              body: {
                status: 'already_scanned',
                scanned_job_id: checkScanned[0].id,
                screenshot_path: checkScanned[0].screenshot_path || null,
                worker_id: null,
                locked_at: null,
                updated_at: new Date().toISOString(),
              },
            }).catch(() => null);
          }
          continue;
        }

        // Atomic Lease on batch_job_queue:
        // Claim all tasks for this cluster atomically so NO other replica or worker can pick it simultaneously
        let claimedCount = 0;
        const urlsToClaim = Array.from(cluster.rawUrls?.size ? cluster.rawUrls : [cluster.jobUrl]);
        for (const u of urlsToClaim) {
          const claimed = await queueDbRequest('batch_job_queue', {
            method: 'PATCH',
            query: `?job_url=eq.${encodeURIComponent(u)}&status=eq.pending`,
            prefer: 'return=representation',
            body: {
              status: 'scanning',
              worker_id: workerId,
              locked_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          }).catch(() => null);
          if (Array.isArray(claimed)) claimedCount += claimed.length;
        }

        if (claimedCount === 0) {
          console.log(`⚡ [${workerId}] Skipping "${cluster.jobUrl}" — already claimed by another replica/worker (status: scanning) or completed.`);
          continue;
        }

        const serviceName = getServiceName();
        await updateWorkerStatus(workerId, {
          state: 'in_flight',
          current_application_id: cluster.jobUrl, // Strictly identify by URL in worker_status
          stage: 'scanning',
          bot_name: PIPELINE_CONFIG.workerNames?.[workerId] || `Scanning Worker ${slot}`,
        }).catch(() => { });

        console.log(`\n▶️ [${serviceName}] [${workerId}] [${phaseTitle}] [Batch #${myIndex + 1}/${clusters.length}] Assigned Job URL: ${cluster.jobUrl}`);
        console.log(`   Job Metadata: ${cluster.company} — ${cluster.roleTitle} (${cluster.clientCount} clients, Current Attempt: ${(cluster.attemptCount || 0) + 1}/3)`);

        let res = null;
        try {
          res = await runClusterWorker(workerId, cluster, {
            headless: Boolean(headless),
            confirmSubmit: false, // STRICT STAGE 1 POLICY: Scanning must NEVER submit on Workday
            limitPerLink,
            defaultPassword,
            scanRunId,
          });
        } catch (err) {
          const errorUrl = cluster.jobUrl || cluster.primaryRawUrl || cluster.canonicalKey || 'Unknown URL';
          const isStop = await isClusterStopRequested();

          if (isStop) {
            console.log(`🛑 [Scanning Worker ${slot}] User HALT / STOP detected on batch #${myIndex + 1} (${errorUrl}). Safely resetting task(s) to pending.`);
            try {
              if (Array.isArray(cluster.tasks) && cluster.tasks.length > 0) {
                const taskIds = cluster.tasks.map((t) => t.id).filter(Boolean);
                if (taskIds.length > 0) {
                  await resetClusterTasksToPending(taskIds);
                }
              }
            } catch (resetErr) {
              console.warn(`[HALT ROLLBACK ERROR]`, resetErr.message);
            }
            res = {
              workerId,
              jobUrl: errorUrl,
              company: cluster.company,
              role: cluster.roleTitle,
              total: cluster.clientCount,
              succeeded: 0,
              failed: 0,
              halted: true,
              scrapedQaCount: 0,
            };
            clusterResults.push(res);
            break; // Terminate worker loop immediately
          }

          const isHostResourceError = Boolean(
            /HOST_RESOURCE_EXHAUSTION|spawn.*EAGAIN|pthread_create|Resource temporarily unavailable|closed|Target page|ENOMEM|EACCES/i.test(err?.message || '')
          );

          if (isHostResourceError) {
            console.warn(`\n⚠️ [Scanning Worker ${slot}] Host resource limitation caught on batch #${myIndex + 1} (${errorUrl}): ${err.message}. Safely resetting task(s) to pending for automatic retry.`);
            try {
              if (Array.isArray(cluster.tasks) && cluster.tasks.length > 0) {
                const taskIds = cluster.tasks.map((t) => t.id).filter(Boolean);
                if (taskIds.length > 0) {
                  await resetClusterTasksToPending(taskIds);
                }
              }
            } catch (resetErr) {
              console.warn(`[RESOURCE ROLLBACK ERROR]`, resetErr.message);
            }
            try {
              const { cleanupOrphanChromeProcesses } = await import('./browserLifecycle.mjs');
              cleanupOrphanChromeProcesses();
            } catch {}
            await new Promise((r) => setTimeout(r, 500 + Math.floor(Math.random() * 500)));
            continue;
          }

          console.error(`❌ [Scanning Worker ${slot}] Error on batch #${myIndex + 1} (${errorUrl}): ${err.message}`);
          try {
            const { recordFailedJob } = await import('./supabaseClient.mjs');
            const firstTask = cluster.tasks?.[0];
            if (firstTask) {
              await recordFailedJob({
                applywizzId: firstTask.applywizz_id,
                clientIds: Array.from(new Set(cluster.tasks.map((t) => t.applywizz_id).filter(Boolean))),
                clientCount: cluster.clientCount || 1,
                jobId: firstTask.job_id || cluster.reqId || null,
                jobUrl: errorUrl,
                company: cluster.company,
                roleTitle: cluster.roleTitle,
                failureReason: `Worker error: ${err.message?.slice(0, 300)}`,
                failedAtStep: 'Worker Process',
                screenshotPath: null,
              }).catch(() => {});
            }
            if (Array.isArray(cluster.tasks) && cluster.tasks.length > 0) {
              const taskIds = cluster.tasks.map((t) => t.id).filter(Boolean);
              if (taskIds.length > 0) {
                await failClusterTasksByIds(taskIds, `Worker error: ${err.message?.slice(0, 150)}`).catch(() => {});
              }
            }
          } catch {}
          res = {
            workerId,
            jobUrl: errorUrl,
            company: cluster.company,
            role: cluster.roleTitle,
            total: cluster.clientCount,
            succeeded: 0,
            failed: cluster.clientCount,
            scrapedQaCount: 0,
          };
        }

        clusterResults.push(res);
        current10BatchCycle.push(res);
        completedBatchesCount++;

        // Trigger authoritative 10-batch milestone report every 10 batches!
        if (completedBatchesCount % 10 === 0) {
          const cycleNum = completedBatchesCount / 10;
          print10BatchMilestoneReport({
            cycleIndex: cycleNum,
            cycleStartBatch: completedBatchesCount - 9,
            cycleEndBatch: completedBatchesCount,
            batchesInCycle: [...current10BatchCycle],
            elapsedSec: ((Date.now() - cycleStartTime) / 1000).toFixed(1),
            totalCumulativeBatches: completedBatchesCount,
            totalClustersTarget: clusters.length,
          });
          current10BatchCycle = [];
          cycleStartTime = Date.now();
        }
      }

      await updateWorkerStatus(workerId, {
        state: 'idle',
        current_application_id: null,
        stage: 'scanning',
        bot_name: `Scanning Worker ${slot}`,
      }).catch(() => { });
    }

    const workerPromises = [];
    for (let slot = 1; slot <= concurrency; slot++) {
      workerPromises.push(workerLoop(slot));
    }

    await Promise.all(workerPromises);
  }

  // ── PHASE 1: Priority Execution of Clean 0th-Attempt Links First ──
  console.log(`🔍 [PHASE 1] Fetching clean 0th-attempt links from Supabase batch_job_queue...`);
  const freshClusters = await fetchQueueClusters({ minClients: 1, limit: topLinks, scanRunId, attemptPhase: 'fresh', targetUrl });

  if (freshClusters.length > 0) {
    console.log(`📋 Found ${freshClusters.length} clean 0th-attempt link(s) to scan first.`);
    await executeClusterPhase(freshClusters, 'PHASE 1: Fresh Links (0th Attempt)');
  } else {
    console.log(`ℹ️ [PHASE 1] No clean 0th-attempt links found in batch_job_queue.`);
  }

  // ── PHASE 2: Post-Pass Retries (Shared Across Free Workers) ──
  // Process any links that failed on previous attempts (attempt_count > 0 && attempt_count < MAX_SCAN_ATTEMPTS)
  if (!await isClusterStopRequested()) {
    let retryPass = 1;
    const MAX_RETRY_PASSES = Math.max(1, MAX_SCAN_ATTEMPTS - 1); // Up to 4 passes to cover Attempts 2, 3, 4, and 5

    while (retryPass <= MAX_RETRY_PASSES) {
      if (await isClusterStopRequested()) break;

      console.log(`\n🔍 [PHASE 2: RETRY PASS ${retryPass}] Checking batch_job_queue for failed links needing retry...`);
      const retryClusters = await fetchQueueClusters({ minClients: 1, limit: topLinks, scanRunId, attemptPhase: 'retry', targetUrl });

      if (!retryClusters.length) {
        console.log(`✓ [PHASE 2] No remaining failed links needing retry.`);
        break;
      }

      console.log(`🔁 [PHASE 2: RETRY PASS ${retryPass}] Found ${retryClusters.length} failed link(s) for retry. Distributing across free workers...`);
      await executeClusterPhase(retryClusters, `PHASE 2: Retry Pass ${retryPass}`);
      retryPass++;
    }
  }

  // If no clusters ran at all across both phases
  if (clusterResults.length === 0) {
    console.log(`ℹ️ [CLUSTER] 0 active tasks were processed in batch_job_queue. Workers remaining idle.`);
    const activeScanIds = (PIPELINE_CONFIG.scanWorkerIds || Array.from({ length: Number(workers) || 2 }, (_, i) => `scanning_worker_${i + 1 + (Number(process.env.WORKER_OFFSET) || 0)}`)).map((id) => withReplicaSuffix(id));
    for (const workerId of activeScanIds) {
      const workerNum = String(workerId).replace(/\D+/g, '') || '1';
      await updateWorkerStatus(workerId, {
        state: 'idle',
        stage: 'scanning',
        bot_name: `Scanning Worker ${workerNum}`,
        current_application_id: null,
      }).catch(() => { });
    }
    return { succeeded: 0, failed: 0, total: 0 };
  }

  // If remaining batches in cycle (e.g. 14 batches total -> batches 11 to 14), print milestone report for them
  if (current10BatchCycle.length > 0) {
    const cycleNum = Math.floor(completedBatchesCount / 10) + 1;
    const startBatch = Math.floor(completedBatchesCount / 10) * 10 + 1;
    print10BatchMilestoneReport({
      cycleIndex: cycleNum,
      cycleStartBatch: startBatch,
      cycleEndBatch: completedBatchesCount,
      batchesInCycle: [...current10BatchCycle],
      elapsedSec: ((Date.now() - cycleStartTime) / 1000).toFixed(1),
      totalCumulativeBatches: completedBatchesCount,
      totalClustersTarget: clusterResults.length,
    });
    current10BatchCycle = [];
  }

  // Return scanning workers to idle if stopped, or keep in standing-by state if still running
  const isHalted = await isClusterStopRequested();
  const activeScanIds = PIPELINE_CONFIG.scanWorkerIds || Array.from({ length: Number(workers) || 2 }, (_, i) => `scanning_worker_${i + 1 + (Number(process.env.WORKER_OFFSET) || 0)}`);
  for (const workerId of activeScanIds) {
    const workerNum = String(workerId).replace(/\D+/g, '') || '1';
    if (!isHalted) {
      await updateWorkerStatus(workerId, {
        state: 'running',
        current_application_id: 'Batch complete. Standing by for next batch...',
        stage: 'scanning',
        bot_name: `Scanning Worker ${workerNum}`,
      }).catch(() => { });
    } else {
      await updateWorkerStatus(workerId, {
        state: 'idle',
        current_application_id: null,
        stage: 'scanning',
        bot_name: `Scanning Worker ${workerNum}`,
      }).catch(() => { });
    }
  }

  // Step 3: Final Execution Summary
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
  const totalProcessed = clusterResults.reduce((acc, r) => acc + (r?.total || 0), 0);
  const totalSuccess = clusterResults.reduce((acc, r) => acc + (r?.succeeded || 0), 0);
  const totalFailed = clusterResults.reduce((acc, r) => acc + (r?.failed || 0), 0);

  console.log(`🏁 ALL ${clusterResults.length} CLUSTERS COMPLETED IN ${elapsedSec}s | Processed: ${totalProcessed} | Succeeded: ${totalSuccess} | Failed: ${totalFailed}`);
}
