/**
 * Centralized ActionGuard System for Workday Automation.
 *
 * Prevents duplicate clicks, repeated email triggers, concurrent multi-worker
 * execution, and blind retries across Workday authentication and application flows.
 * Uses PostgreSQL atomic RPCs via Supabase without holding DB transactions open
 * during Playwright browser interactions.
 */

import { supabase as defaultSupabase, request as supabaseRestRequest } from './supabaseClient.mjs';

export const PROTECTED_ACTIONS = Object.freeze({
  RESEND_VERIFICATION: 'resend_verification',
  FORGOT_PASSWORD: 'forgot_password',
  SEND_PASSWORD_RESET: 'send_password_reset',
  RESEND_OTP: 'resend_otp',
  REQUEST_VERIFICATION_CODE: 'request_verification_code',
  SUBMIT_APPLICATION: 'submit_application',
  SAVE_APPLICATION: 'save_application',
  UPLOAD_RESUME: 'upload_resume',
  UPDATE_CANDIDATE_INFO: 'update_candidate_info',
  SUBMIT_PROFILE_INFO: 'submit_profile_info',
});

export const ACTION_POLICIES = Object.freeze({
  [PROTECTED_ACTIONS.RESEND_VERIFICATION]: {
    cooldownSeconds: 15 * 60, // 15 minutes
    maxRetries: 1,
    leaseSeconds: 180,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 60,
    failSafeOnDbError: true,
  },
  [PROTECTED_ACTIONS.FORGOT_PASSWORD]: {
    cooldownSeconds: 2 * 60 * 60, // 2 hours
    maxRetries: 1,
    leaseSeconds: 180,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 120,
    failSafeOnDbError: true,
  },
  [PROTECTED_ACTIONS.SEND_PASSWORD_RESET]: {
    cooldownSeconds: 2 * 60 * 60, // 2 hours
    maxRetries: 1,
    leaseSeconds: 180,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 120,
    failSafeOnDbError: true,
  },
  [PROTECTED_ACTIONS.RESEND_OTP]: {
    cooldownSeconds: 2 * 60, // 2 minutes
    maxRetries: 2,
    leaseSeconds: 120,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 30,
    failSafeOnDbError: true,
  },
  [PROTECTED_ACTIONS.REQUEST_VERIFICATION_CODE]: {
    cooldownSeconds: 2 * 60, // 2 minutes
    maxRetries: 2,
    leaseSeconds: 120,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 30,
    failSafeOnDbError: true,
  },
  [PROTECTED_ACTIONS.SUBMIT_APPLICATION]: {
    cooldownSeconds: 0,
    maxRetries: 0,
    leaseSeconds: 180,
    allowRepeatAfterCooldown: false,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 0,
    failSafeOnDbError: true,
  },
  [PROTECTED_ACTIONS.SAVE_APPLICATION]: {
    cooldownSeconds: 30,
    maxRetries: 2,
    leaseSeconds: 90,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 15,
    failSafeOnDbError: false,
  },
  [PROTECTED_ACTIONS.UPLOAD_RESUME]: {
    cooldownSeconds: 30,
    maxRetries: 2,
    leaseSeconds: 120,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 15,
    failSafeOnDbError: false,
  },
  [PROTECTED_ACTIONS.UPDATE_CANDIDATE_INFO]: {
    cooldownSeconds: 30,
    maxRetries: 2,
    leaseSeconds: 90,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 15,
    failSafeOnDbError: false,
  },
  [PROTECTED_ACTIONS.SUBMIT_PROFILE_INFO]: {
    cooldownSeconds: 30,
    maxRetries: 2,
    leaseSeconds: 90,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 15,
    failSafeOnDbError: false,
  },
});

const SENSITIVE_KEY_RE = /password|token|secret|reset.?link|verification.?link|otp|code|credential|cookie|authorization|apikey/i;

function sanitizeSegment(value, fallback = 'default') {
  const clean = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._@-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean || fallback;
}

