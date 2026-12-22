import { systemDevicePlugins, type DevicePlugin } from '@keeco/plugins/composition/system-device';
import type { DeviceDomain } from './device-operations.js';
import { shippedDeclaration } from '@keeco/plugins/composition/portable';

// The OS may withhold part of the declared capability set on this phone.
export function mobileDeviceCatalogCopy(
  domain: DeviceDomain,
  actions: readonly string[],
  platform?: 'ios' | 'android',
  singleAttachment = false
): ReturnType<NonNullable<DevicePlugin['catalog']>> {
  const render = systemDevicePlugins[domain]?.catalog;
  if (!render) return;
  const [owner] = shippedDeclaration(domain).platforms ?? [];
  if (platform && platform !== owner) return;
  return render({
    has: (action) => actions.includes(action),
    ios: owner === 'ios',
    singleAttachment
  });
}
