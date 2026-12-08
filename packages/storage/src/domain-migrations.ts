import type { SqliteDriverStatement, SqliteDriverValue, SqliteMigrationOptions } from './driver.js';
import { SqliteOwnerError } from './sqlite-errors.js';

/** One numbered migration step a domain applies through the driver. */
export interface DomainMigrationStep {
  readonly version: number;
  readonly statements: readonly SqliteDriverStatement[];
  /** See `SqliteMigrationOptions.rebuild`. */
  readonly rebuild?: true;
}

/**
 * Structural database view `applyDomainMigrations` runs against. The Node
 * transport (`SqliteDatabase`), a mobile `SqliteDriverPort` host and any
 * domain-local structural mirror (identity's `SqliteOwnerDatabase`) all
 * satisfy it — so a domain's migration entry can route through this helper
 * WITHOUT importing the transport type, keeping the mobile shell's closure
 * free of node:worker_threads (the `./driver` subpath charter).
 */
export interface DomainMigrationDatabase {
  query(
    sql: string,
    params?: readonly SqliteDriverValue[]
  ): Promise<{ rows: Record<string, SqliteDriverValue>[] }>;
  migrate(
    domain: string,
    version: number,
    statements: readonly SqliteDriverStatement[],
    options?: SqliteMigrationOptions
  ): Promise<void>;
}

/** Each domain supplies its full sequence. The driver checks the latest step on every open. */
export async function applyDomainMigrations(
  database: DomainMigrationDatabase,
  domain: string,
  steps: readonly [DomainMigrationStep, ...DomainMigrationStep[]]
): Promise<void> {
  const ordered = [...steps].sort((a, b) => a.version - b.version);
  if (ordered.some((step, index) => step.version !== index + 1))
    throw new SqliteOwnerError('sqlite_domain_migration_gap');
  const current = Number(
    (await database.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [domain]))
      .rows[0]?.['version'] ?? 0
  );
  const latest = ordered.at(-1);
  for (const step of ordered) {
    if (step.version >= current || step === latest) {
      if (step.rebuild)
        await database.migrate(domain, step.version, [...step.statements], { rebuild: true });
      else await database.migrate(domain, step.version, [...step.statements]);
    }
  }
}