/**
 * Derive a stable tenant identifier from a Workday URL or explicit tenant string.
 */
export function resolveTenantId(tenantOrUrl = '') {
  const raw = String(tenantOrUrl || '').trim();
  if (!raw) return 'unknown_tenant';
  if (!/^https?:\/\//i.test(raw)) {
    return sanitizeSegment(raw, 'unknown_tenant');
  }
  try {
    const u = new URL(raw);
    const hostParts = u.hostname.toLowerCase().split('.');
    const p0 = hostParts[0] || '';
    if (p0 && !/^wd\d+$/i.test(p0)) {
      return sanitizeSegment(p0, 'unknown_tenant');
    }
    const segs = u.pathname.split('/').filter(Boolean);
    const nonLocale = segs.find((s) => !/^[a-z]{2}-[a-z]{2}$/i.test(s));
    return sanitizeSegment(nonLocale || u.hostname, 'unknown_tenant');
  } catch {
    return sanitizeSegment(raw, 'unknown_tenant');
  }
}

/**
 * Derive a stable application/job scope identifier from a Workday job URL.
 */
export function resolveJobScope(jobUrl = '', fallbackId = '') {
  if (fallbackId) return sanitizeSegment(fallbackId);
  const raw = String(jobUrl || '').trim();
  if (!raw) return 'global';
  try {
    const u = new URL(raw);
    const cleanPath = u.pathname.replace(/\/+$/, '');
    return sanitizeSegment(`${u.hostname}${cleanPath}`, 'job');
  } catch {
    return sanitizeSegment(raw, 'job');
  }
}

/**
 * Build a deterministic, scoped idempotency key:
 * tenant_id:account_id:action_type:action_scope
 */
export function buildActionIdempotencyKey({
  tenantId,
  accountId,
  actionType,
  actionScope = 'default',
} = {}) {
  const t = sanitizeSegment(tenantId, 'unknown_tenant');
  const a = sanitizeSegment(accountId, 'unknown_account');
  const act = sanitizeSegment(actionType, 'unknown_action');
  const scope = sanitizeSegment(actionScope, 'default');
  return `${t}:${a}:${act}:${scope}`;
}

/**
 * Strip any sensitive tokens, passwords, or auth links before persisting to Supabase.
 */
export function sanitizeMetadata(meta = {}) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const out = {};
  for (const [k, v] of Object.entries(meta)) {
    if (SENSITIVE_KEY_RE.test(k)) continue;
    if (typeof v === 'string') {
      // Redact URLs containing query tokens/secrets
      if (/https?:\/\/[^\s]*[?&](token|code|key|secret)=/i.test(v)) {
        out[k] = v.replace(/([?&](?:token|code|key|secret)=)[^&\s]+/gi, '$1[REDACTED]');
      } else {
        out[k] = v.slice(0, 500);
      }
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeMetadata(v);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    }
  }
  return out;
}

export function getActionPolicy(actionType, overrides = {}) {
  const base = ACTION_POLICIES[actionType] || {
    cooldownSeconds: 60,
    maxRetries: 1,
    leaseSeconds: 120,
    allowRepeatAfterCooldown: true,
    autoRetryOnUnknown: false,
    backoffBaseSeconds: 30,
    failSafeOnDbError: true,
  };
  return { ...base, ...(overrides || {}) };
}

export function computeRetryCooldownSeconds(policy, retryCount = 0) {
  const base = Math.max(0, Number(policy?.backoffBaseSeconds ?? policy?.cooldownSeconds ?? 30));
  if (base === 0) return 0;
  const exp = Math.min(Number(retryCount) || 0, 5);
  return Math.min(base * Math.pow(2, exp), 3600);
}

/**
 * Strict double DOM verification helper:
 * Evaluates a DOM probe twice (separated by delayMs) so transient Workday UI states
 * do not cause false positives or premature clicks.
 */
