import { defineTable, sqliteEngine, type EngineValue, type StorageEngine } from '@keeco/storage';
import { applyDomainMigrations, type SqliteDriverPort } from '@keeco/storage/driver';
import type { StandardResourceContext } from '@keeco/plugin-platform';

type State = 'preparing' | 'active' | 'releasing' | 'released';
interface OwnerRow {
  fingerprint: string;
  skill_key: string;
  skill_id: string | null;
  revision_id: string | null;
  manifest_digest: string | null;
  publication_digest: string | null;
  state: State;
}
type Patch = Partial<
  Pick<OwnerRow, 'state' | 'skill_id' | 'revision_id' | 'manifest_digest' | 'publication_digest'>
>;
interface OwnerOperations {
  ensure(
    context: StandardResourceContext,
    fingerprint: string,
    key: string,
    initial: 'preparing' | 'released'
  ): Promise<OwnerRow>;
  update(context: StandardResourceContext, expected: State, patch: Patch): Promise<void>;
  activeRun(tenantId: string, revisionId: string): Promise<{ id: string } | null>;
}
export interface StandardSkillOwnerStore {
  withKey<T>(
    context: StandardResourceContext,
    operation: (store: OwnerOperations) => Promise<T>
  ): Promise<T>;
  publicationOf(tenantId: string, key: string): Promise<string | null>;
}
function check(row: OwnerRow | undefined, fingerprint: string, key: string): OwnerRow {
  if (!row || row.fingerprint !== fingerprint || row.skill_key !== key)
    throw new Error('Standard skill acquisition identity changed');
  return row;
}
const columns = ['state', 'skill_id', 'revision_id', 'manifest_digest', 'publication_digest'];
function entries(patch: Patch) {
  return Object.entries(patch).map(([key, value]) => {
    if (!columns.includes(key)) throw new Error('Invalid skill owner update');
    return [key, value] as const;
  });
}
export const standardSkillOwnersTable = defineTable({
  name: 'standard_skill_owners',
  columns: {
    tenant_id: { type: 'text' },
    acquisition_key: { type: 'text' },
    installation_id: { type: 'text' },
    fingerprint: { type: 'text' },
    skill_key: { type: 'text' },
    skill_id: { type: 'text', nullable: true },
    revision_id: { type: 'text', nullable: true },
    manifest_digest: { type: 'text', nullable: true },
    publication_digest: { type: 'text', nullable: true },
    state: { type: 'text' },
    acquired_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
    released_at: { type: 'timestamp', nullable: true }
  },
  unique: [
    ['tenant_id', 'acquisition_key'],
    ['tenant_id', 'skill_key']
  ]
});

const ACTIVE_RUN = ['pending', 'running', 'canceling'];

function pinsRevision(binding: EngineValue, revisionId: string): boolean {
  if (typeof binding !== 'string') return false;
  const skills = (JSON.parse(binding) as { skills?: unknown } | null)?.skills;
  return (
    Array.isArray(skills) &&
    skills.some(
      (skill) =>
        typeof skill === 'object' &&
        skill !== null &&
        (skill as { revisionId?: unknown }).revisionId === revisionId
    )
  );
}

/**
 * Standard skill ownership of every host. One acquisition key is held across
 * artifact IO and publication, so the engine's `coordinate` must not be a
 * transaction: the Web host supplies `postgresIsolatedEngine`.
 */
