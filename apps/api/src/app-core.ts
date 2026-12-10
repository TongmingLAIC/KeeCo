import { PluginUnavailableError } from './plugin-errors.js';
import {
  desktopDownloadRoot,
  downloadPublisherPath,
  type DownloadPublisher
} from '@keeco/contracts/download-publisher';
import { registerDevUiProxy, createUpgradeBridge } from './devUi.js';
import { registerHtmlRenderer } from './html-renderer.js';
import { registerDocumentation } from './documentation.js';
import { isServicePath } from './ui.js';
import { hasLocalWebsocketRoute } from './local-websocket.js';
import Fastify, { LogController, type FastifyInstance, type FastifyReply } from 'fastify';
import helmet from '@fastify/helmet';
import compress from '@fastify/compress';
import { existsSync, createReadStream, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SecretsError } from '@keeco/secrets';
import type { LocalRuntimeStatus } from '@keeco/contracts';
import { readSessionToken } from './session-auth.js';
import { registerLocalHostAuth, type LocalBootstrapProofs } from './local-host-auth.js';
import type { SqliteLocalOwnerStore } from '@keeco/identity';
import { registerSessionRoutes, type SessionAuthorityCeilingProvider } from './sessions.js';
import { registerArtifactRoutes } from './artifacts.js';
import { registerReportRoutes, type ReportReadPolicy } from './reports.js';
import {
  SessionService,
  type SessionAdmissionStore,
  type SessionExecutionPort,
  type SessionStore,
  type SessionTitles,
  type SessionServiceOptions
} from '@keeco/plugins/sessions';
import { unavailableSessionRunPorts } from '@keeco/plugins/composition';

/**
 * Shared HTTP base for the personal-local entrypoint (edge-cloud stage A,
 * interfaces.md §7). The PostgreSQL composition root (app.ts) stays untouched;
 * this module exists so the local entry mounts the SAME thin route modules
 * over the SAME neutral ports without importing app.ts and without any
 * `if (pool)` branching. A domain that is not mounted is projected as an
 * honest capability_unavailable refusal, never a placeholder or fake success.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** Local-default actor resolved from the live session cookie by app-core. */
    localActor: LocalActor | null;
  }
}

/** Installation scope authenticated by the host session. Never a cloud account. */
export interface LocalActor {
  readonly tenantId: string;
  readonly userId: string;
  readonly ownerId: string;
}

export interface LocalHttpAppOptions {
  readonly loggingLevel: string;
  readonly downloadPublisher?: DownloadPublisher;
  /** Loopback listener host; local-default auth enforces the boundary. */
  readonly host: string;
  /** The single configured UI origin (loopback). */
  readonly origin: string;
  readonly callbackOrigins?: readonly { origin: string; path: string }[];
  readonly bootstrapProofs?: Pick<LocalBootstrapProofs, 'consume'>;
  readonly cookie: { name: string; secure: boolean };
  /** Live capability projection; closed over by GET /api/v1/system/local-runtime. */
  readonly status: () => LocalRuntimeStatus;
  readonly owners: SqliteLocalOwnerStore;
  /**
   * Lazy singleton actor: resolves the host's default {tenantId, userId} once
   * the default account exists (after first bootstrap); null before that.
   * A live session IS that actor — per request only token liveness is checked.
   */
  readonly resolveActor: () => Promise<LocalActor | null>;
  /**
   * UI static root (A05 desktop protocol): present ⇒ GET / and unmatched
   * non-/api GETs serve the SPA (index.html fallback, no directory listing,
   * /assets/* hashed files immutable). Absent ⇒ the historical JSON 404s —
   * a host without a built client reports honestly instead of guessing paths.
   */
  readonly staticRoot?: string;
  readonly documentationDirectory?: string;
  readonly devUi?: { upstream: string; additionalOrigins: readonly string[] };
}

