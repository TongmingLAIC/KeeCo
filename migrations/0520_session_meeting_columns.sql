-- Listing and research recovery compare columns, and the owner column has one
-- name on every host. A writer that supplies only account_id and body still
-- stores a complete row: the trigger fills the rest from what it wrote.
SET LOCAL statement_timeout = '5min';

ALTER TABLE session_meetings
  ADD COLUMN owner_id text,
  ADD COLUMN research_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN created_at text,
  ADD COLUMN research_due_at text;

CREATE FUNCTION session_meetings_fill_columns() RETURNS trigger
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

CREATE TRIGGER session_meetings_fill_columns
  BEFORE INSERT OR UPDATE ON session_meetings
  FOR EACH ROW EXECUTE FUNCTION session_meetings_fill_columns();

UPDATE session_meetings SET owner_id = account_id;

ALTER TABLE session_meetings ALTER COLUMN owner_id SET NOT NULL;

CREATE INDEX session_meetings_research_due ON session_meetings (research_due_at, session_id);
CREATE INDEX session_meetings_owner ON session_meetings (owner_id, session_id);
