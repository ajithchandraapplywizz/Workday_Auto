-- Migration 056: Centralized ActionGuard table & atomic RPC functions
-- Prevents duplicate clicks, repeated email triggers, and concurrent execution across replicas.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.automation_action_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  client_id TEXT,
  account_id TEXT NOT NULL,
  action_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'unknown', 'skipped')),
  worker_id TEXT,
  attempted_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  cooldown_until TIMESTAMPTZ,
  retry_count INTEGER NOT NULL DEFAULT 0,
  lease_expires_at TIMESTAMPTZ,
  error_message TEXT,
  result_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT automation_action_logs_idempotency_key_unique UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_aal_tenant_account_action
  ON public.automation_action_logs (tenant_id, account_id, action_type);

CREATE INDEX IF NOT EXISTS idx_aal_status_lease
  ON public.automation_action_logs (status, lease_expires_at);

CREATE INDEX IF NOT EXISTS idx_aal_cooldown
  ON public.automation_action_logs (idempotency_key, cooldown_until);

-- Enable Row Level Security (service_role bypasses RLS; anon/authenticated have no direct access)
ALTER TABLE public.automation_action_logs ENABLE ROW LEVEL SECURITY;

-- 1. Atomic claim RPC: prevents two workers from claiming the same logical action simultaneously.
CREATE OR REPLACE FUNCTION public.claim_automation_action(
  p_tenant_id TEXT,
  p_client_id TEXT,
  p_account_id TEXT,
  p_action_type TEXT,
  p_idempotency_key TEXT,
  p_worker_id TEXT,
  p_lease_seconds INTEGER DEFAULT 120,
  p_max_retries INTEGER DEFAULT 1,
  p_allow_repeat_after_cooldown BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_row public.automation_action_logs%ROWTYPE;
  v_now TIMESTAMPTZ := now();
  v_lease_until TIMESTAMPTZ := v_now + make_interval(secs => GREATEST(COALESCE(p_lease_seconds, 120), 10));
BEGIN
  -- Ensure row exists atomically without failing on concurrent inserts
  INSERT INTO public.automation_action_logs (
    tenant_id, client_id, account_id, action_type, idempotency_key,
    status, worker_id, attempted_at, lease_expires_at, retry_count, created_at, updated_at
  )
  VALUES (
    p_tenant_id, p_client_id, p_account_id, p_action_type, p_idempotency_key,
    'processing', p_worker_id, v_now, v_lease_until, 0, v_now, v_now
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  -- Lock the row for update to serialize concurrent workers
  SELECT * INTO v_row
  FROM public.automation_action_logs
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  -- Freshly inserted by THIS worker in this call
  IF v_row.status = 'processing'
     AND v_row.worker_id = p_worker_id
     AND v_row.attempted_at = v_now THEN
    RETURN jsonb_build_object(
      'claimed', true,
      'reason', 'first_claim',
      'record', to_jsonb(v_row)
    );
  END IF;

  -- Tenant/account isolation check
  IF v_row.tenant_id <> p_tenant_id OR v_row.account_id <> p_account_id THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'tenant_account_mismatch',
      'record', to_jsonb(v_row)
    );
  END IF;

  -- Currently processing by another (or active) worker with valid lease
  IF v_row.status = 'processing' AND v_row.lease_expires_at IS NOT NULL AND v_row.lease_expires_at > v_now THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'currently_processing',
      'record', to_jsonb(v_row)
    );
  END IF;

  -- Expired processing lease: do NOT blindly authorize another external click; mark unknown for reconciliation
  IF v_row.status = 'processing' AND (v_row.lease_expires_at IS NULL OR v_row.lease_expires_at <= v_now) THEN
    UPDATE public.automation_action_logs
    SET status = 'unknown',
        error_message = COALESCE(error_message, 'Previous worker lease expired before completion'),
        updated_at = v_now
    WHERE id = v_row.id
    RETURNING * INTO v_row;

    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'lease_expired_needs_reconcile',
      'needs_reconcile', true,
      'record', to_jsonb(v_row)
    );
  END IF;

  -- Unknown outcome must be reconciled first
  IF v_row.status = 'unknown' THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'unknown_outcome_needs_reconcile',
      'needs_reconcile', true,
      'record', to_jsonb(v_row)
    );
  END IF;

  -- Cooldown active check
  IF v_row.cooldown_until IS NOT NULL AND v_row.cooldown_until > v_now THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'cooldown_active',
      'record', to_jsonb(v_row)
    );
  END IF;

  -- Already completed
  IF v_row.status = 'completed' THEN
    IF NOT p_allow_repeat_after_cooldown THEN
      RETURN jsonb_build_object(
        'claimed', false,
        'reason', 'already_completed',
        'record', to_jsonb(v_row)
      );
    END IF;
    -- Even if repeat after cooldown is allowed, if cooldown_until is NULL we never auto-repeat
    IF v_row.cooldown_until IS NULL THEN
      RETURN jsonb_build_object(
        'claimed', false,
        'reason', 'already_completed',
        'record', to_jsonb(v_row)
      );
    END IF;
  END IF;

  -- Max retries check for failed/pending states
  IF v_row.status = 'failed' AND v_row.retry_count >= GREATEST(COALESCE(p_max_retries, 1), 0) THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'max_retries_exceeded',
      'record', to_jsonb(v_row)
    );
  END IF;

  -- Eligible to claim (failed within retry budget, pending, skipped, or completed past explicit cooldown)
  UPDATE public.automation_action_logs
  SET status = 'processing',
      worker_id = p_worker_id,
      client_id = COALESCE(p_client_id, client_id),
      attempted_at = v_now,
      lease_expires_at = v_lease_until,
      retry_count = CASE
        WHEN v_row.status IN ('failed', 'completed') THEN v_row.retry_count + 1
        ELSE v_row.retry_count
      END,
      error_message = NULL,
      updated_at = v_now
  WHERE id = v_row.id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'claimed', true,
    'reason', 'reclaimed',
    'record', to_jsonb(v_row)
  );
