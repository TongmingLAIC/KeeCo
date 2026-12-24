CREATE TABLE knowledge_linkee_delivery (
  tenant_id text NOT NULL,
  owner_id text NOT NULL,
  origin text NOT NULL,
  installation_id text NOT NULL,
  session_id text,
  last_edition text,
  PRIMARY KEY (tenant_id, owner_id, origin)
);
