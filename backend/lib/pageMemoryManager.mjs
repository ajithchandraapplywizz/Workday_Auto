/**
 * pageMemoryManager.mjs — Per-Page Memory & Buffer Cache Purger
 *
 * Ensures each Workday worker stays under 300 MB by:
 * 1. Discarding heavy per-page DOM/field/orchestrator objects from `profile`
 *    immediately after advancing from a filled page.
 * 2. Keeping only a tiny bounded buffer cache of essential Review/telemetry metadata.
 * 3. Triggering Chromium CDP GC + critical memory pressure notification + performance
 *    buffer clearing so Blink/V8 drops previous-page caches cleanly.
 * 4. Measuring Node.js + Chromium process RSS so per-worker footprint is observable.
 */

import { execSync, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

const cdpSessionByPage = new WeakMap();

const MAX_FILLED_VALUE_CHARS = 200;
const MAX_VERIFIED_ENTRIES = 120;
const MAX_TRANSITION_BUFFER = 10;

function toMB(bytes = 0) {
  return Math.round((Number(bytes || 0) / (1024 * 1024)) * 10) / 10;
}

/**
 * Reuse a single CDP session per Playwright Page to avoid session leaks.
 * @param {import('playwright').Page} page
 */
export async function getOrCreateCdpSession(page) {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return null;
  if (cdpSessionByPage.has(page)) return cdpSessionByPage.get(page);

  try {
    const ctx = typeof page.context === 'function' ? page.context() : null;
    if (!ctx || typeof ctx.newCDPSession !== 'function') return null;
    const session = await ctx.newCDPSession(page);
    cdpSessionByPage.set(page, session);
    page.once?.('close', () => {
      cdpSessionByPage.delete(page);
      session.detach?.().catch(() => {});
    });
    return session;
  } catch {
    return null;
  }
}

let cachedBrowserRss = { ts: 0, mb: 0 };

/**
 * Best-effort RSS measurement for the worker's Chromium process tree (Linux /proc or Windows).
 * Handles playwright-extra proxies where `browser.process()` is not exposed.
 * @param {import('playwright').Page} [page]
 * @returns {number} Chromium RSS in MB (0 if unavailable)
 */
export function measureBrowserProcessMB(page) {
  try {
    const now = Date.now();
    if (now - cachedBrowserRss.ts < 2000 && cachedBrowserRss.mb > 0) {
      return cachedBrowserRss.mb;
    }

    const browser = page?.context?.()?.browser?.();
    const proc = typeof browser?.process === 'function' ? browser.process() : null;
    const rootPid = proc?.pid || browser?._process?.pid || browser?._browserProcess?.pid || null;

    if (process.platform === 'linux') {
      let totalKb = 0;
      const pids = [];
      if (rootPid) {
        pids.push(rootPid);
        try {
          const children = execSync(`pgrep -P ${rootPid}`, { encoding: 'utf8', timeout: 1000 })
            .split(/\s+/)
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isFinite(n) && n > 0);
          pids.push(...children);
        } catch {}
      } else {
        try {
          for (const entry of readdirSync('/proc')) {
            if (!/^\d+$/.test(entry)) continue;
            try {
              const comm = readFileSync(`/proc/${entry}/comm`, 'utf8').trim();
              if (/chrom/i.test(comm)) pids.push(Number(entry));
            } catch {}
          }
        } catch {}
      }

      for (const pid of pids) {
        try {
          const status = readFileSync(`/proc/${pid}/status`, 'utf8');
          const m = status.match(/VmRSS:\s+(\d+)\s+kB/i);
          if (m) totalKb += Number(m[1]);
        } catch {}
      }
      const mb = Math.round((totalKb / 1024) * 10) / 10;
      cachedBrowserRss = { ts: now, mb };
      return mb;
    }

    if (process.platform === 'win32') {
      if (process.env.MEASURE_WIN_BROWSER_RSS !== 'true') {
        cachedBrowserRss = { ts: now, mb: 0 };
        return 0;
      }
      const ps = `$p = Get-Process *chrome* -ErrorAction SilentlyContinue; if ($p) { ($p | Measure-Object -Property WorkingSet64 -Sum).Sum } else { 0 }`;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
        encoding: 'utf8',
        timeout: 15000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const bytes = Number(out);
      const mb = (Number.isFinite(bytes) && bytes > 0) ? toMB(bytes) : 0;
      cachedBrowserRss = { ts: now, mb };
      return mb;
    }
  } catch {}
  return 0;
}

/**
 * Snapshot current Node.js + Chromium memory usage in MB.
 * @param {import('playwright').Page} [page]
 */
