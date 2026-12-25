import type { SqliteDriverPort } from '@keeco/storage/driver';

/** What the kernel keeps for plugins: their encrypted records and their planned jobs. */
export async function applyKernelSchema(driver: Pick<SqliteDriverPort, 'migrate'>): Promise<void> {
  await driver.migrate('kernel-plugins', 1, [
    {
      sql: `CREATE TABLE kernel_plugin_records (
        id TEXT PRIMARY KEY, plugin TEXT NOT NULL, owner_id TEXT NOT NULL,
        collection TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL,
        sealed TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(plugin,owner_id,collection,record_id))`
    },
    {
      sql: `CREATE TABLE kernel_plugin_jobs (
        id TEXT PRIMARY KEY, plugin TEXT NOT NULL, owner_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, plan_key TEXT NOT NULL,
        job TEXT NOT NULL, payload TEXT NOT NULL, every_minutes INTEGER, due_at TEXT,
        attempt INTEGER NOT NULL, lease_id TEXT, lease_until TEXT,
        UNIQUE(plugin,owner_id,plan_key))`
    },
    { sql: 'CREATE INDEX kernel_plugin_jobs_due ON kernel_plugin_jobs(due_at,id)' }
  ]);
  await driver.migrate('kernel-job-accounts', 1, [
    { sql: 'ALTER TABLE kernel_plugin_jobs ADD COLUMN account_digest TEXT' }
  ]);
}
