-- The revision a guarded publication consumer holds. Only a host that offers
-- guarded consumption advances it.
CREATE TABLE agent_publication_revisions (
  tenant_id text PRIMARY KEY,
  revision bigint NOT NULL
);
