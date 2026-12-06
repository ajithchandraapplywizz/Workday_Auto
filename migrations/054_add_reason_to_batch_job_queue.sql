-- Migration 054: Add `reason` column to `batch_job_queue` for Stage 1 failure/expiration diagnostics
-- Also ensures `batch_job_queue` supports clean Stage 1 statuses without `processing`.

ALTER TABLE public.batch_job_queue
  ADD COLUMN IF NOT EXISTS reason text;

COMMENT ON COLUMN public.batch_job_queue.reason IS
  'Exact failure or expiration reason when status is failed, expired, or already_expired.';
