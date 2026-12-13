-- Delegation and question lists as JSON, which every engine reads and writes.
-- The array columns stay for processes of the previous release: a write fills
-- whichever of a pair its writer left unchanged until the arrays are dropped.
-- Rows written before this migration keep their lists in the arrays alone, so
-- no backfill rewrites, and fences, every Session row.
ALTER TABLE session_delegations
  ADD COLUMN resource_key_list jsonb,
  ADD COLUMN wait_for_list jsonb;
ALTER TABLE session_questions ADD COLUMN waiting_delegation_list jsonb;

CREATE FUNCTION keeco_session_text_list(list jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(array_agg(value ORDER BY position), '{}')
  FROM jsonb_array_elements_text(list) WITH ORDINALITY AS item(value, position)
$$;

CREATE FUNCTION keeco_session_delegation_lists() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.resource_key_list IS NULL THEN
      NEW.resource_key_list := to_jsonb(NEW.resource_keys);
    ELSE
      NEW.resource_keys := keeco_session_text_list(NEW.resource_key_list);
    END IF;
    IF NEW.wait_for_list IS NULL THEN
      NEW.wait_for_list := to_jsonb(NEW.wait_for);
    ELSE
      NEW.wait_for := keeco_session_text_list(NEW.wait_for_list);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.resource_key_list IS DISTINCT FROM OLD.resource_key_list THEN
    IF NEW.resource_key_list IS NOT NULL THEN
      NEW.resource_keys := keeco_session_text_list(NEW.resource_key_list);
    END IF;
  ELSIF NEW.resource_keys IS DISTINCT FROM OLD.resource_keys THEN
    NEW.resource_key_list := to_jsonb(NEW.resource_keys);
  END IF;
  IF NEW.wait_for_list IS DISTINCT FROM OLD.wait_for_list THEN
    IF NEW.wait_for_list IS NOT NULL THEN
      NEW.wait_for := keeco_session_text_list(NEW.wait_for_list);
    END IF;
  ELSIF NEW.wait_for IS DISTINCT FROM OLD.wait_for THEN
    NEW.wait_for_list := to_jsonb(NEW.wait_for);
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION keeco_session_question_lists() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.waiting_delegation_list IS NULL THEN
      NEW.waiting_delegation_list := to_jsonb(NEW.waiting_delegation_ids);
    ELSE
      NEW.waiting_delegation_ids := keeco_session_text_list(NEW.waiting_delegation_list);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.waiting_delegation_list IS DISTINCT FROM OLD.waiting_delegation_list THEN
    IF NEW.waiting_delegation_list IS NOT NULL THEN
      NEW.waiting_delegation_ids := keeco_session_text_list(NEW.waiting_delegation_list);
    END IF;
  ELSIF NEW.waiting_delegation_ids IS DISTINCT FROM OLD.waiting_delegation_ids THEN
    NEW.waiting_delegation_list := to_jsonb(NEW.waiting_delegation_ids);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER session_delegations_lists
  BEFORE INSERT OR UPDATE OF resource_keys, resource_key_list, wait_for, wait_for_list
  ON session_delegations FOR EACH ROW EXECUTE FUNCTION keeco_session_delegation_lists();
CREATE TRIGGER session_questions_lists
  BEFORE INSERT OR UPDATE OF waiting_delegation_ids, waiting_delegation_list
  ON session_questions FOR EACH ROW EXECUTE FUNCTION keeco_session_question_lists();
