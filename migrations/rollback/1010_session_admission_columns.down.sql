DROP TRIGGER session_input_content_bytes ON session_inputs;
DROP FUNCTION session_input_content_bytes();
ALTER TABLE session_events DROP COLUMN delegation_id;
ALTER TABLE session_inputs
  DROP COLUMN content_bytes,
  DROP COLUMN answer_question_id,
  DROP COLUMN quota_owner;
