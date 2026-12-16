import type { PluginComponentBinding } from '@keeco/contracts';
import { mobileDeviceHosted, type MobileDeviceAction } from '@keeco/contracts/mobile-device';
import type { TrustedDeviceFacility } from '../src/trusted-device.js';
import type { TrustedPluginRegistry } from './trusted-plugin-registry.js';
import type { DeviceDomain, DeviceOperations } from './device-operations.js';

/** The actions the trusted host answers itself. Signals exist only with the native collector. */
export const hostedDeviceActions = (native: readonly string[]): MobileDeviceAction[] =>
  mobileDeviceHosted.filter(
    (action) => action !== 'signals.read' || native.includes('signals.pull')
  );

export type DeviceBundleAdmission = (
  action: MobileDeviceAction,
  expected?: PluginComponentBinding
) => Promise<() => Promise<void>>;

/** Distinct OS contributions share the real native facility, while each job
 * retains the exact installation/control/resource that admitted its action. */
export async function registerDeviceBundles(
  plugins: TrustedPluginRegistry,
  facility: TrustedDeviceFacility,
  active: () => boolean,
  declared: DeviceOperations
): Promise<DeviceBundleAdmission> {
  const describe = () => {
    if (!active()) throw new Error('device_plugin_unavailable');
    const reply = JSON.parse(facility.call('describe', '{}'));
    if (reply.error || !Array.isArray(reply.value?.actions))
      throw new Error('device_plugin_unavailable');
    const actions = reply.value.actions as string[];
    return [...actions, ...hostedDeviceActions(actions)];
  };
  const domainOf = (action: string) => declared.get(action as MobileDeviceAction)?.domain;
  const hosts = new Map<DeviceDomain, Awaited<ReturnType<TrustedPluginRegistry['register']>>>();
  const actions = describe();
  for (const domain of new Set([...declared.values()].map((operation) => operation.domain))) {
    const operations = actions.filter((action) => domainOf(action) === domain);
    if (!operations.length) continue;
    hosts.set(
      domain,
      await plugins.register(domain, {
        active,
        capabilities: operations.map((action) => 'device.' + action),
        deviceOperations: operations,
        destination: '本机系统界面',
        async probe() {
          if (!describe().some((action) => domainOf(action) === domain))
            throw new Error('device_plugin_unavailable');
        }
      })
    );
  }
  return async (action, expected) => {
    const domain = domainOf(action);
    const host = domain && hosts.get(domain);
    if (!host || !describe().includes(action)) throw new Error('device_plugin_unavailable');
    const use = await host.current();
    if (expected && JSON.stringify(expected) !== JSON.stringify(use.binding))
      throw new Error('device_plugin_changed');
    const pin = JSON.stringify(use.binding),
      ownerId = use.live.ownerId,
      deviceId = use.live.deviceId;
    return async () => {
      if (!describe().includes(action)) throw new Error('device_plugin_unavailable');
      const current = await host.current();
      if (
        current.live.ownerId !== ownerId ||
        current.live.deviceId !== deviceId ||
        JSON.stringify(current.binding) !== pin
      )
        throw new Error('device_plugin_changed');
    };
  };
}
