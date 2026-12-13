DROP INDEX mcp_intents_scope;
ALTER TABLE mcp_intents
  DROP CONSTRAINT mcp_intent_required,
  DROP CONSTRAINT mcp_intent_state,
  DROP CONSTRAINT mcp_intent_attempts;

UPDATE mcp_intents SET facts = facts || jsonb_build_object(
  'state', state,
  'sendAttempts', send_attempts,
  'round', round,
  'cancelRequested', cancel_requested,
  'result', COALESCE(result::jsonb, 'null'::jsonb),
  'failure', failure,
  'failureDetail', failure_detail,
  'wireRequestIds', wire_request_ids,
  'updatedAt', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));

ALTER TABLE mcp_intents
  DROP COLUMN scope,
  DROP COLUMN state,
  DROP COLUMN send_attempts,
  DROP COLUMN round,
  DROP COLUMN cancel_requested,
  DROP COLUMN result,
  DROP COLUMN failure,
  DROP COLUMN failure_detail,
  DROP COLUMN wire_request_ids,
  DROP COLUMN updated_at,
  ADD CONSTRAINT mcp_intent_required CHECK (
    jsonb_typeof(facts) = 'object' AND
    facts ?& ARRAY['id','identity','requestDigest','scope','connectionId','connectionRevision',
      'runId','callId','attemptId','generation','state','sendAttempts','round','cancelRequested',
      'result','failure','createdAt','updatedAt','wireRequestIds'] AND
    jsonb_typeof(facts->'scope') = 'array' AND jsonb_array_length(facts->'scope') = 4 AND
    jsonb_typeof(facts->'state') = 'string' AND jsonb_typeof(facts->'generation') = 'number' AND
    jsonb_typeof(facts->'sendAttempts') = 'number' AND jsonb_typeof(facts->'round') = 'number' AND
    jsonb_typeof(facts->'cancelRequested') = 'boolean' AND jsonb_typeof(facts->'wireRequestIds') = 'array'
  ),
  ADD CONSTRAINT mcp_intent_state CHECK (facts->>'state' IN ('intended','sent','input-required','succeeded','tool-error','refused','unknown')),
  ADD CONSTRAINT mcp_intent_attempts CHECK ((facts->>'sendAttempts')::integer >= 0 AND (facts->>'round')::integer >= 0 AND (facts->>'generation')::integer >= 1);
