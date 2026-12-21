import { systemDevicePlugins, type DevicePlugin } from '@keeco/plugins/composition/system-device';
import type { DeviceDomain, DeviceOperations } from './device-operations.js';
import type { DeviceBundleAdmission } from './trusted-device-bundles.js';

type Handoff = NonNullable<DevicePlugin['handoff']>;
type Owner = { ownerId: string; expiresAt: string };
type Binding = {
  handoff: Handoff;
  owner: string | undefined;
  generation: number;
  bind(ownerId?: string, expiresAt?: string, stopped?: boolean): void;
};

/** A cold share may wake an uninstalled offer. Only a live installation can claim it. */
export function deviceHandoffs(input: {
  declared: DeviceOperations;
  supported: ReadonlySet<string>;
  capabilities: Partial<Record<`${Handoff['session']}Session`, boolean>>;
  sessionBinding(operation: `${Handoff['session']}.session`, supported: boolean): Binding['bind'];
  owner(): Owner | undefined;
  now(): number;
  admit?: DeviceBundleAdmission | undefined;
  availability?:
    (() => Promise<(domain: DeviceDomain, installedOnly?: boolean) => boolean>) | undefined;
}) {
  const bindings = new Map<DeviceDomain, Binding>();
  const seen = new Set<string>();
  for (const [action, { domain }] of input.declared) {
    const handoff = systemDevicePlugins[domain]?.handoff;
    if (
      !handoff ||
      handoff.action !== action ||
      !input.supported.has(action) ||
      !input.capabilities[`${handoff.session}Session`]
    )
      continue;
    if (seen.has(handoff.session)) throw new Error('device_handoff_ambiguous');
    seen.add(handoff.session);
    bindings.set(domain, {
      handoff,
      owner: undefined,
      generation: 0,
      bind: input.sessionBinding(`${handoff.session}.session`, true)
    });
  }
  function set(domain: DeviceDomain, enabled: boolean) {
    const entry = bindings.get(domain);
    if (!entry) return;
    entry.generation++;
    const owner = input.owner();
    if (enabled && owner && Date.parse(owner.expiresAt) > input.now()) {
      entry.bind(owner.ownerId, owner.expiresAt);
      entry.owner = owner.ownerId;
    } else {
      entry.owner = undefined;
      // Process disposal and sign-out release a session without changing the user's plugin preference.
      entry.bind(undefined, undefined, !!owner && !enabled);
    }
  }
  return {
    set,
    renew(ownerId?: string, expiresAt?: string) {
      const previous = input.owner();
      for (const entry of bindings.values()) {
        if (
          !ownerId ||
          previous?.ownerId !== ownerId ||
          Date.parse(previous.expiresAt) <= input.now()
        )
          entry.generation++;
        if (
          ownerId &&
          previous?.ownerId === ownerId &&
          entry.owner === ownerId &&
          expiresAt &&
          Date.parse(expiresAt) > input.now() &&
          Date.parse(previous.expiresAt) > input.now()
        ) {
          entry.bind(ownerId, expiresAt);
        } else if (entry.owner || !ownerId) {
          entry.owner = undefined;
          entry.bind();
        }
      }
    },
    async restore() {
      // An account switch or a later plugin transition supersedes a pending catalog read.
      const pending = [...bindings].map(([domain, entry]) => ({
        domain,
        entry,
        generation: ++entry.generation
      }));
      for (const { domain, entry, generation } of pending) {
        const { handoff } = entry;
        let enabled = false;
        try {
          const available = await input.availability?.();
          if (generation !== entry.generation) continue;
          if (available?.(domain, true) && input.admit) {
            const check = await input.admit(handoff.action);
            enabled = (await check()).ownerId === input.owner()?.ownerId;
          } else if (handoff.allowColdStart && available?.(domain)) enabled = true;
        } catch {
          // Failed verification cannot leave an extension with an earlier account's handoff.
        }
        if (generation === entry.generation) set(domain, enabled);
      }
    }
  };
}
