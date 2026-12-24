CREATE TABLE office_word_collaboration_revisions (
  tenant_id text NOT NULL,
  owner_id text NOT NULL,
  document_id text NOT NULL,
  version bigint NOT NULL,
  digest text NOT NULL,
  run_id text NOT NULL,
  author text NOT NULL CHECK (author IN ('agent', 'human')),
  request_key text NOT NULL,
  request_digest text NOT NULL,
  PRIMARY KEY (tenant_id, owner_id, document_id, version)
);
