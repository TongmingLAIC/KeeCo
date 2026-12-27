import { utf8ByteLength } from '@keeco/contracts/utf8';
import { isEntityId } from '@keeco/ids';

/**
 * Notification domain, ported from the legacy Go
 * `notifications/domain` + `notifications/service`. Notifications are
 * tenant- and user-owned; every operation carries the owner scope explicitly.
 * New IDs are UUID v7; legacy 12-character IDs remain readable until cutover.
 */

export type NotificationErrorCode =
  'notification_invalid' | 'notification_not_found' | 'notification_unavailable';

export class NotificationError extends Error {
  constructor(
    readonly code: NotificationErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'NotificationError';
  }
}

export type NotificationLevel = 'info' | 'success' | 'warning' | 'error';

export interface Notification {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly title: string;
  readonly body: string;
  readonly level: NotificationLevel;
  readonly actionLabel: string;
  readonly actionRoute: string;
  readonly readAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Legacy CreateNotification: the internal create command; IDs come from persistence. */
export interface CreateNotification {
  /** Internal producer idempotency key; never the notification entity ID. */
  readonly sourceKey?: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly title: string;
  readonly body: string;
  readonly level: string;
  readonly actionLabel: string;
  readonly actionRoute: string;
}

/** Legacy ListResult: the current page plus the owner's total unread count. */
export interface ListResult {
  readonly data: Notification[];
  readonly unreadCount: number;
}

export function validNotificationId(value: string): boolean {
  return isEntityId(value) || /^[A-Za-z0-9]{12}$/.test(value);
}

function runeLength(value: string): number {
  return [...value].length;
}

/**
 * Legacy Service.Create validation: title required ≤160 runes; level defaults
 * to info and must be one of four; body ≤2000 runes; actionLabel ≤40 runes,
 * actionRoute ≤512 bytes.
 */
export function validateCreateNotification(input: CreateNotification): CreateNotification {
  if (input.sourceKey !== undefined && (!input.sourceKey.trim() || input.sourceKey.length > 256))
    throw new NotificationError('notification_invalid', '通知来源标识无效。');
  const title = input.title.trim();
  if (title === '' || runeLength(title) > 160)
    throw new NotificationError('notification_invalid', '请填写通知标题。');
  let level = input.level.trim();
  if (level === '') level = 'info';
  if (level !== 'info' && level !== 'success' && level !== 'warning' && level !== 'error')
    throw new NotificationError('notification_invalid', '通知级别无效。');
  const body = input.body.trim();
  if (runeLength(body) > 2000)
    throw new NotificationError('notification_invalid', '通知内容过长。');
  const actionLabel = input.actionLabel.trim();
  const actionRoute = input.actionRoute.trim();
  if (runeLength(actionLabel) > 40 || utf8ByteLength(actionRoute) > 512)
    throw new NotificationError('notification_invalid', '通知操作配置无效。');
  return { ...input, title, body, level, actionLabel, actionRoute };
}

export function validOwner(tenantId: string, userId: string): boolean {
  return (
    tenantId.trim() === tenantId && tenantId !== '' && userId.trim() === userId && userId !== ''
  );
}
