-- owner_id already holds each row's account_id: the dropped trigger kept them equal, and the check below proves it.
SET LOCAL statement_timeout = '5min';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM session_meetings WHERE account_id IS DISTINCT FROM owner_id) THEN
    RAISE EXCEPTION 'session_meetings account_id differs from owner_id';
  END IF;
END $$;

-- The owner of a meeting must remain a real account.
ALTER TABLE session_meetings
  ADD CONSTRAINT session_meetings_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES identity_accounts(id);

CREATE OR REPLACE FUNCTION session_meetings_fill_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  research jsonb := NEW.body->'research';
  task jsonb := NEW.body->'research'->'task';
  questions jsonb := NEW.body->'digest'->'questions';
BEGIN
  NEW.research_enabled := COALESCE(research->'enabled' = 'true'::jsonb, false);
  NEW.created_at := CASE WHEN jsonb_typeof(NEW.body->'createdAt') = 'string' THEN NEW.body->>'createdAt' END;
  NEW.research_due_at := CASE
    WHEN NEW.research_enabled
      AND COALESCE(NEW.body->'finalized' = 'true'::jsonb, false)
      AND COALESCE(NEW.body->>'status' = 'ended', false)
      AND COALESCE(jsonb_typeof(questions) = 'array', false)
      AND (task->>'inputId' IS NULL
        OR task->'basis'->'revision' IS DISTINCT FROM NEW.body->'revision'
        OR task->'basis'->'epoch' IS DISTINCT FROM research->'epoch')
    THEN CASE WHEN jsonb_array_length(questions) > 0
      THEN NEW.body->'_researchDelivery'->>'nextAttemptAt' END
  END;
  RETURN NEW;
END $$;

ALTER TABLE session_meetings DROP COLUMN account_id;

-- The call's account keeps its foreign key under the name every host uses.
ALTER TABLE session_meeting_calls RENAME COLUMN account_id TO owner_id;
