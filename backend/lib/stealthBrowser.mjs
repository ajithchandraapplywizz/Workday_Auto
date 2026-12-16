/**
 * stealthBrowser.mjs — Playwright Extra with Stealth Plugin & Container-Resilient Cascade
 * 
 * Provides an evasive Chromium launcher pre-configured with puppeteer-extra-plugin-stealth
 * to bypass bot detection, Cloudflare, Datadome, and ATS fingerprinting (Workday, Greenhouse, etc.).
 * 
 * Resilient Multi-Tier Launch Strategy:
 * 1. Stealth + Full Chromium ("New Headless" mode with channel: 'chromium')
 * 2. Stealth + Default Shell (headless fallback)
 * 3. Standard Chromium + Full Chromium (channel: 'chromium')
 * 4. Standard Chromium + Default Shell (hardened container flags)
 * 5. Minimal Safe Container Launch (emergency fallback)
 */

import { chromium as standardChromium } from 'playwright';
import { setupResourceBlocker } from './resourceBlocker.mjs';
import { canExecuteWorkers } from '../config/envConfig.mjs';

let chromium = standardChromium;
let stealth = null;

/**
 * Normalizes and hardens Chromium launch flags for headless container environments (Docker, Railway, Linux).
 * Prevents SIGTRAP crashes caused by SwiftShader, PartitionAlloc, missing GPU, and restricted shared memory.
 * Optimized for minimal RAM, CPU, and network consumption.
 */
function prepareLaunchOptions(baseOptions = {}) {
  const isHeadless = baseOptions.headless !== undefined
    ? Boolean(baseOptions.headless)
    : (process.env.NODE_ENV === 'production' || process.env.RAILWAY_ENVIRONMENT ? true : (process.env.HEADLESS !== 'false'));

  const defaultContainerArgs = isHeadless ? [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--disable-infobars',
    '--window-size=1280,900',
    // ── Low Memory & CPU Efficiency Optimizations (< 300 MB worker target) ──
    '--js-flags=--max-old-space-size=160',      // Cap V8 heap to 160MB (keeps total worker < 300MB)
    '--disable-extensions',                     // Disable extensions
    '--disable-default-apps',                   // Disable default apps
    '--mute-audio',                             // Mute audio completely
    '--autoplay-policy=user-gesture-required',  // Stop autoplaying video backgrounds on career sites
    '--disable-background-networking',          // Disable background network telemetry & update checks
    '--disable-background-timer-throttling',    // Prevent excessive timer drift
    '--disable-backgrounding-occluded-windows', // Do not render occluded windows
    '--disable-breakpad',                       // Disable crash reporter memory overhead
    '--disable-crash-reporter',                 // Disable crash reporter process
    '--no-crashpad',                            // Completely disable Crashpad handler (prevents spawn_subprocess EAGAIN 11)
    '--disable-component-update',               // Disable background component updates
    '--disable-domain-reliability',             // Disable domain reliability reporting
    '--disable-sync',                           // Disable sync
    '--disable-translate',                      // Disable Google Translate overhead
    '--disk-cache-size=4194304',                // Cap disk cache to 4MB
    '--media-cache-size=1',                     // Disable media cache
    // ── Linux Thread & Process Exhaustion Prevention (pthread_create 11 & EAGAIN) ──
    '--no-zygote',                              // Disable zygote process to prevent Linux cgroup process limits
    '--in-process-gpu',                         // In-process GPU to eliminate external GPU sub-processes
    '--renderer-process-limit=1',               // Strict limit: 1 renderer process per browser instance
    '--num-raster-threads=1',                   // Strict limit: 1 raster thread (saves dozens of OS threads)
    '--disable-threaded-animation',             // Disable threaded animation to reduce OS thread count
    '--disable-threaded-scrolling',             // Disable threaded scrolling to reduce OS thread count
    '--disable-features=AudioServiceOutOfProcess,OptimizationHints,Translate,PaintHolding,DialMediaRouteProvider,GlobalMediaControls,BackForwardCache', // Strip external service daemons & bfcache
  ] : [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-infobars',
    '--window-size=1280,900',
    '--js-flags=--max-old-space-size=192',
    '--disk-cache-size=4194304',
    '--media-cache-size=1',
    '--disable-features=BackForwardCache',
  ];

  const incomingArgs = Array.isArray(baseOptions.args) ? baseOptions.args : [];

  // Deduplicate args while preserving flags
  const combined = new Set([...defaultContainerArgs]);
  for (const arg of incomingArgs) {
    if (arg) combined.add(arg);
  }

  // Deduplicate comma-separated flags like --disable-blink-features
  const finalArgs = [];
  const blinkFeatures = new Set();
  for (const arg of combined) {
    if (typeof arg === 'string' && arg.startsWith('--disable-blink-features=')) {
      const parts = arg.replace('--disable-blink-features=', '').split(',');
      for (const p of parts) {
        if (p.trim()) blinkFeatures.add(p.trim());
      }
    } else {
      finalArgs.push(arg);
    }
  }

  if (blinkFeatures.size > 0) {
    finalArgs.push(`--disable-blink-features=${Array.from(blinkFeatures).join(',')}`);
  }

  return {
    ...baseOptions,
    headless: isHeadless,
    args: finalArgs,
    env: {
      ...process.env,
      ...(baseOptions.env || {}),
      MALLOC_ARENA_MAX: '2',
    },
  };
}

