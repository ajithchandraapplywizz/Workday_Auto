import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ActionGuard,
  PROTECTED_ACTIONS,
  buildActionIdempotencyKey,
  sanitizeMetadata,
  doubleVerifyDomCondition,
  resolveTenantId,
} from '../lib/actionGuard.mjs';

/**
 * In-memory transactional simulator of the 5 PostgreSQL ActionGuard RPCs
 * for deterministic unit & multi-worker concurrency testing.
 */
function createMockSupabaseRpc() {
  const rows = new Map();
  let nowOffsetMs = 0;

  const nowDate = () => new Date(Date.now() + nowOffsetMs);

  const rpcClient = {
    advanceTimeMs(ms) {
      nowOffsetMs += ms;
    },
    getRow(key) {
      return rows.get(key) || null;
    },
    async rpc(fnName, params) {
      const now = nowDate();
      const nowIso = now.toISOString();

      if (fnName === 'claim_automation_action') {
        const key = params.p_idempotency_key;
        const existing = rows.get(key);
        const leaseUntil = new Date(now.getTime() + (params.p_lease_seconds || 120) * 1000).toISOString();

        if (!existing) {
          const rec = {
            id: `uuid-${rows.size + 1}`,
            tenant_id: params.p_tenant_id,
            client_id: params.p_client_id,
            account_id: params.p_account_id,
            action_type: params.p_action_type,
            idempotency_key: key,
            status: 'processing',
            worker_id: params.p_worker_id,
            attempted_at: nowIso,
            completed_at: null,
            cooldown_until: null,
            retry_count: 0,
            lease_expires_at: leaseUntil,
            error_message: null,
            result_metadata: {},
          };
          rows.set(key, rec);
          return { data: { claimed: true, reason: 'first_claim', record: { ...rec } }, error: null };
        }

        if (existing.tenant_id !== params.p_tenant_id || existing.account_id !== params.p_account_id) {
          return { data: { claimed: false, reason: 'tenant_account_mismatch', record: { ...existing } }, error: null };
        }

        if (existing.status === 'processing' && existing.lease_expires_at && new Date(existing.lease_expires_at) > now) {
          return { data: { claimed: false, reason: 'currently_processing', record: { ...existing } }, error: null };
        }

        if (existing.status === 'processing' && (!existing.lease_expires_at || new Date(existing.lease_expires_at) <= now)) {
          existing.status = 'unknown';
          existing.error_message = existing.error_message || 'Previous worker lease expired before completion';
          return { data: { claimed: false, reason: 'lease_expired_needs_reconcile', needs_reconcile: true, record: { ...existing } }, error: null };
        }

        if (existing.status === 'unknown') {
          return { data: { claimed: false, reason: 'unknown_outcome_needs_reconcile', needs_reconcile: true, record: { ...existing } }, error: null };
        }

        if (existing.cooldown_until && new Date(existing.cooldown_until) > now) {
          return { data: { claimed: false, reason: 'cooldown_active', record: { ...existing } }, error: null };
        }

        if (existing.status === 'completed' && (!params.p_allow_repeat_after_cooldown || !existing.cooldown_until)) {
          return { data: { claimed: false, reason: 'already_completed', record: { ...existing } }, error: null };
        }

        if (existing.status === 'failed' && existing.retry_count >= (params.p_max_retries ?? 1)) {
          return { data: { claimed: false, reason: 'max_retries_exceeded', record: { ...existing } }, error: null };
        }

        existing.status = 'processing';
        existing.worker_id = params.p_worker_id;
        existing.attempted_at = nowIso;
        existing.lease_expires_at = leaseUntil;
        existing.retry_count += 1;
        existing.error_message = null;
        return { data: { claimed: true, reason: 'reclaimed', record: { ...existing } }, error: null };
      }

      if (fnName === 'complete_automation_action') {
        const rec = rows.get(params.p_idempotency_key);
        if (!rec) return { data: { updated: false, reason: 'not_found' }, error: null };
        if (!params.p_force && rec.worker_id !== params.p_worker_id) {
          return { data: { updated: false, reason: 'worker_mismatch' }, error: null };
        }
        rec.status = 'completed';
        rec.completed_at = nowIso;
        rec.lease_expires_at = null;
        rec.cooldown_until = params.p_cooldown_seconds ? new Date(now.getTime() + params.p_cooldown_seconds * 1000).toISOString() : rec.cooldown_until;
        rec.result_metadata = { ...rec.result_metadata, ...(params.p_result_metadata || {}) };
        return { data: { updated: true, record: { ...rec } }, error: null };
      }

      if (fnName === 'fail_automation_action') {
        const rec = rows.get(params.p_idempotency_key);
        if (!rec) return { data: { updated: false, reason: 'not_found' }, error: null };
        if (!params.p_force && rec.worker_id !== params.p_worker_id) {
          return { data: { updated: false, reason: 'worker_mismatch' }, error: null };
        }
        rec.status = 'failed';
        rec.lease_expires_at = null;
        rec.error_message = params.p_error_message;
        rec.cooldown_until = params.p_cooldown_seconds ? new Date(now.getTime() + params.p_cooldown_seconds * 1000).toISOString() : null;
        return { data: { updated: true, record: { ...rec } }, error: null };
      }

      if (fnName === 'mark_automation_action_unknown') {
        const rec = rows.get(params.p_idempotency_key);
        if (!rec) return { data: { updated: false, reason: 'not_found' }, error: null };
        rec.status = 'unknown';
        rec.lease_expires_at = null;
        rec.error_message = params.p_error_message;
        return { data: { updated: true, record: { ...rec } }, error: null };
      }

      if (fnName === 'recover_expired_action_claim') {
        let recovered = 0;
        for (const rec of rows.values()) {
          if (rec.status === 'processing' && rec.lease_expires_at && new Date(rec.lease_expires_at) <= now) {
            rec.status = 'unknown';
            recovered += 1;
          }
        }
        return { data: { recovered }, error: null };
      }

      return { data: null, error: { message: `Unknown RPC ${fnName}` } };
    },
  };

  return rpcClient;
}

