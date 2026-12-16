/**
 * recoveryLearner.mjs — Persistent error -> recover -> reattempt -> learn knowledge store.
 * Stores only text selectors & error counts (zero screenshots, zero PII).
 */

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_STORE_PATH = path.resolve('backend/data/multi_platform_learned.json');

export function loadLearnedRules(storePath = DEFAULT_STORE_PATH) {
  try {
    if (fs.existsSync(storePath)) {
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        return {
          version: 1,
          byPlatform: raw.byPlatform || {},
          byHost: raw.byHost || {},
          errorStats: raw.errorStats || {},
        };
      }
    }
  } catch {
    // fallback to clean store
  }
  return { version: 1, byPlatform: {}, byHost: {}, errorStats: {} };
}

export function saveLearnedRules(store, storePath = DEFAULT_STORE_PATH) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2), 'utf8');
}

export function classifyStepError(errOrText = '') {
  const s = String(errOrText || '').toLowerCase();
  if (/timeout|timed out|net::err_/i.test(s)) return 'network_timeout';
  if (/captcha|verify you are human|cloudflare|turnstile|access denied|403|blocked/i.test(s)) return 'bot_blocked';
  if (/no longer available|job has expired|position has been filled|not found|404|closed/i.test(s)) return 'expired_posting';
  if (/sign in|create account|password|verification code|otp/i.test(s)) return 'auth_gate';
  if (/required|must have a value|please enter|invalid/i.test(s)) return 'validation_required';
  if (/intercepts pointer events|overlay|cookie|consent/i.test(s)) return 'cookie_overlay';
  if (/apply_not_found/i.test(s)) return 'apply_not_found';
  return 'unknown_step_error';
}

export function recordLearnedPattern(store, { platform, host, key, value, errorType }) {
  if (errorType) {
    store.errorStats[errorType] = (store.errorStats[errorType] || 0) + 1;
  }
  if (platform && key && value) {
    store.byPlatform[platform] = store.byPlatform[platform] || {};
    const arr = Array.isArray(store.byPlatform[platform][key]) ? store.byPlatform[platform][key] : [];
    if (!arr.includes(value)) arr.unshift(value);
    store.byPlatform[platform][key] = arr.slice(0, 12);
  }
  if (host && key && value) {
    store.byHost[host] = store.byHost[host] || {};
    const arr = Array.isArray(store.byHost[host][key]) ? store.byHost[host][key] : [];
    if (!arr.includes(value)) arr.unshift(value);
    store.byHost[host][key] = arr.slice(0, 8);
  }
}

export function getLearnedCandidates(store, { platform, host, key }) {
  const hostList = store?.byHost?.[host]?.[key] || [];
  const platList = store?.byPlatform?.[platform]?.[key] || [];
  return [...new Set([...hostList, ...platList])];
}
