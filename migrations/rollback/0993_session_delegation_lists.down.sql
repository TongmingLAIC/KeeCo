DROP TRIGGER session_questions_lists ON session_questions;
DROP TRIGGER session_delegations_lists ON session_delegations;
DROP FUNCTION keeco_session_question_lists();
DROP FUNCTION keeco_session_delegation_lists();
DROP FUNCTION keeco_session_text_list(jsonb);
ALTER TABLE session_questions DROP COLUMN waiting_delegation_list;
ALTER TABLE session_delegations
  DROP COLUMN wait_for_list,
  DROP COLUMN resource_key_list;