export async function createLocalHttpApp(options: LocalHttpAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      options.loggingLevel === 'silent'
        ? false
        : {
            level: options.loggingLevel,
            redact: [
              'req.headers.authorization',
              'req.headers.cookie',
              'req.headers["x-keeco-local-proof"]',
              'req.headers["sec-websocket-protocol"]',
              'res.headers["set-cookie"]'
            ]
          },
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => newEntityId(),
    requestIdHeader: false,
    bodyLimit: 65536,
    forceCloseConnections: true,
    routerOptions: { maxParamLength: 256 },
    requestTimeout: 15000,
    keepAliveTimeout: 5000
  });
  // Compress JSON/text responses only: the custom type regex replaces the
  // plugin default, which also matched octet-stream. text/event-stream never
  // matches and the mime-db fallback marks it non-compressible, so SSE stays
  // unbuffered; binaries (images, archives, attachment downloads) fail both
  // checks and pass through untouched. 206/Content-Range responses are
  // skipped by the plugin itself. The await matters: @fastify/compress wires
  // compression through an onRoute hook, so the registration must settle
  // BEFORE the first route mounts. Mirrors apps/api/src/app.ts.
  await app.register(compress, {
    threshold: 1024,
    customTypes: /^text\/(?!event-stream)|(?:\+|\/)json(?:;|$)/u
  });
  // The personal-local entry serves the same built SPA as the Web composition
  // root, so it carries the same defensive headers. Without this the loopback
  // origin answered every page with no CSP, no MIME-sniffing guard and no frame
  // policy, leaving the trusted local page one injected <script> away from
  // arbitrary code execution. Helmet's HTTPS-only defaults (HSTS and
  // upgrade-insecure-requests) are dropped: the Node origin is plain HTTP and a
  // TLS edge may add them. Mirrors apps/api/src/app.ts.
  const devUi = options.devUi ? new URL(options.devUi.upstream) : undefined;
  app.register(helmet, {
    strictTransportSecurity: false,
    contentSecurityPolicy: {
      directives: {
        styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
        fontSrc: ["'self'", 'data:', 'https://cdn.jsdelivr.net'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        // The SPA reads the public release catalog without credentials.
        connectSrc: [
          "'self'",
          ...(options.downloadPublisher ? [desktopDownloadRoot(options.downloadPublisher)] : []),
          ...(devUi ? [`ws://${devUi.host}`, `wss://${devUi.host}`] : [])
        ],
        workerSrc: ["'self'", 'blob:'],
        // Shiki compiles its bundled WebAssembly in a worker. This permits WASM
        // only; JavaScript eval remains forbidden in both profiles.
        scriptSrc: ["'self'", "'wasm-unsafe-eval'", ...(devUi ? ["'unsafe-inline'"] : [])],
        upgradeInsecureRequests: null
      }
    }
  });
  app.get(downloadPublisherPath, async () => ({ publisher: options.downloadPublisher ?? null }));
  app.decorateRequest('localActor', null);
  // The shared route modules read these via the session-auth augmentation;
  // on the local app they stay null (no account authentication tier).
  app.decorateRequest('sessionPrincipal', null);
  app.decorateRequest('accountPrincipal', null);
  registerLocalHostAuth(app, {
    host: options.host,
    origin: options.origin,
    ...(options.callbackOrigins ? { callbackOrigins: options.callbackOrigins } : {}),
    ...(options.devUi ? { additionalOrigins: options.devUi.additionalOrigins } : {}),
    ...(options.bootstrapProofs ? { bootstrapProofs: options.bootstrapProofs } : {}),
    owners: options.owners,
    cookie: options.cookie
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    const pathname = request.url.split('?')[0]!;
    const token = readSessionToken(request.headers.cookie, options.cookie.name);
    const session = token
      ? await options.owners.resolve(token).catch((error: unknown) => {
          if (
            error instanceof SecretsError &&
            [
              'secret_key_locked',
              'secret_key_missing',
              'secret_key_unsupported',
              'secret_key_unavailable'
            ].includes(error.code)
          ) {
            throw Object.assign(new Error('local_host_key_unavailable'), {
              statusCode: 503,
              applicationPublicMessage: '本机密钥库暂不可用，请解锁或恢复后重试'
            });
          }
          throw error;
        })
      : null;
    request.localActor = session?.owner ?? null;
    // Business surfaces require a live local session. The bootstrap route
    // protects itself (origin + header + stale-cookie checks inside
    // registerLocalDefaultAuth); auth-mode and the capability status stay
    // reachable pre-login because the UI needs them to decide what to show.
    const publicPath =
      pathname === downloadPublisherPath ||
      pathname === '/api/public/v1/branding' ||
      pathname === '/api/public/v1/telemetry/rum' ||
      pathname === '/api/public/v1/auth-mode' ||
      pathname === '/api/v1/auth/local-host' ||
      pathname === '/api/v1/auth/local-default' ||
      pathname === '/api/v1/system/local-runtime';
    // Connection-transport surfaces (interfaces.md §9.3) authenticate through
    // their OWN presented proofs inside the identity port: the pairing consume
    // route proves with the invitation code + device key (a brand-new device
    // has no session yet), credential status with the device key, and the
    // connection lease/release routes with the thin transport token. The port
    // is the sole authority for those proofs — the cookie gate must not run
    // first.
    const publicConnectionPath =
      pathname === '/api/v1/connectors/devices/pairing/invitations' ||
      pathname === '/api/v1/connectors/devices/pairing/invitations/revoke' ||
      pathname === '/api/v1/connectors/devices/pairing/consume' ||
      pathname === '/api/v1/connectors/devices/credentials/rotate' ||
      pathname === '/api/v1/connectors/devices/credentials/status' ||
      pathname === '/api/v1/connectors/devices/lease' ||
      pathname === '/api/v1/connectors/devices/release';
    // Delegation transport (§9.6): a paired initiator arrives with an
    // `Authorization: Bearer <deviceKey>` credential and no local cookie —
    // the route layer's deviceSubjects judge (or its honest 401/403) is the
    // authority, so the cookie gate must not preempt it. The exemption is
    // EXACT: it exists only while the transport routes are actually mounted
    // (host injected an execution port), so an absent surface keeps answering
    // the hook's 401/404, never a fake exemption.
    const publicDelegationPath =
      pathname.startsWith('/api/v1/delegation-orders') &&
      app.hasRoute({ method: 'POST', url: '/api/v1/delegation-orders' });
    if (
      !publicPath &&
      !publicConnectionPath &&
      !publicDelegationPath &&
      pathname.startsWith('/api/') &&
      !request.localActor
    )
      return reply
        .header('x-keeco-local-session', 'required')
        .header('x-keeco-local-auth', 'local-host')
        .code(401)
        .send({
          error: {
            code: 'AUTHENTICATION_REQUIRED',
            message: 'Authentication required',
            requestId: request.id
          }
        });
  });
  app.addHook('onSend', async (_request, reply, payload) => {
    if (String(reply.getHeader('content-type')).startsWith('text/html'))
      reply.header('cache-control', 'no-store');
    return payload;
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof PluginUnavailableError)
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.pluginPublicMessage, requestId: request.id }
      });
    // The owner authority rejects suspended backing identities both during
    // cookie resolution and bootstrap. Preserve that denial without replacing
    // the owner or suggesting that a fresh access session would authorize it.
    if (error instanceof Error && error.message === 'local_owner_inactive')
      return reply.code(403).send({
        error: {
          code: 'local_owner_inactive',
          message: '本机所有者当前不可用。',
          requestId: request.id
        }
      });
    const candidate =
      error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
    const declaredMessage =
      error instanceof Error && 'applicationPublicMessage' in error
        ? error.applicationPublicMessage
        : undefined;
    // Only the application's explicit denial, stale-state and unavailable
    // failures carry public text. A marker never makes internal errors public.
    const publicMessage =
      (candidate === 403 || candidate === 409 || candidate === 503) &&
      typeof declaredMessage === 'string' &&
      declaredMessage.trim().length > 0
        ? declaredMessage
        : null;
    const statusCode =
      publicMessage !== null && candidate === 503
        ? 503
        : typeof candidate === 'number' &&
            Number.isInteger(candidate) &&
            candidate >= 400 &&
            candidate < 500
          ? candidate
          : 500;
    app.log.error(
      {
        requestId: request.id,
        statusCode,
        url: request.url.split('?')[0],
        // A 500 with no stack is undebuggable from logs alone; pino serializers
        // emit message + stack for Error instances.
        err: error
      },
      'Request failed'
    );
    reply.code(statusCode).send({
      error: {
        code:
          statusCode === 500
            ? 'INTERNAL_ERROR'
            : statusCode === 503
              ? 'SERVICE_UNAVAILABLE'
              : 'INVALID_REQUEST',
        message:
          publicMessage ??
          (statusCode === 500 ? 'Request could not be completed' : 'Invalid request'),
        requestId: request.id
      }
    });
  });
  app.setNotFoundHandler((request, reply) => {
    // SPA fallback (A05 desktop protocol): a GET that matched no route and is
    // not a service path serves index.html when a static root is configured —
    // everything else keeps the honest JSON 404.
    if (staticRoot !== null && request.method === 'GET') {
      const pathname = safeDecodePath(request.url);
      if (pathname !== null && !isServicePath(pathname)) {
        return serveStatic(reply, pathname, true);
      }
    }
    return reply
      .code(404)
      .send({ error: { code: 'NOT_FOUND', message: 'Route not found', requestId: request.id } });
  });
  registerHtmlRenderer(app);
  app.get('/api/v1/system/local-runtime', async () => options.status());
  // Health probes (A05 desktop startup protocol; same shape as the cloud
  // entrypoint's): live is process liveness, ready consults the capability
  // projection — a composition that cannot even answer its own status must
  // not report ready. Both are public (outside the /api/ auth gate) exactly
  // like the cloud's, and carry no paths, secrets or identifiers.
  app.get('/health/live', async () => ({ status: 'alive' }));
  app.get('/health/ready', async (_request, reply) => {
    try {
      await options.status();
      return { ready: true, database: 'sqlite', release: 'unknown' };
    } catch {
      return reply.code(503).send({ ready: false, database: 'sqlite', release: 'unknown' });
    }
  });

  /**
   * Decode a request path for static matching; a malformed escape sequence is
   * a 404 (the client sent garbage), never a thrown URIError.
   */
  const safeDecodePath = (url: string): string | null => {
    const raw = url.split('?')[0] ?? url;
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  };

  // ---- UI static serving (zero-dependency: fs + an extension map) ----------
  let staticRoot: string | null = null;
  let indexHtml: string | null = null;
  if (options.documentationDirectory) {
    const directory = options.documentationDirectory;
    app.register(async (docs) => {
      await registerDocumentation(docs, directory, (request) => Boolean(request.localActor));
    });
  }
  if (options.staticRoot && !options.devUi) {
    staticRoot = resolve(options.staticRoot);
    indexHtml = existsSync(join(staticRoot, 'index.html')) ? join(staticRoot, 'index.html') : null;
    if (indexHtml === null) {
      // Configured but empty/incomplete: refuse to guess — no static surface.
      staticRoot = null;
      app.log.warn('staticRoot configured but index.html missing; UI not served');
    }
  }
  const CONTENT_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.map': 'application/json'
  };
  /**
   * Serve one file from the static root. `fallback=true` (SPA mode) serves
   * index.html for anything that is not a real file — client-side routing
   * owns the path space. Traversal is impossible: the resolved path must
   * stay INSIDE the root; directories never list (a directory "falls back"
   * or 404s). Vite-hashed /assets/* are immutable; everything else revalidates.
   */
  const serveStatic = (reply: FastifyReply, pathname: string, fallback: boolean): FastifyReply => {
    if (staticRoot === null || indexHtml === null) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
    const relative = pathname.replace(/^\/+/, '');
    const candidate = resolve(staticRoot, relative);
    if (candidate !== staticRoot && !candidate.startsWith(staticRoot + sep)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
    let filePath: string | null = null;
    const stats = existsSync(candidate) ? statSync(candidate) : null;
    if (stats?.isFile()) filePath = candidate;
    else if (fallback) filePath = indexHtml;
    if (filePath === null) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
    const type = CONTENT_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    reply.header('content-type', type);
    reply.header(
      'cache-control',
      filePath.startsWith(staticRoot + sep + 'assets' + sep)
        ? 'public, max-age=31536000, immutable'
        : 'no-cache'
    );
    return reply.send(createReadStream(filePath));
  };
  let uiBridge: ReturnType<typeof createUpgradeBridge> | undefined;
  if (options.devUi) {
    const upstream = new URL(options.devUi.upstream);
    registerDevUiProxy(app, upstream);
    const bridge = createUpgradeBridge(upstream);
    uiBridge = bridge;
    app.addHook('preClose', async () => {
      await bridge.close();
    });
  }
  // Node leaves upgraded sockets outside HTTP closeAllConnections(). Every
  // upgrade must have an owner or be rejected, including static desktop hosts.
  const upgradedSockets = new Set<import('node:stream').Duplex>();
  app.addHook('preClose', async () => {
    for (const socket of upgradedSockets) socket.destroy();
    upgradedSockets.clear();
  });
  app.server.on('upgrade', (request, socket, head) => {
    upgradedSockets.add(socket);
    socket.once('close', () => upgradedSockets.delete(socket));
    // Auth refusals may finish before the WebSocket plugin's onRequest hook.
    // Their raw upgraded sockets still need half-close and shutdown ownership.
    socket.once('end', () => socket.destroy());
    const path = (request.url ?? '/').split('?')[0]!;
    if (hasLocalWebsocketRoute(app, path) && app.hasRoute({ method: 'GET', url: path })) return;
    if (uiBridge && !isServicePath(path)) uiBridge.handle(request, socket, head);
    else socket.destroy();
  });
  if (staticRoot !== null) {
    app.get('/*', (request, reply) => {
      const pathname = safeDecodePath(request.url);
      // Unknown service paths, including documentation assets, keep their 404.
      if (pathname === null || isServicePath(pathname)) {
        return reply.code(404).send({
          error: { code: 'NOT_FOUND', message: 'Route not found', requestId: request.id }
        });
      }
      return serveStatic(reply, pathname, true);
    });
  }
  return app;
}

