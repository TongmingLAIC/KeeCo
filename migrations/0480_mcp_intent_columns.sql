-- Claims compare and set columns. The facts keep only what an intent is admitted with.
ALTER TABLE mcp_intents
  ADD COLUMN scope jsonb,
  ADD COLUMN state text,
  ADD COLUMN send_attempts integer,
  ADD COLUMN round integer,
  ADD COLUMN cancel_requested boolean,
  ADD COLUMN result text,
  ADD COLUMN failure text,
  ADD COLUMN failure_detail text,
  ADD COLUMN wire_request_ids jsonb,
  ADD COLUMN updated_at timestamptz,
  DROP CONSTRAINT mcp_intent_required,
  DROP CONSTRAINT mcp_intent_state,
  DROP CONSTRAINT mcp_intent_attempts;

UPDATE mcp_intents SET
  scope = facts->'scope',
  state = facts->>'state',
  send_attempts = (facts->>'sendAttempts')::integer,
  round = (facts->>'round')::integer,
  cancel_requested = (facts->>'cancelRequested')::boolean,
  result = CASE WHEN jsonb_typeof(facts->'result') = 'null' THEN NULL ELSE (facts->'result')::text END,
  failure = facts->>'failure',
  failure_detail = facts->>'failureDetail',
  wire_request_ids = facts->'wireRequestIds',
  updated_at = (facts->>'updatedAt')::timestamptz,
  facts = facts - ARRAY['state','sendAttempts','round','cancelRequested','result','failure',
    'failureDetail','wireRequestIds','updatedAt'];

ALTER TABLE mcp_intents
  ALTER COLUMN scope SET NOT NULL,
  ALTER COLUMN state SET NOT NULL,
  ALTER COLUMN send_attempts SET NOT NULL,
  ALTER COLUMN round SET NOT NULL,
  ALTER COLUMN cancel_requested SET NOT NULL,
  ALTER COLUMN wire_request_ids SET NOT NULL,
  ALTER COLUMN updated_at SET NOT NULL,
  -- Facts that still carry claim state come from a writer that does not maintain the columns.
  ADD CONSTRAINT mcp_intent_required CHECK (
    jsonb_typeof(facts) = 'object' AND
    facts ?& ARRAY['id','identity','requestDigest','scope','connectionId','connectionRevision',
      'runId','callId','attemptId','generation','createdAt'] AND
    NOT (facts ?| ARRAY['state','sendAttempts','round','cancelRequested','result','failure',
      'failureDetail','wireRequestIds','updatedAt']) AND
    scope = facts->'scope' AND jsonb_typeof(scope) = 'array' AND jsonb_array_length(scope) = 4 AND
    jsonb_typeof(facts->'generation') = 'number' AND jsonb_typeof(wire_request_ids) = 'array'
  ),
  ADD CONSTRAINT mcp_intent_state CHECK (state IN ('intended','sent','input-required','succeeded','tool-error','refused','unknown')),
  ADD CONSTRAINT mcp_intent_attempts CHECK (send_attempts >= 0 AND round >= 0 AND (facts->>'generation')::integer >= 1);

CREATE INDEX mcp_intents_scope ON mcp_intents (scope, id);
