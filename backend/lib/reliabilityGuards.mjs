/**
 * reliabilityGuards.mjs — Deterministic engineering guards for Workday Auto:
 * 1. Fail-fast 15s Playwright timeouts
 * 2. Transient-only error classification
 * 3. Per-worker circuit breaker (5 consecutive failures -> stop worker)
 * 4. Sane volume rate limiter (max 20 apps/hour/worker + 15-30s delay)
 * 5. Top-N failure cause tracker (step + reason)
 */

export const FAIL_FAST_TIMEOUT_MS = Number(process.env.PLAYWRIGHT_ACTION_TIMEOUT_MS || 15000);
export const MAX_LINK_ATTEMPTS = 2;
export const DEFAULT_CIRCUIT_BREAKER_LIMIT = Number(process.env.CIRCUIT_BREAKER_MAX_FAILURES || 5);
export const DEFAULT_MAX_APPS_PER_HOUR = Number(process.env.MAX_APPS_PER_HOUR || 20);
export const DEFAULT_MIN_DELAY_MS = Number(process.env.MIN_SUBMISSION_DELAY_MS || 15000);
export const DEFAULT_MAX_DELAY_MS = Number(process.env.MAX_SUBMISSION_DELAY_MS || 30000);

/**
 * Enforce fail-fast timeouts (default 15s) on a Playwright Page instance.
 * @param {import('playwright').Page} page
 * @param {number} [timeoutMs]
 */
export function applyFailFastTimeouts(page, timeoutMs = FAIL_FAST_TIMEOUT_MS) {
  if (!page || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
  try {
    if (typeof page.setDefaultTimeout === 'function') {
      page.setDefaultTimeout(timeoutMs);
    }
    if (typeof page.setDefaultNavigationTimeout === 'function') {
      page.setDefaultNavigationTimeout(timeoutMs);
    }
  } catch {
    // Ignore if page is already closed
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
  /resource_cooldown|eagain|pthread_create|loading spinner|page\.waitfor/i,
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
 * and keeps the worker stopped until manually reset/restarted.
 */
export class WorkerCircuitBreaker {
  constructor(maxConsecutiveFailures = DEFAULT_CIRCUIT_BREAKER_LIMIT) {
    this.maxConsecutiveFailures = maxConsecutiveFailures;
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
    entry.lastReason = null;
    return entry;
  }

  recordFailure(workerId, reason = '') {
    const entry = this._get(workerId);
    entry.consecutiveFailures += 1;
    entry.lastReason = String(reason || 'Unknown failure').slice(0, 200);
    if (entry.consecutiveFailures >= this.maxConsecutiveFailures) {
      entry.tripped = true;
      entry.trippedAt = new Date().toISOString();
    }
    return {
      tripped: entry.tripped,
      consecutiveFailures: entry.consecutiveFailures,
      maxConsecutiveFailures: this.maxConsecutiveFailures,
      lastReason: entry.lastReason,
    };
  }

  isTripped(workerId) {
    return this._get(workerId).tripped === true;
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
