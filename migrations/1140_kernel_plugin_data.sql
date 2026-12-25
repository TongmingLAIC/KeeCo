CREATE TABLE kernel_plugin_records (
  id text PRIMARY KEY,
  plugin text NOT NULL,
  owner_id text NOT NULL,
  collection text NOT NULL,
  record_id text NOT NULL,
  revision bigint NOT NULL,
  sealed text NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (plugin, owner_id, collection, record_id)
);
CREATE TABLE kernel_plugin_jobs (
  id text PRIMARY KEY,
  plugin text NOT NULL,
  owner_id text NOT NULL,
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  plan_key text NOT NULL,
  job text NOT NULL,
  payload text NOT NULL,
  every_minutes bigint,
  due_at timestamptz,
  attempt bigint NOT NULL,
  lease_id text,
  lease_until timestamptz,
  UNIQUE (plugin, owner_id, plan_key)
);
CREATE INDEX kernel_plugin_jobs_due ON kernel_plugin_jobs (due_at, id);
