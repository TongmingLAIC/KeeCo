import {
  NotificationError,
  validateCreateNotification,
  validOwner,
  type CreateNotification,
  type ListResult,
  type Notification
} from './types.js';
import type { NotificationStore } from './store.js';

export const DEFAULT_LIST_LIMIT = 20;
export const MAXIMUM_LIST_LIMIT = 50;

/** The notifications of one owner at a time. Only the host creates them; there is no public route. */
export class NotificationService {
  constructor(private readonly store: NotificationStore) {}

  private requireOwner(tenantId: string, userId: string): void {
    if (!validOwner(tenantId, userId))
      throw new NotificationError('notification_invalid', 'notifications: owner is required');
  }

  async list(tenantId: string, userId: string, limit: number): Promise<ListResult> {
    this.requireOwner(tenantId, userId);
    const clamped =
      !Number.isInteger(limit) || limit <= 0 || limit > MAXIMUM_LIST_LIMIT
        ? DEFAULT_LIST_LIMIT
        : limit;
    return this.store.list(tenantId, userId, clamped);
  }

  async markRead(tenantId: string, userId: string, id: string): Promise<Notification> {
    this.requireOwner(tenantId, userId);
    const trimmed = id.trim();
    if (trimmed === '')
      throw new NotificationError('notification_invalid', 'notifications: id is required');
    return this.store.markRead(tenantId, userId, trimmed);
  }

  async create(input: CreateNotification): Promise<Notification> {
    this.requireOwner(input.tenantId, input.userId);
    return this.store.create(validateCreateNotification(input));
  }
}
