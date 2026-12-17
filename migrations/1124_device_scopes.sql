CREATE TABLE device_scopes (
  owner_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  scope JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (owner_id, domain)
);
