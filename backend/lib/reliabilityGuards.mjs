/**
 * reliabilityGuards.mjs — Deterministic engineering guards for Workday Auto:
 * 1. Fail-fast 15s Playwright timeouts
 * 2. Transient-only error classification
 * 3. Per-worker circuit breaker (5 consecutive failures -> cooldown & auto-reset)
 * 4. Sane volume rate limiter (max 20 apps/hour/worker + 15-30s delay)
 * 5. Top-N failure cause tracker (step + reason)
 */

export const FAIL_FAST_TIMEOUT_MS = Number(process.env.PLAYWRIGHT_ACTION_TIMEOUT_MS || 15000);
export const DYNAMIC_LOAD_TIMEOUT_MS = Number(process.env.PLAYWRIGHT_LOAD_TIMEOUT_MS || 60000);
export const MAX_PAGE_STUCK_MS = Number(process.env.MAX_PAGE_STUCK_MS || 180000);
export const MAX_LINK_ATTEMPTS = Math.max(1, Number(process.env.MAX_LINK_ATTEMPTS || 3));
export const DEFAULT_CIRCUIT_BREAKER_LIMIT = Number(process.env.CIRCUIT_BREAKER_MAX_FAILURES || 5);
export const DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS = Number(process.env.CIRCUIT_BREAKER_COOLDOWN_MS || 120000);
export const DEFAULT_MAX_APPS_PER_HOUR = Number(process.env.MAX_APPS_PER_HOUR || 20);
export const DEFAULT_MIN_DELAY_MS = Number(process.env.MIN_SUBMISSION_DELAY_MS || 15000);
export const DEFAULT_MAX_DELAY_MS = Number(process.env.MAX_SUBMISSION_DELAY_MS || 30000);

/**
 * Enforce dynamic timeouts on a Playwright Page instance:
 * - Individual clicks/fills: 15s (fail fast on missing element)
 * - Page loads/redirects: 60s dynamic (exits immediately when DOM appears)
 * @param {import('playwright').Page} page
 * @param {number} [actionTimeoutMs]
 * @param {number} [navTimeoutMs]
 */
export function applyFailFastTimeouts(
  page,
  actionTimeoutMs = FAIL_FAST_TIMEOUT_MS,
  navTimeoutMs = DYNAMIC_LOAD_TIMEOUT_MS
) {
  if (!page) return;
  try {
    if (typeof page.setDefaultTimeout === 'function' && Number.isFinite(actionTimeoutMs) && actionTimeoutMs > 0) {
      page.setDefaultTimeout(actionTimeoutMs);
    }
    if (typeof page.setDefaultNavigationTimeout === 'function' && Number.isFinite(navTimeoutMs) && navTimeoutMs > 0) {
      page.setDefaultNavigationTimeout(navTimeoutMs);
    }
  } catch {
    // Ignore if page is already closed
  }
}

/**
 * Inspect the live DOM on failure to capture the true wizard step name and
 * actual Workday validation/error banners (never a stale info/upload log).
 *
 * @param {import('playwright').Page} page
 * @param {string} [fallbackStep]
 * @returns {Promise<{ step: string, errors: string[], reason: string }>}
 */
export async function extractLiveFailureContext(page, fallbackStep = 'Unknown') {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
    return { step: fallbackStep || 'Unknown', errors: [], reason: '' };
  }
  try {
    const domInfo = await page.evaluate(() => {
      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const activeStep =
        norm(document.querySelector('[data-automation-id*="progressBar" i] [aria-current="step"], [aria-current="step"]')?.textContent) ||
        norm(document.querySelector('h2[data-automation-id*="header" i], h2[data-automation-id*="stepTitle" i]')?.textContent) ||
        '';
      const errNodes = Array.from(
        document.querySelectorAll('[data-automation-id="error"], [data-automation-id*="errorMessage" i], [role="alert"]')
      );
      const errors = [];
      const seen = new Set();
      for (const el of errNodes) {
        if (!el || el.offsetParent === null) continue;
        const txt = norm(el.textContent);
        if (!txt || /successfully uploaded/i.test(txt)) continue;
        if (!seen.has(txt)) {
          seen.add(txt);
          errors.push(txt.slice(0, 180));
        }
        if (errors.length >= 4) break;
      }
      return { activeStep, errors };
    }).catch(() => ({ activeStep: '', errors: [] }));

    const step = (fallbackStep && fallbackStep !== 'Unknown') ? fallbackStep : (domInfo.activeStep || 'Unknown');
    const errors = domInfo.errors || [];
    const reason = errors.length > 0 ? errors.join(' | ') : '';
    return { step, errors, reason };
  } catch {
    return { step: fallbackStep || 'Unknown', errors: [], reason: '' };
  }
}