test('1 & 2. First-time execution allowed; duplicate submit_application permanently blocked', async () => {
  const rpc = createMockSupabaseRpc();
  const guard = new ActionGuard({ rpcClient: rpc, defaultWorkerId: 'w1' });
  let clicks = 0;

  const first = await guard.guardAction({
    tenantId: 'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/123',
    accountId: 'cand@example.com',
    actionType: PROTECTED_ACTIONS.SUBMIT_APPLICATION,
    actionScope: 'job_123',
    execute: async () => { clicks += 1; return { success: true }; },
  });
  assert.equal(first.allowed, true);
  assert.equal(first.success, true);
  assert.equal(clicks, 1);

  const dup = await guard.guardAction({
    tenantId: 'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/123',
    accountId: 'cand@example.com',
    actionType: PROTECTED_ACTIONS.SUBMIT_APPLICATION,
    actionScope: 'job_123',
    execute: async () => { clicks += 1; return { success: true }; },
  });
  assert.equal(dup.allowed, false);
  assert.equal(dup.skipped, true);
  assert.equal(dup.reason, 'already_completed');
  assert.equal(clicks, 1);
});

test('3. Resend Verification Link prevents duplicate clicks via double DOM verification & cooldown', async () => {
  const rpc = createMockSupabaseRpc();
  const guard = new ActionGuard({ rpcClient: rpc, defaultWorkerId: 'w1' });
  let clicks = 0;

  const res1 = await guard.guardAction({
    tenantId: 'relx',
    accountId: 'user@applywizz.com',
    actionType: PROTECTED_ACTIONS.RESEND_VERIFICATION,
    actionScope: 'relx',
    preCheck: async () => ({ alreadySatisfied: false }),
    execute: async () => { clicks += 1; return { success: true }; },
  });
  assert.equal(res1.success, true);
  assert.equal(clicks, 1);

  // Page reload / second worker hits cooldown
  const res2 = await guard.guardAction({
    tenantId: 'relx',
    accountId: 'user@applywizz.com',
    actionType: PROTECTED_ACTIONS.RESEND_VERIFICATION,
    actionScope: 'relx',
    workerId: 'w2',
    execute: async () => { clicks += 1; return { success: true }; },
  });
  assert.equal(res2.skipped, true);
  assert.equal(res2.reason, 'cooldown_active');
  assert.equal(clicks, 1);

  // Even if cooldown expired, double DOM verification showing sent banner prevents click
  rpc.advanceTimeMs(16 * 60 * 1000);
  const fakePage = {
    waitForTimeout: async () => {},
    evaluate: async () => true,
  };
  const domRes = await doubleVerifyDomCondition(fakePage, async (p) => p.evaluate());
  assert.equal(domRes.confirmed, true);

  const res3 = await guard.guardAction({
    tenantId: 'relx',
    accountId: 'user@applywizz.com',
    actionType: PROTECTED_ACTIONS.RESEND_VERIFICATION,
    actionScope: 'relx',
    preCheck: async () => ({ alreadySatisfied: domRes.confirmed, reason: 'verification_banner_already_visible' }),
    execute: async () => { clicks += 1; return { success: true }; },
  });
  assert.equal(res3.skipped, true);
  assert.equal(res3.reason, 'verification_banner_already_visible');
  assert.equal(clicks, 1);
});

