import type { CredentialReader } from '@keeco/credentials';
import {
  defineTable,
  sqliteEngine,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';
import {
  externalAppResourceHash as resourceHash,
  EXTERNAL_APP_DATA_PAGE_SIZE,
  type ExternalAppDataStorage,
  type ExternalAppDataPosition,
  type ExternalAppDataRow
} from './external-app-data.js';

const dataColumns = `(
  installation_id TEXT NOT NULL,
  partition_id TEXT NOT NULL,
  resource_hash TEXT NOT NULL,
  sealed_data TEXT NOT NULL,
  PRIMARY KEY (installation_id, partition_id, resource_hash)
)`;

export const EXTERNAL_APP_DATA_TABLE_SQL = `CREATE TABLE plugin_resource_data_records ${dataColumns}`;

export const pluginResourceDataRecordsTable = defineTable({
  name: 'plugin_resource_data_records',
  columns: {
    installation_id: { type: 'text' },
    partition_id: { type: 'text' },
    resource_hash: { type: 'text' },
    sealed_data: { type: 'text' }
  }
});

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** Container metadata carries installation and private partition IDs only.
 * Resource names/paths are not retained as plaintext in the index. */
export class SqlExternalAppDataStorage implements ExternalAppDataStorage {
  constructor(private readonly engine: StorageEngine) {}

  /** Pages in code-unit order of (partition, resource hash), whatever the database collates by. */
  async scan(
    installationId: string,
    after: ExternalAppDataPosition | undefined,
    reader?: CredentialReader
  ): Promise<ExternalAppDataRow[]> {
    const database = reader ?? this.engine;
    const partitions = (
      await database.query(
        'SELECT DISTINCT partition_id FROM plugin_resource_data_records WHERE installation_id = ?',
        [installationId]
      )
    ).rows
      .map((row) => String(row['partition_id']))
      .filter((partition) => !after || partition >= after.partition)
      .sort(byCodeUnit);
    const page: ExternalAppDataRow[] = [];
    for (const partition of partitions) {
      const hashes = (
        await database.query(
          'SELECT resource_hash FROM plugin_resource_data_records WHERE installation_id = ? AND partition_id = ?',
          [installationId, partition]
        )
      ).rows
        .map((row) => String(row['resource_hash']))
        .filter((hash) => partition !== after?.partition || hash > after.resourceHash)
        .sort(byCodeUnit);
      for (const hash of hashes) {
        if (page.length === EXTERNAL_APP_DATA_PAGE_SIZE) return page;
        const row = (
          await database.query(
            'SELECT sealed_data FROM plugin_resource_data_records WHERE installation_id = ? AND partition_id = ? AND resource_hash = ?',
            [installationId, partition, hash]
          )
        ).rows[0];
        if (row) page.push({ partition, resourceHash: hash, sealed: String(row['sealed_data']) });
      }
    }
    return page;
  }

  async replace(
    installationId: string,
    row: ExternalAppDataRow,
    sealed: string,
    reader?: CredentialReader
  ): Promise<void> {
    const result = await (reader ?? this.engine).query(
      'UPDATE plugin_resource_data_records SET sealed_data = ? WHERE installation_id = ? AND partition_id = ? AND resource_hash = ? AND sealed_data = ? RETURNING resource_hash',
      [sealed, installationId, row.partition, row.resourceHash, row.sealed]
    );
    if (result.rows.length !== 1) throw new Error('external_app_data_rotation_conflict');
  }

  async read(
    installationId: string,
    partition: string,
    resourceKey: string,
    reader?: CredentialReader
  ): Promise<string | null> {
    const result = await (reader ?? this.engine).query(
      'SELECT sealed_data FROM plugin_resource_data_records WHERE installation_id = ? AND partition_id = ? AND resource_hash = ?',
      [installationId, partition, resourceHash(resourceKey)]
    );
    return result.rows[0] ? String(result.rows[0]['sealed_data']) : null;
  }

  async write(
    installationId: string,
    partition: string,
    resourceKey: string,
    sealed: string,
    reader?: CredentialReader
  ): Promise<void> {
    await (reader ?? this.engine).query(
      `INSERT INTO plugin_resource_data_records (installation_id, partition_id, resource_hash, sealed_data) VALUES (?, ?, ?, ?)
       ON CONFLICT (installation_id, partition_id, resource_hash) DO UPDATE SET sealed_data = excluded.sealed_data`,
      [installationId, partition, resourceHash(resourceKey), sealed]
    );
  }

  async clear(
    installationId: string,
    partition?: string,
    reader?: CredentialReader
  ): Promise<void> {
    const database = reader ?? this.engine;
    if (partition === undefined)
      await database.query('DELETE FROM plugin_resource_data_records WHERE installation_id = ?', [
        installationId
      ]);
    else
      await database.query(
        'DELETE FROM plugin_resource_data_records WHERE installation_id = ? AND partition_id = ?',
        [installationId, partition]
      );
  }
}

export async function openSqliteExternalAppDataStorage(
  db: SqliteDriverPort
): Promise<SqlExternalAppDataStorage> {
  await db.migrate('external-app-data', 1, [
    { sql: `CREATE TABLE external_app_data_records ${dataColumns}` }
  ]);
  await db.migrate('plugin-resource-data', 1, [
    { sql: 'ALTER TABLE external_app_data_records RENAME TO plugin_resource_data_records' }
  ]);
  return new SqlExternalAppDataStorage(sqliteEngine(db));
}
