CREATE TABLE feishu_work_subscriptions (
  tenant_id text NOT NULL,
  owner_id text NOT NULL,
  revision bigint NOT NULL,
  generation bigint NOT NULL,
  payload text NOT NULL,
  UNIQUE (tenant_id, owner_id)
);
CREATE TABLE feishu_work_reviews (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  owner_id text NOT NULL,
  subscription_id text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  outcome text NOT NULL,
  read_count bigint NOT NULL,
  finding_count bigint NOT NULL
);
CREATE INDEX feishu_work_reviews_owner ON feishu_work_reviews (tenant_id, owner_id, started_at);
