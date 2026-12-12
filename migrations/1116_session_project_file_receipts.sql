-- The rewrite and the index build exceed the pool's 5s statement_timeout on a populated table.
SET LOCAL statement_timeout = '5min';

ALTER TABLE session_items ADD COLUMN project_file_receipt boolean GENERATED ALWAYS AS (
  COALESCE(kind = 'call' AND payload ->> 'status' = 'succeeded'
    AND payload ->> 'tool' IN ('project.files.write', 'project.files.edit'), false)
) STORED;

CREATE INDEX session_project_file_receipt_idx ON session_items (tenant_id, session_id, through_seq)
  WHERE project_file_receipt;