export class SqlStandardSkillOwnerStore implements StandardSkillOwnerStore {
  constructor(private readonly engine: StorageEngine) {}
  async publicationOf(tenantId: string, key: string) {
    const row = (
      await this.engine.query(
        "SELECT publication_digest FROM standard_skill_owners WHERE tenant_id=? AND acquisition_key=? AND state='active'",
        [tenantId, key]
      )
    ).rows[0];
    return row?.['publication_digest'] ? String(row['publication_digest']) : null;
  }
  withKey<T>(context: StandardResourceContext, operation: (store: OwnerOperations) => Promise<T>) {
    // The key is the one earlier Web processes took as a session advisory lock.
    return this.engine.coordinate(
      `standard-skill:${context.actor.tenantId}:${context.acquisitionKey}`,
      () => operation(this.operations)
    );
  }
  private readonly operations: OwnerOperations = {
    ensure: async (context, fingerprint, key, initial) => {
      const now = new Date().toISOString();
      await this.engine.query(
        `INSERT INTO standard_skill_owners
          (tenant_id,acquisition_key,installation_id,fingerprint,skill_key,state,acquired_at,updated_at,released_at)
          VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,acquisition_key) DO NOTHING`,
        [
          context.actor.tenantId,
          context.acquisitionKey,
          context.installationId,
          fingerprint,
          key,
          initial,
          now,
          now,
          initial === 'released' ? now : null
        ]
      );
      const row = (
        await this.engine.query(
          'SELECT * FROM standard_skill_owners WHERE tenant_id=? AND acquisition_key=?',
          [context.actor.tenantId, context.acquisitionKey]
        )
      ).rows[0] as OwnerRow | undefined;
      return check(row, fingerprint, key);
    },
    update: async (context, expected, patch) => {
      const fields = entries(patch);
      const now = new Date().toISOString();
      const result = await this.engine.query(
        `UPDATE standard_skill_owners SET ${fields.map(([key]) => `${key}=?`).join(',')},updated_at=?${patch.state === 'released' ? ',released_at=?' : ''} WHERE tenant_id=? AND acquisition_key=? AND state=?`,
        [
          ...fields.map(([, value]) => value ?? null),
          now,
          ...(patch.state === 'released' ? [now] : []),
          context.actor.tenantId,
          context.acquisitionKey,
          expected
        ]
      );
      if (result.changes !== 1) throw new Error('Standard skill owner changed');
    },
    activeRun: async (tenantId, revisionId) => {
      const runs = (
        await this.engine.query(
          `SELECT id,binding FROM agent_runs WHERE tenant_id=? AND status IN (${ACTIVE_RUN.map(() => '?').join(',')}) AND binding IS NOT NULL`,
          [tenantId, ...ACTIVE_RUN]
        )
      ).rows;
      const run = runs.find((row) => pinsRevision(row['binding'] ?? null, revisionId));
      return run ? { id: String(run['id']) } : null;
    }
  };
}

/**
 * The desktop host's owner table, in the Web host's shape. SQL triggers
 * serialize run admission with lifecycle state, including writes through
 * other services; the Web host's migrations install the same fence.
 */
