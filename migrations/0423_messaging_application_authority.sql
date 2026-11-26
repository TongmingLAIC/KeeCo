-- Preserve existing row identities; authorization is bound at admission, never inferred on retry.
ALTER TABLE channel_outbound_messages ADD COLUMN authorization_key text NOT NULL DEFAULT '';
ALTER TABLE channel_run_completion_routes ADD COLUMN authorization_key text NOT NULL DEFAULT '';
ALTER TABLE channel_outbound_messages DROP CONSTRAINT channel_outbound_messages_provider_check;
ALTER TABLE channel_outbound_messages ADD CONSTRAINT channel_outbound_messages_provider_check CHECK (provider ~ '^[a-z][a-z0-9-]{0,63}$');
ALTER TABLE channel_run_completion_routes DROP CONSTRAINT channel_run_completion_routes_provider_check;
ALTER TABLE channel_run_completion_routes ADD CONSTRAINT channel_run_completion_routes_provider_check CHECK (provider ~ '^[a-z][a-z0-9-]{0,63}$');

-- Old account routing seeds can contain credentials. Recovery retains them only as
-- authenticated ciphertext. The original session, run, delivery IDs remain unchanged.
CREATE TABLE channel_account_history (
  tenant_id text NOT NULL,
  provider text NOT NULL,
  run_id text NOT NULL,
  account_id text NOT NULL,
  provider_conversation text NOT NULL,
  user_id text NOT NULL,
  identity_ciphertext text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, provider, run_id)
);
CREATE INDEX channel_account_history_conversation ON channel_account_history
  (tenant_id, provider, account_id, provider_conversation, created_at DESC);
