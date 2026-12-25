-- The office_* columns of agent_calls and agent_call_correlations stay until no worker
-- of an earlier release reads them.
CREATE TABLE agent_call_resources (
  run_id text NOT NULL,
  call_id text NOT NULL,
  ordinal bigint NOT NULL,
  kind text NOT NULL,
  resource_id text NOT NULL,
  version text,
  digest text,
  role text NOT NULL,
  operation text,
  recorded_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX agent_call_resources_call
  ON agent_call_resources (run_id, call_id, ordinal);