export async function doubleVerifyDomCondition(page, probeFn, { delayMs = 450 } = {}) {
  if (!page || typeof probeFn !== 'function') return { confirmed: false, first: null, second: null };
  const first = await probeFn(page).catch(() => null);
  if (!first) return { confirmed: false, first, second: null };
  if (typeof page.waitForTimeout === 'function' && delayMs > 0) {
    await page.waitForTimeout(delayMs).catch(() => {});
  }
  const second = await probeFn(page).catch(() => null);
  return {
    confirmed: Boolean(first && second),
    first,
    second,
  };
}

/**
 * Detect whether a Playwright locator is uniquely identifiable, visible, and enabled.
 */
export async function verifyPlaywrightTargetReady(locator) {
  if (!locator) return { ready: false, reason: 'locator_missing' };
  try {
    if (typeof locator.count === 'function') {
      const count = await locator.count();
      if (count === 0) return { ready: false, reason: 'element_not_found' };
      if (count > 1) return { ready: false, reason: 'element_not_unique', count };
    }
    const visible = typeof locator.isVisible === 'function' ? await locator.isVisible() : true;
    if (!visible) return { ready: false, reason: 'element_not_visible' };
    const enabled = typeof locator.isEnabled === 'function' ? await locator.isEnabled() : true;
    if (!enabled) return { ready: false, reason: 'element_disabled' };
    return { ready: true };
  } catch (err) {
    return { ready: false, reason: `target_check_error:${err?.message || 'unknown'}` };
  }
}

export class ActionGuard {
  constructor({ rpcClient = null, restClient = null, defaultWorkerId = null } = {}) {
    this.rpcClient = rpcClient || defaultSupabase;
    this.restClient = restClient || supabaseRestRequest;
    this.defaultWorkerId = defaultWorkerId || process.env.RAILWAY_REPLICA_ID || process.env.HOSTNAME || `worker-${process.pid}`;
  }

  async _callRpc(fnName, params) {
    if (!this.rpcClient || typeof this.rpcClient.rpc !== 'function') {
      throw new Error('Supabase RPC client unavailable');
    }
    const { data, error } = await this.rpcClient.rpc(fnName, params);
    if (error) {
      throw new Error(`RPC ${fnName} failed: ${error.message || JSON.stringify(error)}`);
    }
    return data;
  }

  async getActionRecord(idempotencyKey) {
    if (!this.rpcClient || typeof this.rpcClient.from !== 'function') {
      if (typeof this.restClient === 'function') {
        const rows = await this.restClient('automation_action_logs', {
          method: 'GET',
          query: `?idempotency_key=eq.${encodeURIComponent(idempotencyKey)}&limit=1`,
        }).catch(() => null);
        return Array.isArray(rows) && rows[0] ? rows[0] : null;
      }
      return null;
    }
    const { data, error } = await this.rpcClient
      .from('automation_action_logs')
      .select('*')
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return data || null;
  }

  async recoverExpiredClaims(limit = 100) {
    try {
      return await this._callRpc('recover_expired_action_claim', { p_limit: limit });
    } catch (err) {
      return { recovered: 0, error: err.message };
    }
  }

