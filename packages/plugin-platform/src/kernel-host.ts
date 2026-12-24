import type { OwnerScopeRef, Principal } from '@keeco/contracts';
import { KernelRefusal, type KernelPort, type KernelPorts } from '@keeco/harness/kernel';
import type { Notifications } from '@keeco/kernel-api';
import { KernelRoutes } from './kernel-routes.js';
import { KernelTools } from './kernel-tools.js';

export { KernelRoutes, KernelTools };
export type { KernelRouteTarget, ServedRoute } from './kernel-routes.js';
export type { KernelTool, KernelToolTarget } from './kernel-tools.js';

/** Where a host delivers a notification. The owner comes from the Call, never from the plugin. */
export interface KernelNotificationTarget {
  create(
    notification: OwnerScopeRef & {
      sourceKey: string;
      title: string;
      body: string;
      level: string;
      actionLabel: string;
      actionRoute: string;
    }
  ): Promise<unknown>;
}

const notificationOwner = (principal: Principal): OwnerScopeRef => {
  if (principal.kind === 'device' || principal.kind === 'service')
    throw new KernelRefusal('denied', 'A notification needs a person to receive it.');
  return principal.scope;
};

class KernelNotifications implements KernelPort<'notifications'> {
  private target: KernelNotificationTarget | undefined;
  connect(target: KernelNotificationTarget): void {
    if (this.target) throw new Error('kernel notifications are already connected');
    this.target = target;
  }
  open({ entry }: Parameters<KernelPort<'notifications'>['open']>[0]): Notifications {
    const owner = entry.fiber.entry!.options.id;
    return {
      send: async (call, { key, title, body, level = 'info', open }) => {
        if (!this.target)
          throw new KernelRefusal('unavailable', 'Notifications have no store here.');
        if (open && !/^\/(?!\/)/.test(open.route))
          throw new TypeError('A notification opens a page of this application.');
        const { tenantId, userId } = notificationOwner(call.principal);
        await this.target.create({
          tenantId,
          userId,
          sourceKey: `${owner}:${key}`,
          title,
          body,
          level,
          actionLabel: open?.label ?? '',
          actionRoute: open?.route ?? ''
        });
      }
    };
  }
}

/** One per host process. Its stores and registries connect as the host assembles them. */
export class KernelHost {
  readonly tools = new KernelTools();
  readonly routes = new KernelRoutes();
  readonly notifications = new KernelNotifications();
  readonly ports: KernelPorts;
  constructor(offers: readonly ('tools' | 'routes' | 'notifications')[]) {
    this.ports = Object.fromEntries(offers.map((name) => [name, this[name]]));
  }
}
