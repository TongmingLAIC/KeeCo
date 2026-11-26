import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { applicationCatalog } from '../applications/catalog';

export const homeApplicationIds = [
  'agenda',
  'todos',
  'files',
  'knowledge',
  'memory',
  'highlights',
  'whiteboard',
  'agents',
  'matters',
  'automation',
  'market',
  'session',
  'notifications'
] as const satisfies readonly (keyof typeof applicationCatalog)[];
export type HomeApplicationId = (typeof homeApplicationIds)[number];

interface HomeLayout {
  applications: HomeApplicationId[];
  panels: string[];
}

const changed = 'keeco:home-applications';
const keyOf = (subjectId?: string) => `keeco.home-layout.v1:${subjectId ?? 'guest'}`;
const isApplication = (id: unknown): id is HomeApplicationId =>
  typeof id === 'string' && (homeApplicationIds as readonly string[]).includes(id);

function readSnapshot(subjectId?: string): string | null {
  try {
    const layout = localStorage.getItem(keyOf(subjectId));
    if (layout !== null) return layout;
    // Existing shortcut and panel choices are imported on the next explicit save.
    const subject = subjectId ?? 'guest';
    return JSON.stringify({
      applications: parse(localStorage.getItem(`keeco.home-applications.v1:${subject}`)),
      panels: parse(localStorage.getItem(`keeco.home-panel-selection.v1:${subject}`))
    });
  } catch {
    return null;
  }
}
function parse(value: string | null) {
  try {
    return JSON.parse(value ?? 'null');
  } catch {
    return null;
  }
}
function normalize(value: Partial<HomeLayout> | null): HomeLayout {
  return {
    applications: Array.isArray(value?.applications)
      ? [...new Set(value.applications.filter(isApplication))]
      : [],
    panels: Array.isArray(value?.panels)
      ? [...new Set(value.panels.filter((id) => typeof id === 'string' && id.length > 0))]
      : []
  };
}
export function readHomeLayout(subjectId?: string): HomeLayout {
  return normalize(parse(readSnapshot(subjectId)));
}
function setHomeLayout(next: HomeLayout, subjectId?: string) {
  localStorage.setItem(keyOf(subjectId), JSON.stringify(normalize(next)));
  window.dispatchEvent(new Event(changed));
}
export function readHomeApplications(subjectId?: string): HomeApplicationId[] {
  return readHomeLayout(subjectId).applications;
}
export function setHomeApplications(
  applications: readonly HomeApplicationId[],
  subjectId?: string
) {
  setHomeLayout({ ...readHomeLayout(subjectId), applications: [...applications] }, subjectId);
}
function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener('storage', listener);
  };
}
export function useHomeLayout(subjectId?: string) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => readSnapshot(subjectId),
    () => null
  );
  const layout = useMemo(() => normalize(parse(snapshot)), [snapshot]);
  const save = useCallback((next: HomeLayout) => setHomeLayout(next, subjectId), [subjectId]);
  return [layout, save] as const;
}
export function useHomeApplications(subjectId?: string) {
  const [layout] = useHomeLayout(subjectId);
  const save = useCallback(
    (next: readonly HomeApplicationId[]) => setHomeApplications(next, subjectId),
    [subjectId]
  );
  return [layout.applications, save] as const;
}
