import type { SideEffect } from '@keeco/contracts';
import { mobileDeviceActions, type MobileDeviceAction } from '@keeco/contracts/mobile-device';
import { hostRosters, shippedDeclaration } from '@keeco/plugins/composition/portable';

export type DeviceDomain = (typeof hostRosters.mobile)[number];
export type DeviceOperations = ReadonlyMap<
  MobileDeviceAction,
  { domain: DeviceDomain; effect: SideEffect }
>;

/** A device action belongs to the plugin whose manifest declares it, with the effect declared
 * there. An action no shipped manifest declares has no owner and cannot be admitted. */
export function readDeviceOperations(): DeviceOperations {
  const operations = new Map<MobileDeviceAction, { domain: DeviceDomain; effect: SideEffect }>();
  for (const domain of hostRosters.mobile)
    for (const capability of shippedDeclaration(domain).capabilities) {
      const action = capability.permissions.find(
        (permission) => permission.resourceType === 'device'
      )?.action;
      if (!action || !Object.hasOwn(mobileDeviceActions, action)) continue;
      if (operations.has(action as MobileDeviceAction))
        throw new Error('device_operation_ambiguous');
      operations.set(action as MobileDeviceAction, {
        domain,
        effect: capability.effect ?? 'external-unknown'
      });
    }
  return operations;
}
