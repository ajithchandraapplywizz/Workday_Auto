/**
 * sharedBrowserPool.mjs — Shared Chromium Browser Pool with Isolated Incognito Tabs (Contexts)
 *
 * Instead of launching a separate ~400 MB Chromium process tree per worker,
 * workers share 1–2 long-lived Chromium browser instances and each task runs
 * in its own isolated `BrowserContext` + `Page` (incognito tab: isolated cookies,
 * localStorage, and Workday session).
 *
 * Typical savings:
 *   - Standalone browser per worker: ~400–535 MB per worker
 *   - Shared browser with 3–5 tabs:  ~40–90 MB marginal RAM per tab
 */

import { chromium } from './stealthBrowser.mjs';
import {
  LEAN_CHROMIUM_ARGS,
  acquireBrowserLaunchLock,
  registerActiveBrowser,
  unregisterActiveBrowser,
  isGlobalStopRequested,
  isSubmitStopRequested,
  isScanStopRequested,
  markInstanceActive,
} from './browserLifecycle.mjs';

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * Pool entries:
 * {
 *   id: number,
 *   browser: import('playwright').Browser,
 *   headless: boolean,
 *   role: string,
 *   activeTabs: Set<object>,
 *   totalJobs: number,
 *   createdAt: number,
 *   closing: boolean,
 * }
 */
const sharedBrowsers = [];
let nextBrowserId = 1;
let poolAllocationLock = Promise.resolve();

export function getPoolLimits(options = {}) {
  const maxBrowsers = Math.max(
    1,
    Number(options.maxBrowsers) ||
    Number(process.env.MAX_SHARED_BROWSERS) ||
    1,
  );
  const maxTabsPerBrowser = Math.max(
    1,
    Number(options.maxTabsPerBrowser) ||
    Number(process.env.MAX_TABS_PER_BROWSER) ||
    2,
  );
  const maxJobsPerBrowser = Math.max(
    5,
    Number(options.maxJobsPerBrowser) ||
    Number(process.env.MAX_JOBS_PER_BROWSER) ||
    25,
  );
  return { maxBrowsers, maxTabsPerBrowser, maxJobsPerBrowser };
}

function isStopRequestedForWorker(workerId = '') {
  if (isGlobalStopRequested()) return true;
  const w = String(workerId).toLowerCase();
  if (w.includes('submit')) return isSubmitStopRequested();
  if (w.includes('scan') || w.includes('resolv')) return isScanStopRequested();
  return false;
}

async function closeSharedBrowserEntry(entry) {
  if (!entry || entry.closing) return;
  entry.closing = true;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  const childProc = typeof entry.browser?.process === 'function' ? entry.browser.process() : null;
  unregisterActiveBrowser(entry.browser, `shared_browser_${entry.id}`);
  await Promise.race([
    entry.browser?.close?.().catch(() => {}),
    new Promise((r) => setTimeout(r, 3000)),
  ]);
  if (childProc && !childProc.killed && typeof childProc.kill === 'function') {
    try { childProc.kill('SIGKILL'); } catch {}
  }
  pruneDisconnectedBrowsers();
}

function pruneDisconnectedBrowsers() {
  for (let i = sharedBrowsers.length - 1; i >= 0; i--) {
    const entry = sharedBrowsers[i];
    const connected = typeof entry.browser?.isConnected === 'function'
      ? entry.browser.isConnected()
      : true;
    if (!connected || entry.closing) {
      sharedBrowsers.splice(i, 1);
    }
  }
}

