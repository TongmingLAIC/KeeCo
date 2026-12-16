SET LOCAL statement_timeout = '5min';

ALTER TABLE agent_run_tool_approvals
  ALTER COLUMN arguments_json TYPE jsonb USING arguments_json::jsonb;
