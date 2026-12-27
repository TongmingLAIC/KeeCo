import type { MobileRuntime } from '../../../composition/slots/mobile.runtime.js';
import { trustedRouteEntry } from '@keeco/plugin-platform/composition/portable';
import { RouteError } from '@keeco/contracts/host-route';
import {
  nativeRuntimeModeReadiness,
  runtimeModesRoute,
  type RuntimeModeRouteContext
} from '@keeco/agent-platform/portable';

export default {
  order: 10,
  value: {
    modelEntries(input) {
      const runtimeModes = trustedRouteEntry<RuntimeModeRouteContext>(runtimeModesRoute, {
        payload: input.payload,
        invalid: {
          ok: false,
          status: 400,
          code: 'invalid_request',
          message: '请求内容无效，请检查后重试。'
        },
        failure: input.failure,
        async context() {
          const owner = await input.resolveOwner();
          if (!owner?.scope) throw new RouteError(401, 'E100002', '请先登录。');
          return {
            tenantId: owner.scope.tenantId,
            userId: owner.scope.userId,
            async readiness() {
              return nativeRuntimeModeReadiness(await input.modelAvailable());
            }
          };
        }
      });

      return new Map([[runtimeModesRoute.operation, runtimeModes]]);
    }
  } satisfies MobileRuntime
};
