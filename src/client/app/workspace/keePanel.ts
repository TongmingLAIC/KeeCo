import { keeView } from '@keeco/plugins/kee/client/workspace';

/**
 * The KeeBot auxiliary views retired into the session window's KeeBot main
 * tab: these two helpers translate between legacy /kee deep links and the
 * session address, the way marketPanel.ts did for /market.
 */

/** Where a legacy /kee link lands: the session route carrying ?kee=<view>. */
export function keePanelHref(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.set('kee', keeView(params.get('view')));
  params.delete('view');
  return '/session?' + params.toString();
}

/** A KeeBot deep link the session window's KeeBot main tab honors in place. */
export function keePanelRequest(search: string): { view: string } | null {
  const params = new URLSearchParams(search);
  if (!params.has('kee')) return null;
  return { view: keeView(params.get('kee')) };
}
