-- The storage-engine agent store retired the runtime package draft plane;
-- remaining rows still fence agent deletion through their foreign key to
-- agents. Archive the evidence, then drop the table.
LOCK TABLE agent_runtime_package_drafts IN ACCESS EXCLUSIVE MODE;

INSERT INTO retired_product_records (tenant_id, source_table, record)
SELECT tenant_id, 'agent_runtime_package_drafts', to_jsonb(t.*)
FROM agent_runtime_package_drafts t;

DROP TABLE agent_runtime_package_drafts;
