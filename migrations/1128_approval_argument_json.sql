SET LOCAL statement_timeout = '5min';

-- Keep new approval arguments byte-for-byte aligned with their digest, including key order.
ALTER TABLE agent_run_tool_approvals
  ALTER COLUMN arguments_json TYPE json USING arguments_json::json;
