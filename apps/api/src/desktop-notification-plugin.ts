import { systemNotification, type SystemNotification } from '@keeco/contracts';
import type { NotificationDelivery } from '@keeco/plugins/composition/bindings/notification.delivery';
import type { DesktopPluginGate } from './desktop-system-plugins.js';

/** An older record is history: a retried producer or a restart must not raise it again. */
const FRESH_MS = 60_000;

/** Shows a newly stored notification through the operating system while its plugin is on. */
export function desktopNotifications(
  gate: Pick<DesktopPluginGate, 'enabled' | 'acquire'>,
  show: (notification: SystemNotification) => Promise<void>
) {
  return async (row: Awaited<ReturnType<NotificationDelivery['create']>>) => {
    if (row.readAt || Date.now() - row.createdAt.getTime() > FRESH_MS || !gate.enabled()) return;
    const use = await gate.acquire('system.notifications.deliver');
    const shown = systemNotification.safeParse({
      id: row.id,
      title: row.title.slice(0, 200),
      body: row.body.slice(0, 1000),
      route: row.actionRoute || undefined
    });
    if (!shown.success) return;
    await use.assert();
    await show(shown.data);
  };
}
