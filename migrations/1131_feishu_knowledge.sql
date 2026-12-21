-- keeco-independent-migration
-- The source fingerprint covers the verified account, current membership,
-- enterprise installation and direct chat. No message body or token is kept here.
CREATE TABLE feishu_knowledge_settings (
  tenant_id text NOT NULL,
  account_id text NOT NULL REFERENCES identity_accounts(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  source_key text NOT NULL,
  base_id text NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  target_key text NOT NULL,
  request_id text NOT NULL CHECK (keeco_is_uuid_v7(request_id)),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  enabled_at timestamptz,
  PRIMARY KEY (tenant_id,account_id),
  FOREIGN KEY (user_id,tenant_id) REFERENCES identity_users(id,tenant_id) ON DELETE CASCADE
);

-- Receipt identity is independent of the current opt-in. A redelivery cannot
-- import an older message into a newly selected destination.
CREATE TABLE feishu_knowledge_receipts (
  tenant_id text NOT NULL REFERENCES identity_tenants(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,event_key)
);
CREATE INDEX feishu_knowledge_receipt_expiry ON feishu_knowledge_receipts(tenant_id,created_at);
