import { applyDomainMigrations, sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import { SqlSkillHubStore } from './hub-store-sql.js';

const acquisition = (field: string) => `json_extract(a.value,'$.${field}')`;
const useFact = (field: string) => `json_extract(f.value,'$.${field}')`;

/** A SQLite host creates its hub schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteSkillHubStore(
  db: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'>
): Promise<SqlSkillHubStore> {
  await applyDomainMigrations(db, 'skill-hub', [
    {
      version: 1,
      statements: [
        {
          sql: 'CREATE TABLE skill_hub_state(tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)'
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          sql: `CREATE TABLE skill_hub_acquisitions(
          id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, token TEXT NOT NULL, actor_user_id TEXT NOT NULL,
          source_key TEXT NOT NULL, remote_asset_id TEXT NOT NULL, publish_source TEXT,
          requested_version TEXT, actual_version TEXT, archive_digest TEXT, manifest_digest TEXT,
          entry_content_digest TEXT, source_kind TEXT, source_url TEXT, final_url TEXT, fetched_at TEXT,
          inspection_version INTEGER NOT NULL, findings TEXT NOT NULL, status TEXT NOT NULL, failure TEXT,
          installable INTEGER NOT NULL, local_skill_id TEXT, local_revision_id TEXT,
          publication_digest TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          declared_digest TEXT, preview_manifest_digest TEXT, UNIQUE(tenant_id, token))`
        },
        {
          sql: 'CREATE INDEX skill_hub_acquisitions_tenant_status ON skill_hub_acquisitions(tenant_id, status)'
        },
        {
          sql: 'CREATE INDEX skill_hub_acquisitions_tenant_asset ON skill_hub_acquisitions(tenant_id, remote_asset_id)'
        },
        {
          sql: `CREATE TABLE skill_use_facts(
          id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, principal_user_id TEXT NOT NULL, session_id TEXT,
          input_id TEXT, run_id TEXT, call_id TEXT, skill_id TEXT NOT NULL, revision_id TEXT,
          publication_digest TEXT, entry_content_digest TEXT, reference_digests TEXT NOT NULL,
          use_kind TEXT NOT NULL, dedupe_key TEXT NOT NULL, created_at TEXT NOT NULL,
          UNIQUE(tenant_id, dedupe_key))`
        },
        {
          sql: 'CREATE INDEX skill_use_facts_tenant_skill_kind ON skill_use_facts(tenant_id, skill_id, use_kind)'
        },
        {
          sql: 'CREATE INDEX skill_use_facts_tenant_session ON skill_use_facts(tenant_id, session_id)'
        },
        { sql: 'CREATE INDEX skill_use_facts_tenant_run ON skill_use_facts(tenant_id, run_id)' },
        {
          sql: `INSERT INTO skill_hub_acquisitions SELECT
          ${acquisition('id')}, s.tenant_id, ${acquisition('token')}, ${acquisition('actorUserId')},
          ${acquisition('sourceKey')}, ${acquisition('remoteAssetId')}, ${acquisition('publishSource')},
          ${acquisition('requestedVersion')}, ${acquisition('actualVersion')}, ${acquisition('archiveDigest')},
          ${acquisition('manifestDigest')}, ${acquisition('entryContentDigest')}, ${acquisition('sourceKind')},
          ${acquisition('sourceUrl')}, ${acquisition('finalUrl')}, ${acquisition('fetchedAt')},
          COALESCE(${acquisition('inspectionVersion')}, 1), COALESCE(${acquisition('findings')}, '[]'),
          ${acquisition('status')}, ${acquisition('failure')}, COALESCE(${acquisition('installable')}, 0),
          ${acquisition('localSkillId')}, ${acquisition('localRevisionId')}, ${acquisition('publicationDigest')},
          ${acquisition('createdAt')}, ${acquisition('updatedAt')}, ${acquisition('declaredDigest')},
          ${acquisition('previewManifestDigest')}
          FROM skill_hub_state s, json_each(s.state, '$.acquisitions') a`
        },
        {
          sql: `INSERT INTO skill_use_facts SELECT
          ${useFact('id')}, s.tenant_id, ${useFact('principalUserId')}, ${useFact('sessionId')},
          ${useFact('inputId')}, ${useFact('runId')}, ${useFact('callId')}, ${useFact('skillId')},
          ${useFact('revisionId')}, ${useFact('publicationDigest')}, ${useFact('entryContentDigest')},
          COALESCE(${useFact('referenceDigests')}, '[]'), ${useFact('useKind')}, ${useFact('dedupeKey')},
          ${useFact('createdAt')}
          FROM skill_hub_state s, json_each(s.state, '$.useFacts') f`
        },
        { sql: 'DROP TABLE skill_hub_state' }
      ]
    }
  ]);
  return new SqlSkillHubStore(sqliteEngine(db));
}
