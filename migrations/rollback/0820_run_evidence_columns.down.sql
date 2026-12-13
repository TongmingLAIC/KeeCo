ALTER TABLE agent_call_correlations
  DROP COLUMN reply_visible,
  DROP COLUMN receipt_outcome,
  DROP COLUMN pin_capability;
ALTER TABLE agent_calls
  DROP COLUMN reply_visible,
  DROP COLUMN operation;
ALTER TABLE agent_runs
  DROP COLUMN answering_input_seq,
  DROP COLUMN source_input_seq;
DROP FUNCTION keeco_correlation_reply_visible(text, jsonb, jsonb);
DROP FUNCTION keeco_json_safe_integer(jsonb);
