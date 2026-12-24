import { projectIdSchema } from '@keeco/contracts';

/** Only known conversation origins may supply the back destination. */
export function sessionReturnPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\\\r\n]/.test(value)) return undefined;
  if (/^\/(?:\?|$)/.test(value)) return value;
  if (value === '/projects') return value;
  const project = /^\/projects\?project=([a-f0-9-]+)$/.exec(value);
  if (project && projectIdSchema.safeParse(project[1]).success) return value;
  if (/^\/automations(?:\/|\?|$)/.test(value)) {
    const url = new URL(value, 'https://keeco.invalid');
    if (url.pathname === '/automations' || url.pathname.startsWith('/automations/')) return value;
  }
  return undefined;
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
