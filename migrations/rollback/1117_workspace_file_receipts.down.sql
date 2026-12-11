SET LOCAL statement_timeout = '5min';

CREATE INDEX session_project_file_receipt_idx ON session_items (tenant_id, session_id, through_seq)
  WHERE project_file_receipt;
DROP INDEX session_workspace_file_receipt_idx;
ALTER TABLE session_items DROP COLUMN workspace_file_receipt;
