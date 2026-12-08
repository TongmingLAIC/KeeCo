-- Session admission counts, joins and pages on these columns instead of on
-- fields inside the JSON documents they are derived from.
ALTER TABLE session_inputs
  ADD COLUMN quota_owner text GENERATED ALWAYS AS (CASE WHEN actor_type = 'service'
    THEN COALESCE(NULLIF(keeco_session_json_text(authority_ceiling #> '{onBehalfOf,userId}'), ''), tenant_id)
    ELSE actor_id END) STORED,
  ADD COLUMN answer_question_id text GENERATED ALWAYS AS (content ->> 'questionId') STORED,
  ADD COLUMN content_bytes bigint;

ALTER TABLE session_events
  ADD COLUMN delegation_id text GENERATED ALWAYS AS (payload ->> 'delegationId') STORED;

-- Admission writes the byte length of the content it stores; a writer that
-- does not gets the length of the stored document.
CREATE FUNCTION session_input_content_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.content_bytes := COALESCE(NEW.content_bytes, octet_length(NEW.content::text));
  ELSIF NEW.content IS DISTINCT FROM OLD.content
    AND NEW.content_bytes IS NOT DISTINCT FROM OLD.content_bytes THEN
    NEW.content_bytes := octet_length(NEW.content::text);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER session_input_content_bytes BEFORE INSERT OR UPDATE OF content, content_bytes
  ON session_inputs FOR EACH ROW EXECUTE FUNCTION session_input_content_bytes();

UPDATE session_inputs SET content_bytes = octet_length(content::text);
