import { serveKernelRoutes } from '@keeco/plugin-platform/composition';
import { createIntentRouterPlugin } from '@keeco/intent-router';
import { createGenuiPlugin } from '@keeco/genui';
import { BundleSession } from '../bundle-session.js';
import { mountSystemOne, openRuntimePluginControls } from '../runtime-plugin-management.js';
import { ApiStartupCleanup } from '../startup-cleanup.js';
import { webCompositionPatches } from '../web-composition-patches.js';
import { InMemoryRunStore, PgRunStore } from '@keeco/agent-runtime';
import type { AppConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { InMemoryImportStore, SqlImportStore } from '@keeco/imports';
import { createSessionPersistencePlugin } from '@keeco/plugin-platform';
import {
  InMemoryObjectStore,
  S3ObjectStore,
  createPool,
  postgresEngine,
  type ObjectStore
} from '@keeco/storage';
import Fastify, { LogController } from 'fastify';
import compress from '@fastify/compress';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { executionCompositionScope, type LockedProfile } from '@keeco/plugins';
import { createGatewayTraceSink } from '@keeco/traces';
import { type MountedPublishedApiAdmission } from '../published-admission.js';
import { createPlatformRuntime } from '../runtime.js';
import { StandardMcpSession } from '../standard-mcp-session.js';
import { type BuildAppOptions } from '../app.js';
import { assembleIdentity } from '../composition/web/identity-assembly.js';

type Entry = { config: AppConfig; options: BuildAppOptions; startupCleanup: ApiStartupCleanup };

/** @internal */
export async function composeFoundation(d: Entry) {
  const { config, options, startupCleanup } = d;
  if (
    options.publishedCompositionId &&
    !/^sha256:[0-9a-f]{64}$/.test(options.publishedCompositionId)
  )
    throw new Error('Published API requires an exact SHA-256 publication ID');
  if (options.publishedCompositionId && (!config.database || !config.artifacts))
    throw new Error('Published API requires database and artifact storage');
  // The process entrypoint has a ten-second final watchdog. Resource owners
  // receive a smaller shared budget so app.close() can identify the exact
  // overdue owner and fail before the process-level fence fires.
  const cleanupBudgetMs = 8_000;
  const uiDirectory = resolve(options.uiDirectory ?? 'dist/client');
  const hasUI = existsSync(resolve(uiDirectory, 'index.html'));
  // Single-port development: a configured upstream replaces the built bundle
  // with the live client dev server, proxied behind the gateway port.
  const devUi = config.dev?.ui ? new URL(config.dev.ui.upstream) : null;
  const startedAt = new Date().toISOString();
  const started = performance.now();
  // Background services can report startup failures as soon as their plugins mount.
  const app = Fastify({
    logger:
      config.logging.level === 'silent'
        ? false
        : {
            level: config.logging.level,
            redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]']
          },
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => newEntityId(),
    requestIdHeader: false,
    // Trust only explicitly configured proxy hops; ignore client-supplied IPs elsewhere.
    trustProxy: config.server.trustedProxyAddresses,
    bodyLimit: 65536,
    // Every long-lived surface owns an explicit preClose hook (SSE, WebSocket,
    // dispatch). Once those hooks settle, remaining browser HTTP connections
    // are passive/stale and must not hold the process past its shutdown fence.
    forceCloseConnections: true,
    // Legacy chi had no param length cap; the plugin tool surface validates
    // path values itself at ≤256 chars, so the router must let them through.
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
  // BEFORE the first route mounts. Mirrors app-core.ts.
  await app.register(compress, {
    threshold: 1024,
    customTypes: /^text\/(?!event-stream)|(?:\+|\/)json(?:;|$)/u
  });
  const runtime = await createPlatformRuntime(
    config.monitor.capacity,
    config.runtime.context,
    webCompositionPatches(config)
  );
  startupCleanup.ownRuntime(() => runtime.close());
  serveKernelRoutes(app, runtime.kernel.routes);
  const composition = runtime.composition;
  await composition.mount({ name: '@keeco/genui', plugin: createGenuiPlugin() });
  const monitor = runtime.monitor;
  const dbSchema = config.database?.schema ?? 'keeco';
  const pool = config.database
    ? createPool(
        config.database,
        () => {
          monitor.record({
            layer: 'L5',
            level: 'error',
            component: 'storage',
            name: 'connection.failed',
            message: 'Database connection failed; details withheld'
          });
        },
        config.runtime.authority
      )
    : null;
  if (pool) startupCleanup.ownPool(() => pool.end());
  const runtimePluginControls = pool
    ? await openRuntimePluginControls({ pool }, config.runtime.workspaceId)
    : null;
  await mountSystemOne(runtime, runtimePluginControls);
  if (pool) {
    await composition.mount({
      name: '@keeco/intent-router',
      plugin: createIntentRouterPlugin(pool)
    });
  }
  // F01 (§28.2): attach the production session-persistence backend BEFORE the
  // first generation mounts (the installation lifecycle's recovery remount
  // below, and any default-key mount) — every generation the API mounts
  // persists through the same database-backed plugin as the published worker
  // and ACP, so a bridged session survives a full process exit and the next
  // holder's claim recovers its history from the database. Without a database
  // there is nothing to attach: bridged runs then refuse (F01.3) rather than
  // silently losing session history.
  if (pool)
    runtime.harness.useSessionPersistence(
      createSessionPersistencePlugin({
        engine: postgresEngine(pool, { detached: true }),
        ownership: 'mapping-lease'
      })
    );
  // Without a database the run ledger is process-local: fine for a single
  // local node, never a multi-replica source of truth (memory store contract).
  const runStore = pool
    ? options.publishedCompositionId
      ? new PgRunStore(pool, {
          scope: executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId),
          localPublicationId: options.publishedCompositionId,
          scopeFor: executionCompositionScope
        })
      : new PgRunStore(pool, {
          scope: executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId),
          localPublicationId: null,
          scopeFor: executionCompositionScope
        })
    : new InMemoryRunStore();
  let publishedAdmission: MountedPublishedApiAdmission | null = null;
  let publishedMarketRelease: { profile: LockedProfile; createdAt: string } | null = null;
  // Trace cold tier (追踪板块): object store per config.traces.archive.
  // RustFS/OSS when configured; without configuration archiving is disabled
  // and detail reads of ledger rows fail loudly instead of silently dropping.
  const traceObjectStore: ObjectStore = config.traces.archive
    ? new S3ObjectStore(config.traces.archive)
    : new InMemoryObjectStore();
  // Trace hot-plane writer (追踪板块): every dispatched model call upserts
  // its started/settled lifecycle into request_traces through this sink.
  const traceSink = pool ? createGatewayTraceSink(postgresEngine(pool, { detached: true })) : null;
  const importStore = pool
    ? new SqlImportStore(postgresEngine(pool, { detached: true }))
    : new InMemoryImportStore();
  let standardMcpSession: StandardMcpSession | null = null;
  let bundleSession: BundleSession | null = null;
  const {
    identityStore,
    identity,
    scope,
    accountParticipation,
    accountIdentityFiber,
    accountIdentity,
    teamSpaceFiber,
    teamSpaces,
    sessionGuard,
    deviceTrustForPrincipal
  } = await assembleIdentity({
    pool,
    identityOverride: options.identity,
    config,
    composition,
    context: runtime.context
  });
  return {
    cleanupBudgetMs,
    uiDirectory,
    hasUI,
    devUi,
    startedAt,
    started,
    app,
    runtime,
    composition,
    monitor,
    dbSchema,
    pool,
    runtimePluginControls,
    runStore,
    get publishedAdmission() {
      return publishedAdmission;
    },
    set publishedAdmission(value) {
      publishedAdmission = value;
    },
    get publishedMarketRelease() {
      return publishedMarketRelease;
    },
    set publishedMarketRelease(value) {
      publishedMarketRelease = value;
    },
    traceObjectStore,
    traceSink,
    importStore,
    identityStore,
    identity,
    scope,
    accountParticipation,
    get standardMcpSession() {
      return standardMcpSession;
    },
    set standardMcpSession(value) {
      standardMcpSession = value;
    },
    get bundleSession() {
      return bundleSession;
    },
    set bundleSession(value) {
      bundleSession = value;
    },
    accountIdentityFiber,
    accountIdentity,
    teamSpaceFiber,
    teamSpaces,
    sessionGuard,
    deviceTrustForPrincipal
  };
}

/** @internal */
export type FoundationScope = Entry & Awaited<ReturnType<typeof composeFoundation>>;
