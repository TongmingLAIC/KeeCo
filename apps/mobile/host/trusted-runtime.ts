import type {
  MobileRuntimeHost,
  MobileRuntimeService
} from '@keeco/plugins/composition/bindings/mobile.runtime';
import {
  openLocalMemoryOwner,
  MemoryCallError,
  memoryCallRoute,
  type MemoryCallReader
} from '@keeco/execution-plane/memory-portable';
import type { TrustedSessionStores } from './trusted-session-entries.js';
import type { CapabilityPermissions } from '@keeco/execution-plane/harness-portable';
import contributions, {
  type MobileRuntime
} from '@keeco/plugins/composition/bindings/mobile.runtime';
import type { MobileEntries, MobileEntry } from '@keeco/plugins/composition/bindings/mobile.host';

export function assembleMobileRuntime(runtime: readonly MobileRuntime[]) {
  const policies = runtime.flatMap(({ toolPolicy }) => (toolPolicy ? [toolPolicy] : []));
  if (policies.length > 1) throw new Error('Duplicate mobile tool policy');
  const mobileToolPolicy = policies[0];
  const devicePolicies = runtime.flatMap(({ deviceDiscovery }) =>
    deviceDiscovery ? [deviceDiscovery] : []
  );
  if (devicePolicies.length > 1) throw new Error('Duplicate mobile device policy');
  const mobileDeviceDiscoveryPolicy = devicePolicies[0];

  function runtimeEntries(open: (extension: MobileRuntime) => MobileEntries | undefined) {
    const result = new Map<string, MobileEntry>();
    for (const extension of runtime) {
      for (const [name, entry] of open(extension) ?? []) {
        if (result.has(name)) throw new Error('Duplicate mobile entry ' + name);
        result.set(name, entry);
      }
    }
    return result;
  }

  const activations = runtime.flatMap((extension) => (extension.open ? [extension.open] : []));
  return { runtimeEntries, mobileToolPolicy, mobileDeviceDiscoveryPolicy, activations };
}
const { runtimeEntries, mobileToolPolicy, mobileDeviceDiscoveryPolicy, activations } =
  assembleMobileRuntime(contributions);
export { runtimeEntries, mobileToolPolicy, mobileDeviceDiscoveryPolicy };

export function runtimeHost(
  options: Pick<
    MobileRuntimeHost,
    'composition' | 'driver' | 'resolveCurrent' | 'selection' | 'createAsyncContext'
  > & {
    stores: TrustedSessionStores;
    permissions(): Pick<CapabilityPermissions, 'identity'> | null;
    calls(): MemoryCallReader | undefined;
  }
) {
  const { composition, driver, resolveCurrent, selection, createAsyncContext, calls, stores } =
    options;
  return {
    composition,
    driver,
    resolveCurrent,
    createAsyncContext,
    ...(selection ? { selection } : {}),
    calls,
    memoryCallRoute,
    MemoryCallError,
    openMemory: (
      input: Pick<Parameters<typeof openLocalMemoryOwner>[0], 'openStore' | 'actor'> & {
        denied(): Error;
      }
    ) =>
      openLocalMemoryOwner({
        ...input,
        runs: stores.runs,
        sessions: stores.sessions,
        projects: stores.projects,
        permissions: {
          identity: async (authentication) => {
            const permissions = options.permissions();
            if (!permissions) throw input.denied();
            return permissions.identity(authentication);
          }
        }
      })
  };
}

export async function openRuntimeServices(options: Parameters<typeof runtimeHost>[0]) {
  const host = runtimeHost(options);
  const services: MobileRuntimeService[] = [];
  for (const open of activations) services.push(await open(host));
  return services;
}
