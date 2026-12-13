-- The rewrite and the index build exceed the pool's 5s statement_timeout on a populated table.
SET LOCAL statement_timeout = '5min';

ALTER TABLE plugin_standard_audits ADD COLUMN lifecycle_target_id text
  GENERATED ALWAYS AS (CASE record->>'action'
    WHEN 'code_approved' THEN record->'detail'->>'packageId'
    WHEN 'code_revoked' THEN record->'detail'->>'packageId'
    WHEN 'enable_requested' THEN record->>'installationId'
  END) STORED;
CREATE INDEX plugin_standard_audit_target ON plugin_standard_audits(tenant_id, lifecycle_target_id, id);
