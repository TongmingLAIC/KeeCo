-- The non-model ledger filters and totals on columns. A writer that stores
-- only the event still stores a complete row: the trigger fills the columns
-- from the event it wrote.
SET LOCAL statement_timeout = '5min';

ALTER TABLE usage_nonmodel_events
  ADD COLUMN action text,
  ADD COLUMN subject_kind text,
  ADD COLUMN subject_id text,
  ADD COLUMN status text,
  ADD COLUMN request_count bigint,
  ADD COLUMN received_bytes bigint,
  ADD COLUMN sent_bytes bigint;

CREATE FUNCTION usage_nonmodel_event_columns() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.action := NEW.event->>'action';
  NEW.subject_kind := NEW.event->'subject'->>'kind';
  NEW.subject_id := NEW.event->'subject'->>'id';
  NEW.status := NEW.event->>'status';
  NEW.request_count := (NEW.event->>'requestCount')::bigint;
  NEW.received_bytes := (NEW.event->>'receivedBytes')::bigint;
  NEW.sent_bytes := (NEW.event->>'sentBytes')::bigint;
  RETURN NEW;
END $$;

CREATE TRIGGER usage_nonmodel_event_columns
  BEFORE INSERT OR UPDATE ON usage_nonmodel_events
  FOR EACH ROW EXECUTE FUNCTION usage_nonmodel_event_columns();

UPDATE usage_nonmodel_events SET event = event;
