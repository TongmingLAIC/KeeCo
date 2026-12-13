ALTER TABLE agent_call_correlations
  DROP COLUMN office_digest,
  DROP COLUMN office_version,
  DROP COLUMN office_document_id,
  DROP COLUMN office_operation;

ALTER TABLE agent_calls
  DROP COLUMN office_digest,
  DROP COLUMN office_version,
  DROP COLUMN office_document_id,
  DROP COLUMN office_operation;