/**
 * Wraps browser instance to ensure all new contexts have resource blocking attached,
 * slashing network egress, bandwidth costs, and memory consumption.
 */
function wrapBrowserInstance(browser) {
  if (!browser || browser._hasResourceBlockerWrapped) return browser;
  browser._hasResourceBlockerWrapped = true;

  const origNewContext = browser.newContext.bind(browser);
  browser.newContext = async function (...args) {
    const context = await origNewContext(...args);
    await setupResourceBlocker(context);
    return context;
  };

  const origNewPage = browser.newPage?.bind(browser);
  if (origNewPage) {
    browser.newPage = async function (...args) {
      const page = await origNewPage(...args);
      await setupResourceBlocker(page);
      return page;
    };
  }

  return browser;
}

/**
 * Creates a multi-tier resilient launch wrapper around any Playwright Chromium launcher.
 */
function createResilientLauncher(extraLauncher = null) {
  const origExtraLaunch = extraLauncher ? extraLauncher.launch.bind(extraLauncher) : null;
  const origStandardLaunch = standardChromium.launch.bind(standardChromium);

  return async function resilientLaunch(baseOptions = {}) {
    if (!canExecuteWorkers()) {
      console.warn(`[BROWSER GUARD] 🛑 Local browser launch blocked: Workday Auto is running in Railway cloud. Local system browser launch prevented.`);
      throw new Error(`[LOCAL_EXECUTION_BLOCKED] Browser launch blocked on local system. (Set RUN_LOCAL_WORKERS=true in .env.development or pass --run-local-workers to override).`);
    }

    const prepared = prepareLaunchOptions(baseOptions);
    if (!prepared.headless && !process.env.PLAYWRIGHT_CHROMIUM_CHANNEL && prepared.channel === 'chromium') {
      delete prepared.channel;
    }
    const preferredChannel = prepared.headless
      ? (process.env.PLAYWRIGHT_CHROMIUM_CHANNEL || baseOptions.channel || 'chromium')
      : (process.env.PLAYWRIGHT_CHROMIUM_CHANNEL || (baseOptions.channel && baseOptions.channel !== 'chromium' ? baseOptions.channel : undefined));

    const isSpawnResourceError = (err) => /EAGAIN|spawn.*EAGAIN|pthread_create|Resource temporarily unavailable|ENOMEM/i.test(err?.message || '');

    const handleTierResourceCooldown = async (err) => {
      const isRes = /EAGAIN|spawn.*EAGAIN|pthread_create|Resource temporarily unavailable|closed|Target page|ENOMEM/i.test(err?.message || '');
      if (isRes) {
        try {
          const { cleanupOrphanChromeProcesses } = await import('./browserLifecycle.mjs');
          // Safe cleanup: never force-kill live sibling browsers
          cleanupOrphanChromeProcesses();
        } catch {}
        await new Promise((r) => setTimeout(r, isSpawnResourceError(err) ? 3000 : 1500));
      }
    };

    // Tier 1: Stealth launcher with full Chromium channel ("new headless" - avoids chrome-headless-shell SIGTRAP)
    if (origExtraLaunch) {
      try {
        const browser = await origExtraLaunch({
          ...prepared,
          channel: preferredChannel,
        });
        return wrapBrowserInstance(browser);
      } catch (err1) {
        console.warn(`[STEALTH] Launch with channel "${preferredChannel}" failed (${err1?.message}).`);
        await handleTierResourceCooldown(err1);
        if (isSpawnResourceError(err1)) {
          throw err1;
        }
        // Tier 2: Stealth launcher with default headless shell
        try {
          const { channel: _, ...withoutChannel } = prepared;
          const browser = await origExtraLaunch(withoutChannel);
          return wrapBrowserInstance(browser);
        } catch (err2) {
          console.warn(`[STEALTH] Stealth launch failed (${err2?.message}), falling back to standard Chromium.`);
          await handleTierResourceCooldown(err2);
          if (isSpawnResourceError(err2)) {
            throw err2;
          }
        }
      }
    }

    // Tier 3: Standard Chromium with full Chromium channel ("new headless")
    try {
      const browser = await origStandardLaunch({
        ...prepared,
        channel: preferredChannel,
      });
      return wrapBrowserInstance(browser);
    } catch (err3) {
      console.warn(`[BROWSER] Standard Chromium launch with channel "${preferredChannel}" failed (${err3?.message}).`);
      await handleTierResourceCooldown(err3);
      if (isSpawnResourceError(err3)) {
        throw err3;
      }
    }

    // Tier 4: Standard Chromium with default binary and hardened container args
    try {
      const { channel: _, ...withoutChannel } = prepared;
      const browser = await origStandardLaunch(withoutChannel);
      return wrapBrowserInstance(browser);
    } catch (err4) {
      console.warn(`[BROWSER] Standard Chromium launch without channel failed (${err4?.message}).`);
      await handleTierResourceCooldown(err4);
      if (isSpawnResourceError(err4)) {
        throw err4;
      }
    }

    // Tier 5: Minimal emergency container launch
    try {
      const browser = await origStandardLaunch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-zygote',
          '--no-crashpad',
          '--disable-crash-reporter',
          '--disable-breakpad',
          '--in-process-gpu',
          '--renderer-process-limit=1',
          '--num-raster-threads=1',
          '--disable-features=AudioServiceOutOfProcess,OptimizationHints,Translate,PaintHolding,DialMediaRouteProvider,GlobalMediaControls',
        ],
      });
      console.log('[BROWSER] Minimal emergency Chromium instance launched successfully.');
      return wrapBrowserInstance(browser);
    } catch (finalErr) {
      console.error('[BROWSER] Critical: All Chromium launch tiers failed:', finalErr?.message);
      throw finalErr;
    }
  };
}

try {
  const extraModule = await import('playwright-extra');
  const stealthModule = await import('puppeteer-extra-plugin-stealth');
  const addExtra = extraModule.addExtra || extraModule.default?.addExtra;
  const stealthPlugin = stealthModule.default || stealthModule;

  if (typeof addExtra === 'function' && typeof stealthPlugin === 'function') {
    const extraChromium = addExtra(standardChromium);
    stealth = stealthPlugin();
    extraChromium.use(stealth);

    extraChromium.launch = createResilientLauncher(extraChromium);
    chromium = extraChromium;
    console.log('[STEALTH] Playwright stealth plugin initialized successfully via addExtra.');
  } else {
    console.warn('[STEALTH] addExtra or stealthPlugin not a function, using standard Playwright chromium.');
    standardChromium.launch = createResilientLauncher(null);
    chromium = standardChromium;
  }
} catch (err) {
  console.warn('[STEALTH] Note: playwright-extra initialization failed:', err?.message, '; running with standard Playwright chromium.');
  standardChromium.launch = createResilientLauncher(null);
  chromium = standardChromium;
}

export { chromium, stealth };
export default chromium;
