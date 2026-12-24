import {
  applyDomainMigrations,
  sqliteEngine,
  type SqliteDriverPort,
  type TableDefinition
} from '@keeco/storage/driver';

export async function applyFeishuWorkSchema(
  db: SqliteDriverPort,
  subscriptions: TableDefinition & { name: 'feishu_work_subscriptions' },
  reviews: TableDefinition & { name: 'feishu_work_reviews' }
): Promise<void> {
  const engine = sqliteEngine(db);
  await applyDomainMigrations(db, 'feishu-work', [
    {
      version: 1,
      statements: [subscriptions, reviews].flatMap((table) =>
        engine.createTable(table).map((sql) => ({ sql }))
      )
    }
  ]);
}
