import type { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations, sqliteEngine } from '@keeco/storage/driver';
import { SqlGenuiStore } from './sql-store.js';

/** A SQLite host creates the GenUI schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteGenuiStore(db: SqliteDatabase): Promise<SqlGenuiStore> {
  await db.coordinate('genui:initialize', async () => {
    await applyDomainMigrations(db, 'genui', [
      {
        version: 1,
        statements: [
          {
            sql: 'CREATE TABLE session_surfaces(surface_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,data_revision INTEGER NOT NULL,facts TEXT NOT NULL)'
          },
          {
            sql: 'CREATE TABLE surface_action_executions(action_token TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,surface_id TEXT NOT NULL,fingerprint TEXT,intent TEXT,outcome TEXT NOT NULL,input_ref TEXT,executed_at INTEGER NOT NULL,projected_at INTEGER)'
          },
          { sql: 'CREATE INDEX genui_pending_actions ON surface_action_executions(executed_at)' }
        ]
      },
      {
        version: 2,
        statements: [
          {
            sql: "CREATE INDEX IF NOT EXISTS genui_pending_unprojected_actions_idx ON surface_action_executions(executed_at, action_token) WHERE (outcome='pending' OR projected_at IS NULL) AND intent IS NOT NULL"
          }
        ]
      },
      {
        version: 3,
        statements: [
          {
            // Facts kept in JSON become the columns the store filters, orders and compares on.
            // An execution recorded without a claim kept no action key or base revision; its
            // placeholders are never read, because only a row with draft params is an intent.
            script: true,
            sql: `CREATE TABLE genui_surfaces_columns(surface_id TEXT PRIMARY KEY,session_id TEXT NOT NULL,tenant_id TEXT NOT NULL,schema_version INTEGER NOT NULL,renderer_key TEXT NOT NULL,data_revision INTEGER NOT NULL,components TEXT NOT NULL,source_call_id TEXT,actions TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,source_input_seq INTEGER,audience TEXT NOT NULL,answering_input_seq INTEGER);
INSERT INTO genui_surfaces_columns SELECT surface_id,session_id,tenant_id,COALESCE(json_extract(facts,'$.schemaVersion'),1),json_extract(facts,'$.rendererKey'),data_revision,json_extract(facts,'$.components'),json_extract(facts,'$.sourceCallId'),COALESCE(json_extract(facts,'$.actions'),'[]'),strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'),json_extract(facts,'$.sourceInputSeq'),COALESCE(json_extract(facts,'$.audience'),'members'),json_extract(facts,'$.answeringInputSeq') FROM session_surfaces;
DROP TABLE session_surfaces;
ALTER TABLE genui_surfaces_columns RENAME TO session_surfaces;
CREATE INDEX session_surfaces_source_call ON session_surfaces(tenant_id,session_id,source_call_id);
CREATE TABLE genui_actions_columns(action_token TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,surface_id TEXT NOT NULL,action_key TEXT NOT NULL,draft_params TEXT,base_data_revision INTEGER NOT NULL,outcome TEXT NOT NULL,input_ref TEXT,executed_at TEXT NOT NULL,projected_at TEXT,execution_scope TEXT);
INSERT INTO genui_actions_columns SELECT action_token,tenant_id,session_id,surface_id,COALESCE(json_extract(intent,'$.actionKey'),''),json_extract(intent,'$.draftParams'),COALESCE(json_extract(intent,'$.baseDataRevision'),0),outcome,input_ref,strftime('%Y-%m-%dT%H:%M:%fZ',executed_at/1000.0,'unixepoch'),CASE WHEN projected_at IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ',projected_at/1000.0,'unixepoch') END,NULL FROM surface_action_executions;
DROP TABLE surface_action_executions;
ALTER TABLE genui_actions_columns RENAME TO surface_action_executions;
CREATE INDEX genui_pending_unprojected_actions_idx ON surface_action_executions(executed_at,action_token) WHERE (outcome='pending' OR projected_at IS NULL) AND draft_params IS NOT NULL;`
          }
        ],
        rebuild: true
      }
    ]);
  });
  await db.migrate('genui-identities', 1, [
    {
      sql: 'CREATE TABLE genui_surface_identities(tenant_id TEXT NOT NULL,session_id TEXT NOT NULL,source_call_id TEXT NOT NULL,surface_id TEXT NOT NULL UNIQUE,PRIMARY KEY(tenant_id,session_id,source_call_id))'
    }
  ]);
  return new SqlGenuiStore(sqliteEngine(db));
}
