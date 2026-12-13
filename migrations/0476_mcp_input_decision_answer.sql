ALTER TABLE mcp_input_decisions ADD COLUMN answer jsonb;
UPDATE mcp_input_decisions
   SET answer = facts->'answer', facts = jsonb_set(facts, '{answer}', 'null'::jsonb)
 WHERE jsonb_typeof(facts->'answer') = 'object';
