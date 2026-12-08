-- Each list moves into the JSON column every host reads: the list column where a writer filled it, the array otherwise.
SET LOCAL statement_timeout = '5min';

DROP TRIGGER session_delegations_lists ON session_delegations;
DROP TRIGGER session_questions_lists ON session_questions;
DROP FUNCTION keeco_session_delegation_lists();
DROP FUNCTION keeco_session_question_lists();
DROP FUNCTION keeco_session_text_list(jsonb);

ALTER TABLE session_delegations
  ALTER COLUMN resource_keys DROP DEFAULT,
  ALTER COLUMN resource_keys TYPE jsonb USING COALESCE(resource_key_list, to_jsonb(resource_keys)),
  ALTER COLUMN resource_keys SET DEFAULT '[]'::jsonb,
  ALTER COLUMN wait_for DROP DEFAULT,
  ALTER COLUMN wait_for TYPE jsonb USING COALESCE(wait_for_list, to_jsonb(wait_for)),
  ALTER COLUMN wait_for SET DEFAULT '[]'::jsonb;
ALTER TABLE session_delegations
  DROP COLUMN resource_key_list,
  DROP COLUMN wait_for_list;

ALTER TABLE session_questions
  ALTER COLUMN waiting_delegation_ids DROP DEFAULT,
  ALTER COLUMN waiting_delegation_ids TYPE jsonb
    USING COALESCE(waiting_delegation_list, to_jsonb(waiting_delegation_ids)),
  ALTER COLUMN waiting_delegation_ids SET DEFAULT '[]'::jsonb;
ALTER TABLE session_questions DROP COLUMN waiting_delegation_list;
