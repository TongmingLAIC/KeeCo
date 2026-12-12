import type { LocalHostProofPurpose } from '@keeco/contracts/local-browser-access';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { LocalOwnerStore } from '@keeco/identity';
import { readSessionToken } from './session-auth.js';

const loopback = (address: string) =>
  ['127.0.0.1', '::1', '[::1]'].includes(address.replace(/^::ffff:/, ''));

/** Only the embedding host or the process that spawned the backend can issue a proof. */
export class LocalBootstrapProofs {
  private readonly pending = new Map<string, { expires: number; purpose: LocalHostProofPurpose }>();

  issue(purpose: LocalHostProofPurpose = 'desktop-session'): string {
    const now = Date.now();
    for (const [proof, { expires }] of this.pending) {
      if (expires <= now) this.pending.delete(proof);
    }
    if (this.pending.size >= 64) throw new Error('local_bootstrap_busy');
    const proof = randomBytes(32).toString('base64url');
    this.pending.set(proof, { expires: now + 15_000, purpose });
    return proof;
  }

  consume(proof: string, purpose: LocalHostProofPurpose = 'desktop-session'): boolean {
    const entry = this.pending.get(proof);
    this.pending.delete(proof);
    return entry?.purpose === purpose && entry.expires > Date.now();
  }
}

/** Exact host/origin admission is separate from session authentication. */
export function registerLocalHostAuth(
  app: FastifyInstance,
  options: {
    host: string;
    origin: string;
    additionalOrigins?: readonly string[];
    callbackOrigins?: readonly { origin: string; path: string }[];
    initializeOwner?: (actor: {
      tenantId: string;
      userId: string;
      ownerId: string;
    }) => Promise<void>;
    bootstrapProofs?: Pick<LocalBootstrapProofs, 'consume'>;
    owners: LocalOwnerStore;
    cookie: { name: string; secure: boolean };
  }
) {
  const origin = new URL(options.origin);
  if (!loopback(options.host) || !loopback(origin.hostname))
    throw new Error('local-host requires a loopback listener and origin');
  const origins = [origin, ...(options.additionalOrigins ?? []).map((value) => new URL(value))];
  for (const item of origins) {
    if (
      (!loopback(item.hostname) && item.hostname !== 'localhost') ||
      !['http:', 'https:'].includes(item.protocol) ||
      item.pathname !== '/' ||
      item.search ||
      item.hash ||
      item.username ||
      item.password
    )
      throw new Error('Local origin aliases must be explicit loopback origins');
  }
  const callbacks = (options.callbackOrigins ?? []).map((item) => ({
    ...item,
    url: new URL(item.origin)
  }));
  for (const item of callbacks) {
    if (
      item.url.hostname !== 'localhost' ||
      item.url.protocol !== origin.protocol ||
      item.url.port !== origin.port ||
      item.url.origin !== item.origin ||
      !/^\/integrations\/meeting-agenda\/outlook\/callback$/.test(item.path)
    )
      throw new Error('Invalid native OAuth callback alias');
  }
  const requestOrigin = (request: FastifyRequest) =>
    origins.find((candidate) => candidate.host === request.headers.host) ??
    (request.method === 'GET'
      ? callbacks.find(
          (item) =>
            item.url.host === request.headers.host && request.url.split('?')[0] === item.path
        )?.url
      : undefined);
  const localRequest = (request: FastifyRequest) => {
    const forwarded = request.headers['x-forwarded-for'];
    return (
      loopback(request.socket.remoteAddress ?? '') &&
      requestOrigin(request) !== undefined &&
      !request.headers.forwarded &&
      (!forwarded ||
        (typeof forwarded === 'string' &&
          forwarded.split(',').every((ip) => loopback(ip.trim())))) &&
      (!request.headers.origin || request.headers.origin === requestOrigin(request)?.origin) &&
      (!request.headers['sec-fetch-site'] ||
        request.headers['sec-fetch-site'] === 'same-origin' ||
        request.headers['sec-fetch-site'] === 'none' ||
        (request.method === 'GET' && request.headers['sec-fetch-mode'] === 'navigate'))
    );
  };
  app.addHook('onRequest', async (request, reply) => {
    if (!localRequest(request))
      return reply.code(403).send({ error: { code: 'local_origin_required' } });
  });
  app.get('/api/public/v1/auth-mode', async () => ({ mode: 'local-host' }));
  // One-release transport alias. Both paths create owner sessions, never accounts.
  const initialize = async (owner: { tenantId: string; userId: string; ownerId: string }) => {
    await options
      .initializeOwner?.({ tenantId: owner.tenantId, userId: owner.userId, ownerId: owner.ownerId })
      .catch((error: unknown) =>
        app.log.error({ err: error }, 'Resident Agent initialization failed')
      );
  };
  for (const path of ['/api/v1/auth/local-host', '/api/v1/auth/local-default']) {
    app.post(path, async (request, reply) => {
      reply.header('cache-control', 'no-store');
      if (
        !localRequest(request) ||
        request.headers.origin !== requestOrigin(request)?.origin ||
        request.headers['x-keeco-local-bootstrap'] !== '1'
      )
        return reply.code(403).send({ error: { code: 'local_origin_required' } });
      // Both local UIs establish the same owner session. Admission is enforced
      // by the loopback listener, exact Host/Origin and bootstrap request header.
      // Consume proofs from older desktop clients without requiring their bridge.
      const proof = request.headers['x-keeco-local-proof'];
      if (typeof proof === 'string') options.bootstrapProofs?.consume(proof);
      const existing = readSessionToken(request.headers.cookie, options.cookie.name);
      // Old browser grants used a split cookie at /api. Replace that retired
      // transport with the shared session, without changing the persistent owner.
      const legacyBrowser = existing?.startsWith('browser.');
      if (existing && !legacyBrowser) {
        const active = await options.owners.resolve(existing);
        if (active) {
          await initialize(active.owner);
          return options.owners.view(active.owner);
        }
        if (!(await options.owners.canResume(existing)))
          return reply.code(401).send({
            error: { code: 'local_session_unavailable', message: '本机访问会话不可用。' }
          });
      }
      const result = await options.owners.bootstrap({
        ip: request.ip,
        userAgent: request.headers['user-agent'] ?? null
      });
      const maxAge = Math.max(
        0,
        Math.floor((Date.parse(result.session.expiresAt) - Date.now()) / 1000)
      );
      reply.header('set-cookie', [
        ...(legacyBrowser
          ? [
              `${options.cookie.name}=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0${options.cookie.secure ? '; Secure' : ''}`
            ]
          : []),
        `${options.cookie.name}=${result.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${options.cookie.secure ? '; Secure' : ''}`
      ]);
      await initialize(result.owner);
      return options.owners.view(result.owner);
    });
  }
}
