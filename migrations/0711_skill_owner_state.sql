-- Every write to a tenant's Skills advances its revision, so a consumer that
-- read the Skills can hold them unchanged through its commit.
CREATE TABLE skill_owner_state (
  tenant_id text PRIMARY KEY,
  revision bigint NOT NULL
);
