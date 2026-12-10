ALTER TABLE agent_calls
  DROP COLUMN tool_call_id,
  DROP COLUMN input_round;
ALTER TABLE agent_runs
  DROP COLUMN dispatch_actor,
  DROP COLUMN barrier_active,
  DROP COLUMN closure_digest;
