import type { SqliteDriverPort } from '@keeco/storage/driver';

const TEMPLATE_RECEIPTS_DDL = `CREATE TABLE office_template_receipts (
  tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, request_key TEXT NOT NULL,
  digest TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY (tenant_id, owner_user_id, request_key))`;

const TEMPLATE_DDL = [
  `CREATE TABLE IF NOT EXISTS office_templates (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', format TEXT NOT NULL, kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', tags TEXT NOT NULL DEFAULT '[]',
    latest_revision_id TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, key))`,
  `CREATE TABLE IF NOT EXISTS office_template_revisions (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, template_id TEXT NOT NULL, revision_number INTEGER NOT NULL,
    format TEXT NOT NULL, digest TEXT NOT NULL, byte_size INTEGER NOT NULL, artifact_id TEXT NOT NULL,
    manifest TEXT, manifest_digest TEXT, manifest_status TEXT NOT NULL, preview_pages INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE (tenant_id, template_id, revision_number))`,
  `CREATE TABLE IF NOT EXISTS office_template_uses (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
    template_id TEXT NOT NULL, revision_id TEXT NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, owner_user_id, document_id))`,
  `CREATE TABLE IF NOT EXISTS office_template_blobs (
    tenant_id TEXT NOT NULL, artifact_id TEXT NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (tenant_id, artifact_id))`,
  `CREATE TABLE IF NOT EXISTS office_template_pins (
    tenant_id TEXT NOT NULL, reference_id TEXT NOT NULL, artifact_id TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY (tenant_id, reference_id))`
];

const BRAND_DDL = [
  `CREATE TABLE IF NOT EXISTS office_brand_kits (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', colors TEXT NOT NULL DEFAULT '{}', fonts TEXT NOT NULL DEFAULT '{}',
    logo_artifact_id TEXT, logo_digest TEXT, manifest_status TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, key))`
];

const DEFAULTS_DDL = [
  `CREATE TABLE IF NOT EXISTS office_user_defaults (
    tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, theme_id TEXT, brand_id TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, user_id))`
];

/** The Office template catalog on the personal host; the Web host's comes from `migrations/`. */
export async function applyOfficeTemplateSchema(
  db: Pick<SqliteDriverPort, 'query' | 'migrate'>
): Promise<void> {
  let current = 0;
  try {
    current = Number(
      (
        await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'office-templates'
        ])
      ).rows[0]?.['version'] ?? 0
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (!message.includes('no such table')) throw error;
  }
  const steps = [
    { version: 1, statements: TEMPLATE_DDL.map((sql) => ({ sql })) },
    { version: 2, statements: BRAND_DDL.map((sql) => ({ sql })) },
    { version: 3, statements: DEFAULTS_DDL.map((sql) => ({ sql })) },
    { version: 4, statements: [{ sql: TEMPLATE_RECEIPTS_DDL }] },
    {
      version: 5,
      statements: [{ sql: 'ALTER TABLE office_template_uses ADD COLUMN editing_contract TEXT' }]
    },
    { version: 6, statements: [{ sql: 'ALTER TABLE office_templates ADD COLUMN project_id TEXT' }] }
  ];
  for (const step of steps) {
    if (step.version >= current)
      await db.migrate('office-templates', step.version, step.statements);
  }
}
