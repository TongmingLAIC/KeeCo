/**
 * Request identity policy for the Web host: which peers are loopback, which
 * route families require a session, and which transport paths carry their own
 * proof. Data only — the composition root wires the enforcement hooks.
 */

import loginProviders, {
  type WebLoginProvider
} from '@keeco/plugins/composition/bindings/web.login';

export const webLoginProviders: readonly WebLoginProvider[] = loginProviders;
const ids = new Set<string>();
for (const { provider, mode, complete } of webLoginProviders) {
  if (!/^[a-z][a-z0-9-]*$/.test(provider) || ids.has(provider) || (complete && mode !== 'browser'))
    throw new Error('Invalid web login provider: ' + provider);
  ids.add(provider);
}

export const isLoopbackAddress = (address: string | undefined): boolean =>
  address === '127.0.0.1' ||
  address === '::1' ||
  address === '::ffff:127.0.0.1' ||
  address === undefined;

// New business routes inherit the session guard. Only registered routes that are
// public or verify their own credential may opt out of their namespace.
export const PROTECTED_API_PREFIXES: readonly string[] = [
  '/api/v1',
  '/api/self/v1',
  '/api/center/v1',
  '/api/runtime',
  '/prometheus'
];

const independentRoutes = new Set([
  'GET /api/v1/system',
  'GET /api/v1/connection-instance',
  'GET /api/self/v1/files/render-html',
  'GET /api/self/v1/asr-stream',
  'GET /api/v1/me',
  'GET /api/center/v1/me',
  'GET /api/self/v1/profile',
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/active',
  'POST /api/v1/auth/logout',
  'POST /api/center/v1/auth/logout',
  'GET /api/v1/auth/management-session',
  'POST /api/v1/auth/management-session',
  'DELETE /api/v1/auth/management-session',
  'POST /api/v1/auth/management-session/:key',
  'POST /api/center/v1/auth/email-otp/send',
  'POST /api/center/v1/auth/email-otp/verify',
  'POST /api/center/v1/auth/forgot-password',
  ...webLoginProviders.flatMap(({ provider, complete }) => [
    ...(complete ? [`POST /api/center/v1/auth/${provider}/complete`] : []),
    `GET /api/center/v1/auth/${provider}/config`,
    `GET /api/center/v1/auth/${provider}/authorize`,
    `POST /api/center/v1/auth/${provider}/callback`
  ]),
  // Status receipts must survive erasure of the account and its sessions.
  'GET /api/v1/account/deletion-status',
  'GET /api/v1/account/closure-status',
  'POST /api/v1/interactions/node-pairings/consume',
  'POST /api/v1/account-claims/materials/:materialId/consume',
  'POST /api/v1/delegation-orders',
  'POST /api/v1/delegation-orders/:orderKey/cancel',
  'POST /api/v1/delegation-orders/:orderKey/renew',
  'GET /api/v1/delegation-orders/:orderKey/receipt',
  'GET /api/v1/delegation-orders/:orderKey/result'
]);

/** Match Fastify's registered template, never a caller-controlled parameter or query. */
export function requiresWebSession(method: string, route: string): boolean {
  if (!PROTECTED_API_PREFIXES.some((prefix) => route === prefix || route.startsWith(`${prefix}/`)))
    return false;
  return !independentRoutes.has(`${method === 'HEAD' ? 'GET' : method} ${route}`);
}

export const CONNECTION_PUBLIC_PATHS: ReadonlySet<string> = new Set([
  '/api/v1/device-access/authorization/start',
  '/api/v1/device-access/authorization/status',
  '/api/v1/device-access/authorization/cancel',
  '/api/v1/device-access/preview',
  '/api/v1/device-access/identity',
  '/api/v1/device-access/revoke',
  '/api/v1/connectors/devices/pairing/invitations',
  '/api/v1/connectors/devices/pairing/invitations/revoke',
  '/api/v1/connectors/devices/pairing/consume',
  '/api/v1/connectors/devices/credentials/rotate',
  '/api/v1/connectors/devices/credentials/status',
  '/api/v1/connectors/devices/lease',
  '/api/v1/connectors/devices/release'
]);
