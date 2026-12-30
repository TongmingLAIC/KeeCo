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
    throw new Error('必须且只能配置一个应用数据库；SQLite 与 PostgreSQL 不能同时拥有此实例。');
  const selected: ApplicationStorageConfiguration | null = database
    ? { engine: 'postgresql', database }
    : dataRoot
      ? { engine: 'sqlite', dataRoot }
      : null;
  const engine = config.storage?.engine;
  if (!selected || (engine !== undefined && engine !== selected.engine))
    throw new Error('应用存储引擎必须与已配置的数据库位置一致。');
  return selected;
}
