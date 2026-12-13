import type { SqliteDriverPort } from '@keeco/storage/driver';

export async function applyNotificationsSchema(
  driver: Pick<SqliteDriverPort, 'migrate'>
): Promise<void> {
  await driver.migrate('notifications', 1, [
    {
      sql: `CREATE TABLE app_notifications (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL, level TEXT NOT NULL,
      action_label TEXT NOT NULL, action_route TEXT NOT NULL, source_key TEXT,
      read_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(tenant_id,user_id,source_key))`
    },
    {
      sql: 'CREATE INDEX app_notifications_owner_created_idx ON app_notifications(tenant_id,user_id,created_at DESC,id DESC)'
    }
  ]);
  await driver.migrate('notification-system-delivery', 1, [
    {
      sql: `CREATE TABLE notification_system_delivery (
        notification_id TEXT PRIMARY KEY REFERENCES app_notifications(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('shown','failed')), attempted_at TEXT NOT NULL)`
    }
  ]);
}
