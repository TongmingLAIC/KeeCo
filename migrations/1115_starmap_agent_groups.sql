CREATE TABLE starmap_agent_groups (id text PRIMARY KEY, tenant_id text NOT NULL, owner_id text NOT NULL, name text NOT NULL, version bigint NOT NULL, member_ids jsonb NOT NULL);
CREATE INDEX starmap_groups_owner_idx ON starmap_agent_groups (tenant_id, owner_id, id);
