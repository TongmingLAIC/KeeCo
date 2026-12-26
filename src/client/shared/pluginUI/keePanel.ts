export const keePanelViews = [
  'overview',
  'items',
  'activity',
  'follow-up',
  'memory',
  'settings'
] as const;

export type KeePanelSinkView = (typeof keePanelViews)[number];

export interface KeeHomeSession {
  /** The resident agent's one protected conversation. */
  homeSessionId?: string;
  /** Binding lifecycle: 'active' | 'paused'. */
  residentStatus?: string;
}

export interface SessionKeeHome {
  useKeeHomeSession(enabled?: boolean): KeeHomeSession;
}

/**
 * The KeeBot auxiliary views retired into the session window's KeeBot main
 * tab: these two helpers translate between legacy /kee deep links and the
 * session address, the way the market and materials codecs did. Module
 * boundary sink: plugin modules call these instead of reaching host modules.
 */

/** Where a legacy /kee link lands: the session route carrying ?kee=<view>. */
export function keePanelHref(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.set('kee', keePanelValue(params.get('view')));
  params.delete('view');
  return '/session?' + params.toString();
}

/** A KeeBot deep link the session window's KeeBot main tab honors in place. */
export function keePanelRequest(search: string): { view: KeePanelSinkView } | null {
  const params = new URLSearchParams(search);
  if (!params.has('kee')) return null;
  return { view: keePanelValue(params.get('kee')) };
}

function keePanelValue(value: string | null): KeePanelSinkView {
  if (value === 'session') return 'overview';
  return keePanelViews.find((key) => key === value) ?? 'overview';
}
