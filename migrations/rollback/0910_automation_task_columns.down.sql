DROP INDEX automation_tasks_change_watch;
DROP TRIGGER automation_task_definition_columns ON automation_tasks;
DROP FUNCTION automation_task_definition_columns();
ALTER TABLE automation_tasks
  DROP COLUMN schedule_kind,
  DROP COLUMN target_session_id,
  DROP COLUMN agent_id;