const NON_TRANSIENT_PATTERNS = [
  /expired|no longer available|job has been closed|position.*filled/i,
  /already[_\s-]?applied/i,
  /mailbox[_\s-]?not[_\s-]?connected|zoho.*not.*connected/i,
  /strict auth guard|no valid company_email|invalid credentials|account.*locked/i,
  /missing.*profile|no resume|cannot fabricate|requiresreview|llm_blocked_for_compliance/i,
  /is required and must have a value|validation.*error|blocked on step/i,
  /captcha|verify you are human|cloudflare|turnstile|unsupported ats/i,
];

const TRANSIENT_PATTERNS = [
  /timeout|timed out|etimedout|econnreset|econnrefused|enotfound|epipe|eai_again/i,
  /net::err_|navigation failed|frame was detached|execution context was destroyed/i,
  /target closed|target page, context or browser has been closed|browser has been closed/i,
  /\b(429|500|502|503|504)\b|rate limit|too many requests/i,
  /resource_cooldown|eagain|pthread_create|loading spinner|page\.waitfor|stuck on .* for > 3 minutes/i,
];

/**
 * Classify an error as transient (safe to retry up to MAX_LINK_ATTEMPTS=2)
 * or non-transient (fail fast immediately without retrying).
 *
 * @param {Error|string} errOrMessage
 * @returns {{ transient: boolean, reason: string }}
 */
export function classifyWorkdayError(errOrMessage) {
  const msg = String(errOrMessage?.message || errOrMessage || '').trim();
  if (!msg) return { transient: false, reason: 'empty_error' };

  for (const re of NON_TRANSIENT_PATTERNS) {
    if (re.test(msg)) {
      return { transient: false, reason: 'non_transient_deterministic' };
    }
  }
  for (const re of TRANSIENT_PATTERNS) {
    if (re.test(msg)) {
      return { transient: true, reason: 'transient_network_or_timeout' };
    }
  }
  return { transient: false, reason: 'non_transient_unknown' };
}

const TERMINAL_NON_RETRYABLE_PATTERNS = [
  /expired|no longer available|job has been closed|position.*filled/i,
  /already[_\s-]?applied/i,
  /mailbox[_\s-]?not[_\s-]?connected|zoho.*not.*connected/i,
  /cannot fabricate|requiresreview|llm_blocked_for_compliance/i,
  /captcha|verify you are human|cloudflare|turnstile|unsupported ats/i,
];

/**
 * Returns true only for permanently terminal errors where retrying cannot succeed.
 * Recoverable form/step/navigation/network errors return false so multi-retry can run.
 */
export function isTerminalNonRetryableError(errOrMessage) {
  const msg = String(errOrMessage?.message || errOrMessage || '').trim();
  if (!msg) return false;
  return TERMINAL_NON_RETRYABLE_PATTERNS.some((re) => re.test(msg));
}

/**
 * Tracks top failure causes by (stepName, reason) for observability.
 */
export class FailureStatsTracker {
  constructor() {
    this.counts = new Map();
  }

  record(stepName = 'Unknown', reason = 'Unknown error') {
    const step = String(stepName || 'Unknown').trim();
    const cleanReason = String(reason || 'Unknown error')
      .replace(/\[Attempt \d+\/\d+\]\s*/gi, '')
      .replace(/https?:\/\/\S+/g, '<url>')
      .slice(0, 90)
      .trim();
    const key = `${step} :: ${cleanReason}`;
    this.counts.set(key, (this.counts.get(key) || 0) + 1);
  }