test('4 & 5 & 7. Forgot Password duplicate prevention, worker restart, and sensitive metadata redaction', async () => {
  const rpc = createMockSupabaseRpc();
  const guard1 = new ActionGuard({ rpcClient: rpc, defaultWorkerId: 'submitting-1' });
  let resetClicks = 0;

  const r1 = await guard1.guardAction({
    tenantId: 'wgu',
    accountId: 'cand@applywizz.com',
    actionType: PROTECTED_ACTIONS.FORGOT_PASSWORD,
    actionScope: 'reset_request',
    execute: async () => {
      resetClicks += 1;
      return {
        success: true,
        metadata: {
          password: 'secret-password',
          resetToken: 'tok_12345',
          verificationLink: 'https://wgu.wd5.myworkdayjobs.com/reset?token=abc',
          sentConfirmed: true,
        },
      };
    },
  });
  assert.equal(r1.success, true);
  assert.equal(resetClicks, 1);

  const stored = rpc.getRow('wgu:cand@applywizz.com:forgot_password:reset_request');
  assert.equal(stored.result_metadata.sentConfirmed, true);
  assert.equal(stored.result_metadata.password, undefined);
  assert.equal(stored.result_metadata.resetToken, undefined);
  assert.equal(stored.result_metadata.verificationLink, undefined);

  // Worker restart / different replica after page reload
  const guard2 = new ActionGuard({ rpcClient: rpc, defaultWorkerId: 'submitting-2' });
  const r2 = await guard2.guardAction({
    tenantId: 'wgu',
    accountId: 'cand@applywizz.com',
    actionType: PROTECTED_ACTIONS.FORGOT_PASSWORD,
    actionScope: 'reset_request',
    execute: async () => { resetClicks += 1; return { success: true }; },
  });
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, 'cooldown_active');
  assert.equal(resetClicks, 1);
});

test('6 & 10 & 13. Browser timeout -> unknown; expired lease triggers reconcile before retry', async () => {
  const rpc = createMockSupabaseRpc();
  const guard = new ActionGuard({ rpcClient: rpc, defaultWorkerId: 'w1' });

  // Timeout throws -> marked unknown
  const timeoutRes = await guard.guardAction({
    tenantId: 'nvidia',
    accountId: 'a@b.com',
    actionType: PROTECTED_ACTIONS.SUBMIT_APPLICATION,
    actionScope: 'job_999',
    execute: async () => {
      throw new Error('Navigation timeout of 30000ms exceeded');
    },
  });
  assert.equal(timeoutRes.outcome, 'unknown');

  // Next worker must reconcile first, not blindly re-click
  let clicked = 0;
  let reconciledCalled = false;
  const nextRes = await guard.guardAction({
    tenantId: 'nvidia',
    accountId: 'a@b.com',
    actionType: PROTECTED_ACTIONS.SUBMIT_APPLICATION,
    actionScope: 'job_999',
    workerId: 'w2',
    reconcile: async () => {
      reconciledCalled = true;
      return { outcome: 'completed', metadata: { confirmedViaDom: true } };
    },
    execute: async () => { clicked += 1; return { success: true }; },
  });
  assert.equal(reconciledCalled, true);
  assert.equal(nextRes.reconciled, true);
  assert.equal(nextRes.reason, 'reconciled_as_completed');
  assert.equal(clicked, 0);

  // Expired lease simulation
  await rpc.rpc('claim_automation_action', {
    p_tenant_id: 'sony',
    p_client_id: 'AWL-1',
    p_account_id: 'a@b.com',
    p_action_type: PROTECTED_ACTIONS.UPLOAD_RESUME,
    p_idempotency_key: 'sony:a@b.com:upload_resume:job_1',
    p_worker_id: 'crashed-worker',
    p_lease_seconds: 10,
    p_max_retries: 2,
    p_allow_repeat_after_cooldown: true,
  });
  rpc.advanceTimeMs(15 * 1000);
  const rec = await guard.recoverExpiredClaims();
  assert.equal(rec.recovered, 1);
});

