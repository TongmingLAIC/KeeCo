import { applyDomainMigrations, sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import { pluginOwnerKey, pluginOwnerSchema, type PluginOwner } from '@keeco/contracts';
import { StandardPluginError, type StandardState } from './standard-types.js';
import { SqlStandardPluginStore } from './standard-store.js';

type SqliteDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate' | 'commitChecks'
>;

/** Opens the personal-local plugin state. The owner's former JSON document becomes rows. */
export async function openSqliteStandardPluginStore(
  db: SqliteDatabase,
  ownerOf: (tenantId: string) => Promise<PluginOwner>
): Promise<SqlStandardPluginStore> {
  const domain = 'standard-plugins';
  // The tenant-keyed development schema and the owner-keyed schema shipped
  // with different v1/v2 receipts. Replay each recorded lineage unchanged.
  const initialReceipt = (
    await db.query('SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=1', [
      domain
    ])
  ).rows[0]?.checksum;
  const admissions = {
    sql: `CREATE TABLE plugin_component_admissions (
          owner_key TEXT NOT NULL REFERENCES standard_plugin_state(owner_key) ON DELETE CASCADE,
          tenant_id TEXT NOT NULL, installation_id TEXT NOT NULL, component_id TEXT NOT NULL,
          package_id TEXT NOT NULL, package_key TEXT NOT NULL, package_digest TEXT NOT NULL,
          control_version INTEGER NOT NULL, resource_id TEXT NOT NULL,
          requires_code_approval INTEGER NOT NULL, code_approved INTEGER NOT NULL,
          PRIMARY KEY(owner_key,installation_id,component_id))`
  };
  const projection = [
    { sql: 'ALTER TABLE plugin_component_admissions ADD COLUMN user_scope_id TEXT' },
    { sql: 'ALTER TABLE plugin_component_admissions ADD COLUMN assets TEXT' },
    {
      sql: `UPDATE plugin_component_admissions AS a SET (user_scope_id, assets) = (
              SELECT json_extract(i.value,'$.scopeId'), (
                SELECT json_group_array(json(asset.value)) FROM json_each(r.value,'$.assets') asset
                WHERE json_extract(asset.value,'$.path') IN (SELECT value FROM json_each(c.value,'$.assetPaths'))
              )
              FROM standard_plugin_state s, json_each(s.state,'$.installations') i,
                json_each(s.state,'$.revisions') r, json_each(r.value,'$.components') c
              WHERE s.owner_key=a.owner_key AND s.tenant_id=a.tenant_id
                AND json_extract(i.value,'$.id')=a.installation_id AND json_extract(i.value,'$.scopeKind')='user'
                AND json_extract(r.value,'$.packageId')=a.package_id AND json_extract(r.value,'$.digest')=a.package_digest
                AND json_extract(c.value,'$.id')=a.component_id
            )`
    }
  ];
  // The retired app-store fence domain left ABORT triggers on this table in
  // databases created before it was removed from the codebase.
  const retireFenceTriggers = [
    'app_store_standard_state_insert',
    'app_store_standard_state_update',
    'app_store_standard_state_delete'
  ].map((name) => ({ sql: `DROP TRIGGER IF EXISTS ${name}` }));
  if (initialReceipt === 'eef7aa62cfc8132697173854a4c3488f4c3132b941b047dd29de83ff02c71583') {
    const legacyVersion1 = {
      version: 1,
      statements: [
        {
          sql: 'CREATE TABLE standard_plugin_state(tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)'
        }
      ]
    };
    const legacyVersion2 = {
      version: 2,
      statements: [
        { sql: 'ALTER TABLE standard_plugin_state ADD COLUMN owner_key TEXT' },
        { sql: 'ALTER TABLE standard_plugin_state ADD COLUMN owner TEXT' },
        {
          sql: 'CREATE UNIQUE INDEX standard_plugin_state_owner ON standard_plugin_state(owner_key)'
        },
        admissions
      ]
    };
    // Never infer ownership for rows from a host that did not finish adopting its data.
    const legacyVersion3 = {
      version: 3,
      statements: [
        {
          sql: `SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM standard_plugin_state
                WHERE owner IS NULL OR owner_key IS NULL OR json_valid(owner) <> 1
                OR owner_key IS NOT (json_extract(owner,'$.kind') || ':' || json_extract(owner,'$.id')))`,
          expectRows: 1
        },
        ...projection
      ]
    };
    const legacyVersion4 = { version: 4, statements: retireFenceTriggers };
    const current = Number(
      (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [domain]))
        .rows[0]?.['version'] ?? 0
    );
    if (current < 3) {
      await applyDomainMigrations(db, domain, [legacyVersion1, legacyVersion2]);
      await adoptTenantKeyedRows(db, ownerOf);
    }
    await applyDomainMigrations(db, domain, [
      legacyVersion1,
      legacyVersion2,
      legacyVersion3,
      legacyVersion4
    ]);
  } else {
    await applyDomainMigrations(db, domain, [
      {
        version: 1,
        statements: [
          {
            sql: `CREATE TABLE standard_plugin_state(
          owner_key TEXT PRIMARY KEY, owner TEXT NOT NULL,
          tenant_id TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, state TEXT NOT NULL)`
          },
          admissions
        ]
      },
      { version: 2, statements: projection },
      { version: 3, statements: retireFenceTriggers }
    ]);
  }
  await applyDomainMigrations(db, 'standard-plugin-tables', [
    { version: 1, statements: standardPluginTableMigration },
    {
      version: 2,
      statements: [
        {
          sql: `ALTER TABLE plugin_standard_audits ADD COLUMN lifecycle_target_id TEXT
            GENERATED ALWAYS AS (CASE json_extract(record, '$.action')
              WHEN 'code_approved' THEN json_extract(record, '$.detail.packageId')
              WHEN 'code_revoked' THEN json_extract(record, '$.detail.packageId')
              WHEN 'enable_requested' THEN json_extract(record, '$.installationId')
            END) VIRTUAL`
        },
        {
          sql: 'CREATE INDEX plugin_standard_audit_target ON plugin_standard_audits(tenant_id, lifecycle_target_id, id)'
        }
      ]
    }
  ]);
  return new SqlStandardPluginStore({
    engine: sqliteEngine(db),
    ownerOf: async (tenantId) => pluginOwnerSchema.parse(await ownerOf(tenantId)),
    partition: 'local-owner',
    transitions: 'wait'
  });
}

