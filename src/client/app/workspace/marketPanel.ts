import { entityIdSchema } from '@keeco/contracts/interaction/identity';
import { capabilitySections } from './capabilitySections';

/**
 * The market surface retired into the session window's market main tab
 * (2026-12 三栏布局三期): these two helpers translate between legacy /market
 * deep links and the session address, the way /projects did in phase two.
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
  const section =
    capabilitySections.find((item) => pathname === `/market/${item.key}`)?.key ?? 'plugins';
  const next = new URLSearchParams(params);
  next.set('market', section);
  return '/session?' + next.toString();
}

/** A market deep link the session window's market main tab honors in place. */
export function marketPanelRequest(search: string): { category: string; seed: string } | null {
  const params = new URLSearchParams(search);
  const category = params.get('market');
  if (!category || !capabilitySections.some((item) => item.key === category)) return null;
  params.delete('market');
  return { category, seed: params.size ? params.toString() : '' };
}
