-- The Office working context ranks receipts on these columns instead of fields
-- inside the call documents. office_document_id is set only on a receipt of a
-- committed revision the context may cite. Generated in place: a backfill
-- UPDATE would fire the Session handoff fence on every row.
ALTER TABLE agent_calls
  ADD COLUMN office_operation text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(input->'operation') = 'string' THEN input->>'operation' END) STORED,
  ADD COLUMN office_document_id text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(result) = 'object'
      AND jsonb_typeof(result->'documentId') = 'string' AND result->>'documentId' <> ''
      AND jsonb_typeof(input->'operation') = 'string'
      AND input->>'operation' IN ('create', 'inspect', 'transact', 'compose')
      AND (input->>'operation' = 'create'
        OR (jsonb_typeof(input#>'{arguments,documentId}') = 'string'
          AND input#>>'{arguments,documentId}' = result->>'documentId'))
      AND NOT result ?| ARRAY['proposalId', 'candidate', 'reviewScopes', 'status']
    THEN result->>'documentId' END) STORED,
  ADD COLUMN office_version bigint GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(result->'version') = 'number' THEN CASE
      WHEN (result->>'version')::numeric BETWEEN 1 AND 9007199254740991
        AND (result->>'version')::numeric = trunc((result->>'version')::numeric)
      THEN (result->>'version')::numeric::bigint END END) STORED,
  ADD COLUMN office_digest text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(result->'digest') = 'string' AND result->>'digest' ~ '^[a-fA-F0-9]{64}$'
    THEN result->>'digest' END) STORED;

ALTER TABLE agent_call_correlations
  ADD COLUMN office_operation text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(intent#>'{arguments,operation}') = 'string'
    THEN intent#>>'{arguments,operation}' END) STORED,
  ADD COLUMN office_document_id text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(receipt->'outcome') = 'string' AND receipt->>'outcome' = 'succeeded'
      AND COALESCE(receipt#>'{result,isError}', 'null') IN ('null', 'false')
      AND jsonb_typeof(receipt#>'{result,value}') = 'object'
      AND jsonb_typeof(receipt#>'{result,value,documentId}') = 'string'
      AND receipt#>>'{result,value,documentId}' <> ''
      AND jsonb_typeof(intent#>'{arguments,operation}') = 'string'
      AND intent#>>'{arguments,operation}' IN ('create', 'inspect', 'transact', 'compose')
      AND (intent#>>'{arguments,operation}' = 'create'
        OR (jsonb_typeof(intent#>'{arguments,arguments,documentId}') = 'string'
          AND intent#>>'{arguments,arguments,documentId}' = receipt#>>'{result,value,documentId}'))
      AND NOT (receipt#>'{result,value}') ?| ARRAY['proposalId', 'candidate', 'reviewScopes', 'status']
    THEN receipt#>>'{result,value,documentId}' END) STORED,
  ADD COLUMN office_version bigint GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(receipt#>'{result,value,version}') = 'number' THEN CASE
      WHEN (receipt#>>'{result,value,version}')::numeric BETWEEN 1 AND 9007199254740991
        AND (receipt#>>'{result,value,version}')::numeric
          = trunc((receipt#>>'{result,value,version}')::numeric)
      THEN (receipt#>>'{result,value,version}')::numeric::bigint END END) STORED,
  ADD COLUMN office_digest text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(receipt#>'{result,value,digest}') = 'string'
      AND receipt#>>'{result,value,digest}' ~ '^[a-fA-F0-9]{64}$'
    THEN receipt#>>'{result,value,digest}' END) STORED;
