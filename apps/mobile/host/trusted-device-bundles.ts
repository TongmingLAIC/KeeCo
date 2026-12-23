import { systemUI } from '@keeco/plugins/composition/system-ui';
import { systemDevicePlugins } from '@keeco/plugins/composition/system-device';
import type { PluginComponentBinding } from '@keeco/contracts';
import {
  personalDeviceKinds,
  personalDevicePlugins,
  type PersonalDeviceKind,
  mobileDeviceHosted,
  type MobileDeviceSignalSource,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import type { TrustedDeviceFacility } from '../src/trusted-device.js';
import type { TrustedPluginRegistry } from './trusted-plugin-registry.js';
import type { DeviceDomain, DeviceOperations } from './device-operations.js';

export const folderActions = new Set<string>([
  'folder.grant',
  'folders.read',
  'folder.list',
  'folder.fetch',
  'folder.revoke'
] satisfies MobileDeviceAction[]);

// Older shells keep one global directory list. Never publish those actions to a new host.
export function supportedDeviceActions({
  actions,
  foldersSession
}: {
  actions: readonly string[];
  foldersSession?: boolean;
}) {
  return [
    ...actions.filter((action) => foldersSession === true || !folderActions.has(action)),
    ...mobileDeviceHosted.filter(
      (action) => action !== 'signals.read' || actions.includes('signals.pull')
    )
  ];
}

export type DeviceBundleAdmission = (
  action: MobileDeviceAction,
  expected?: PluginComponentBinding
) => Promise<() => Promise<{ ownerId: string; deviceId: string; binding: PluginComponentBinding }>>;

/** Distinct OS contributions share the real native facility, while each job
 * retains the exact installation/control/resource that admitted its action. */
export async function registerDeviceBundles(
  plugins: TrustedPluginRegistry,
  facility: TrustedDeviceFacility,
  active: () => boolean,
  declared: DeviceOperations,
  revokePublications?: () => void,
  revokeDownloads?: () => void,
  personalSession?: (kind: PersonalDeviceKind, enabled: boolean) => void,
  revokeFolders?: () => void,
  revokeSignals?: (source: MobileDeviceSignalSource | 'inbox') => void | Promise<void>,
  handoffSession?: (domain: DeviceDomain, enabled: boolean) => void
): Promise<DeviceBundleAdmission> {
  const describe = () => {
    if (!active()) throw new Error('device_plugin_unavailable');
    const reply = JSON.parse(facility.call('describe', '{}'));
    if (reply.error || !Array.isArray(reply.value?.actions))
      throw new Error('device_plugin_unavailable');
    return {
      actions: supportedDeviceActions(reply.value),
      multiMail: reply.value.multiMail === true,
      multiPrint: reply.value.multiPrint === true
    };
  };
  const domainOf = (action: string) => declared.get(action as MobileDeviceAction)?.domain;
  const hosts = new Map<DeviceDomain, Awaited<ReturnType<TrustedPluginRegistry['register']>>>();
  const support = describe();
  const { actions } = support;
  for (const domain of new Set([...declared.values()].map((operation) => operation.domain))) {
    const { attachments, handoff } = systemDevicePlugins[domain] ?? {};
    const operations = actions.filter((action) => domainOf(action) === domain);
    if (!operations.length) continue;
    const personal = personalDeviceKinds.find(
      (kind) => personalDevicePlugins[kind] === domain && operations.includes(`${kind}.status`)
    );
    const contributions = systemDevicePlugins[domain]?.actions;
    const releases = new Set(
      operations.map((action) => contributions?.[action as MobileDeviceAction]?.revoke)
    );
    hosts.set(
      domain,
      await plugins.register(domain, {
        active,
        capabilities: operations.map((action) => 'device.' + action),
        deviceOperations: operations,
        ...(systemUI[domain] && { view: systemUI[domain] }),
        ...(attachments && { multipleAttachments: support[attachments] }),
        async activate() {
          if (personal) personalSession?.(personal, true);
          if (handoff) handoffSession?.(domain, true);
          return async () => {
            if (handoff) handoffSession?.(domain, false);
            if (personal) personalSession?.(personal, false);
            for (const release of releases) {
              if (release === 'publications') revokePublications?.();
              else if (release === 'downloads') revokeDownloads?.();
              else if (release === 'folders') revokeFolders?.();
              else if (release) await revokeSignals?.(release);
            }
          };
        },
        destination: '本机系统界面',
        async probe() {
          if (!describe().actions.some((action) => domainOf(action) === domain))
            throw new Error('device_plugin_unavailable');
        }
      })
    );
  }
  await plugins.resumeInstalled();
  return async (action, expected) => {
    const domain = domainOf(action);
    const host = domain && hosts.get(domain);
    if (!host || !describe().actions.includes(action)) throw new Error('device_plugin_unavailable');
    const use = await host.current();
    if (expected && JSON.stringify(expected) !== JSON.stringify(use.binding))
      throw new Error('device_plugin_changed');
    const pin = JSON.stringify(use.binding),
      ownerId = use.live.ownerId,
      deviceId = use.live.deviceId;
    return async () => {
      if (!describe().actions.includes(action)) throw new Error('device_plugin_unavailable');
      const current = await host.current();
      if (
        current.live.ownerId !== ownerId ||
        current.live.deviceId !== deviceId ||
        JSON.stringify(current.binding) !== pin
      )
        throw new Error('device_plugin_changed');
      return { ownerId, deviceId, binding: current.binding };
    };
  };
}
