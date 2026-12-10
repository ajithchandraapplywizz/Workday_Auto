-- Migration 052: Add explicit `label` column to `qa_bank` for client-specific LLM Q&A caching
-- Ensures each client's Tier 4 LLM answers are stored separately with question, answer, field_type, and label.

ALTER TABLE public.qa_bank
ADD COLUMN IF NOT EXISTS label TEXT;

CREATE INDEX IF NOT EXISTS idx_qa_bank_client_question
ON public.qa_bank (applywizz_id, question_normalized);

NOTIFY pgrst, 'reload schema';
