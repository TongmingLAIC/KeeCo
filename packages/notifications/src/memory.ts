import { newEntityId } from '@keeco/ids';
import {
  NotificationError,
  type CreateNotification,
  type ListResult,
  type Notification,
  type NotificationLevel
} from './types.js';
import type { NotificationStore } from './store.js';

/**
 * In-memory notification store: same ordering and unread-count
 * semantics as the PostgreSQL adapter. Deviation: there is no user table, so
 * the legacy active-owner guard on Create does not apply here.
 */

/** Persistent notification IDs are UUID v7; old short IDs remain readable. */
export function newNotificationId(): string {
  return newEntityId();
}

interface StoredNotification {
  sourceKey?: string;
  id: string;
  tenantId: string;
  userId: string;
  title: string;
  body: string;
  level: NotificationLevel;
  actionLabel: string;
  actionRoute: string;
  readAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const toNotification = (stored: StoredNotification): Notification => ({
  id: stored.id,
  tenantId: stored.tenantId,
  userId: stored.userId,
  title: stored.title,
  body: stored.body,
  level: stored.level,
  actionLabel: stored.actionLabel,
  actionRoute: stored.actionRoute,
  readAt: stored.readAt === null ? null : new Date(stored.readAt.getTime()),
  createdAt: new Date(stored.createdAt.getTime()),
  updatedAt: new Date(stored.updatedAt.getTime())
});

export class InMemoryNotificationStore implements NotificationStore {
  private readonly rows: StoredNotification[] = [];
  private lastTimestamp = 0;

  /** Monotonic clock for ordered creates and subsequent read receipts. */
  private tick(): Date {
    const now = Date.now();
    this.lastTimestamp = Math.max(now, this.lastTimestamp + 1);
    return new Date(this.lastTimestamp);
  }

  list(tenantId: string, userId: string, limit: number): Promise<ListResult> {
    const owned = this.rows
      .filter((row) => row.tenantId === tenantId && row.userId === userId)
      .sort((left, right) => {
        const byTime = right.createdAt.getTime() - left.createdAt.getTime();
        return byTime !== 0 ? byTime : left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
      });
    return Promise.resolve({
      data: owned.slice(0, limit).map(toNotification),
      unreadCount: owned.filter((row) => row.readAt === null).length
    });
  }

  markRead(tenantId: string, userId: string, id: string): Promise<Notification> {
    const row = this.rows.find(
      (entry) => entry.id === id && entry.tenantId === tenantId && entry.userId === userId
    );
    if (!row)
      return Promise.reject(
        new NotificationError('notification_not_found', 'notifications: not found')
      );
    const now = this.tick();
    if (row.readAt === null) row.readAt = now;
    row.updatedAt = now;
    return Promise.resolve(toNotification(row));
  }

  create(input: CreateNotification): Promise<Notification> {
    const existing =
      input.sourceKey &&
      this.rows.find(
        (row) =>
          row.tenantId === input.tenantId &&
          row.userId === input.userId &&
          row.sourceKey === input.sourceKey
      );
    if (existing) return Promise.resolve(toNotification(existing));
    const now = this.tick();
    const row: StoredNotification = {
      ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
      id: newNotificationId(),
      tenantId: input.tenantId,
      userId: input.userId,
      title: input.title,
      body: input.body,
      level: input.level as NotificationLevel,
      actionLabel: input.actionLabel,
      actionRoute: input.actionRoute,
      readAt: null,
      createdAt: now,
      updatedAt: now
    };
    this.rows.push(row);
    return Promise.resolve(toNotification(row));
  }
}
