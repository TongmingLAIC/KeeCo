import type { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import {
  enableMemoryHighlightRetention,
  itemColumnsRetention,
  itemRetentionMigration
} from './sqlite-retention.js';
import { SqlHighlights, humanSourceEventKey } from './store.js';

const facts = (path: string) => `json_extract(facts,'$.${path}')`;
const sourceKind = facts('source.kind');

/**
 * The JSON snapshots become the relational rows the Web host stores, with
 * evidence, curation, preferences and history in their own tables. Triggers
 * that read the snapshots are dropped first; the item trigger is recreated
 * on the columns.
 */
const relationalMigration = [
  ...[
    'highlights_withdraw_item',
    'highlights_withdraw_memory_update',
    'highlights_withdraw_memory_delete',
    'kee_receive_decision',
    'kee_receive_correction',
    'kee_receive_restored_decision',
    'kee_stop_dismissed_attention'
  ].map((name) => ({ sql: `DROP TRIGGER IF EXISTS ${name}` })),
  {
    script: true,
    sql: `
    CREATE TABLE highlights_relational(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,type TEXT NOT NULL,actor_kind TEXT NOT NULL,actor_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',note TEXT,reason TEXT,excerpt TEXT,source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,source_locator TEXT,source_event_key TEXT NOT NULL,system_key TEXT,
      occurrence TEXT NOT NULL DEFAULT '{}',status TEXT NOT NULL DEFAULT 'active',featured_at TEXT,
      featured_by TEXT,revision INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      dismissed_at TEXT,dismissed_by TEXT,source_session_id TEXT,redacted INTEGER NOT NULL DEFAULT 0,
      curated INTEGER NOT NULL DEFAULT 0);
    INSERT INTO highlights_relational(id,tenant_id,scope_kind,scope_id,type,actor_kind,actor_id,title,note,
      reason,excerpt,source_kind,source_id,source_locator,source_event_key,occurrence,status,revision,
      created_at,updated_at,dismissed_at,redacted)
    SELECT id,tenant_id,COALESCE(${facts('scope.kind')},'session'),COALESCE(${facts('scope.id')},''),
      COALESCE(${facts('type')},CASE ${sourceKind} WHEN 'memory_record' THEN 'memory_change'
        WHEN 'artifact_version' THEN 'file' ELSE 'quote' END),
      'human',actor_id,COALESCE(${facts('title')},''),${facts('note')},${facts('reason')},${facts('excerpt')},
      COALESCE(${sourceKind},'session_item'),COALESCE(${facts('source.id')},''),
      CASE WHEN json_type(facts,'$.source.locator')='object' THEN ${facts('source.locator')} END,
      event_key,
      CASE WHEN COALESCE(${facts('redacted')},0) THEN '{}'
        WHEN json_type(facts,'$.occurrence')='object' AND json_array_length(facts,'$.evidence')>0
          AND json_type(facts,'$.occurrence.evidenceItemIds') IS NULL
        THEN json_set(${facts('occurrence')},'$.evidenceItemIds',json((SELECT json_group_array(e.value->>'itemId')
          FROM json_each(facts,'$.evidence') e WHERE e.value->>'itemId' IS NOT NULL)))
        WHEN json_type(facts,'$.occurrence')='object' THEN ${facts('occurrence')}
        WHEN json_array_length(facts,'$.evidence')>0 THEN json_object('evidenceItemIds',json((SELECT
          json_group_array(e.value->>'itemId') FROM json_each(facts,'$.evidence') e WHERE e.value->>'itemId' IS NOT NULL)))
        ELSE '{}' END,
      CASE WHEN ${facts('status')}='dismissed' THEN 'dismissed' ELSE 'active' END,
      max(1,COALESCE(CAST(${facts('revision')} AS INTEGER),1)),
      COALESCE(${facts('createdAt')},'1970-01-01T00:00:00.000Z'),
      COALESCE(${facts('updatedAt')},${facts('createdAt')},'1970-01-01T00:00:00.000Z'),
      CASE WHEN ${facts('status')}='dismissed' THEN ${facts('dismissedAt')} END,
      CASE WHEN COALESCE(${facts('redacted')},0) THEN 1 ELSE 0 END
    FROM highlights;
    CREATE TABLE highlight_evidence_items(highlight_id TEXT NOT NULL REFERENCES highlights(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL,PRIMARY KEY(highlight_id,item_id));
    CREATE INDEX highlight_evidence_items_item ON highlight_evidence_items(item_id);
    INSERT OR IGNORE INTO highlight_evidence_items(highlight_id,item_id)
      SELECT h.id,e.value->>'itemId' FROM highlights h,json_each(h.facts,'$.evidence') e
      WHERE e.value->>'itemId' IS NOT NULL AND NOT COALESCE(json_extract(h.facts,'$.redacted'),0);
    CREATE TABLE highlight_project_features(project_id TEXT NOT NULL,
      highlight_id TEXT NOT NULL REFERENCES highlights(id) ON DELETE CASCADE,created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,PRIMARY KEY(project_id,highlight_id));
    INSERT INTO highlight_project_features(project_id,highlight_id,created_by,created_at)
      SELECT ${facts('featureProjectId')},id,actor_id,COALESCE(${facts('updatedAt')},'1970-01-01T00:00:00.000Z')
      FROM highlights WHERE ${facts('featured')} AND ${facts('featureProjectId')} IS NOT NULL;
    CREATE TABLE highlight_user_state(user_id TEXT NOT NULL,
      highlight_id TEXT NOT NULL REFERENCES highlights(id) ON DELETE CASCADE,hidden INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,pin_updated_at TEXT,PRIMARY KEY(user_id,highlight_id));
    INSERT INTO highlight_user_state(user_id,highlight_id,hidden,pinned)
      SELECT owner_id,highlight_id,hidden<>0,pinned<>0 FROM highlight_preferences;
    CREATE TABLE highlight_ops_relational(id TEXT PRIMARY KEY,highlight_id TEXT NOT NULL,op TEXT NOT NULL,
      actor_kind TEXT NOT NULL,actor_id TEXT NOT NULL,detail TEXT,at TEXT NOT NULL);
    INSERT INTO highlight_ops_relational(id,highlight_id,op,actor_kind,actor_id,detail,at)
      SELECT id,highlight_id,op,'human',actor_id,'{}',strftime('%Y-%m-%dT%H:%M:%fZ',created_at/1000.0,'unixepoch')
      FROM highlight_ops;
    CREATE TABLE highlight_suppressions(tenant_id TEXT NOT NULL,scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,
      type TEXT NOT NULL,source_kind TEXT NOT NULL,source_id TEXT NOT NULL,locator_hash TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,created_at TEXT NOT NULL,
      PRIMARY KEY(scope_kind,scope_id,type,source_kind,source_id,locator_hash));
    DROP TABLE highlight_preferences;
    DROP TABLE highlight_ops;
    DROP TABLE highlights;
    ALTER TABLE highlights_relational RENAME TO highlights;
    ALTER TABLE highlight_ops_relational RENAME TO highlight_ops;
    CREATE UNIQUE INDEX highlights_system_key ON highlights(system_key) WHERE actor_kind='system';
    CREATE INDEX highlights_scope_list ON highlights(scope_kind,scope_id,status,created_at);
    CREATE INDEX highlights_source ON highlights(source_kind,source_id);
    CREATE INDEX highlights_tenant ON highlights(tenant_id,created_at);
    CREATE INDEX highlight_ops_highlight ON highlight_ops(highlight_id,at);
    ${itemColumnsRetention}
  `
  }
];

/** Rekeys the desktop's earlier human source keys to the shared form, so marking again finds the row. */
async function rekeyHumanSources(engine: StorageEngine) {
  await engine.transact(async (tx) => {
    const rows = (
      await tx.query(
        `SELECT id,scope_id,source_locator,source_event_key FROM highlights WHERE actor_kind='human'
         AND scope_kind='session' AND source_locator IS NOT NULL
         AND (source_event_key LIKE 'session_item:%' OR source_event_key LIKE 'artifact_version:%')`
      )
    ).rows;
    for (const row of rows) {
      const locator = JSON.parse(String(row.source_locator)) as Parameters<
        typeof humanSourceEventKey
      >[1];
      if (typeof locator?.itemId !== 'string') continue;
      const decision = String(row.source_event_key).endsWith(':decision') ? ':decision' : '';
      await tx.query('UPDATE highlights SET source_event_key=? WHERE id=?', [
        humanSourceEventKey(String(row.scope_id), locator) + decision,
        row.id ?? null
      ]);
    }
  });
}

/** Local highlights belong to the device's local owner. */
export async function openSqliteHighlights(db: SqliteDatabase): Promise<SqlHighlights> {
  const version = Number(
    (await db.query("SELECT version FROM keeco_schema_versions WHERE domain='highlights'")).rows[0]
      ?.version ?? 0
  );
  if (version <= 1)
    await db.migrate('highlights', 1, [
      {
        script: true,
        sql: `
      CREATE TABLE highlights(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,actor_id TEXT NOT NULL,
        event_key TEXT NOT NULL,facts TEXT NOT NULL,UNIQUE(tenant_id,actor_id,event_key));
      CREATE TABLE highlight_preferences(highlight_id TEXT NOT NULL REFERENCES highlights(id),
        account_id TEXT NOT NULL,hidden INTEGER NOT NULL DEFAULT 0,pinned INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(highlight_id,account_id));
      CREATE TABLE highlight_ops(id TEXT PRIMARY KEY,highlight_id TEXT NOT NULL REFERENCES highlights(id),
        actor_id TEXT NOT NULL,op TEXT NOT NULL,created_at INTEGER NOT NULL);
    `
      }
    ]);
  if (version <= 2)
    await db.migrate('highlights', 2, [
      { sql: 'SELECT * FROM pragma_foreign_key_check', expectRows: 0 },
      { sql: 'SELECT owner_id FROM host_owners WHERE singleton=1', expectRows: 1 },
      {
        sql: `SELECT 1 FROM highlight_preferences p WHERE p.account_id NOT IN
        (SELECT owner_id FROM host_owners UNION SELECT account_id FROM host_owner_legacy_accounts)`,
        expectRows: 0
      },
      {
        sql: `SELECT 1 FROM highlights h WHERE
        (json_extract(facts,'$.scope.kind')='personal' AND json_extract(facts,'$.scope.id') NOT IN
          (SELECT owner_id FROM host_owners UNION SELECT account_id FROM host_owner_legacy_accounts)) OR
        (json_extract(facts,'$.source.memoryScope.kind')='personal' AND json_extract(facts,'$.source.memoryScope.id') NOT IN
          (SELECT owner_id FROM host_owners UNION SELECT account_id FROM host_owner_legacy_accounts))`,
        expectRows: 0
      },
      {
        sql: 'CREATE TABLE host_highlight_preferences_backup AS SELECT * FROM highlight_preferences'
      },
      { sql: 'CREATE TABLE host_highlight_facts_backup AS SELECT id,facts FROM highlights' },
      {
        sql: `UPDATE highlight_preferences SET account_id=COALESCE(
        (SELECT owner_id FROM host_owner_legacy_accounts m WHERE m.account_id=highlight_preferences.account_id),account_id)`
      },
      { sql: 'ALTER TABLE highlight_preferences RENAME COLUMN account_id TO owner_id' },
      {
        sql: `UPDATE highlights SET facts=json_set(facts,'$.scope.id',COALESCE(
        (SELECT owner_id FROM host_owner_legacy_accounts m WHERE m.account_id=json_extract(highlights.facts,'$.scope.id')),
        json_extract(facts,'$.scope.id'))) WHERE json_extract(facts,'$.scope.kind')='personal'`
      },
      {
        sql: `UPDATE highlights SET facts=json_set(facts,'$.source.memoryScope.id',COALESCE(
        (SELECT owner_id FROM host_owner_legacy_accounts m WHERE m.account_id=json_extract(highlights.facts,'$.source.memoryScope.id')),
        json_extract(facts,'$.source.memoryScope.id'))) WHERE json_extract(facts,'$.source.memoryScope.kind')='personal'`
      },
      { sql: 'SELECT * FROM pragma_foreign_key_check', expectRows: 0 }
    ]);
  if (version <= 3) await db.migrate('highlights', 3, itemRetentionMigration);

  await db.migrate('highlights', 4, relationalMigration, { rebuild: true });
  await enableMemoryHighlightRetention(db);
  const engine = sqliteEngine(db);
  await rekeyHumanSources(engine);
  return new SqlHighlights(engine, { owner: 'local-owner' });
}
