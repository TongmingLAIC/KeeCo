import { pluginOrigin } from '../plugins/sessionOrigins';

/** Only known conversation origins may supply the back destination. */
export function sessionReturnPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\\\r\n]/.test(value)) return undefined;
  if (/^\/(?:\?|$)/.test(value)) return value;
  return pluginOrigin(value) ? value : undefined;
}


export function mobileNavigationDevice(location: {
  pathname: string;
  search: string;
  state?: { sessionReturnTo?: unknown } | null;
}) {
  const params = new URLSearchParams(location.search);
  if (!location.pathname.startsWith('/session/')) return params.get('homeDevice') ?? '';
  const origin = sessionReturnPath(location.state?.sessionReturnTo);
  return (
    params.get('device') ??
    (origin?.startsWith('/?') ? new URLSearchParams(origin.slice(1)).get('homeDevice') : null) ??
    ''
  );
}
