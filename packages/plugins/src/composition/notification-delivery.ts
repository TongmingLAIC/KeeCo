import type { StorageEngine } from '@keeco/storage';
import providers, { type NotificationDeliveryProvider } from './bindings/notification.delivery.js';

export function openNotificationDelivery(engine: StorageEngine) {
  if (providers.length > 1) throw new Error('ambiguous_notification_delivery');
  return (providers as readonly NotificationDeliveryProvider[])[0]?.(engine) ?? null;
}