export interface LocalSessionRouteOptions {
  readonly scenarioSkills?: import('./sessions.js').SessionRouteOptions['scenarioSkills'];
  readonly onRoutesReady?: (options: import('./sessions.js').SessionRouteOptions) => void;
  readonly commandPlugins?: import('./sessions.js').SessionRouteOptions['commandPlugins'];
  readonly compactAutomatically?: import('./sessions.js').SessionRouteOptions['compactAutomatically'];
  readonly context?: import('./sessions.js').SessionRouteOptions['context'];
  readonly automationSessions?: import('./sessions.js').SessionRouteOptions['automationSessions'];
  readonly nativeSources?: import('./sessions.js').SessionRouteOptions['nativeSources'];
  readonly projects?: import('@keeco/plugins/sessions').ProjectRepository;
  readonly store: SessionStore;
  readonly admission: SessionAdmissionStore;
  /** A1: the unavailable port (structured refusals). A2: the real ledger port. */
  readonly execution?: SessionExecutionPort;
  readonly workspaceId: string;
  /** E-CEIL: typed ceiling facts provider; absent = hand-built ceiling. */
  readonly authorityCeiling?: SessionAuthorityCeilingProvider;
  /**
   * A04 request 15c (A2 session execution lane, 2026-10-18): fired after a
   * session input is durably accepted, so the composition's session loop
   * claims it immediately instead of waiting its pump interval. The entry
   * wires it to the loop's kick; absent keeps SessionService's own no-op —
   * A1 hosts and the two existing test mounts are unchanged.
   */
  readonly kick?: () => void;
  readonly titles?: SessionTitles;
  readonly onInputAccepted?: SessionServiceOptions['onInputAccepted'];
  /**
   * Task8 §4: current Sessions application authorization. Absent keeps the
   * original Session authority only (a composition that has not integrated
   * the App Store policy); the desktop local entry passes the guard built
   * from the live application policy.
   */
  readonly application?: import('./sessions.js').SessionRouteOptions['application'];
}

