import type { MobileRuntime } from '../../../composition/slots/mobile.runtime.js';
import { trustedRouteEntry, refused } from '@keeco/plugin-platform/composition/portable';
import { RouteError } from '@keeco/contracts/host-route';
import {
  accountResourceRoute,
  requestAccountResource,
  type AccountResourceRouteContext
} from '../flow/index.js';

export default {
  order: 10,
  value: {
    resourceEntries(input) {
      return new Map([
        [
          accountResourceRoute.operation,
          trustedRouteEntry<AccountResourceRouteContext>(accountResourceRoute, {
            payload: {
              safeParse: (raw) =>
                raw && typeof raw === 'object' && !Array.isArray(raw)
                  ? { success: true, data: raw as Record<string, unknown> }
                  : { success: false }
            },
            invalid: refused(new RouteError(400, 'invalid_resource_request', '资源请求格式无效。')),
            failure(error) {
              throw error;
            },
            async context() {
              if (!(await input.resolveOwner())) throw input.unauthenticated();
              return {
                request: (command) =>
                  requestAccountResource(
                    {
                      ...input.services(),
                      owner: async () => (await input.resolveOwner())?.ownerId ?? null
                    },
                    command
                  )
              };
            }
          })
        ]
      ]);
    }
  } satisfies MobileRuntime
};
