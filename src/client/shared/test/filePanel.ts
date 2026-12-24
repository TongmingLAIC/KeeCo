import { Context } from '@keeco/cordis';
import type { SlotOwner } from '@keeco/client-ui';
import { UISurfaceRegistry } from '@keeco/shared/pluginUI';
import { filePanels } from '@keeco/shared/pluginUI/filePanels';
import type { ComponentType } from 'react';

export function registerFilePanel(
  key: string,
  View: ComponentType<SlotOwner<'files.section'>> = () => null
) {
  const pluginKey = filePanels.find(({ panel }) => panel.key === key)?.panel.pluginKey;
  if (!pluginKey) throw new Error('Unknown runtime file panel: ' + key);
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const dispose = registry.registerSlot(
    root,
    { bundledPluginKey: pluginKey, moduleId: key, version: '1.0.0', generation: 'first' },
    { name: 'files.section', key },
    async () => View
  );
  return { root, registry, dispose };
}