export function snapshotWorkerMemoryMB(page) {
  const mem = process.memoryUsage();
  const nodeRssMB = toMB(mem.rss);
  const nodeHeapUsedMB = toMB(mem.heapUsed);
  const nodeExternalMB = toMB(mem.external);
  const browserRssMB = page ? measureBrowserProcessMB(page) : 0;
  const totalWorkerMB = Math.round((nodeRssMB + browserRssMB) * 10) / 10;
  return {
    nodeRssMB,
    nodeHeapUsedMB,
    nodeExternalMB,
    browserRssMB,
    totalWorkerMB,
  };
}

/**
 * Discard previous page data from Node `profile` into a tiny bounded buffer cache,
 * and purge Chromium renderer caches/DOM buffers cleanly before entering the next page.
 *
 * @param {import('playwright').Page} page
 * @param {object} profile
 * @param {{ stepName?: string, nextStep?: string, isScan?: boolean }} [opts]
 */
export async function purgePreviousPageMemory(page, profile = {}, opts = {}) {
  const stepName = opts.stepName || profile?._currentStep || 'Unknown';
  const isScan = Boolean(opts.isScan);

  // 1. Move minimal summary into bounded buffer cache, then drop heavy per-page objects
  if (profile && typeof profile === 'object') {
    if (!Array.isArray(profile._pageBufferCache)) {
      profile._pageBufferCache = [];
    }
    const filledCount = profile._filledValues ? Object.keys(profile._filledValues).length : 0;
    profile._pageBufferCache.push({
      step: stepName,
      filledCount,
      clearedAt: Date.now(),
    });
    if (profile._pageBufferCache.length > MAX_TRANSITION_BUFFER) {
      profile._pageBufferCache.splice(0, profile._pageBufferCache.length - MAX_TRANSITION_BUFFER);
    }

    // Release heavy orchestrator & DOM discovery arrays from the completed page
    delete profile._lastOrchestrator;
    profile._discoveredFields = [];
    profile._formErrors = [];
    profile._humanRequired = [];

    if (profile._dynamicRetryNorms instanceof Map) {
      profile._dynamicRetryNorms.clear();
    }

    // In submission mode, discard harvested fields completely after leaving the page.
    // In scan mode, strip heavy duplicate option/DOM blobs while preserving minimal metadata.
    if (Array.isArray(profile._harvestedFields)) {
      if (!isScan) {
        profile._harvestedFields.length = 0;
      } else if (profile._harvestedFields.length > 80) {
        profile._harvestedFields = profile._harvestedFields.slice(-80).map((f) => ({
          label: f?.label || '',
          fieldType: f?.fieldType || f?.type || 'text',
          required: Boolean(f?.required),
          step: f?.step || stepName,
        }));
      }
    }

    // Keep _filledValues compact (primitive strings only, capped length) for Review cross-check
    if (profile._filledValues && typeof profile._filledValues === 'object') {
      const entries = Object.entries(profile._filledValues);
      if (entries.length > 150) {
        const trimmed = entries.slice(-150);
        profile._filledValues = {};
        for (const [k, v] of trimmed) {
          profile._filledValues[k] = typeof v === 'string' ? v.slice(0, MAX_FILLED_VALUE_CHARS) : String(v ?? '').slice(0, MAX_FILLED_VALUE_CHARS);
        }
      } else {
        for (const [k, v] of entries) {
          if (typeof v !== 'string' || v.length > MAX_FILLED_VALUE_CHARS) {
            profile._filledValues[k] = String(v ?? '').slice(0, MAX_FILLED_VALUE_CHARS);
          }
        }
      }
    }

    // Cap _verifiedMemory buckets so long multi-page wizards stay bounded
    if (profile._verifiedMemory && typeof profile._verifiedMemory === 'object') {
      for (const bucketKey of ['byId', 'byIntent', 'byNorm']) {
        const mapObj = profile._verifiedMemory[bucketKey];
        if (mapObj && typeof mapObj === 'object') {
          const keys = Object.keys(mapObj);
          if (keys.length > MAX_VERIFIED_ENTRIES) {
            for (const oldKey of keys.slice(0, keys.length - MAX_VERIFIED_ENTRIES)) {
              delete mapObj[oldKey];
            }
          }
        }
      }
    }
  }

  // 2. Purge Chromium renderer buffers & trigger V8 GC via CDP (preserving auth/cookies)
  if (page && (!page.isClosed || !page.isClosed())) {
    await page.evaluate(() => {
      try {
        window.performance?.clearResourceTimings?.();
        window.performance?.clearMarks?.();
        window.performance?.clearMeasures?.();
      } catch {}
    }).catch(() => {});

    const cdp = await getOrCreateCdpSession(page);
    if (cdp) {
      await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
      await cdp.send('Memory.simulatePressureNotification', { level: 'critical' }).catch(() => {});
    }
  }

  // 3. Trigger Node.js GC if --expose-gc is enabled
  if (typeof global.gc === 'function') {
    try { global.gc(); } catch {}
  }

  return snapshotWorkerMemoryMB(page);
}
