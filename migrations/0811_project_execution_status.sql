-- Running executions are found by a column. A writer that changes only the
-- record still keeps the column in step: the trigger copies it from there.
ALTER TABLE project_command_executions ADD COLUMN status text;

CREATE FUNCTION project_command_executions_fill_status() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.status := NEW.record->>'status';
  RETURN NEW;
END $$;

CREATE TRIGGER project_command_executions_fill_status
  BEFORE INSERT OR UPDATE ON project_command_executions
  FOR EACH ROW EXECUTE FUNCTION project_command_executions_fill_status();

UPDATE project_command_executions SET status = record->>'status';

CREATE INDEX project_command_executions_status
  ON project_command_executions(tenant_id, project_id, status);
