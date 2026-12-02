-- Migration: 053_deleted_job_distributions_tombstone.sql
-- Description:
--   Records manually deleted rows from public.job_distributions into
--   public.deleted_job_distributions via an AFTER DELETE trigger so that
--   subsequent scans or distribution passes NEVER re-insert or re-distribute
--   rows the user intentionally deleted (unless explicitly restored).

CREATE TABLE IF NOT EXISTS public.deleted_job_distributions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    original_distribution_id UUID,
    applywizz_id TEXT NOT NULL,
    job_url TEXT NOT NULL,
    normalized_job_url TEXT NOT NULL,
    job_id TEXT,
    company TEXT,
    role_title TEXT,
    previous_status TEXT,
    deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (applywizz_id, normalized_job_url)
);

CREATE INDEX IF NOT EXISTS idx_deleted_job_distributions_lookup
    ON public.deleted_job_distributions (applywizz_id, normalized_job_url);

ALTER TABLE public.deleted_job_distributions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'deleted_job_distributions'
          AND policyname = 'Enable full access for authenticated service role on deleted_job_distributions'
    ) THEN
        CREATE POLICY "Enable full access for authenticated service role on deleted_job_distributions"
            ON public.deleted_job_distributions FOR ALL USING (true);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.normalize_workday_job_url(raw_url TEXT)
RETURNS TEXT
LANGUAGE SQL
IMMUTABLE
AS $$
    SELECT regexp_replace(
        regexp_replace(
            regexp_replace(
                lower(split_part(split_part(coalesce(trim(raw_url), ''), '?', 1), '#', 1)),
                '^https?://', ''
            ),
            '/apply/?$', ''
        ),
        '/+$', ''
    );
$$;

CREATE OR REPLACE FUNCTION public.trg_record_deleted_job_distribution()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    norm_url TEXT;
BEGIN
    -- Only record real candidate deletions (skip test/precheck rows)
    IF upper(coalesce(OLD.applywizz_id, '')) LIKE 'AWL-PRECHECK-%' THEN
        RETURN OLD;
    END IF;

    norm_url := public.normalize_workday_job_url(OLD.job_url);

    IF coalesce(OLD.applywizz_id, '') <> '' AND norm_url <> '' THEN
        INSERT INTO public.deleted_job_distributions (
            original_distribution_id,
            applywizz_id,
            job_url,
            normalized_job_url,
            job_id,
            company,
            role_title,
            previous_status,
            deleted_at
        )
        VALUES (
            OLD.id,
            upper(trim(OLD.applywizz_id)),
            OLD.job_url,
            norm_url,
            OLD.job_id,
            OLD.company,
            OLD.role_title,
            OLD.status,
            NOW()
        )
        ON CONFLICT (applywizz_id, normalized_job_url)
        DO UPDATE SET
            original_distribution_id = EXCLUDED.original_distribution_id,
            job_url = EXCLUDED.job_url,
            job_id = coalesce(EXCLUDED.job_id, public.deleted_job_distributions.job_id),
            company = coalesce(EXCLUDED.company, public.deleted_job_distributions.company),
            role_title = coalesce(EXCLUDED.role_title, public.deleted_job_distributions.role_title),
            previous_status = EXCLUDED.previous_status,
            deleted_at = NOW();
    END IF;

    RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_job_distributions_record_delete ON public.job_distributions;

CREATE TRIGGER trg_job_distributions_record_delete
    AFTER DELETE ON public.job_distributions
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_record_deleted_job_distribution();

NOTIFY pgrst, 'reload schema';
