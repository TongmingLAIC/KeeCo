import { useContext, useSyncExternalStore } from 'react';
import { contributionEntries } from './discovery';
import { RegistryContext, UIAvailabilityContext } from './index';
import type { FilePanel } from './resourceNavigation';

export const filePanels = contributionEntries<FilePanel[]>(
  'route.filePanel',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/route.filePanel.ts',
    { eager: true, import: 'default' }
  )
).flatMap(({ order, value }) =>
  value.map((panel) => ({ order, panel, href: '/files?section=' + encodeURIComponent(panel.key) }))
);

export const filePanelOwner = (key: string) => ({ scopeKey: 'files:' + key });
const noSubscribe = () => () => {};
const noVersion = () => 0;

export function useFilePanelAvailability() {
  const registry = useContext(RegistryContext);
  const availability = useContext(UIAvailabilityContext);
  useSyncExternalStore(
    registry?.core.subscribe ?? noSubscribe,
    registry?.core.version ?? noVersion
  );
  return (panel: FilePanel) => {
    if (panel.View) return true;
    const handle = registry?.hostSlots['files.section'];
    if (!registry || !handle || !panel.pluginKey || (availability && !availability.ready))
      return false;
    try {
      return (
        registry.core.select(handle, {
          entryKey: panel.key,
          bundledPluginKey: panel.pluginKey,
          eligible: ({ value }) =>
            'source' in value &&
            !value.signal.aborted &&
            (!value.matches || value.matches(filePanelOwner(panel.key)))
        }).length > 0
      );
    } catch {
      return false;
    }
  };
}

export function useDraftFilePanelHref() {
  const active = useFilePanelAvailability();
  return filePanels.find(({ panel }) => panel.acceptsDraftSources && active(panel))?.href;
}
