ALTER TABLE session_meeting_calls RENAME COLUMN owner_id TO account_id;

ALTER TABLE session_meetings ADD COLUMN account_id text REFERENCES identity_accounts(id);

CREATE OR REPLACE FUNCTION session_meetings_fill_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  research jsonb := NEW.body->'research';
  task jsonb := NEW.body->'research'->'task';
  questions jsonb := NEW.body->'digest'->'questions';
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.owner_id := COALESCE(NEW.owner_id, NEW.account_id);
    NEW.account_id := COALESCE(NEW.account_id, NEW.owner_id);
  ELSIF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    NEW.account_id := NEW.owner_id;
  ELSIF NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    NEW.owner_id := NEW.account_id;
  END IF;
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

UPDATE session_meetings SET account_id = owner_id;
ALTER TABLE session_meetings ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE session_meetings DROP CONSTRAINT session_meetings_owner_id_fkey;
