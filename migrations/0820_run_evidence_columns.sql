-- Session message and office evidence filter and page on these columns
-- instead of fields inside the JSON documents they are derived from.
CREATE FUNCTION keeco_json_safe_integer(value jsonb) RETURNS bigint
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'number' THEN
    CASE WHEN value::text ~ '^-?[0-9]{1,16}$' THEN
      CASE WHEN value::text::numeric BETWEEN -9007199254740991 AND 9007199254740991
        THEN value::text::bigint END
    END
  END
$$;

CREATE FUNCTION keeco_correlation_reply_visible(kind text, intent jsonb, receipt jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(
    (kind = 'model' AND (COALESCE(receipt->'result'->>'text', '') <> '' OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(receipt->'blocks') = 'array'
        THEN receipt->'blocks' ELSE '[]'::jsonb END) b
      WHERE (b->>'type' = 'text' OR (b->>'type' = 'reasoning' AND b->'publicSummary' = 'true'::jsonb))
        AND COALESCE(b->>'text', '') <> '')))
    OR (kind = 'tool' AND intent->'executionPin'->>'capability' = 'agent.finish'
      AND receipt->>'outcome' = 'succeeded'
      AND receipt->'result'->'isError' = 'false'::jsonb
      AND receipt->'result'->'concludesTurn' = 'true'::jsonb
      AND receipt->'result'->'value'->>'status' IN ('completed', 'blocked')
      AND COALESCE(receipt->'result'->'value'->>'summary', '') <> ''),
    false)
$$;

ALTER TABLE agent_runs
  ADD COLUMN source_input_seq bigint GENERATED ALWAYS AS
    (keeco_json_safe_integer(input #> '{sessionContext,sourceInputSeq}')) STORED,
  ADD COLUMN answering_input_seq bigint GENERATED ALWAYS AS
    (keeco_json_safe_integer(input #> '{sessionContext,answeringInputSeq}')) STORED;

ALTER TABLE agent_calls
  ADD COLUMN operation text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(input->'operation') = 'string' THEN input->>'operation' END) STORED,
  ADD COLUMN reply_visible boolean GENERATED ALWAYS AS (COALESCE(kind = 'model' AND (
    COALESCE(result->>'content', '') <> ''
    OR (jsonb_typeof(result->'reasoningSummary') = 'string' AND result->>'reasoningSummary' <> '')
  ), false)) STORED;

ALTER TABLE agent_call_correlations
  ADD COLUMN pin_capability text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(intent #> '{executionPin,capability}') = 'string'
    THEN intent #>> '{executionPin,capability}' END) STORED,
  ADD COLUMN receipt_outcome text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(receipt->'outcome') = 'string' THEN receipt->>'outcome' END) STORED,
  ADD COLUMN reply_visible boolean GENERATED ALWAYS AS
    (keeco_correlation_reply_visible(kind, intent, receipt)) STORED;
