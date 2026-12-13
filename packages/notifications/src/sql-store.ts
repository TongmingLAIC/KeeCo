import { defineTable, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import { newNotificationId } from './memory.js';
import type { NotificationStore } from './store.js';
import {
  NotificationError,
  type CreateNotification,
  type ListResult,
  type Notification,
  type NotificationLevel
} from './types.js';

export const notificationsTable = defineTable({
  name: 'app_notifications',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    title: { type: 'text' },
    body: { type: 'text' },
    level: { type: 'text' },
    action_label: { type: 'text' },
    action_route: { type: 'text' },
    source_key: { type: 'text', nullable: true },
    read_at: { type: 'timestamp', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'user_id', 'source_key']]
});

export const notificationSystemDeliveryTable = defineTable({
  name: 'notification_system_delivery',
  columns: {
    notification_id: { type: 'text', primaryKey: true },
    status: { type: 'text' },
    attempted_at: { type: 'text' }
  }
});

const COLUMNS =
  'id, tenant_id, user_id, title, body, level, action_label, action_route, read_at, created_at, updated_at';

const toNotification = (row: Record<string, EngineValue>): Notification => ({
  id: String(row['id']),
  tenantId: String(row['tenant_id']),
  userId: String(row['user_id']),
  title: String(row['title']),
  body: String(row['body']),
  level: row['level'] as NotificationLevel,
  actionLabel: String(row['action_label']),
  actionRoute: String(row['action_route']),
  readAt: row['read_at'] === null ? null : new Date(String(row['read_at'])),
  createdAt: new Date(String(row['created_at'])),
  updatedAt: new Date(String(row['updated_at']))
});

/** The notification store of every host; the host supplies the engine. */
export class SqlNotificationStore implements NotificationStore {
  constructor(private readonly engine: StorageEngine) {}

  /** The unread count covers the owner's whole scope, not the returned page. */
  async list(tenantId: string, userId: string, limit: number): Promise<ListResult> {
    const { rows } = await this.engine.query(
      `SELECT ${COLUMNS}, SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) OVER () AS unread_count
         FROM app_notifications
        WHERE tenant_id = ? AND user_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
      [tenantId, userId, limit]
    );
    return { data: rows.map(toNotification), unreadCount: Number(rows[0]?.['unread_count'] ?? 0) };
  }

  /** The first read timestamp is kept when a notification is read again. */
  async markRead(tenantId: string, userId: string, id: string): Promise<Notification> {
    const now = new Date().toISOString();
    const { rows } = await this.engine.query(
      `UPDATE app_notifications SET read_at = COALESCE(read_at, ?), updated_at = ?
        WHERE id = ? AND tenant_id = ? AND user_id = ?
        RETURNING ${COLUMNS}`,
      [now, now, id, tenantId, userId]
    );
    if (!rows[0]) throw new NotificationError('notification_not_found', 'notifications: not found');
    return toNotification(rows[0]);
  }

  /** Refuses an owner that is missing or not active. */
  async create(input: CreateNotification): Promise<Notification> {
    const now = new Date().toISOString();
    const { rows } = await this.engine.query(
      `INSERT INTO app_notifications
         (id, tenant_id, user_id, title, body, level, action_label, action_route, source_key, created_at, updated_at)
       SELECT ?, owner.tenant_id, owner.id, ?, ?, ?, ?, ?, ?, ?, ?
         FROM identity_users owner
        WHERE owner.tenant_id = ? AND owner.id = ? AND owner.status = 'active'
        ON CONFLICT (tenant_id, user_id, source_key) DO UPDATE SET id = app_notifications.id
        RETURNING ${COLUMNS}`,
      [
        newNotificationId(),
        input.title,
        input.body,
        input.level,
        input.actionLabel,
        input.actionRoute,
        input.sourceKey ?? null,
        now,
        now,
        input.tenantId,
        input.userId
      ]
    );
    if (!rows[0])
      throw new NotificationError('notification_not_found', 'notifications: owner not found');
    return toNotification(rows[0]);
  }
}
