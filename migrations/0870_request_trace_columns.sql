-- Columns the trace list filters and groups on. The triggers derive them from
-- each row for every writer, so a process that does not know them keeps them
-- correct; listed_agent_id resolves older native traces whose agent_id holds a
-- run ID against the sealed run binding in the same tenant.
ALTER TABLE request_traces
  ADD COLUMN gateway_revision text,
  ADD COLUMN gateway_instance text,
  ADD COLUMN listed_agent_id text,
  ADD COLUMN created_hour text;
ALTER TABLE trace_archive_ledger ADD COLUMN created_hour text;

CREATE FUNCTION request_trace_columns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.gateway_revision := NEW.request_snapshot#>>'{routeDecision,gatewayRevision}';
  NEW.gateway_instance := NEW.request_snapshot#>>'{routeDecision,gatewayInstance}';
  NEW.listed_agent_id := CASE WHEN NEW.caller_type='platform' AND NOT (NEW.request_snapshot ? 'runId')
    THEN (SELECT r.binding#>>'{agent,agentId}' FROM agent_runs r
          WHERE r.tenant_id=NEW.tenant_id AND r.id=NEW.agent_id)
    ELSE NEW.agent_id END;
  NEW.created_hour := to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24');
  RETURN NEW;
END $$;
CREATE TRIGGER request_trace_columns BEFORE INSERT OR UPDATE ON request_traces
  FOR EACH ROW EXECUTE FUNCTION request_trace_columns();

CREATE FUNCTION trace_archive_ledger_columns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.created_hour := to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24');
  RETURN NEW;
END $$;
CREATE TRIGGER trace_archive_ledger_columns BEFORE INSERT OR UPDATE ON trace_archive_ledger
  FOR EACH ROW EXECUTE FUNCTION trace_archive_ledger_columns();

UPDATE request_traces SET created_at=created_at;
UPDATE trace_archive_ledger SET created_at=created_at;