test('8. Simultaneous multi-worker execution allows strictly 1 worker to execute', async () => {
  const rpc = createMockSupabaseRpc();
  const guard = new ActionGuard({ rpcClient: rpc });
  let executions = 0;

  const workers = ['w1', 'w2', 'w3', 'w4', 'w5'];
  const results = await Promise.all(
    workers.map((workerId) =>
      guard.guardAction({
        tenantId: 'zillow',
        accountId: 'cand@applywizz.com',
        actionType: PROTECTED_ACTIONS.FORGOT_PASSWORD,
        actionScope: 'reset_request',
        workerId,
        execute: async () => {
          executions += 1;
          await new Promise((r) => setTimeout(r, 20));
          return { success: true };
        },
      })
    )
  );

  const allowed = results.filter((r) => r.allowed);
  const skipped = results.filter((r) => r.skipped);
  assert.equal(executions, 1);
  assert.equal(allowed.length, 1);
  assert.equal(skipped.length, 4);
});

test('9. Supabase connection failure fails safe on high-impact external actions', async () => {
  const failingRpc = {
    async rpc() {
      throw new Error('ECONNREFUSED supabase');
    },
  };
  const guard = new ActionGuard({ rpcClient: failingRpc, defaultWorkerId: 'w1' });
  let executed = false;

  const res = await guard.guardAction({
    tenantId: 'zillow',
    accountId: 'cand@applywizz.com',
    actionType: PROTECTED_ACTIONS.SUBMIT_APPLICATION,
    actionScope: 'job_1',
    execute: async () => { executed = true; return { success: true }; },
  });
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'supabase_unavailable_fail_safe');
  assert.equal(executed, false);
});

test('11 & 14 & 15. Cooldown, max retries, and cross-tenant isolation', async () => {
  const rpc = createMockSupabaseRpc();
  const guard = new ActionGuard({ rpcClient: rpc, defaultWorkerId: 'w1' });

  // Tenant A and Tenant B produce distinct keys
  const keyA = buildActionIdempotencyKey({ tenantId: resolveTenantId('https://nvidia.wd5.myworkdayjobs.com/x'), accountId: 'a@b.com', actionType: 'forgot_password', actionScope: 'reset_request' });
  const keyB = buildActionIdempotencyKey({ tenantId: resolveTenantId('https://zillow.wd5.myworkdayjobs.com/x'), accountId: 'a@b.com', actionType: 'forgot_password', actionScope: 'reset_request' });
  assert.notEqual(keyA, keyB);

  // Fail once -> cooldown -> retry after cooldown -> exceed maxRetries (1)
  const f1 = await guard.guardAction({
    tenantId: 'zillow',
    accountId: 'a@b.com',
    actionType: PROTECTED_ACTIONS.RESEND_VERIFICATION,
    actionScope: 'zillow',
    execute: async () => ({ success: false, reason: 'dom_error' }),
  });
  assert.equal(f1.outcome, 'failed');

  // Within backoff cooldown -> blocked
  const blocked = await guard.guardAction({
    tenantId: 'zillow',
    accountId: 'a@b.com',
    actionType: PROTECTED_ACTIONS.RESEND_VERIFICATION,
    actionScope: 'zillow',
    execute: async () => ({ success: true }),
  });
  assert.equal(blocked.reason, 'cooldown_active');

  // After cooldown -> retry 1 allowed, fails again -> max_retries_exceeded
  rpc.advanceTimeMs(120 * 1000);
  await guard.guardAction({
    tenantId: 'zillow',
    accountId: 'a@b.com',
    actionType: PROTECTED_ACTIONS.RESEND_VERIFICATION,
    actionScope: 'zillow',
    execute: async () => ({ success: false, reason: 'dom_error_2' }),
  });
  rpc.advanceTimeMs(120 * 1000);
  const exhausted = await guard.guardAction({
    tenantId: 'zillow',
    accountId: 'a@b.com',
    actionType: PROTECTED_ACTIONS.RESEND_VERIFICATION,
    actionScope: 'zillow',
    execute: async () => ({ success: true }),
  });
  assert.equal(exhausted.skipped, true);
  assert.equal(exhausted.reason, 'max_retries_exceeded');

  // Sanitize helper check
  const sanitized = sanitizeMetadata({ token: 'abc', password: '123', safeUrl: 'https://x.com?token=secret&ok=1', count: 2 });
  assert.equal(sanitized.token, undefined);
  assert.equal(sanitized.password, undefined);
  assert.equal(sanitized.safeUrl, 'https://x.com?token=[REDACTED]&ok=1');
  assert.equal(sanitized.count, 2);
});
