SET LOCAL statement_timeout = '5min';

ALTER TABLE session_items ADD COLUMN workspace_file_receipt boolean GENERATED ALWAYS AS (
  COALESCE(kind = 'call' AND payload ->> 'status' = 'succeeded'
    AND payload ->> 'tool' IN ('workspace.files.write', 'workspace.files.edit', 'project.files.write', 'project.files.edit'), false)
) STORED;

CREATE INDEX session_workspace_file_receipt_idx ON session_items (tenant_id, session_id, through_seq)
  WHERE workspace_file_receipt;
DROP INDEX session_project_file_receipt_idx;
