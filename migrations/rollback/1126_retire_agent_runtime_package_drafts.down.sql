CREATE TABLE agent_runtime_package_drafts (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  agent_id text NOT NULL REFERENCES agents (id) ON DELETE RESTRICT,
  package_key text NOT NULL,
  manifest jsonb NOT NULL,
  digest text NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  created_by text NOT NULL,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, agent_id),
  CHECK (package_key ~ '^[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?$'),
  CHECK (jsonb_typeof(manifest) = 'object'),
  CHECK (octet_length(manifest::text) BETWEEN 2 AND 1048576),
  CHECK (digest ~ '^sha256:[0-9a-f]{64}$' AND digest !~ '^sha256:0{64}$'),
  CHECK (version > 0)
);

INSERT INTO agent_runtime_package_drafts
SELECT (jsonb_populate_record(NULL::agent_runtime_package_drafts, record)).*
FROM retired_product_records
WHERE source_table = 'agent_runtime_package_drafts';
