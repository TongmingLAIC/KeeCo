CREATE TABLE agent_model_input_parts (
  run_id text NOT NULL,
  digest text NOT NULL,
  content text NOT NULL
);
CREATE UNIQUE INDEX agent_model_input_parts_content
  ON agent_model_input_parts (run_id, digest);