async function launchSharedBrowserEntry({ headless = true, role = 'worker', workerId = 'shared_pool' } = {}) {
  const releaseLaunchLock = await acquireBrowserLaunchLock(workerId);
  try {
    const browser = await chromium.launch({
      headless: Boolean(headless),
      channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL || 'chromium',
      args: LEAN_CHROMIUM_ARGS,
    });

    const entry = {
      id: nextBrowserId++,
      browser,
      headless: Boolean(headless),
      role,
      activeTabs: new Set(),
      pendingTabs: 0,
      totalJobs: 0,
      createdAt: Date.now(),
      closing: false,
      idleTimer: null,
    };

    registerActiveBrowser(browser, { role, workerId: `shared_browser_${entry.id}` });
    markInstanceActive();

    if (typeof browser.on === 'function') {
      browser.on('disconnected', () => {
        entry.closing = true;
        if (entry.idleTimer) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = null;
        }
        entry.activeTabs.clear();
        const idx = sharedBrowsers.indexOf(entry);
        if (idx !== -1) sharedBrowsers.splice(idx, 1);
      });
    }

    sharedBrowsers.push(entry);
    console.log(`🌐 [SHARED BROWSER #${entry.id}] Launched shared Chromium instance (headless=${entry.headless}, pool=${sharedBrowsers.length})`);
    return entry;
  } finally {
    try { releaseLaunchLock(); } catch {}
  }
}

function pickLeastLoadedEntry(headless, maxTabsPerBrowser, maxJobsPerBrowser) {
  pruneDisconnectedBrowsers();
  const candidates = sharedBrowsers.filter((e) =>
    !e.closing &&
    e.headless === Boolean(headless) &&
    (e.activeTabs.size + (e.pendingTabs || 0)) < maxTabsPerBrowser &&
    (e.totalJobs + (e.pendingTabs || 0)) < maxJobsPerBrowser
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) =>
    (a.activeTabs.size + (a.pendingTabs || 0)) - (b.activeTabs.size + (b.pendingTabs || 0)) ||
    a.totalJobs - b.totalJobs
  );
  return candidates[0];
}

