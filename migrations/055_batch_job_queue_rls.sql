-- Migration 055: Ensure batch_job_queue allows dashboard inserts/reads/updates via RLS
ALTER TABLE public.batch_job_queue ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Enable full access for authenticated service role on batch_job_queue" ON public.batch_job_queue;
DROP POLICY IF EXISTS "allow_all_batch_job_queue" ON public.batch_job_queue;

CREATE POLICY "allow_all_batch_job_queue"
  ON public.batch_job_queue
  FOR ALL
  USING (true)
  WITH CHECK (true);
