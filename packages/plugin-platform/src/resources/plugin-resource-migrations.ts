import { withdrawArchivedApplications } from './retired-catalog-migrations.js';
import type { AppStoreDatabase } from './portable-database.js';
import { sourceSchema } from './sources.js';
import { appStoreLegacySchema } from './legacy-inventory-schema.js';
import { appStoreAdmissionSchema } from './admission-schema.js';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { appStoreCatalogSchema } from './sqlite-schema.js';
import { appStoreCatalogGuardSchema } from './sqlite-published-guard-schema.js';
import { appStoreOsKindSchema } from './sqlite-os-kind-schema.js';
import { appStoreInstallationSchema as migration } from './sqlite-installation-schema.js';
import { appStoreInstallationInstancesSchema } from './sqlite-installation-instances-schema.js';
import {
  sqliteCredentialReferenceSchema,
  sqliteCredentialReferenceIdentitySchema
} from './credential-reference-schema.js';
import { externalPublicationSchema } from './external-publication-schema.js';

// Apply each shipped domain first. A host can be upgrading with any subset of
// those domains initialized. In-place renames preserve UUIDs, FKs and receipts.
const tables = [
  'credential_references',
  'external_artifacts',
  'external_attempts',
  'external_authorizations',
  'external_files',
  'external_jobs',
  'external_lineages',
  'external_partitions',
  'external_scan_receipts',
  'external_uploads',
  'install_commands',
  'install_operation_events',
  'install_operations',
  'install_plans',
  'install_receipts',
  'install_revisions',
  'installations',
  'item_heads',
  'items',
  'legacy_migration_events',
  'legacy_migrations',
  'publication_admissions',
  'source_items',
  'source_revisions',
  'versions'
];
const cutover = tables.map((name) => ({
  sql: `ALTER TABLE store_${name} RENAME TO plugin_resource_${name}`
}));
const externalCutover = [
  {
    sql: 'ALTER TABLE app_store_external_containers RENAME TO plugin_resource_external_containers'
  },
  { sql: 'ALTER TABLE app_store_calendar_sources RENAME TO plugin_resource_calendar_sources' }
];
const opening = new WeakMap<AppStoreDatabase, Promise<void>>();

export function migratePluginResources(db: AppStoreDatabase): Promise<void> {
  const existing = opening.get(db);
  if (existing) return existing;
  const ready = migrate(db).catch((error: unknown) => {
    opening.delete(db);
    throw error;
  });
  opening.set(db, ready);
  return ready;
}

