import { materialSection } from './MaterialsNavigation';

/**
 * The materials surface retired into the session window's materials main tab
 * (2026-12 四栏布局): these two helpers translate between legacy /files and
 * /knowledge|/memory|/highlights deep links and the session address, the way
 * marketPanel.ts did for /market and /projects did in the earlier phases.
 */

const materialTabSections = new Set([
  'self',
  'local',
  'templates',
  'tenant',
  'all',
  'knowledge',
  'memory',
  'highlights',
  'meetings',
  'sources'
]);

/** Where a legacy materials link lands: the session route carrying ?materials=. */
export function materialsPanelHref(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  const section = materialSection(pathname, search);
  params.set('materials', materialTabSections.has(section) ? section : 'self');
  return '/session?' + params.toString();
}

/** A materials deep link the session window's materials main tab honors in place. */
export function materialsPanelRequest(search: string): { section: string } | null {
  const params = new URLSearchParams(search);
  const section = params.get('materials');
  if (!section || !materialTabSections.has(section)) return null;
  return { section };
}
