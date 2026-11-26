import type { AppConfig, DatabaseConfig } from './index.js';

export type ApplicationStorageConfiguration =
  { engine: 'sqlite'; dataRoot: string } | { engine: 'postgresql'; database: DatabaseConfig };

/** Select one authoritative business store at the application boundary.
 * Legacy location fields remain readable; neither UI nor identity selects a database. */
export function selectApplicationStorage(
  config: Pick<AppConfig, 'storage' | 'personal' | 'database'>
): ApplicationStorageConfiguration {
  const database = config.database;
  const dataRoot = config.personal?.dataRoot;
  if (database && dataRoot)
    throw new Error(
      'Configure exactly one application database; SQLite and PostgreSQL cannot both own this instance.'
    );
  const selected: ApplicationStorageConfiguration | null = database
    ? { engine: 'postgresql', database }
    : dataRoot
      ? { engine: 'sqlite', dataRoot }
      : null;
  const engine = config.storage?.engine;
  if (!selected || (engine !== undefined && engine !== selected.engine))
    throw new Error('Application storage engine must match its configured database location.');
  return selected;
}