export async function openSqliteStandardSkillOwnerStore(
  db: Pick<SqliteDriverPort, 'query' | 'migrate' | 'transaction' | 'transact' | 'coordinate'>
): Promise<SqlStandardSkillOwnerStore> {
  const fence = `WHEN NEW.binding IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(NEW.binding,'$.skills') pin
      JOIN standard_skill_owners owner ON owner.tenant_id=NEW.tenant_id AND owner.revision_id=json_extract(pin.value,'$.revisionId')
      WHERE owner.state<>'active' OR NOT EXISTS (
        SELECT 1 FROM standard_plugin_state s,json_each(s.state,'$.installations') installation
        WHERE s.tenant_id=owner.tenant_id AND json_extract(installation.value,'$.id')=owner.installation_id
        AND json_extract(installation.value,'$.desiredState')='enabled'
        AND json_extract(installation.value,'$.observedState')='active'))
      BEGIN SELECT RAISE(ABORT,'standard skill revision is not accepting new runs'); END`;
  const fencePartiallyActive = `WHEN NEW.binding IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(NEW.binding,'$.skills') pin
      JOIN standard_skill_owners owner ON owner.tenant_id=NEW.tenant_id AND owner.revision_id=json_extract(pin.value,'$.revisionId')
      WHERE owner.state<>'active' OR NOT EXISTS (
        SELECT 1 FROM standard_plugin_state s,json_each(s.state,'$.installations') installation
        WHERE s.tenant_id=owner.tenant_id AND json_extract(installation.value,'$.id')=owner.installation_id
        AND json_extract(installation.value,'$.desiredState')='enabled'
        AND json_extract(installation.value,'$.observedState') IN ('active','partially_active')))
      BEGIN SELECT RAISE(ABORT,'standard skill revision is not accepting new runs'); END`;
  const fenceInstallationRows = `WHEN NEW.binding IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(NEW.binding,'$.skills') pin
      JOIN standard_skill_owners owner ON owner.tenant_id=NEW.tenant_id AND owner.revision_id=json_extract(pin.value,'$.revisionId')
      WHERE owner.state<>'active' OR NOT EXISTS (
        SELECT 1 FROM plugin_installations installation
        WHERE installation.tenant_id=owner.tenant_id AND installation.id=owner.installation_id
        AND installation.desired_state='enabled'
        AND installation.observed_state IN ('active','partially_active')))
      BEGIN SELECT RAISE(ABORT,'standard skill revision is not accepting new runs'); END`;
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  await applyDomainMigrations(db, 'standard-skill-owners', [
    {
      version: 1,
      statements: [
        {
          sql: `
      CREATE TABLE standard_skill_owners(
        tenant_id TEXT NOT NULL,acquisition_key TEXT NOT NULL,installation_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,skill_key TEXT NOT NULL,skill_id TEXT,revision_id TEXT,
        manifest_digest TEXT,publication_digest TEXT,state TEXT NOT NULL CHECK(state IN ('preparing','active','releasing','released')),
        PRIMARY KEY(tenant_id,acquisition_key),UNIQUE(tenant_id,skill_key));
      CREATE UNIQUE INDEX standard_skill_owner_revision ON standard_skill_owners(tenant_id,revision_id) WHERE revision_id IS NOT NULL;
      CREATE TRIGGER standard_skill_run_insert BEFORE INSERT ON agent_runs ${fence};
      CREATE TRIGGER standard_skill_run_update BEFORE UPDATE OF binding ON agent_runs ${fence};
    `,
          script: true
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          sql: `
      DROP TRIGGER standard_skill_run_insert;
      DROP TRIGGER standard_skill_run_update;
      CREATE TRIGGER standard_skill_run_insert BEFORE INSERT ON agent_runs ${fencePartiallyActive};
      CREATE TRIGGER standard_skill_run_update BEFORE UPDATE OF binding ON agent_runs ${fencePartiallyActive};
    `,
          script: true
        }
      ]
    },
    {
      version: 3,
      rebuild: true,
      statements: [
        {
          sql: `CREATE TABLE standard_skill_owners_next(tenant_id TEXT NOT NULL,acquisition_key TEXT NOT NULL,installation_id TEXT NOT NULL,fingerprint TEXT NOT NULL,skill_key TEXT NOT NULL,skill_id TEXT,revision_id TEXT,manifest_digest TEXT,publication_digest TEXT,state TEXT NOT NULL CHECK(state IN ('preparing','active','releasing','released')),acquired_at TEXT NOT NULL,updated_at TEXT NOT NULL,released_at TEXT,PRIMARY KEY(tenant_id,acquisition_key),UNIQUE(tenant_id,skill_key),CHECK((state='released')=(released_at IS NOT NULL)))`
        },
        {
          sql: `INSERT INTO standard_skill_owners_next SELECT tenant_id,acquisition_key,installation_id,fingerprint,skill_key,skill_id,revision_id,manifest_digest,publication_digest,state,${stamp},${stamp},CASE WHEN state='released' THEN ${stamp} END FROM standard_skill_owners`
        },
        { sql: 'DROP TABLE standard_skill_owners' },
        { sql: 'ALTER TABLE standard_skill_owners_next RENAME TO standard_skill_owners' },
        {
          sql: 'CREATE UNIQUE INDEX standard_skill_owner_revision ON standard_skill_owners(tenant_id,revision_id) WHERE revision_id IS NOT NULL'
        },
        {
          sql: 'CREATE INDEX standard_skill_owners_installation ON standard_skill_owners(installation_id,state)'
        }
      ]
    },
    {
      version: 4,
      statements: [
        {
          sql: `
      DROP TRIGGER IF EXISTS standard_skill_run_insert;
      DROP TRIGGER IF EXISTS standard_skill_run_update;
      CREATE TRIGGER standard_skill_run_insert BEFORE INSERT ON agent_runs ${fenceInstallationRows};
      CREATE TRIGGER standard_skill_run_update BEFORE UPDATE OF binding ON agent_runs ${fenceInstallationRows};
      DROP TABLE IF EXISTS standard_plugin_state_retired;
    `,
          script: true
        }
      ]
    }
  ]);
  return new SqlStandardSkillOwnerStore(sqliteEngine(db));
}
