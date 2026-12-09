-- Migration 057: Enable Supabase Realtime (postgres_changes) for dashboard & daemon control tables
-- Without these tables in supabase_realtime, frontend Realtime subscriptions never receive live updates.

DO $$
DECLARE
  t TEXT;
BEGIN
  FOR t IN SELECT unnest(ARRAY['bot_control', 'job_distributions', 'worker_status', 'batch_job_queue'])
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END
$$;
