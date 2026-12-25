import type { DesktopServiceGate } from '@keeco/plugins/composition/bindings/personal.desktop';
export type {
  DesktopPluginUse,
  DesktopPluginGate
} from '@keeco/plugins/composition/bindings/personal.desktop';
import type { desktopNativePorts } from '@keeco/plugin-metadata/host';
import { shippedDeclaration, type Composition } from '@keeco/plugins/composition';
import { hostOperatingSystem, readHostBundle, supportsHostPlatform } from './builtin-bundles.js';
import { desktopProviders, systemFactories } from './desktop-system-factories.generated.js';
import type { LocalHostKeyChannel } from './local-entry.js';
import type { LocalPluginAdmission } from './local-plugin-authority.js';
import { PluginUnavailableError } from './plugin-errors.js';

type Owner = { ownerId: string; deviceId: string; userId: string; tenantId: string };
const platforms = ['macos', 'windows', 'linux'] as const;
type Platform = (typeof platforms)[number];
type Domain = keyof typeof systemFactories;
type Provider = (typeof desktopNativePorts)[number];
type Cleanup = () => void | Promise<void>;

interface DesktopHost {
  platform: string;
  composition: Composition;
  channel: LocalHostKeyChannel | undefined;
  nativeComputer: boolean;
  authority(key: string): LocalPluginAdmission;
  installationId(key: string): string | undefined;
  owner(): Promise<Owner | null>;
}

async function mountProvider(
  host: DesktopHost,
  platform: Platform,
  domain: Domain,
  available: () => Promise<boolean>
) {
  const bundle = await readHostBundle(domain, { deferFileDecoding: true });
  if (!supportsHostPlatform(bundle, platform) || !(await available().catch(() => false))) return;
  const { packageKey, digest } = bundle.supply;
  const operations = new Set(shippedDeclaration(domain).capabilities.map((op) => op.id));
  const authority = host.authority(packageKey);
  const cleanups = new Set<Cleanup>();
  const observers = new Set<() => void>();
  let active: AbortController | undefined;
  let activated = false;
  const changed = () => {
    for (const notify of observers) notify();
  };
  await host.composition.mountAll([
    {
      name: packageKey,
      plugin: systemFactories[domain]({
        active: () => true,
        async probe() {
          if (!(await available())) throw new PluginUnavailableError();
        },
        async activate() {
          const lifetime = new AbortController();
          active = lifetime;
          activated = true;
          changed();
          return async () => {
            if (active !== lifetime) return;
            active = undefined;
            lifetime.abort();
            changed();
            await Promise.all([...cleanups].map(async (cleanup) => cleanup()));
          };
        }
      })
    }
  ]);

  const gate: DesktopServiceGate<Platform> = {
    platform,
    available,
    enabled: () => !!active || (!activated && !host.installationId(packageKey)),
    async acquire(operation) {
      if (!operations.has(operation)) throw new PluginUnavailableError();
      const owner = await host.owner();
      if (!owner) throw new PluginUnavailableError();
      const actor = {
        tenantId: owner.tenantId,
        subjectId: owner.userId,
        subjectKind: 'user' as const
      };
      const binding = await authority.resolve(actor);
      const signal = active?.signal;
      if (
        !signal ||
        !binding ||
        binding.packageKey !== packageKey ||
        binding.packageDigest !== digest
      )
        throw new PluginUnavailableError();
      const assert = async () => {
        if (signal.aborted) throw new PluginUnavailableError();
        await authority.assert(actor, binding);
        const current = await host.owner();
        if (
          signal.aborted ||
          !current ||
          current.ownerId !== owner.ownerId ||
          current.deviceId !== owner.deviceId ||
          current.userId !== owner.userId ||
          current.tenantId !== owner.tenantId
        )
          throw new PluginUnavailableError();
      };
      await assert();
      return { owner, signal, binding, assert };
    },
    onStop(callback) {
      cleanups.add(callback);
      return () => cleanups.delete(callback);
    },
    onChange(callback) {
      observers.add(callback);
      return () => observers.delete(callback);
    }
  };
  return { gate, packageKey, changed };
}

export async function mountDesktopSystemPlugins(host: DesktopHost) {
  const system = hostOperatingSystem(host.platform);
  const platform = platforms.find((name) => name === system);
  const gates: Partial<Record<Exclude<Provider, 'notifications'>, DesktopServiceGate>> & {
    notifications?: DesktopServiceGate<Platform>;
  } = {};
  const offerProbes = new Map<string, () => Promise<boolean>>();
  const refresh = new Map<string, () => void>();
  const channel = host.channel;
  if (channel && platform) {
    const probes: Record<Provider, () => Promise<boolean>> = {
      computer: async () => host.nativeComputer,
      terminal: async () => (await channel.userTerminalsAvailable?.()) === true,
      audio: async () => (await channel.systemAudioAvailable?.()) === true,
      notifications: async () => (await channel.systemNotificationsAvailable?.()) === true
    };
    for (const domain of Object.keys(systemFactories) as Domain[]) {
      const provider = desktopProviders[domain];
      const mounted = await mountProvider(host, platform, domain, probes[provider]);
      if (mounted) {
        if (provider === 'notifications') gates.notifications = mounted.gate;
        else if (platform !== 'linux') gates[provider] = { ...mounted.gate, platform };
        refresh.set(mounted.packageKey, mounted.changed);
        offerProbes.set(domain, probes[provider]);
      }
    }
  }
  return {
    ...gates,
    // Manual installation starts disabled, so Cordis has no activation to announce yet.
    installed: (key: string) => refresh.get(key)?.(),
    offerProbe: (domain: string) => offerProbes.get(domain),
    canUseTool: (id: string) => !id.startsWith('computer.') || gates.computer?.enabled() === true
  };
}
