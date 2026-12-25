import { entityIdSchema } from '@keeco/contracts/interaction/identity';

const marketCategories = [
  'agents',
  'workflows',
  'plugins',
  'skills',
  'mcp',
  'models',
  'creator'
] as const;

const materialSections = new Set([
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

/**
 * The market and materials surfaces retired into the session window's main
 * tabs: these helpers translate between the legacy /market and /files-family
 * deep links and the session address. Module boundary sink: plugin modules
 * call these instead of reaching host modules.
 */

/** Where a legacy /market link lands: the session route carrying ?market=. */
export function marketPanelHref(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  // Assistant messages still link the registry with an exact source/version;
  // they keep their original session handoff instead of the dock panel.
  if (
    pathname === '/market/skills' &&
    params.has('hubAsset') &&
    params.has('hubSource') &&
    params.has('hubVersion')
  ) {
    const session = params.get('hubSession');
    const query = new URLSearchParams();
    for (const key of ['hubAsset', 'hubSource', 'hubVersion']) query.set(key, params.get(key)!);
    if (!session || entityIdSchema.safeParse(session).success)
      return `/session${session ? '/' + session : ''}?${query}`;
  }
  const path = pathname.replace(/\/+$/, '');
  const category =
    marketCategories.find((key) => path === '/market/' + key) ??
    (path === '/market' ? 'plugins' : null) ??
    'plugins';
  const next = new URLSearchParams(params);
  next.set('market', category);
  return '/session?' + next.toString();
}

/** A market deep link the session window's market main tab honors in place. */
export function marketPanelRequest(search: string): { category: string; seed: string } | null {
  const params = new URLSearchParams(search);
  const category = params.get('market');
  if (!category || !marketCategories.includes(category as (typeof marketCategories)[number]))
    return null;
  params.delete('market');
  return { category, seed: params.size ? params.toString() : '' };
}

/** Where a legacy materials link lands: the session route carrying ?materials=. */
export function materialsPanelHref(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  const section = materialPanelSection(pathname, search);
  params.set('materials', materialSections.has(section) ? section : 'self');
  return '/session?' + params.toString();
}

/** A materials deep link the session window's materials main tab honors in place. */
export function materialsPanelRequest(search: string): { section: string } | null {
  const params = new URLSearchParams(search);
  const section = params.get('materials');
  if (!section || !materialSections.has(section)) return null;
  return { section };
}

/** Mirrors the host materialSections.ts mapping for the retired surface roots. */
function materialPanelSection(pathname: string, search: string): string {
  const path = pathname.replace(/\/+$/, '');
  if (path === '/knowledge' || path === '/highlights' || path === '/memory') {
    return path === '/knowledge' ? 'knowledge' : path === '/memory' ? 'memory' : 'highlights';
  }
  if (path === '/meetings' || path === '/sources') return path.slice(1);
  if (path === '/files' || path.startsWith('/files/')) return 'local';
  return 'self';
}
