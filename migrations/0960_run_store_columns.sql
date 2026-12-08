-- The run store filters, joins and fences on these columns instead of fields
-- inside the JSON documents they are derived from. Generated in place: a
-- backfill UPDATE would fire the Session handoff fence on every Run row.
ALTER TABLE agent_runs
  ADD COLUMN closure_digest text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(binding->'closureDigest') = 'string' THEN binding->>'closureDigest' END) STORED,
  ADD COLUMN barrier_active boolean GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(barrier->'active') = 'boolean' THEN (barrier->>'active')::boolean END) STORED,
  ADD COLUMN dispatch_actor text GENERATED ALWAYS AS (COALESCE(
    binding #>> '{principal,subject,id}', input #>> '{principal,subject,id}', tenant_id)) STORED;

ALTER TABLE agent_calls
  ADD COLUMN input_round text GENERATED ALWAYS AS (input->>'round') STORED,
  ADD COLUMN tool_call_id text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(input->'toolCallId') = 'string' THEN input->>'toolCallId' END) STORED;
