import { applyDomainMigrations, type DomainMigrationDatabase } from '@keeco/storage/driver';

/** Exact migration bytes; shared by Node and trusted portable hosts. */
export const RUNTIME_SESSION_SCHEMA =
  'CREATE TABLE runtime_sessions (\n  id TEXT PRIMARY KEY, header TEXT NOT NULL, inherited INTEGER NOT NULL CHECK(inherited>=0),\n  event_count INTEGER NOT NULL DEFAULT 0 CHECK(event_count>=0),\n  materialized INTEGER NOT NULL DEFAULT 0, writer TEXT,\n  checkpoint_seq INTEGER, checkpoint_data BLOB, checkpoint_digest TEXT\n);\nCREATE TABLE runtime_session_events (\n  session_id TEXT NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,\n  seq INTEGER NOT NULL CHECK(seq>=0), event TEXT NOT NULL,\n  PRIMARY KEY(session_id,seq)\n);\n';

/**
 * The Web host's table names and columns, with every stored session and event
 * kept. A log has no run, tenant or publication lineage here, so those are
 * empty as on a standalone Web log.
 */
export const SESSION_LOG_SCHEMA = `CREATE TABLE agent_session_logs (
  runtime_session_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT '',
  run_id TEXT NOT NULL DEFAULT '',
  publication_id TEXT NOT NULL DEFAULT '',
  writer_fence TEXT,
  header TEXT NOT NULL,
  inherited_event_count INTEGER NOT NULL DEFAULT 0 CHECK(inherited_event_count>=0),
  event_count INTEGER NOT NULL DEFAULT 0 CHECK(event_count>=0),
  revision INTEGER NOT NULL DEFAULT 0,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  checkpoint_seq INTEGER,
  checkpoint_data BLOB,
  checkpoint_digest TEXT,
  materialized INTEGER NOT NULL DEFAULT 0
);
INSERT INTO agent_session_logs (runtime_session_id, writer_fence, header, inherited_event_count,
  event_count, checkpoint_seq, checkpoint_data, checkpoint_digest, materialized)
SELECT id, writer, header, inherited, event_count, checkpoint_seq, checkpoint_data,
  checkpoint_digest, materialized FROM runtime_sessions;
CREATE TABLE agent_session_events (
  runtime_session_id TEXT NOT NULL REFERENCES agent_session_logs(runtime_session_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK(seq>=0),
  event TEXT NOT NULL,
  PRIMARY KEY(runtime_session_id, seq)
);
INSERT INTO agent_session_events (runtime_session_id, seq, event)
SELECT session_id, seq, event FROM runtime_session_events;
DROP TABLE runtime_session_events;
DROP TABLE runtime_sessions;
`;

/** The `runtime-sessions` domain, which the desktop and mobile file owners share. */
export function migrateSessionLogs(database: DomainMigrationDatabase): Promise<void> {
  return applyDomainMigrations(database, 'runtime-sessions', [
    { version: 1, statements: [{ sql: RUNTIME_SESSION_SCHEMA, script: true }] },
    { version: 2, statements: [{ sql: SESSION_LOG_SCHEMA, script: true }], rebuild: true }
  ]);
}
