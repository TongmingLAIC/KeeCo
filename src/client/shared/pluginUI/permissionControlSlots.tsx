import type { ComponentType } from 'react';
import type { SlotName, SlotOwner } from '@keeco/client-ui';
import type { Binding, TypedBinding } from './index';
import { SlotCore, type SlotHandle } from './slotCore';

type PermissionSlotName = 'session.approval-card' | 'session.composer.permission-level';

/** Registration callback the owning plugin fulfils with its approval views. */
export type PermissionViewRegistrar = <N extends PermissionSlotName>(
  name: N,
  View: ComponentType<SlotOwner<N>>
) => void;

export interface PermissionSlotProvider {
  bundledPluginKey: string;
  moduleId: string;
  version: string;
  register(register: PermissionViewRegistrar): void;
}

let provider: PermissionSlotProvider | undefined;

export function setPermissionSlotViews(views: PermissionSlotProvider) {
  if (provider && provider !== views)
    throw new Error('Permission slot provider already registered');
  provider = views;
}

// These outlets receive live approval callbacks. Keep their registry private to the
// host, including while the account's installable client modules are loading.
function createPermissionSlots() {
  const core = new SlotCore<Binding | TypedBinding>();
  const hostSlots: Partial<Record<SlotName, SlotHandle>> = {};
  if (!provider) return { core, hostSlots };
  const source = Object.freeze({
    bundledPluginKey: provider.bundledPluginKey,
    moduleId: provider.moduleId,
    version: provider.version,
    generation: 'builtin'
  });
  const signal = new AbortController().signal;
  provider.register((name, Component) => {
    const { handle } = core.declare({ name, kind: 'single', scope: 'session-maybe' });
    hostSlots[name] = handle;
    const View = Component as unknown as ComponentType<Record<string, unknown>>;
    core.add({
      token: Symbol(name),
      name,
      id: name,
      order: 0,
      priority: 0,
      legacy: false,
      source,
      value: { id: name, slot: name, generation: 1, source, signal, View, load: async () => View }
    });
  });
  return { core, hostSlots };
}
let slots: ReturnType<typeof createPermissionSlots> | undefined;
export function permissionSlotRegistry() {
  return (slots ??= createPermissionSlots());
}
