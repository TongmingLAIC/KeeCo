DROP TRIGGER request_trace_columns ON request_traces;
DROP FUNCTION request_trace_columns();
DROP TRIGGER trace_archive_ledger_columns ON trace_archive_ledger;
DROP FUNCTION trace_archive_ledger_columns();
ALTER TABLE trace_archive_ledger DROP COLUMN created_hour;
ALTER TABLE request_traces
  DROP COLUMN created_hour,
  DROP COLUMN listed_agent_id,
  DROP COLUMN gateway_instance,
  DROP COLUMN gateway_revision;
