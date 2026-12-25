CREATE TABLE agent_business_operations (
  operation_id text NOT NULL,
  source text NOT NULL,
  run_id text NOT NULL,
  call_id text NOT NULL,
  attempt_id text,
  tool text NOT NULL,
  actor_id text NOT NULL,
  owner_scope text NOT NULL,
  conflict_key text NOT NULL,
  provider_binding text NOT NULL,
  input_digest text NOT NULL,
  intent_digest text NOT NULL,
  check_tool text,
  state text NOT NULL,
  related_id text,
  prepared_at timestamptz NOT NULL,
  dispatched_at timestamptz,
  review_at timestamptz,
  decided_at timestamptz,
  evidence text
);
CREATE UNIQUE INDEX agent_operation_identity ON agent_business_operations (operation_id);
CREATE UNIQUE INDEX agent_operation_call ON agent_business_operations (run_id,call_id,source);
CREATE INDEX agent_operation_conflict ON agent_business_operations (owner_scope,conflict_key,state);
CREATE INDEX agent_operation_origin ON agent_business_operations (related_id);
