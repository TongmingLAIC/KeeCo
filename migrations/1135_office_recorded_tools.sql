-- An Office call is recorded either as `office.<operation>` or as an `office.use`
-- envelope that names its operation in the arguments. Both are the same receipt.
ALTER TABLE agent_calls
  DROP COLUMN office_document_id,
  DROP COLUMN office_operation,
  ADD COLUMN office_operation text GENERATED ALWAYS AS (CASE
    WHEN capability_id = 'office.use' THEN CASE WHEN jsonb_typeof(input->'operation') = 'string' THEN input->>'operation' END
    WHEN capability_id LIKE 'office.%' THEN substr(capability_id, 8) END) STORED,
  ADD COLUMN office_document_id text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(result) = 'object'
      AND jsonb_typeof(result->'documentId') = 'string' AND result->>'documentId' <> ''
      AND (CASE
        WHEN capability_id = 'office.use' THEN CASE WHEN jsonb_typeof(input->'operation') = 'string' THEN input->>'operation' END
        WHEN capability_id LIKE 'office.%' THEN substr(capability_id, 8) END)
        IN ('create', 'inspect', 'transact', 'compose', 'startgeneration', 'updateoutline', 'generatepage')
      AND (capability_id = 'office.create'
        OR (capability_id = 'office.use' AND input->>'operation' = 'create')
        OR (jsonb_typeof(input#>'{arguments,documentId}') = 'string'
          AND input#>>'{arguments,documentId}' = result->>'documentId'))
      AND NOT result ?| ARRAY['proposalId', 'candidate', 'reviewScopes', 'status']
    THEN result->>'documentId' END) STORED;

ALTER TABLE agent_call_correlations
  DROP COLUMN office_document_id,
  DROP COLUMN office_operation,
  ADD COLUMN office_operation text GENERATED ALWAYS AS (CASE
    WHEN provider_or_tool = 'office.use' THEN CASE WHEN jsonb_typeof(intent#>'{arguments,operation}') = 'string' THEN intent#>>'{arguments,operation}' END
    WHEN provider_or_tool LIKE 'office.%' THEN substr(provider_or_tool, 8) END) STORED,
  ADD COLUMN office_document_id text GENERATED ALWAYS AS (CASE
    WHEN jsonb_typeof(receipt->'outcome') = 'string' AND receipt->>'outcome' = 'succeeded'
      AND COALESCE(receipt#>'{result,isError}', 'null') IN ('null', 'false')
      AND jsonb_typeof(receipt#>'{result,value}') = 'object'
      AND jsonb_typeof(receipt#>'{result,value,documentId}') = 'string'
      AND receipt#>>'{result,value,documentId}' <> ''
      AND (CASE
        WHEN provider_or_tool = 'office.use' THEN CASE WHEN jsonb_typeof(intent#>'{arguments,operation}') = 'string' THEN intent#>>'{arguments,operation}' END
        WHEN provider_or_tool LIKE 'office.%' THEN substr(provider_or_tool, 8) END)
        IN ('create', 'inspect', 'transact', 'compose', 'startgeneration', 'updateoutline', 'generatepage')
      AND (provider_or_tool = 'office.create'
        OR (provider_or_tool = 'office.use' AND intent#>>'{arguments,operation}' = 'create')
        OR (jsonb_typeof(intent#>'{arguments,arguments,documentId}') = 'string'
          AND intent#>>'{arguments,arguments,documentId}' = receipt#>>'{result,value,documentId}'))
      AND NOT (receipt#>'{result,value}') ?| ARRAY['proposalId', 'candidate', 'reviewScopes', 'status']
    THEN receipt#>>'{result,value,documentId}' END) STORED;
