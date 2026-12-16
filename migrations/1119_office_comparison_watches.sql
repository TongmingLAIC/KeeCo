CREATE TABLE office_comparison_watches (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  owner_kind text NOT NULL,
  owner_id text NOT NULL,
  group_digest text NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  selections jsonb NOT NULL,
  UNIQUE (tenant_id, owner_kind, owner_id, group_digest)
);
