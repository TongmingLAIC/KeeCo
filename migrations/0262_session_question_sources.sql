-- Source idempotency is distinct from entity identity. Historical IDs remain valid.
ALTER TABLE session_questions ADD COLUMN IF NOT EXISTS source_key text;
ALTER TABLE session_questions ADD COLUMN IF NOT EXISTS response_mode text NOT NULL DEFAULT 'continue'
  CHECK (response_mode IN ('continue', 'respond'));
CREATE UNIQUE INDEX IF NOT EXISTS session_questions_source_key ON session_questions
  (tenant_id, session_id, source_key) WHERE source_key IS NOT NULL;
-- Preserve existing native question receipts on replay; do not rewrite their IDs.
UPDATE session_questions SET source_key = substring(question_id from 10)
  WHERE question_id LIKE 'question:%';
