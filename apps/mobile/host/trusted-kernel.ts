import { z } from 'zod';
import { RouteError } from '@keeco/contracts/host-route';
import type { CallSource } from '@keeco/harness/kernel';
import type { KernelHost } from '@keeco/plugin-platform/kernel';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import { refused, trustedRouteEntry } from './trusted-route-entry.js';

/** Serves the routes that installed plugins hold right now as bridge operations. */
export function serveKernelEntries(
  routes: KernelHost['routes'],
  entries: Map<string, TrustedEntryHandler>,
  resolveOwner: () => Promise<TrustedLocalOwnerView | null>,
  now: () => number
): void {
  routes.connect({
    add(route) {
      const { operation } = route;
      if (entries.has(operation)) throw new Error(`entry ${operation} belongs to the host`);
      const entry = trustedRouteEntry<CallSource>(route, {
        payload: z
          .record(z.string(), z.unknown())
          .nullish()
          .transform((value) => value ?? {}),
        invalid: refused(new RouteError(400, 'invalid_request', '请求内容无效。')),
        failure: () =>
          refused(new RouteError(500, 'plugin_request_failed', '插件未能完成这次请求。')),
        async context() {
          const owner = await resolveOwner();
          if (!owner) throw new RouteError(401, 'authentication_required', '请先登录。');
          return {
            origin: 'user',
            principal: {
              kind: 'local-owner',
              ownerId: owner.ownerId,
              deviceId: owner.deviceId,
              scope: { tenantId: owner.scope.tenantId, userId: owner.scope.userId },
              proof: {
                kind: 'loopback',
                channel: 'trusted-host',
                verifiedAt: new Date(now()).toISOString()
              }
            }
          };
        }
      });
      entries.set(operation, entry);
      return () => {
        if (entries.get(operation) === entry) entries.delete(operation);
      };
    }
  });
}
