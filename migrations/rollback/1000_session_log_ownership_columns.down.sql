DROP TRIGGER agent_session_logs_materialized ON agent_session_logs;
DROP FUNCTION keeco_session_log_materialized();
ALTER TABLE agent_session_logs ALTER COLUMN writer_fence SET NOT NULL;
ALTER TABLE agent_session_logs DROP COLUMN materialized;