async function withAllocationLock(fn) {
  let release;
  const prev = poolAllocationLock;
  poolAllocationLock = new Promise((res) => { release = res; });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Acquire an isolated incognito BrowserContext + Page (tab) on a shared Chromium browser.
 * Waits briefly if all shared browsers are at maxTabsPerBrowser capacity.
 *
 * @param {string} workerId
 * @param {{
 *   headless?: boolean,
 *   role?: string,
 *   maxBrowsers?: number,
 *   maxTabsPerBrowser?: number,
 *   maxJobsPerBrowser?: number,
 *   viewport?: { width: number, height: number },
 *   userAgent?: string,
 *   locale?: string,
 *   timezoneId?: string,
 *   waitTimeoutMs?: number,
 * }} [options]
 */
export async function acquireSharedTab(workerId = 'worker', options = {}) {
  const headless = options.headless !== undefined ? Boolean(options.headless) : true;
  const role = options.role || (String(workerId).includes('submit') ? 'submit' : 'scan');
  const { maxBrowsers, maxTabsPerBrowser, maxJobsPerBrowser } = getPoolLimits(options);
  const waitTimeoutMs = Number(options.waitTimeoutMs) || 120000;
  const deadline = Date.now() + waitTimeoutMs;

  let entry = null;

  while (!entry) {
    if (isStopRequestedForWorker(workerId)) {
      throw new Error('[SHARED POOL] Aborted: stop requested while acquiring shared tab');
    }

    entry = await withAllocationLock(async () => {
      let chosen = pickLeastLoadedEntry(headless, maxTabsPerBrowser, maxJobsPerBrowser);
      if (!chosen) {
        pruneDisconnectedBrowsers();
        if (sharedBrowsers.length < maxBrowsers) {
          chosen = await launchSharedBrowserEntry({ headless, role, workerId });
        } else {
          // If a browser hit maxJobsPerBrowser and has 0 active tabs, recycle it first
          const idleRecyclable = sharedBrowsers.find((e) => !e.closing && e.activeTabs.size === 0 && (e.pendingTabs || 0) === 0 && e.totalJobs >= maxJobsPerBrowser);
          if (idleRecyclable) {
            await closeSharedBrowserEntry(idleRecyclable);
            chosen = await launchSharedBrowserEntry({ headless, role, workerId });
          }
        }
      }
      if (chosen) {
        if (chosen.idleTimer) {
          clearTimeout(chosen.idleTimer);
          chosen.idleTimer = null;
        }
        chosen.pendingTabs = (chosen.pendingTabs || 0) + 1;
      }
      return chosen;
    });

    if (!entry) {
      if (Date.now() >= deadline) {
        throw new Error(`[HOST_RESOURCE_EXHAUSTION] Shared browser pool saturated (${sharedBrowsers.length}/${maxBrowsers} browsers, ${maxTabsPerBrowser} tabs/browser)`);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  let context;
  let page;
  try {
    context = await entry.browser.newContext({
      viewport: options.viewport || { width: 1280, height: 900 },
      userAgent: options.userAgent || DEFAULT_USER_AGENT,
      locale: options.locale || 'en-US',
      timezoneId: options.timezoneId || 'America/New_York',
    });
    await context.clearCookies().catch(() => {});
    await context.clearPermissions().catch(() => {});
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    }).catch(() => {});

    page = await context.newPage();
  } catch (err) {
    entry.pendingTabs = Math.max(0, (entry.pendingTabs || 1) - 1);
    await context?.close?.().catch(() => {});
    throw err;
  }

  const tabHandle = {
    workerId,
    browserId: entry.id,
    context,
    page,
    acquiredAt: Date.now(),
    released: false,
  };

  entry.pendingTabs = Math.max(0, (entry.pendingTabs || 1) - 1);
  entry.activeTabs.add(tabHandle);
  entry.totalJobs += 1;

  const release = async () => {
    if (tabHandle.released) return;
    tabHandle.released = true;
    entry.activeTabs.delete(tabHandle);

    await page.close().catch(() => {});
    await context.close().catch(() => {});

    // Close immediately when 0 active tabs and 0 pending tabs (unless SHARED_BROWSER_IDLE_CLOSE_MS > 0), or past maxJobsPerBrowser
    if (entry.activeTabs.size === 0 && (entry.pendingTabs || 0) === 0 && !entry.closing) {
      const idleCloseMs = Math.max(0, Number(process.env.SHARED_BROWSER_IDLE_CLOSE_MS ?? 0));
      if (entry.totalJobs >= maxJobsPerBrowser || idleCloseMs === 0) {
        await closeSharedBrowserEntry(entry);
      } else {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.idleTimer = setTimeout(async () => {
          entry.idleTimer = null;
          if (entry.closing || entry.activeTabs.size > 0 || (entry.pendingTabs || 0) > 0) return;
          await closeSharedBrowserEntry(entry);
        }, idleCloseMs);
        entry.idleTimer.unref?.();
      }
    }
  };

  return {
    browser: entry.browser,
    context,
    page,
    browserId: entry.id,
    activeTabsOnBrowser: entry.activeTabs.size,
    isShared: true,
    release,
  };
}

/**
 * Return live pool statistics across all active shared Chromium instances.
 */
export function getSharedBrowserPoolStats() {
  pruneDisconnectedBrowsers();
  return {
    totalBrowsers: sharedBrowsers.length,
    totalActiveTabs: sharedBrowsers.reduce((sum, e) => sum + e.activeTabs.size, 0),
    browsers: sharedBrowsers.map((e) => ({
      id: e.id,
      headless: e.headless,
      role: e.role,
      activeTabs: e.activeTabs.size,
      totalJobs: e.totalJobs,
      uptimeSec: Math.round((Date.now() - e.createdAt) / 1000),
    })),
  };
}

/**
 * Gracefully close all shared browsers (used on shutdown / global stop).
 */
export async function closeAllSharedBrowsers() {
  const entries = [...sharedBrowsers];
  sharedBrowsers.length = 0;
  for (const entry of entries) {
    entry.closing = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    for (const tab of entry.activeTabs) {
      await Promise.race([tab.page?.close?.().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
      await Promise.race([tab.context?.close?.().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
    }
    entry.activeTabs.clear();
    unregisterActiveBrowser(entry.browser, `shared_browser_${entry.id}`);
    await Promise.race([entry.browser?.close?.().catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
  }
}
