import { expect, it } from 'vitest';
import { MOBILE_NATIVE_OPERATIONS } from '@keeco/contracts/mobile-native-bridge';
import declarations, { type MobileHost } from '@keeco/plugins/composition/bindings/mobile.host';
import contributions, {
  type MobileRuntime
} from '@keeco/plugins/composition/bindings/mobile.runtime';
import { systemFactories } from '../apps/mobile/host/system-factories.generated.js';
import { assembleMobileProfiles } from '../apps/mobile/host/trusted-plugin-registry.js';
import { assembleMobileDiscovery } from '../apps/mobile/host/mobile-device-discovery.js';
import { assembleMobileRuntime } from '../apps/mobile/host/trusted-runtime.js';

const hosts: readonly MobileHost[] = declarations;
const runtime: readonly MobileRuntime[] = contributions;

it.each(hosts)('withdraws $domain and keeps other bridge owners intact', (removed) => {
  const current = assembleMobileProfiles(systemFactories, hosts);
  const remaining = hosts.filter((host) => host !== removed);
  const available = Object.fromEntries(
    Object.entries(systemFactories).filter(([name]) => name !== removed.domain)
  );
  const next = assembleMobileProfiles(available, remaining);
  expect(next.profiles.has(removed.domain)).toBe(false);
  expect(next.sessionStorageDomains).not.toContain(removed.domain);
  expect([...next.reserved.values()]).not.toContain(removed.domain);
  for (const operation of MOBILE_NATIVE_OPERATIONS) {
    for (const kind of ['entry', 'transfer'] as const) {
      const owner = current.mobileEntryOwner(operation, kind);
      expect(next.mobileEntryOwner(operation, kind)).toBe(
        owner === removed.domain ? undefined : owner
      );
    }
  }
  const local = (host: MobileHost) => {
    const mounted = host.local?.open({
      admit: async () => {
        throw new Error('permission_revoked');
      }
    });
    return [...(mounted?.entries.keys() ?? []), ...(host.accountEntries?.(null).keys() ?? [])];
  };
  const handlers = [...next.profiles.values()].flatMap(local);
  for (const entry of local(removed)) expect(handlers).not.toContain(entry);
  if (removed.sessionStorage) expect(next.mobileFeature('sessionStorage')).toBeUndefined();
  if (removed.projectStorage) expect(next.mobileFeature('projectStorage')).toBeUndefined();
  if (removed.notify) expect(next.mobileFeature('notify')).toBeUndefined();
  if (removed.deviceExecution) expect(next.mobileFeature('deviceExecution')).toBeUndefined();
  if (removed.documentReader) expect(next.mobileFeature('documentReader')).toBeUndefined();
  if (removed.accountDirectory) expect(next.mobileFeature('accountDirectory')).toBeUndefined();
  if (removed.decisionSupport) expect(next.mobileFeature('decisionSupport')).toBeUndefined();
});

it.each(runtime.map((service, index) => ({ service, index })))(
  'removes runtime contribution $index without leaving routes or decisions',
  ({ service }) => {
    const next = assembleMobileRuntime(runtime.filter((item) => item !== service));
    if (service.deviceDiscovery) {
      const { mobileDeviceDiscovery, assertRequestedDeviceEntry } = assembleMobileDiscovery(
        next.mobileDeviceDiscoveryPolicy,
        hosts
      );
      const tool = 'device.contacts.read';
      const prompt = '查询联系人';
      expect(mobileDeviceDiscovery(prompt).accepts(tool)).toBe(false);
      expect(() => assertRequestedDeviceEntry(prompt, tool, {})).toThrow(
        'device_policy_unavailable'
      );
    }
    if (service.toolPolicy) expect(next.mobileToolPolicy).toBeUndefined();
    if (service.open) expect(next.activations).not.toContain(service.open);
    const model = {
      payload: { safeParse: () => ({ success: false as const }) },
      failure: (error: unknown): never => {
        throw error;
      },
      resolveOwner: async () => null,
      modelAvailable: async () => false
    };
    const resource = {
      resolveOwner: async () => null,
      unauthenticated: () => new Error('account_required'),
      services(): never {
        throw new Error('connection_unavailable');
      }
    };
    const routes = (entry: MobileRuntime) =>
      entry.modelEntries?.(model) ?? entry.resourceEntries?.(resource);
    const handlers = next.runtimeEntries(routes);
    for (const name of routes(service)?.keys() ?? []) expect(handlers.has(name)).toBe(false);
  }
);

it('rejects ambiguous owners and resolves a replacement from its declaration', () => {
  const host: MobileHost = { domain: 'first', entry: (name) => name === 'read' };
  const replacement: MobileHost = { ...host, domain: 'replacement' };
  const factories = { first: {}, replacement: {} };
  const owners = assembleMobileProfiles(factories, [host, replacement]);
  expect(() => owners.mobileEntryOwner('read', 'entry')).toThrow('Ambiguous mobile entry');
  expect(assembleMobileProfiles(factories, [replacement]).mobileEntryOwner('read', 'entry')).toBe(
    'replacement'
  );
  expect(assembleMobileProfiles({}, []).profiles.size).toBe(0);
});
