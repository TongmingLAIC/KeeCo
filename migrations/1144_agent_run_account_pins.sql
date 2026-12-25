CREATE TABLE agent_run_account_pins (
  provider_key TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  binding_digest TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  account_subject TEXT NOT NULL,
  PRIMARY KEY (provider_key, run_id)
);