  getTopCauses(limit = 3) {
    return Array.from(this.counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([cause, count]) => ({ cause, count }));
  }
}

/**
 * Per-worker circuit breaker: trips after N consecutive failures (default 5)
 * and pauses the worker for a cooldown window (default 2 mins) before auto-resetting.
 */
export class WorkerCircuitBreaker {
  constructor(
    maxConsecutiveFailures = DEFAULT_CIRCUIT_BREAKER_LIMIT,
    cooldownMs = DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS
  ) {
    this.maxConsecutiveFailures = maxConsecutiveFailures;
    this.cooldownMs = cooldownMs;
    this.state = new Map(); // workerId -> { consecutiveFailures, tripped, lastReason, trippedAt }
  }

  _get(workerId) {
    if (!this.state.has(workerId)) {
      this.state.set(workerId, {
        consecutiveFailures: 0,
        tripped: false,
        lastReason: null,
        trippedAt: null,
      });
    }
    return this.state.get(workerId);
  }

  recordSuccess(workerId) {
    const entry = this._get(workerId);
    entry.consecutiveFailures = 0;
    entry.tripped = false;
    entry.trippedAt = null;
    entry.lastReason = null;
    return entry;
  }

  recordFailure(workerId, reason = '') {
    const entry = this._get(workerId);
    entry.consecutiveFailures += 1;
    entry.lastReason = String(reason || 'Unknown failure').slice(0, 200);
    if (entry.consecutiveFailures >= this.maxConsecutiveFailures) {
      entry.tripped = true;
      entry.trippedAt = Date.now();
    }
    return {
      tripped: entry.tripped,
      consecutiveFailures: entry.consecutiveFailures,
      maxConsecutiveFailures: this.maxConsecutiveFailures,
      cooldownMs: this.cooldownMs,
      lastReason: entry.lastReason,
    };
  }

  getCooldownRemainingMs(workerId) {
    const entry = this._get(workerId);
    if (!entry.tripped || !entry.trippedAt) return 0;
    const elapsed = Date.now() - Number(entry.trippedAt);
    return Math.max(0, this.cooldownMs - elapsed);
  }

  isTripped(workerId) {
    const entry = this._get(workerId);
    if (!entry.tripped) return false;
    if (this.getCooldownRemainingMs(workerId) <= 0) {
      this.reset(workerId);
      return false;
    }
    return true;
  }

  reset(workerId) {
    this.state.set(workerId, {
      consecutiveFailures: 0,
      tripped: false,
      lastReason: null,
      trippedAt: null,
    });
  }
}

/**
 * Per-worker sliding-window rate limiter + inter-submission pacing delay.
 * Default: max 20 applications/hour per worker + 15-30s delay between runs.
 */
export class WorkerRateLimiter {
  constructor({
    maxPerHour = DEFAULT_MAX_APPS_PER_HOUR,
    minDelayMs = DEFAULT_MIN_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
  } = {}) {
    this.maxPerHour = maxPerHour;
    this.minDelayMs = minDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.timestamps = new Map(); // workerId -> number[]
  }

  _prune(workerId, now = Date.now()) {
    const oneHourAgo = now - 60 * 60 * 1000;
    const list = (this.timestamps.get(workerId) || []).filter((ts) => ts > oneHourAgo);
    this.timestamps.set(workerId, list);
    return list;
  }

  canProceed(workerId, now = Date.now()) {
    const list = this._prune(workerId, now);
    if (this.maxPerHour <= 0 || list.length < this.maxPerHour) {
      return { allowed: true, countInLastHour: list.length, waitMs: 0 };
    }
    const oldest = list[0];
    const waitMs = Math.max(1000, oldest + 60 * 60 * 1000 - now);
    return { allowed: false, countInLastHour: list.length, waitMs };
  }

  recordAttempt(workerId, now = Date.now()) {
    const list = this._prune(workerId, now);
    list.push(now);
    this.timestamps.set(workerId, list);
  }

  getNextDelayMs() {
    if (this.maxDelayMs <= this.minDelayMs) return Math.max(0, this.minDelayMs);
    return this.minDelayMs + Math.floor(Math.random() * (this.maxDelayMs - this.minDelayMs + 1));
  }
}
