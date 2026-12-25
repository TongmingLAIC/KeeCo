/** Appended after the immutable agent-runtime SQLite v1 schema. */
export const RUN_CONNECTION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_run_connections (
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  connector_id TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  selection TEXT NOT NULL,
  PRIMARY KEY (run_id, connector_id)
);
`;

export const RUN_CONNECTION_PROTOCOL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_run_connection_protocols (
  run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
  version TEXT NOT NULL CHECK (version = 'run-connection/v1')
);
`;

export const RUN_ACCOUNT_PINS_SCHEMA_SQL = `
CREATE TABLE agent_run_account_pins (
  provider_key TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  binding_digest TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  account_subject TEXT NOT NULL,
  PRIMARY KEY (provider_key, run_id)
);
`;

export const RUN_CONNECTION_REQUEST_SCHEMA_SQL = `
CREATE TABLE agent_run_connection_requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  call_id TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','selected','dismissed','expired','cancelled')),
  revision INTEGER NOT NULL DEFAULT 1,
  response TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  responded_at TEXT,
  UNIQUE (run_id,call_id)
);
`;
