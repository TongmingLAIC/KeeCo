-- Office Use records which agent run writes each document, on the Web host as on the desktop.
CREATE TABLE office_use_writes (
  tenant_id text NOT NULL,
  owner_id text NOT NULL,
  document_id text NOT NULL,
  session_id text NOT NULL,
  run_id text NOT NULL,
  started_at bigint NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  digest text NOT NULL DEFAULT '',
  name text NOT NULL DEFAULT '',
  previous_version bigint NOT NULL DEFAULT 0,
  previous_digest text NOT NULL DEFAULT '',
  previous_name text NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, owner_id, document_id, run_id)
);
CREATE INDEX office_use_writes_session
  ON office_use_writes (tenant_id, owner_id, session_id, started_at DESC);