async function migrate(db: AppStoreDatabase) {
  await withdrawArchivedApplications(db);
  await applyDomainMigrations(db, 'app-store-catalog', [
    { version: 1, statements: appStoreCatalogSchema }
  ]);
  await db.migrate('app-store-admission', 1, appStoreAdmissionSchema);
  await db.migrate('app-store-sources', 1, sourceSchema);
  await db.migrate('app-store-os-kind', 1, appStoreOsKindSchema);
  const revokeVersions = {
    sql: `UPDATE store_versions SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE revoked_at IS NULL AND item_id IN
        (SELECT item_id FROM store_source_items WHERE source_identity='keeco.native-descriptions' AND source_key='http-service')`
  };
  const withdrawHead = {
    sql: `UPDATE store_item_heads SET version_id=NULL, revision=revision+1
        WHERE version_id IS NOT NULL AND item_id IN
        (SELECT item_id FROM store_source_items WHERE source_identity='keeco.native-descriptions' AND source_key='http-service')`
  };
  const domain = 'app-store-retire-http';
  const recorded = await db.query(
    'SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=1',
    [domain]
  );
  // Both v1 forms reached development hosts. Verify the applied bytes before advancing.
  const combined =
    recorded.rows[0]?.['checksum'] ===
    'c6d5f91e8533bd6ae5d9dc30d7bc421fe5bdf5cffe9389dee28b2d5bd57229f9';
  await applyDomainMigrations(db, domain, [
    {
      version: 1,
      statements: combined ? [revokeVersions, withdrawHead] : [withdrawHead]
    },
    {
      version: 2,
      statements: [revokeVersions]
    }
  ]);
  await db.migrate('app-store-installations', 1, migration);
  await db.migrate('app-store-legacy', 1, appStoreLegacySchema);
  await db.migrate('app-store-installation-instances', 1, appStoreInstallationInstancesSchema);
  const version = Number(
    (
      await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
        'app-store-credential-references'
      ])
    ).rows[0]?.['version'] ?? 0
  );
  if (version === 2) {
    // Earlier workspace builds applied this exact extension as v2. Verify
    // its recorded checksum without replaying v1 or adding the column twice.
    // Keep that applied history intact; unknown newer versions still fail.
    await db.migrate('app-store-credential-references', 2, sqliteCredentialReferenceIdentitySchema);
  } else {
    await db.migrate('app-store-credential-references', 1, sqliteCredentialReferenceSchema);
    await db.migrate('app-store-credential-identity', 1, sqliteCredentialReferenceIdentitySchema);
  }
  await db.migrate('app-store-external-publication', 1, externalPublicationSchema);
  await db.migrate('app-store-external-containers', 1, [
    {
      sql: `CREATE TABLE app_store_external_containers (
        installation_id TEXT PRIMARY KEY REFERENCES store_installations(id),
        binding_json TEXT NOT NULL,
        initial_operation_id TEXT NOT NULL REFERENCES store_install_operations(id),
        initial_plan_id TEXT NOT NULL REFERENCES store_install_plans(id),
        initial_secret_ref TEXT NOT NULL REFERENCES store_credential_references(id))`
    },
    {
      sql: `CREATE TRIGGER app_store_external_container_no_update BEFORE UPDATE ON app_store_external_containers
        BEGIN SELECT RAISE(ABORT,'external_container_binding_immutable'); END`
    },
    {
      sql: `CREATE TRIGGER app_store_external_container_no_delete BEFORE DELETE ON app_store_external_containers
        BEGIN SELECT RAISE(ABORT,'external_container_binding_immutable'); END`
    }
  ]);
  // Forward-only derived identity mapping. Selection remains in the original
  // immutable installation plan, not in this table or a second installation ledger.
  await db.migrate('app-store-calendar-sources', 1, [
    {
      sql: `CREATE TABLE app_store_calendar_sources (
        source_id TEXT PRIMARY KEY,
        installation_id TEXT NOT NULL REFERENCES app_store_external_containers(installation_id),
        calendar_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(installation_id,calendar_id))`
    },
    {
      sql: `CREATE TRIGGER app_store_calendar_source_no_update BEFORE UPDATE ON app_store_calendar_sources
        BEGIN SELECT RAISE(ABORT,'calendar_source_identity_immutable'); END`
    },
    {
      sql: `CREATE TRIGGER app_store_calendar_source_no_delete BEFORE DELETE ON app_store_calendar_sources
        BEGIN SELECT RAISE(ABORT,'calendar_source_identity_immutable'); END`
    }
  ]);
  const resourceHistory = await db.query(
    'SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=1',
    ['plugin-resources']
  );
  const externalUploadsIndex = [
    {
      sql: 'CREATE INDEX IF NOT EXISTS plugin_resource_external_uploads_job_path_idx ON plugin_resource_external_uploads(job_id, path, id)'
    }
  ];
  // The first desktop build renamed the store tables in v1. Keep its ledger
  // verifiable and move the two remaining tables forward exactly once.
  if (
    resourceHistory.rows[0]?.['checksum'] ===
    'd2da668a9351aa641a3a84424209fe7d455c72ced2da7e358038194d5d6783d7'
  ) {
    await applyDomainMigrations(db, 'plugin-resources', [
      { version: 1, statements: cutover },
      { version: 2, statements: externalCutover },
      { version: 3, statements: appStoreCatalogGuardSchema },
      { version: 4, statements: externalUploadsIndex }
    ]);
  } else {
    await applyDomainMigrations(db, 'plugin-resources', [
      { version: 1, statements: [...cutover, ...externalCutover] },
      { version: 2, statements: appStoreCatalogGuardSchema },
      { version: 3, statements: externalUploadsIndex }
    ]);
  }
}
