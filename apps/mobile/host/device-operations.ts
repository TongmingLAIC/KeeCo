import type { SideEffect } from '@keeco/contracts';
import {
  mobileDeviceActionPlatforms,
  mobileDeviceActions,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import { hostRosters, shippedDeclaration } from '@keeco/plugins/composition/portable';

export type DeviceDomain = (typeof hostRosters.mobile)[number];
type DeviceOperation = {
  domain: DeviceDomain;
  effect: SideEffect;
  requestable?: readonly string[];
};
export type DeviceOperations = ReadonlyMap<MobileDeviceAction, DeviceOperation>;

/** Device operations are authorized by the installation for the running OS. */
export function readDeviceOperations(platform: 'ios' | 'android' | undefined): DeviceOperations {
  const operations = new Map<MobileDeviceAction, DeviceOperation>();
  if (!platform) return operations;
  for (const domain of hostRosters.mobile) {
    const declaration = shippedDeclaration(domain);
    if (!declaration.platforms?.includes(platform)) continue;
    for (const capability of declaration.capabilities) {
      const action = capability.permissions.find(
        (permission) => permission.resourceType === 'device'
      )?.action;
      if (!action || !Object.hasOwn(mobileDeviceActions, action)) continue;
      const required = mobileDeviceActionPlatforms[action as MobileDeviceAction];
      if (required && required !== platform) continue;
      if (operations.has(action as MobileDeviceAction))
        throw new Error('device_operation_ambiguous');
      let requestable: string[] | undefined;
      if (
        action === 'access.request' ||
        action === 'access.select' ||
        action === 'access.minimum' ||
        action === 'access.expand' ||
        action === 'scope.read' ||
        action === 'scope.write'
      ) {
        const properties = capability.input?.properties;
        const permission =
          action === 'access.request' ||
          action === 'access.select' ||
          action === 'access.minimum' ||
          action === 'access.expand';
        const field =
          properties && typeof properties === 'object'
            ? permission
              ? 'permission' in properties && properties.permission
              : 'domain' in properties && properties.domain
            : undefined;
        const values =
          field && typeof field === 'object' && 'enum' in field ? field.enum : undefined;
        const options = permission
          ? mobileDeviceActions[action].shape.permission
          : mobileDeviceActions['scope.read'].shape.domain;
        requestable = options.array().min(1).parse(values);
      }
      operations.set(action as MobileDeviceAction, {
        domain,
        ...(requestable && { requestable }),
        effect: capability.effect ?? 'external-unknown'
      });
    }
  }
  return operations;
}
