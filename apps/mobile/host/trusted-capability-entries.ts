import { mobileCapabilityPayloads } from '@keeco/contracts/mobile-capability';
import { RouteError } from '@keeco/contracts/host-route';
import {
  permissionActivityRoute,
  type CapabilityPermissions,
  type PermissionActivityRouteContext
} from '@keeco/execution-plane/harness-portable';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import { trustedRouteEntry } from './trusted-route-entry.js';

/** Read the owner's authorization activity. The ABI never supplies an actor. */
export function buildTrustedCapabilityEntries(
  resolvePermissions: () => Promise<CapabilityPermissions | null>,
  resolveOwner: () => Promise<TrustedLocalOwnerView | null>
): Map<string, TrustedEntryHandler> {
  const retired = {
    ok: false,
    status: 410,
    code: 'capability_settings_retired',
    message: '此接口已退役。'
  };
  const actor = async () => {
    const owner = await resolveOwner();
    if (!owner?.scope) throw new RouteError(401, 'authentication_required', '请重新打开 KeeCo。');
    return owner.scope.userId;
  };
  const entries = new Map<string, TrustedEntryHandler>(
    Object.keys(mobileCapabilityPayloads).map((operation) => [
      operation,
      async () => {
        try {
          await actor();
          return retired;
        } catch (error) {
          if (!(error instanceof RouteError)) throw error;
          return { ok: false, status: error.status, code: error.code, message: error.message };
        }
      }
    ])
  );
  entries.set(
    permissionActivityRoute.operation,
    trustedRouteEntry<PermissionActivityRouteContext>(permissionActivityRoute, {
      payload: mobileCapabilityPayloads['permission.activity.list'],
      invalid: {
        ok: false,
        status: 400,
        code: 'invalid_permission_activity_request',
        message: '权限记录查询无效。'
      },
      failure: () => ({
        ok: false,
        status: 409,
        code: 'permission_activity_unavailable',
        message: '暂时无法读取权限记录。'
      }),
      async context() {
        const permissions = await resolvePermissions();
        const userId = await actor();
        if (!permissions) throw new RouteError(503, 'execution_unavailable', '执行服务暂不可用。');
        return { permissions, actor: () => userId };
      }
    })
  );
  return entries;
}
