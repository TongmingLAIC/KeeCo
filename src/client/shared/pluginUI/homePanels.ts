import { useContext, useSyncExternalStore } from 'react';
import type { HomePanelOwner, SlotPresentation } from '@keeco/client-ui';
import { RegistryContext, UIAvailabilityContext, type UISurfaceRegistry } from './index';

type Entry = ReturnType<UISurfaceRegistry['core']['snapshot']>[number];

export interface HomePanel {
  id: string;
  title: string;
  description?: string;
  /** More than one provider claims this ID; the home reports the conflict once the panel is chosen. */
  conflict: boolean;
  /** Bundled plugin key or installation that registered the panel. */
  pluginKey?: string;
  moduleId?: string;
}

/** The home occurrence one subject is looking at. */
export const homePanelScope = (subjectId?: string) => `home:${subjectId ?? 'guest'}`;

const noSubscribe = () => () => {};
const noVersion = () => 0;

function titleOf(presentation: SlotPresentation) {
  try {
    const title =
      typeof presentation.title === 'function' ? presentation.title() : presentation.title;
    return typeof title === 'string' && title.trim() ? title : '';
  } catch {
    return '';
  }
}

/** Panels that active plugins offer to this home, in registration order. Nothing here mounts a component. */
export function listHomePanels(registry: UISurfaceRegistry, owner: HomePanelOwner): HomePanel[] {
  const handle = registry.hostSlots['home.panel'];
  if (!handle || !registry.core.isLive(handle)) return [];
  const offered = (entry: Entry) => {
    try {
      return (
        'source' in entry.value &&
        !entry.value.signal.aborted &&
        (!entry.value.matches || entry.value.matches(owner))
      );
    } catch {
      return false;
    }
  };
  const candidates = registry.core
    .snapshot()
    .filter((entry) => entry.name === 'home.panel' && entry.presentation && offered(entry));
  const panels: HomePanel[] = [];
  for (const id of new Set(candidates.map((entry) => entry.id))) {
    let entries: readonly Entry[];
    let conflict = false;
    try {
      entries = registry.core.select(handle, {
        eligible: (entry) => entry.id === id && offered(entry)
      });
    } catch {
      conflict = true;
      entries = candidates.filter((entry) => entry.id === id);
    }
    const presentation = entries[0]?.presentation;
    const source = entries[0]?.source;
    const title = presentation ? titleOf(presentation) : '';
    const pluginKey = source?.bundledPluginKey ?? source?.installationId;
    if (title)
      panels.push({
        id,
        title,
        conflict,
        ...(presentation?.description ? { description: presentation.description } : {}),
        ...(pluginKey ? { pluginKey } : {}),
        ...(source?.moduleId ? { moduleId: source.moduleId } : {})
      });
  }
  return panels;
}

/** Panels the active plugins offer to one home; empty until the host has applied plugin state. */
export function useHomePanels(owner: HomePanelOwner): HomePanel[] {
  const registry = useContext(RegistryContext);
  const availability = useContext(UIAvailabilityContext);
  useSyncExternalStore(
    registry?.core.subscribe ?? noSubscribe,
    registry?.core.version ?? noVersion
  );
  if (!registry || (availability && !availability.ready)) return [];
  return listHomePanels(registry, owner);
}
