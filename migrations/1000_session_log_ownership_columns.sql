-- The desktop and mobile hosts keep their session logs in this table too: a
-- log whose writer has closed has no fence, and a log is listed there once it
-- materialized. Writers of the previous release leave the flag at its
-- default, so the trigger marks every log that holds an event.
ALTER TABLE agent_session_logs ADD COLUMN materialized boolean NOT NULL DEFAULT false;
ALTER TABLE agent_session_logs ALTER COLUMN writer_fence DROP NOT NULL;

CREATE FUNCTION keeco_session_log_materialized() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.materialized := true;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_session_logs_materialized BEFORE INSERT OR UPDATE ON agent_session_logs
  FOR EACH ROW WHEN (NEW.event_count > 0 AND NOT NEW.materialized)
  EXECUTE FUNCTION keeco_session_log_materialized();

UPDATE agent_session_logs SET materialized = true WHERE event_count > 0;