/**
 * Returns the mounted SessionService so the caller can hand the SAME service
 * instance to its session loop (A04 request 15c) — state lives in the stores,
 * but one instance means one kick seam and one draft TTL owner. Callers that
 * ignore the return keep working.
 */
export function mountLocalSessionRoutes(
  app: FastifyInstance,
  options: LocalSessionRouteOptions
): SessionService {
  const execution = options.execution ?? unavailableSessionRunPorts().execution;
  const service = new SessionService({
    onDeliveryError: (error, input) =>
      app.log.error({ err: error, ...input }, 'Session input delivery failed'),
    store: options.store,
    admission: options.admission,
    execution,
    ...(options.application ? { application: options.application } : {}),
    ...(options.onInputAccepted ? { onInputAccepted: options.onInputAccepted } : {}),
    ...(options.kick === undefined ? {} : { kick: options.kick }),
    ...(options.commandPlugins
      ? {
          leadingCommands: (actor: { tenantId: string; userId: string }) =>
            options.commandPlugins!.enabled({
              tenantId: actor.tenantId,
              subjectId: actor.userId,
              subjectKind: 'user'
            })
        }
      : {})
  });
  const routeOptions: import('./sessions.js').SessionRouteOptions = {
    ...(options.scenarioSkills ? { scenarioSkills: options.scenarioSkills } : {}),
    service,
    store: options.store,
    admission: options.admission,
    workspaceId: options.workspaceId,
    resolveActor: (request) => request.localActor,
    ...(options.context ? { context: options.context } : {}),
    ...(options.commandPlugins ? { commandPlugins: options.commandPlugins } : {}),
    ...(options.compactAutomatically ? { compactAutomatically: options.compactAutomatically } : {}),
    ...(options.titles ? { titles: options.titles } : {}),
    ...(options.projects ? { projects: options.projects } : {}),
    ...(options.automationSessions ? { automationSessions: options.automationSessions } : {}),
    ...(options.nativeSources ? { nativeSources: options.nativeSources } : {}),
    ...(options.authorityCeiling ? { authorityCeiling: options.authorityCeiling } : {}),
    ...(options.application ? { application: options.application } : {})
  };
  registerSessionRoutes(app, routeOptions);
  options.onRoutesReady?.(routeOptions);
  return service;
}

export interface LocalArtifactRouteOptions {
  readonly service: import('@keeco/artifacts').ArtifactService;
  readonly forRequest?: import('./artifacts.js').ArtifactRouteOptions['forRequest'];
  readonly withReportRead: ReportReadPolicy;
}

export function mountLocalArtifactRoutes(
  app: FastifyInstance,
  options: LocalArtifactRouteOptions
): void {
  const resolveActor: import('./artifacts.js').ArtifactRouteOptions['resolveActor'] = (request) => {
    if (!request.localActor) throw new Error('Artifact route reached without a local session');
    return request.localActor;
  };
  registerReportRoutes(app, {
    service: options.service,
    resolveActor,
    withRead: options.withReportRead
  });
  registerArtifactRoutes(app, {
    service: options.service,
    resolveActor,
    ...(options.forRequest ? { forRequest: options.forRequest } : {})
  });
}
