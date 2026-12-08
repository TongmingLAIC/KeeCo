UPDATE mcp_input_decisions SET facts = jsonb_set(facts, '{answer}', answer) WHERE answer IS NOT NULL;
ALTER TABLE mcp_input_decisions DROP COLUMN answer;
