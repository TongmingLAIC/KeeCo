DROP TRIGGER monthly_quota_reservations_rollup ON monthly_quota_reservations;
DROP TRIGGER usage_events_rollup ON usage_events;
DROP TRIGGER usage_outbox_columns ON usage_outbox;
DROP FUNCTION monthly_quota_reservations_rollup();
DROP FUNCTION usage_events_rollup();
DROP FUNCTION usage_rollup_reserved(text, text);
DROP FUNCTION usage_rollup_add(usage_rollups, integer);
DROP FUNCTION usage_rollup_row(usage_events, numeric);
DROP FUNCTION usage_rollup_latency_bucket(bigint);
DROP FUNCTION usage_outbox_columns();
DROP TABLE usage_rollups;
ALTER TABLE usage_outbox
  DROP COLUMN subject_user_id,
  DROP COLUMN account_id,
  DROP COLUMN request_id,
  DROP COLUMN tenant_id;
ALTER TABLE monthly_quota_reservations DROP COLUMN rollup_revision;
ALTER TABLE usage_events DROP COLUMN rollup_revision;
