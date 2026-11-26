import { registerPermissionViews } from '@keeco/plugins/permission-control/client';
import type { ComponentType } from 'react';
import type { SlotName } from '@keeco/client-ui';
import type { Binding, TypedBinding } from './index';
import { SlotCore, type SlotHandle } from './slotCore';

// These outlets receive live approval callbacks. Keep their registry private to the
// host, including while the account's installable client modules are loading.
function createPermissionSlots() {
  const core = new SlotCore<Binding | TypedBinding>();
  const hostSlots: Partial<Record<SlotName, SlotHandle>> = {};
  const source = Object.freeze({
    bundledPluginKey: 'keeco.permission-control',
    moduleId: '@keeco/plugins/permission-control/client',
    version: '0.1.0',
    generation: 'builtin'
  });
  const signal = new AbortController().signal;
  registerPermissionViews((name, Component) => {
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
