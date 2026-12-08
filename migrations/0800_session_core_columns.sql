-- The session store filters, joins and pages on these columns instead of on
-- fields inside the JSON documents they are derived from. Generated columns
-- stay in step with every writer, those of the previous release included.
CREATE FUNCTION keeco_session_json_integer(value jsonb) RETURNS bigint
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN
    CASE WHEN value::text ~ '^-?[0-9]{1,16}$' THEN
      CASE WHEN value::text::numeric BETWEEN -9007199254740991 AND 9007199254740991
        THEN value::text::bigint END
    END
  END
$$;

CREATE FUNCTION keeco_session_json_text(value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'string' THEN value #>> '{}' END
$$;

ALTER TABLE sessions
  ADD COLUMN external_history boolean NOT NULL DEFAULT false,
  ADD COLUMN fork_source_session_id text GENERATED ALWAYS AS
    (keeco_session_json_text(fork_origin -> 'sourceSessionId')) STORED;
CREATE INDEX sessions_fork_source_idx ON sessions (tenant_id, fork_source_session_id);

ALTER TABLE session_inputs
  ADD COLUMN debug_agent_id text GENERATED ALWAYS AS
    (authority_ceiling #>> '{executionBinding,agentDebug,agentId}') STORED,
  ADD COLUMN debug_user_id text GENERATED ALWAYS AS (CASE
    WHEN authority_ceiling #>> '{executionBinding,principal,subject,kind}' = 'user'
    THEN authority_ceiling #>> '{executionBinding,principal,subject,id}' END) STORED,
  ADD COLUMN claimed_by_run text GENERATED ALWAYS AS (claim ->> 'claimedByRun') STORED,
  ADD COLUMN adopted_by_run text GENERATED ALWAYS AS (claim ->> 'adoptedByRun') STORED,
  ADD COLUMN continuation_run_id text GENERATED ALWAYS AS
    (authority_ceiling ->> 'continuationRunId') STORED,
  ADD COLUMN discussion_review_input_id text GENERATED ALWAYS AS
    (authority_ceiling #>> '{discussionReview,inputId}') STORED;

ALTER TABLE session_events
  ADD COLUMN process_sourced boolean GENERATED ALWAYS AS
    (COALESCE(jsonb_typeof(payload -> 'processSource') = 'object', false)) STORED,
  ADD COLUMN process_generation bigint GENERATED ALWAYS AS
    (keeco_session_json_integer(payload #> '{processSource,generation}')) STORED,
  ADD COLUMN process_revision bigint GENERATED ALWAYS AS
    (keeco_session_json_integer(payload #> '{processSource,revision}')) STORED,
  ADD COLUMN has_decision boolean GENERATED ALWAYS AS
    (COALESCE(jsonb_typeof(payload -> 'decision') <> 'null', false)) STORED;

ALTER TABLE session_items
  ADD COLUMN first_seq bigint GENERATED ALWAYS AS
    (keeco_session_json_integer(payload -> 'firstSeq')) STORED,
  ADD COLUMN input_seq bigint GENERATED ALWAYS AS
    (keeco_session_json_integer(payload -> 'inputSeq')) STORED,
  ADD COLUMN answering_input_seq bigint GENERATED ALWAYS AS
    (keeco_session_json_integer(payload -> 'answeringInputSeq')) STORED,
  ADD COLUMN source_input_seq bigint GENERATED ALWAYS AS
    (keeco_session_json_integer(payload -> 'sourceInputSeq')) STORED,
  ADD COLUMN compacted boolean GENERATED ALWAYS AS
    (COALESCE(payload ->> 'compacted' = 'true', false)) STORED,
  ADD COLUMN item_status text GENERATED ALWAYS AS
    (keeco_session_json_text(payload -> 'status')) STORED,
  ADD COLUMN approval_status text GENERATED ALWAYS AS
    (keeco_session_json_text(payload #> '{approval,status}')) STORED,
  ADD COLUMN plugin_state text GENERATED ALWAYS AS
    (keeco_session_json_text(payload #> '{pluginLifecycle,state}')) STORED,
  ADD COLUMN needs_attention boolean GENERATED ALWAYS AS (COALESCE(
    (kind = 'question' AND COALESCE(payload #>> '{answered}', '') NOT IN ('true', '1')
      AND COALESCE(payload #>> '{status}', '') NOT IN ('answered', 'resolved', 'cancelled', 'canceled', 'expired'))
    OR (kind = 'call' AND payload #>> '{approval,status}' = 'pending')
    OR (payload #>> '{decision,providerKind}' = 'human'
      AND payload #>> '{decision,point}' = 'agent.failure.recover'
      AND payload #>> '{decision,status}' IN ('pending', 'answered')),
    false)) STORED;
