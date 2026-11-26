CREATE TABLE tool_permission_decisions (
  id TEXT PRIMARY KEY CHECK(keeco_is_uuid_v7(id)),
  owner_id TEXT NOT NULL REFERENCES identity_accounts(id),
  run_id TEXT NOT NULL REFERENCES agent_runs(id),
  session_id TEXT,
  call_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  executor_key TEXT NOT NULL,
  mode TEXT NOT NULL,
  rule TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('allow','ask','deny')),
  created_at TIMESTAMPTZ NOT NULL,
  evidence TEXT NOT NULL,
  UNIQUE(run_id,call_id,evidence)
);
CREATE INDEX tool_permission_decisions_owner ON tool_permission_decisions(owner_id,created_at DESC,id DESC);
