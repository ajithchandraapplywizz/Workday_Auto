-- Migration 053: Add applied_companies JSONB column to clients table
-- Stores per-candidate (applywizz_id + email) history of genuinely submitted companies
-- so Stage 1 & Stage 3 can deterministically select "Use My Last Application" when applicable.

ALTER TABLE public.clients
ADD COLUMN IF NOT EXISTS applied_companies JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Backfill from genuine submitted/completed rows in job_distributions
WITH submitted_by_client AS (
  SELECT
    UPPER(TRIM(jd.applywizz_id)) AS applywizz_id,
    LOWER(TRIM(jd.company)) AS norm_company,
    MIN(TRIM(jd.company)) AS company_name,
    MAX(COALESCE(jd.updated_at, jd.created_at, NOW())) AS last_applied_at
  FROM public.job_distributions jd
  WHERE jd.status IN ('submitted', 'completed')
    AND jd.applywizz_id IS NOT NULL
    AND TRIM(jd.applywizz_id) <> ''
    AND jd.company IS NOT NULL
    AND TRIM(jd.company) <> ''
  GROUP BY UPPER(TRIM(jd.applywizz_id)), LOWER(TRIM(jd.company))
),
aggregated AS (
  SELECT
    sbc.applywizz_id,
    jsonb_agg(
      jsonb_build_object(
        'company', sbc.company_name,
        'email', LOWER(COALESCE(NULLIF(TRIM(c.company_email), ''), '')),
        'applied_at', sbc.last_applied_at
      )
      ORDER BY sbc.last_applied_at DESC
    ) AS companies_json
  FROM submitted_by_client sbc
  JOIN public.clients c
    ON UPPER(TRIM(c.applywizz_id)) = sbc.applywizz_id
  GROUP BY sbc.applywizz_id
)
UPDATE public.clients c
SET applied_companies = a.companies_json
FROM aggregated a
WHERE UPPER(TRIM(c.applywizz_id)) = a.applywizz_id
  AND (c.applied_companies IS NULL OR c.applied_companies = '[]'::jsonb);

NOTIFY pgrst, 'reload schema';