END;
$$;

-- 2. Complete action RPC (validates worker ownership unless force=true)
CREATE OR REPLACE FUNCTION public.complete_automation_action(
  p_idempotency_key TEXT,
  p_worker_id TEXT,
  p_cooldown_seconds INTEGER DEFAULT NULL,
  p_result_metadata JSONB DEFAULT '{}'::jsonb,
  p_force BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_row public.automation_action_logs%ROWTYPE;
  v_now TIMESTAMPTZ := now();
  v_cooldown TIMESTAMPTZ := CASE
    WHEN p_cooldown_seconds IS NOT NULL AND p_cooldown_seconds > 0
      THEN v_now + make_interval(secs => p_cooldown_seconds)
    ELSE NULL
  END;
BEGIN
  SELECT * INTO v_row
  FROM public.automation_action_logs
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('updated', false, 'reason', 'not_found');
  END IF;

  IF NOT p_force AND v_row.worker_id IS NOT NULL AND v_row.worker_id <> p_worker_id THEN
    RETURN jsonb_build_object('updated', false, 'reason', 'worker_mismatch', 'record', to_jsonb(v_row));
  END IF;

  UPDATE public.automation_action_logs
  SET status = 'completed',
      completed_at = v_now,
      lease_expires_at = NULL,
      cooldown_until = COALESCE(v_cooldown, cooldown_until),
      error_message = NULL,
      result_metadata = COALESCE(result_metadata, '{}'::jsonb) || COALESCE(p_result_metadata, '{}'::jsonb),
      updated_at = v_now
  WHERE id = v_row.id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('updated', true, 'record', to_jsonb(v_row));
END;
$$;

-- 3. Fail action RPC (validates worker ownership)
CREATE OR REPLACE FUNCTION public.fail_automation_action(
  p_idempotency_key TEXT,
  p_worker_id TEXT,
  p_error_message TEXT,
  p_cooldown_seconds INTEGER DEFAULT 30,
  p_result_metadata JSONB DEFAULT '{}'::jsonb,
  p_force BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_row public.automation_action_logs%ROWTYPE;
  v_now TIMESTAMPTZ := now();
  v_cooldown TIMESTAMPTZ := CASE
    WHEN p_cooldown_seconds IS NOT NULL AND p_cooldown_seconds > 0
      THEN v_now + make_interval(secs => p_cooldown_seconds)
    ELSE NULL
  END;
BEGIN
  SELECT * INTO v_row
  FROM public.automation_action_logs
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('updated', false, 'reason', 'not_found');
  END IF;

  IF NOT p_force AND v_row.worker_id IS NOT NULL AND v_row.worker_id <> p_worker_id THEN
    RETURN jsonb_build_object('updated', false, 'reason', 'worker_mismatch', 'record', to_jsonb(v_row));
  END IF;

  UPDATE public.automation_action_logs
  SET status = 'failed',
      lease_expires_at = NULL,
      cooldown_until = v_cooldown,
      error_message = LEFT(COALESCE(p_error_message, 'Action failed'), 1000),
      result_metadata = COALESCE(result_metadata, '{}'::jsonb) || COALESCE(p_result_metadata, '{}'::jsonb),
      updated_at = v_now
  WHERE id = v_row.id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('updated', true, 'record', to_jsonb(v_row));
END;
$$;

-- 4. Mark unknown outcome RPC (used on browser timeout / ambiguous state)
CREATE OR REPLACE FUNCTION public.mark_automation_action_unknown(
  p_idempotency_key TEXT,
  p_worker_id TEXT,
  p_error_message TEXT DEFAULT 'Ambiguous action outcome',
  p_result_metadata JSONB DEFAULT '{}'::jsonb,
  p_force BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_row public.automation_action_logs%ROWTYPE;
  v_now TIMESTAMPTZ := now();
BEGIN
  SELECT * INTO v_row
  FROM public.automation_action_logs
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('updated', false, 'reason', 'not_found');
  END IF;

  IF NOT p_force AND v_row.worker_id IS NOT NULL AND v_row.worker_id <> p_worker_id THEN
    RETURN jsonb_build_object('updated', false, 'reason', 'worker_mismatch', 'record', to_jsonb(v_row));
  END IF;

  UPDATE public.automation_action_logs
  SET status = 'unknown',
      lease_expires_at = NULL,
      error_message = LEFT(COALESCE(p_error_message, 'Ambiguous action outcome'), 1000),
      result_metadata = COALESCE(result_metadata, '{}'::jsonb) || COALESCE(p_result_metadata, '{}'::jsonb),
      updated_at = v_now
  WHERE id = v_row.id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('updated', true, 'record', to_jsonb(v_row));
END;
$$;

-- 5. Recover expired action claims RPC (transitions stale 'processing' leases -> 'unknown' for safe reconciliation)
CREATE OR REPLACE FUNCTION public.recover_expired_action_claim(
  p_limit INTEGER DEFAULT 100
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_recovered_count INTEGER := 0;
BEGIN
  WITH expired AS (
    SELECT id
    FROM public.automation_action_logs
    WHERE status = 'processing'
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at <= now()
    ORDER BY lease_expires_at ASC
    LIMIT GREATEST(COALESCE(p_limit, 100), 1)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.automation_action_logs a
  SET status = 'unknown',
      error_message = COALESCE(a.error_message, 'Processing lease expired; requires reconciliation'),
      updated_at = now()
  FROM expired e
  WHERE a.id = e.id;

  GET DIAGNOSTICS v_recovered_count = ROW_COUNT;

  RETURN jsonb_build_object('recovered', v_recovered_count);
END;
$$;
