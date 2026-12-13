-- The automation store filters on these instead of fields inside the
-- definition; every writer, including one that predates them, keeps them in
-- step with it.
ALTER TABLE automation_tasks
  ADD COLUMN agent_id text,
  ADD COLUMN target_session_id text,
  ADD COLUMN schedule_kind text;

CREATE FUNCTION automation_task_definition_columns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.agent_id := NEW.definition->>'agentId';
  NEW.target_session_id := NEW.definition->>'targetSessionId';
  NEW.schedule_kind := NEW.definition #>> '{schedule,kind}';
  RETURN NEW;
END $$;
CREATE TRIGGER automation_task_definition_columns
  BEFORE INSERT OR UPDATE OF definition, agent_id, target_session_id, schedule_kind
  ON automation_tasks FOR EACH ROW EXECUTE FUNCTION automation_task_definition_columns();

-- A deleted personal space refuses every write to its rows; they are never read again.
UPDATE automation_tasks t SET definition = t.definition
 WHERE NOT EXISTS (
   SELECT 1 FROM personal_space_deletions d WHERE d.target_tenant_id = t.tenant_id);

CREATE INDEX automation_tasks_change_watch ON automation_tasks(id)
  WHERE schedule_kind = 'change' AND enabled AND deleted_at IS NULL;
