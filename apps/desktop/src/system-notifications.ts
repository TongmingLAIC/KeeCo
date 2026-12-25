import type { SystemNotification } from '@keeco/contracts/desktop-host';

export interface NativeNotification {
  on(event: 'click' | 'close' | 'failed', listener: () => void): unknown;
  show(): void;
  close(): void;
}

const KEPT = 64;

/** Shows notifications through the operating system. KeeCo keeps the record of each one. */
export function createSystemNotifications(options: {
  create(content: { title: string; body: string }): NativeNotification;
  /** The person is looking at KeeCo, which shows the notification itself. */
  watching(): boolean;
  open(route: string | undefined): void;
}) {
  // Electron drops the click of a notification that nothing refers to.
  const kept = new Map<string, NativeNotification | undefined>();
  let closed = false;
  return {
    show({ id, title, body, route }: SystemNotification): void {
      if (closed || kept.has(id)) return;
      const notification = options.watching() ? undefined : options.create({ title, body });
      kept.set(id, notification);
      const [oldest] = kept.keys();
      if (kept.size > KEPT) kept.delete(oldest!);
      if (!notification) return;
      const release = () => {
        if (kept.has(id)) kept.set(id, undefined);
      };
      notification.on('click', () => {
        release();
        if (!closed) options.open(route);
      });
      notification.on('close', release);
      notification.on('failed', release);
      notification.show();
    },
    dispose(): void {
      closed = true;
      for (const notification of kept.values()) notification?.close();
      kept.clear();
    }
  };
}