  /**
   * Execute a protected action through the full ActionGuard lifecycle:
   * preCheck -> atomic Supabase claim -> reconcile if unknown -> Playwright execute -> verify -> persist outcome.
   */
  async guardAction({
    tenantId,
    clientId = null,
    accountId,
    actionType,
    actionScope = 'default',
    workerId = null,
    preCheck = null,
    execute,
    verifyOutcome = null,
    reconcile = null,
    policyOverrides = {},
  }) {
    const policy = getActionPolicy(actionType, policyOverrides);
    const resolvedTenant = resolveTenantId(tenantId);
    const resolvedAccount = sanitizeSegment(accountId, 'unknown_account');
    const resolvedWorker = String(workerId || this.defaultWorkerId);
    const idempotencyKey = buildActionIdempotencyKey({
      tenantId: resolvedTenant,
      accountId: resolvedAccount,
      actionType,
      actionScope,
    });

    // Optional pre-check (e.g., strict double DOM verification that email was already sent)
    if (typeof preCheck === 'function') {
      const pre = await preCheck({ idempotencyKey, tenantId: resolvedTenant, accountId: resolvedAccount }).catch(() => null);
      if (pre?.alreadySatisfied) {
        return {
          allowed: false,
          executed: false,
          skipped: true,
          reason: pre.reason || 'already_satisfied_dom',
          idempotencyKey,
          preCheck: pre,
        };
      }
    }

    // 1. Atomic claim in Supabase (no DB transaction held open after this returns)
    let claimRes;
    try {
      claimRes = await this._callRpc('claim_automation_action', {
        p_tenant_id: resolvedTenant,
        p_client_id: clientId ? String(clientId) : null,
        p_account_id: resolvedAccount,
        p_action_type: String(actionType),
        p_idempotency_key: idempotencyKey,
        p_worker_id: resolvedWorker,
        p_lease_seconds: policy.leaseSeconds,
        p_max_retries: policy.maxRetries,
        p_allow_repeat_after_cooldown: policy.allowRepeatAfterCooldown,
      });
    } catch (dbErr) {
      console.warn(`   ⚠️ [ActionGuard] Supabase claim unavailable for ${idempotencyKey}: ${dbErr.message}`);
      if (policy.failSafeOnDbError) {
        return {
          allowed: false,
          executed: false,
          skipped: true,
          reason: 'supabase_unavailable_fail_safe',
          error: dbErr.message,
          idempotencyKey,
        };
      }
      // For non-critical idempotent UI saves, allow local execution with warning
      claimRes = { claimed: true, reason: 'db_unavailable_fallback', record: null, _dbFallback: true };
    }

    // 2. Reconcile unknown / expired-lease outcomes before risking duplicate external side effects
    if (!claimRes?.claimed && claimRes?.needs_reconcile) {
      if (typeof reconcile === 'function') {
        const rec = await reconcile(claimRes.record, { idempotencyKey, tenantId: resolvedTenant, accountId: resolvedAccount }).catch((e) => ({
          outcome: 'unknown',
          error: e?.message || 'reconcile_error',
        }));

        if (rec?.outcome === 'completed') {
          if (!claimRes._dbFallback) {
            await this._callRpc('complete_automation_action', {
              p_idempotency_key: idempotencyKey,
              p_worker_id: resolvedWorker,
              p_cooldown_seconds: policy.cooldownSeconds || null,
              p_result_metadata: sanitizeMetadata({ reconciled: true, ...(rec.metadata || {}) }),
              p_force: true,
            }).catch(() => {});
          }
          return {
            allowed: false,
            executed: false,
            skipped: true,
            reconciled: true,
            reason: 'reconciled_as_completed',
            idempotencyKey,
            record: claimRes.record,
          };
        }

        if (rec?.outcome === 'not_executed' && policy.autoRetryOnUnknown) {
          await this._callRpc('fail_automation_action', {
            p_idempotency_key: idempotencyKey,
            p_worker_id: resolvedWorker,
            p_error_message: rec.reason || 'Reconciled as not executed',
            p_cooldown_seconds: computeRetryCooldownSeconds(policy, claimRes.record?.retry_count || 0),
            p_result_metadata: sanitizeMetadata({ reconciled: true }),
            p_force: true,
          }).catch(() => {});
        }
      }

      return {
        allowed: false,
        executed: false,
        skipped: true,
        needsReconcile: true,
        reason: claimRes.reason || 'unknown_outcome_needs_reconcile',
        idempotencyKey,
        record: claimRes.record,
      };
    }

    if (!claimRes?.claimed) {
      return {
        allowed: false,
        executed: false,
        skipped: true,
        reason: claimRes?.reason || 'not_claimed',
        idempotencyKey,
        record: claimRes?.record || null,
      };
    }

    // 3. Execute Playwright / external action outside any DB transaction
    let execResult = null;
    try {
      execResult = await execute(claimRes.record, { idempotencyKey, policy });
    } catch (execErr) {
      const isAmbiguous = /timeout|timed out|navigation|target closed|browser.*closed|network/i.test(execErr?.message || '');
      if (!claimRes._dbFallback) {
        if (isAmbiguous) {
          await this._callRpc('mark_automation_action_unknown', {
            p_idempotency_key: idempotencyKey,
            p_worker_id: resolvedWorker,
            p_error_message: execErr?.message || 'Execution interrupted or timed out',
            p_result_metadata: sanitizeMetadata({ ambiguous: true }),
            p_force: false,
          }).catch(() => {});
        } else {
          const retryCd = computeRetryCooldownSeconds(policy, claimRes.record?.retry_count || 0);
          await this._callRpc('fail_automation_action', {
            p_idempotency_key: idempotencyKey,
            p_worker_id: resolvedWorker,
            p_error_message: execErr?.message || 'Execution error',
            p_cooldown_seconds: retryCd,
            p_result_metadata: sanitizeMetadata({ failed: true }),
            p_force: false,
          }).catch(() => {});
        }
      }
      return {
        allowed: true,
        executed: true,
        success: false,
        outcome: isAmbiguous ? 'unknown' : 'failed',
        error: execErr?.message || 'Execution error',
        idempotencyKey,
      };
    }

    // 4. Verify outcome
    let verification = null;
    if (typeof verifyOutcome === 'function') {
      verification = await verifyOutcome(execResult, { idempotencyKey, policy }).catch((e) => ({
        outcome: 'unknown',
        reason: e?.message || 'verify_error',
      }));
    } else if (execResult && typeof execResult === 'object') {
      if (execResult.outcome === 'unknown' || execResult.ambiguous) {
        verification = { outcome: 'unknown', reason: execResult.reason || 'ambiguous_outcome', metadata: execResult.metadata };
      } else if (execResult.success === false) {
        verification = { outcome: 'failed', reason: execResult.reason || execResult.error || 'action_failed', metadata: execResult.metadata };
      } else {
        verification = { outcome: 'completed', metadata: execResult.metadata };
      }
    } else {
      verification = { outcome: execResult === false ? 'failed' : 'completed' };
    }

    const finalOutcome = verification?.outcome || 'unknown';
    const cleanMeta = sanitizeMetadata(verification?.metadata || execResult?.metadata || {});

    // 5. Persist outcome to Supabase
    if (!claimRes._dbFallback) {
      if (finalOutcome === 'completed') {
        await this._callRpc('complete_automation_action', {
          p_idempotency_key: idempotencyKey,
          p_worker_id: resolvedWorker,
          p_cooldown_seconds: policy.cooldownSeconds > 0 ? policy.cooldownSeconds : null,
          p_result_metadata: cleanMeta,
          p_force: false,
        }).catch(() => {});
      } else if (finalOutcome === 'unknown') {
        await this._callRpc('mark_automation_action_unknown', {
          p_idempotency_key: idempotencyKey,
          p_worker_id: resolvedWorker,
          p_error_message: verification?.reason || 'Outcome unverified',
          p_result_metadata: cleanMeta,
          p_force: false,
        }).catch(() => {});
      } else {
        const retryCd = computeRetryCooldownSeconds(policy, claimRes.record?.retry_count || 0);
        await this._callRpc('fail_automation_action', {
          p_idempotency_key: idempotencyKey,
          p_worker_id: resolvedWorker,
          p_error_message: verification?.reason || 'Action failed verification',
          p_cooldown_seconds: retryCd,
          p_result_metadata: cleanMeta,
          p_force: false,
        }).catch(() => {});
      }
    }

    return {
      allowed: true,
      executed: true,
      success: finalOutcome === 'completed',
      outcome: finalOutcome,
      reason: verification?.reason || finalOutcome,
      result: execResult,
      idempotencyKey,
    };
  }
}

export const actionGuard = new ActionGuard();
