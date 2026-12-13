DROP TRIGGER usage_nonmodel_event_columns ON usage_nonmodel_events;
DROP FUNCTION usage_nonmodel_event_columns();
ALTER TABLE usage_nonmodel_events
  DROP COLUMN action,
  DROP COLUMN subject_kind,
  DROP COLUMN subject_id,
  DROP COLUMN status,
  DROP COLUMN request_count,
  DROP COLUMN received_bytes,
  DROP COLUMN sent_bytes;
