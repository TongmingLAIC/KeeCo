import {
  applyDomainMigrations,
  schemaMismatches,
  sqliteEngine,
  SqliteOwnerError,
  type SqliteDriverPort,
  type TableDefinition
} from '@keeco/storage/driver';

export async function applyWebSearchSchema(
  db: SqliteDriverPort,
  usage: TableDefinition & { name: 'usage_nonmodel_events' },
  audit: TableDefinition & { name: 'websearch_audit' }
): Promise<void> {
  const engine = sqliteEngine(db);
  const domains = new Map(
    (
      await db.query(
        "SELECT domain,version FROM keeco_schema_versions WHERE domain IN ('usage-nonmodel','websearch-audit','websearch')"
      )
    ).rows.map((row) => [row['domain'], Number(row['version'])])
  );
  if (
    !domains.has('websearch') &&
    domains.has('usage-nonmodel') &&
    domains.has('websearch-audit')
  ) {
    for (const [domain, table] of [
      ['usage-nonmodel', usage],
      ['websearch-audit', audit]
    ] as const) {
      if (domains.get(domain) !== 1)
        throw new SqliteOwnerError('sqlite_domain_schema_newer_than_runtime');
      if ((await schemaMismatches(engine, table)).length)
        throw new SqliteOwnerError('sqlite_migration_checksum_mismatch');
    }
    return;
  }
  await applyDomainMigrations(db, 'websearch', [
    {
      version: 1,
      statements: [usage, audit].flatMap((table) =>
        engine.createTable(table).map((sql) => ({ sql }))
      )
    }
  ]);
}