const fromState = (field: string) =>
  `FROM standard_plugin_state s, json_each(s.state,'$.${field}') r`;
const value = (path: string) => `json_extract(r.value,'$.${path}')`;

const standardPluginTableMigration = [
  {
    sql: 'CREATE TABLE plugin_standard_tenants(tenant_id TEXT PRIMARY KEY, owner_key TEXT, revision INTEGER NOT NULL)'
  },
  // One owner's plugin state is one tenant on a local host.
  {
    sql: 'CREATE UNIQUE INDEX plugin_standard_tenant_owner ON plugin_standard_tenants(owner_key)'
  },
  {
    sql: 'INSERT INTO plugin_standard_tenants(tenant_id, owner_key, revision) SELECT tenant_id, owner_key, revision FROM standard_plugin_state'
  },
  {
    sql: `CREATE TABLE plugin_packages(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      source_namespace TEXT NOT NULL, package_key TEXT NOT NULL, version TEXT NOT NULL,
      digest TEXT NOT NULL, content_digest TEXT, kind TEXT NOT NULL, trust TEXT NOT NULL,
      manifest TEXT NOT NULL, dependencies TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, UNIQUE(tenant_id, source_namespace, package_key, version))`
  },
  {
    sql: `INSERT INTO plugin_packages SELECT ${value('id')}, s.tenant_id, ${value('sourceNamespace')},
      ${value('packageKey')}, ${value('version')}, ${value('digest')}, ${value('contentDigest')},
      ${value('kind')}, ${value('trust')}, COALESCE(${value('manifest')}, '{}'),
      COALESCE(${value('dependencies')}, '[]'), ${value('status')}, ${value('createdAt')}
      ${fromState('packages')}`
  },
  {
    sql: `CREATE TABLE plugin_installations(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      package_id TEXT NOT NULL, scope_kind TEXT NOT NULL, scope_id TEXT,
      desired_state TEXT NOT NULL, observed_state TEXT NOT NULL, control_version INTEGER NOT NULL,
      effective_version INTEGER NOT NULL DEFAULT 1, idempotency_key TEXT NOT NULL,
      dependency_lock TEXT NOT NULL DEFAULT '[]', activated_at TEXT, revoked_at TEXT,
      revoke_reason TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, idempotency_key))`
  },
  {
    sql: 'CREATE INDEX plugin_installations_tenant_idx ON plugin_installations(tenant_id, created_at, id)'
  },
  {
    sql: `INSERT INTO plugin_installations SELECT ${value('id')}, s.tenant_id, ${value('packageId')},
      ${value('scopeKind')}, ${value('scopeId')}, ${value('desiredState')}, ${value('observedState')},
      ${value('controlVersion')}, COALESCE(${value('effectiveVersion')}, 1), ${value('idempotencyKey')},
      COALESCE(${value('dependencyLock')}, '[]'), ${value('activatedAt')}, ${value('revokedAt')},
      ${value('revokeReason')}, ${value('lastError')}, ${value('createdAt')}, ${value('updatedAt')}
      ${fromState('installations')}`
  },
  ...(
    [
      ['revisions', 'packageId', 'plugin_standard_revision_tenant'],
      ['imports', 'id', null],
      ['audits', 'id', 'plugin_standard_audit_tenant']
    ] as const
  ).flatMap(([field, id, index]) => [
    {
      sql: `CREATE TABLE plugin_standard_${field}(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, record TEXT NOT NULL)`
    },
    ...(index ? [{ sql: `CREATE INDEX ${index} ON plugin_standard_${field}(tenant_id)` }] : []),
    {
      sql: `INSERT INTO plugin_standard_${field} SELECT ${value(id)}, s.tenant_id, json(r.value) ${fromState(field)}`
    }
  ]),
  {
    sql: 'CREATE TABLE plugin_standard_controls(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, record TEXT NOT NULL, phase TEXT)'
  },
  { sql: 'CREATE INDEX plugin_standard_control_tenant ON plugin_standard_controls(tenant_id)' },
  {
    sql: 'CREATE INDEX plugin_standard_controls_phase ON plugin_standard_controls(phase, tenant_id, id)'
  },
  {
    sql: `INSERT INTO plugin_standard_controls SELECT ${value('installationId')}, s.tenant_id, json(r.value), ${value('phase')} ${fromState('controls')}`
  },
  {
    sql: `CREATE TABLE plugin_component_admissions_next(tenant_id TEXT NOT NULL,
      installation_id TEXT NOT NULL, component_id TEXT NOT NULL, package_id TEXT NOT NULL,
      package_key TEXT NOT NULL, package_digest TEXT NOT NULL, control_version INTEGER NOT NULL,
      resource_id TEXT NOT NULL, requires_code_approval INTEGER NOT NULL,
      code_approved INTEGER NOT NULL, user_scope_id TEXT, assets TEXT,
      PRIMARY KEY(tenant_id, installation_id, component_id))`
  },
  {
    sql: `INSERT INTO plugin_component_admissions_next SELECT tenant_id, installation_id, component_id,
      package_id, package_key, package_digest, control_version, resource_id, requires_code_approval,
      code_approved, user_scope_id, assets FROM plugin_component_admissions`
  },
  { sql: 'DROP TABLE plugin_component_admissions' },
  {
    sql: 'ALTER TABLE plugin_component_admissions_next RENAME TO plugin_component_admissions'
  },
  {
    sql: 'CREATE INDEX plugin_component_admission_use ON plugin_component_admissions(tenant_id, package_key, component_id)'
  },
  // Renaming rather than dropping keeps triggers that other domains wrote
  // against the old document valid until those domains replace them; emptying
  // it makes them refuse instead of reading stale state.
  { sql: 'DELETE FROM standard_plugin_state' },
  { sql: 'ALTER TABLE standard_plugin_state RENAME TO standard_plugin_state_retired' }
];

/** The tenant-keyed lineage never persisted an owner, and no shipped host
 * recorded one between versions 2 and 3. The trusted host adopts each
 * unclaimed row through ownerOf — the same authority that owns every new
 * write — so ownership is asserted by the host, never inferred from the data. */
async function adoptTenantKeyedRows(
  db: SqliteDatabase,
  ownerOf: (tenantId: string) => Promise<PluginOwner>
) {
  const rows = (
    await db.query(
      'SELECT tenant_id,state FROM standard_plugin_state WHERE owner IS NULL AND owner_key IS NULL'
    )
  ).rows;
  for (const row of rows) {
    const tenantId = String(row.tenant_id);
    const owner = pluginOwnerSchema.parse(await ownerOf(tenantId));
    const state = JSON.parse(String(row.state)) as StandardState;
    for (const values of [state.packages ?? [], state.installations ?? [], state.revisions ?? []])
      if (values.some((record) => record.tenantId !== tenantId))
        throw new StandardPluginError('conflict', 'Cross-partition standard state');
    state.packages = (state.packages ?? []).map((record) => ({ ...record, owner }));
    state.installations = (state.installations ?? []).map((record) => ({ ...record, owner }));
    state.revisions = (state.revisions ?? []).map((record) => ({ ...record, owner }));
    await db.coordinate(`standard-state:${pluginOwnerKey(owner)}`, async () => {
      await db.transaction([
        {
          // The app-store data-scope triggers require every update to advance
          // the revision by exactly one and never reassign tenant or rowid.
          sql: 'UPDATE standard_plugin_state SET owner=?,owner_key=?,state=?,revision=revision+1 WHERE tenant_id=? AND owner IS NULL AND owner_key IS NULL',
          params: [JSON.stringify(owner), pluginOwnerKey(owner), JSON.stringify(state), tenantId],
          expectRows: 1
        }
      ]);
    });
  }
}
