import { collaborationBridge } from '../collaboration-bridge.js';
import type { FastifyInstance } from 'fastify';
import type { SessionGuard } from '../session-auth.js';
import { ExternalContentScanner } from '@keeco/plugin-platform/resources';
import { CLOUD_PEER_SESSION_PATHS } from '../cloud-peer-sessions.js';
import { INTERACTION_NODE_BROKER_PREFIX } from '../interaction-node-broker.js';
import { INTERACTION_NODE_PATH } from '../interaction-node-ws.js';
import { deviceError } from '../login-devices.js';
import { managementRequestContext } from '../management-credentials.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import {
  captureExternalPublicationAuthority,
  externalArtifactCipher,
  webExternalPublicationAuthority
} from '../plugin-resource-external.js';
import { resolveRequestResourceActor } from '../resource-actor.js';
import type { Principal, SystemStatus } from '@keeco/contracts';
import { databaseStatus, postgresEngine, releaseIdentity } from '@keeco/storage';
import { SqlCompositionPublicationStore, executionCompositionScope } from '@keeco/plugins';
import { creatorReviewDevicePath } from '../creator-review-device-transfer.js';
import { CORDIS_VERSION } from '../runtime.js';
import { CONNECTION_PUBLIC_PATHS, requiresWebSession } from '../composition/web/request-policy.js';
import { DEVICE_RESOURCE_PATHS } from '../device-resources.js';
import { buildSystemStatus } from '../composition/web/system-surface.js';
import { artifactBackendDescription } from '../composition/web/artifact-assembly.js';
import type { DispatchScope } from './dispatch.js';

const devicePosts = new Set([
  ...CONNECTION_PUBLIC_PATHS,
  ...DEVICE_RESOURCE_PATHS,
  ...CLOUD_PEER_SESSION_PATHS,
  creatorReviewDevicePath + '/list',
  creatorReviewDevicePath + '/submit'
]);

export function registerWebSessionGuard(
  app: FastifyInstance,
  sessionGuard: Pick<SessionGuard, 'require'> | null
) {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    const route = request.routeOptions.url;
    if (!sessionGuard || !route || !requiresWebSession(request.method, route)) return;
    if (request.method === 'POST' && devicePosts.has(route)) return;
    if (
      ((request.method === 'GET' && route === '/api/v1/connections/remote') ||
        (request.method === 'POST' && route === '/api/v1/connections/remote/invoke')) &&
      (request as { keecoPrincipal?: Principal | null }).keecoPrincipal?.kind === 'device'
    )
      return;
    // WebSocket and broker handlers verify the device proof. A plain node
    // request must still pass the session guard.
    if (
      request.method === 'GET' &&
      request.headers.upgrade?.toLowerCase() === 'websocket' &&
      (route === '/api/v1/device-resources/speech' ||
        (route === INTERACTION_NODE_PATH &&
          String(request.headers.connection ?? '')
            .toLowerCase()
            .includes('upgrade')))
    )
      return;
    if (
      (route === INTERACTION_NODE_BROKER_PREFIX ||
        route.startsWith(`${INTERACTION_NODE_BROKER_PREFIX}/`)) &&
      request.headers['x-keeco-node'] !== undefined &&
      request.headers['x-keeco-proof'] !== undefined
    )
      return;
    const principal = await sessionGuard.require(request, reply);
    if (principal) request.sessionPrincipal = principal;
  });
}

/** @internal */
export async function composeLifecycle(d: DispatchScope) {
  const {
    accountIdentityFiber,
    accountParticipation,
    agentPlatform,
    agentRunFiber,
    agentRunHost,
    apiRunOrchestrator,
    app,
    artifactGcTick,
    artifacts,
    budgetFiber,
    budgetHost,
    channelAdapterFibers,
    channelsFiber,
    cleanupBudgetMs,
    cleanupTick,
    config,
    databaseModelClient,
    dbSchema,
    devUi,
    dispatcher,
    documentFiber,
    documentHost,
    documentPluginHost,
    gatewayKeys,
    graphSessionCompositions,
    hasUI,
    identity,
    installedMcp,
    managementSessionService,
    mcpInputDecisions,
    modelCatalog,
    monitor,
    options,
    pluginPlatform,
    pool,
    provider,
    redisConnection,
    remoteSandbox,
    runtime,
    sandbox,
    sandboxFiber,
    sandboxHost,
    secretsBox,
    service,
    sessionGuard,
    started,
    startedAt,
    startupCleanup,
    stopHarnessMaintenance,
    streams,
    teamSpaceFiber,
    traceArchiveTick,
    usageLedger,
    workflowAuthoring
  } = d;
  app.addHook('preHandler', async (request, reply) => {
    if (
      pool &&
      identity &&
      request.sessionPrincipal &&
      !(await resolveRequestResourceActor(pool, identity, request))
    )
      return reply
        .code(403)
        .send({ error: { code: 'resource_denied', message: '当前账号没有此资源的权限。' } });
  });
  app.addHook('preHandler', async (request, reply) => {
    const scope = managementRequestContext.getStore()?.scope;
    if (
      scope?.tenantId &&
      !/^\/api\/v1\/plugin-resources(?:\/|$)/.test(request.url.split('?')[0]!) &&
      request.sessionPrincipal?.user.tenantId !== scope.tenantId
    )
      return reply
        .code(403)
        .send({ error: { code: 'management_scope_mismatch', message: '管理范围不匹配。' } });
  });
  registerWebSessionGuard(app, sessionGuard);
  if (artifacts && accountParticipation && d.resourceAuthorization && managementSessionService) {
    const currentStore = runtime.context.get('pluginResources');
    if (currentStore) {
      const authorize = webExternalPublicationAuthority(
        accountParticipation,
        d.resourceAuthorization,
        managementSessionService
      );
      currentStore.attachExternalPublication(
        artifacts,
        config.appStoreScanner ? new ExternalContentScanner(config.appStoreScanner) : undefined,
        {
          ...(secretsBox ? { cipher: externalArtifactCipher(secretsBox) } : {}),
          authorize: (owner, proof) =>
            runtime.context.get('pluginResources') === currentStore
              ? authorize(owner, proof)
              : Promise.resolve(false)
        }
      );
    }
  }
  d.product.pluginResources({
    calendarSource: async (owner) => {
      const store = runtime.context.get('pluginResources');
      return store ? collaborationBridge()?.calendar(store)?.source(owner) : undefined;
    },
    externalAuthority: (request, owner) =>
      captureExternalPublicationAuthority(
        request,
        owner,
        (accountId) =>
          accountParticipation?.ownerContextOfAccount(accountId) ?? Promise.resolve(null)
      ),
    external: () => runtime.context.get('pluginResources')?.externalPublication,
    service: () => runtime.context.pluginResources?.management
  });
  app.addHook('onSend', async (_request, reply, payload) => {
    if (String(reply.getHeader('content-type')).startsWith('text/html'))
      reply.header('cache-control', 'no-store');
    return payload;
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof Error && error.message.includes('resident_session_protected'))
      return reply.code(409).send({
        error: {
          code: 'resident_session_protected',
          message: '常驻智能体的主会话不能归档、移入项目或添加成员。',
          requestId: request.id
        }
      });
    if (error instanceof PluginUnavailableError)
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.pluginPublicMessage, requestId: request.id }
      });
    if (deviceError(error))
      return reply.code(error.statusCode).send({ error: error.message, code: error.code });
    const candidate =
      error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
    const statusCode =
      typeof candidate === 'number' && candidate >= 400 && candidate < 500 ? candidate : 500;
    const errorCode =
      error instanceof Error &&
      'code' in error &&
      typeof error.code === 'string' &&
      /^[A-Z0-9_]{1,40}$/.test(error.code)
        ? error.code
        : error instanceof Error && error.message === 'timeout exceeded when trying to connect'
          ? 'DATABASE_POOL_WAIT_TIMEOUT'
          : error instanceof Error &&
              error.message === 'Connection terminated due to connection timeout'
            ? 'DATABASE_CONNECT_TIMEOUT'
            : undefined;
    // Keep credentials, SQL and request bodies out of logs, but retain the
    // machine code needed to distinguish database timeouts from application errors.
    app.log.error(
      {
        requestId: request.id,
        statusCode,
        errorCode,
        ...(errorCode?.startsWith('DATABASE_') && pool
          ? {
              databasePool: {
                total: pool.totalCount,
                idle: pool.idleCount,
                waiting: pool.waitingCount
              }
            }
          : {})
      },
      'Request failed'
    );
    reply.code(statusCode).send({
      error: {
        code: statusCode === 500 ? 'INTERNAL_ERROR' : 'INVALID_REQUEST',
        message: statusCode === 500 ? 'Request could not be completed' : 'Invalid request',
        requestId: request.id
      }
    });
  });
  const preCloseErrors: Error[] = [];
  app.addHook('preClose', async () => {
    const preCloseStarted = performance.now();
    const preCloseDeadline = Date.now() + 7_000;
    const settlePhase = async (
      name: string,
      work: () => Promise<unknown> | unknown,
      fatal = true
    ): Promise<void> => {
      const phaseStarted = performance.now();
      const remaining = Math.max(1, preCloseDeadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.resolve().then(work),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Pre-close phase ${name} exceeded shutdown deadline`)),
              remaining
            );
          })
        ]);
        app.log.info(
          {
            component: 'shutdown',
            phase: name,
            durationMs: Math.round(performance.now() - phaseStarted)
          },
          'Pre-close phase settled'
        );
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (fatal) preCloseErrors.push(failure);
        else
          monitor.record({
            layer: 'L3',
            level: 'error',
            component: 'agent-runtime',
            name: 'dispatch.shutdown_failed',
            message: failure.message
          });
        app.log.error({ component: 'shutdown', phase: name, err: error }, 'Pre-close phase failed');
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    for (const close of streams) close();
    clearInterval(dispatcher);
    await stopHarnessMaintenance?.();
    if (d.pluginOwnerTick) clearInterval(d.pluginOwnerTick);
    await settlePhase('plugin-owner-reconcile', () => d.pluginOwnerWork);
    if (d.standardTransitionTick) clearInterval(d.standardTransitionTick);
    await settlePhase('standard-transition-reconcile', () => d.standardTransitionWork);
    await settlePhase('channels', () => runtime.context.channels?.close());
    await settlePhase('channel-fiber', () => channelsFiber.dispose());
    for (const fiber of channelAdapterFibers.values())
      await settlePhase('channel-provider', () => fiber.dispose());
    if (traceArchiveTick) clearInterval(traceArchiveTick);
    await d.traceArchivePass;
    if (artifactGcTick) clearInterval(artifactGcTick);
    await d.artifactGcPass;
    await artifacts?.close();
    // Shutdown convergence: stop accepting kicks and abort/await work owned
    // by this process. Durable unfinished leases recover in the next worker;
    // shutdown must not claim new outbox work merely to empty the queue.
    d.pumpClosing = true;
    await settlePhase('agent-dispatch', () =>
      Promise.all([service.quiesce(), d.pumpSettled, d.sessionPumpSettled])
    );
    // B01/F07 close order: the run orchestrator borrows the harness generation
    // (bridge dispatch listener, renew timers, mounted approval service), so it
    // drains AFTER the dispatch pump stops accepting work and BEFORE any Cordis
    // fiber is disposed — the harness itself closes last in onClose
    // (runtime.close()). A graceful dispose releases the writer claims; durable
    // unfinished runs recover with the next holder.
    await settlePhase('run-orchestrator', () => apiRunOrchestrator?.dispose());
    await settlePhase('graph-session-compositions', async () => {
      await d.workflowRunsHost?.runs.quiesce();
      await graphSessionCompositions.close();
    });
    await settlePhase('agent-plugin', async () => {
      await agentRunFiber.dispose();
      if (!agentRunHost.released) throw new Error('Agent run cleanup was not acknowledged');
    });
    app.log.info(
      {
        component: 'shutdown',
        durationMs: Math.round(performance.now() - preCloseStarted)
      },
      'Application pre-close settled'
    );
  });
  app.addHook('onClose', async () => {
    if (cleanupTick) clearInterval(cleanupTick);
    mcpInputDecisions?.close();
    const cleanupDeadline = Date.now() + cleanupBudgetMs;
    const releaseOwner = async (
      owner: string,
      release: () => Promise<unknown> | unknown
    ): Promise<void> => {
      const ownerStarted = performance.now();
      const remaining = Math.max(1, cleanupDeadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.resolve().then(release),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Resource owner ${owner} exceeded shutdown deadline`)),
              remaining
            );
          })
        ]);
        const durationMs = Math.round(performance.now() - ownerStarted);
        monitor.record({
          layer: 'L5',
          level: 'info',
          component: 'api',
          name: 'resource.cleanup_complete',
          message: `${owner} released in ${durationMs}ms`
        });
        app.log.info({ component: 'shutdown', owner, durationMs }, 'Resource owner released');
      } catch (error) {
        const durationMs = Math.round(performance.now() - ownerStarted);
        const message = error instanceof Error ? error.message : 'resource cleanup failed';
        monitor.record({
          layer: 'L5',
          level: 'error',
          component: 'api',
          name: 'resource.cleanup_failed',
          message: `${owner} after ${durationMs}ms: ${message}`
        });
        app.log.error(
          { component: 'shutdown', owner, durationMs, err: error },
          'Resource owner cleanup failed'
        );
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const publicationFence = d.publishedAdmission
      ? await Promise.allSettled([
          releaseOwner('published-api-fence', () => d.publishedAdmission!.beginClose())
        ])
      : [];
    // Borrowers drain before the infrastructure owners. One failed owner must
    // not skip the other releases or strand the database pool.
    const businessRelease = await Promise.allSettled([
      releaseOwner('personal-space-cleanup', () => d.cleanupPass),
      // Cordis disposal reports callback failures through its logger; await the
      // resource owner directly as well so shutdown failure remains observable.
      releaseOwner('automation', () => d.automation?.close()),
      releaseOwner('automation-fiber', () => d.automationFiber?.dispose()),
      releaseOwner('skills-optimization', () => d.skillsHost?.close()),
      releaseOwner('skills-fiber', async () => {
        await d.skillsFiber?.dispose();
        if (d.skillsHost && !d.skillsHost.released)
          throw new Error('Skills Cordis resource release was not acknowledged');
      }),
      releaseOwner('installed-mcp', () => installedMcp?.close()),
      releaseOwner('plugin-platform', () => pluginPlatform?.close()),
      releaseOwner('office-fiber', async () => {
        await d.officeFiber?.dispose();
        if (d.officeHost && !d.officeHost.released)
          throw new Error('Office Cordis resource release was not acknowledged');
      }),
      releaseOwner('team-space-fiber', () => teamSpaceFiber?.dispose()),
      releaseOwner('account-identity-fiber', async () => {
        await accountIdentityFiber?.dispose();
      }),
      releaseOwner('memory-fiber', () => d.memoryFiber?.dispose())
    ]);
    const documentRelease = await Promise.allSettled([
      releaseOwner('budget', async () => {
        await budgetHost.close();
        await budgetFiber.dispose();
      }),
      releaseOwner('document', async () => {
        await documentPluginHost?.close();
        await documentFiber?.dispose();
      })
    ]);
    const infrastructureRelease = await Promise.allSettled([
      releaseOwner('cordis-runtime', () => runtime.close()),
      releaseOwner('sandbox', async () => {
        await sandboxHost?.close();
        await sandboxFiber?.dispose();
      }),
      releaseOwner('redis', async () => {
        await redisConnection?.close();
      })
    ]);
    const resourcesReleased =
      preCloseErrors.length === 0 &&
      [...publicationFence, ...businessRelease, ...documentRelease, ...infrastructureRelease].every(
        (result) => result.status === 'fulfilled'
      );
    const publicationReceipt = d.publishedAdmission
      ? await Promise.allSettled([
          releaseOwner('published-api-receipt', () =>
            d.publishedAdmission!.confirmClose(resourcesReleased)
          )
        ])
      : [];
    const poolRelease = await Promise.allSettled([
      releaseOwner('postgres-pool', () => pool?.end())
    ]);
    const failed = [
      ...businessRelease,
      ...documentRelease,
      ...infrastructureRelease,
      ...publicationFence,
      ...publicationReceipt,
      ...poolRelease
    ].filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed.length || preCloseErrors.length)
      throw new AggregateError(
        [...preCloseErrors, ...failed.map((result) => result.reason)],
        'Resource cleanup failed'
      );
  });
  startupCleanup.handoff();

  const status = (): Promise<SystemStatus> =>
    buildSystemStatus({
      monitor,
      database: async () => (pool ? databaseStatus(pool, dbSchema) : 'disabled'),
      publication: {
        get scope() {
          return executionCompositionScope(config.runtime.tenantId, config.runtime.workspaceId);
        },
        ...(options.publishedCompositionId
          ? { publishedCompositionId: options.publishedCompositionId }
          : {}),
        head: (scope) =>
          new SqlCompositionPublicationStore(postgresEngine(pool!, { detached: true })).head(scope),
        admission: () => d.publishedAdmission ?? null
      },
      releaseIdentity,
      cordisVersion: CORDIS_VERSION,
      compositionRevisionId: runtime.compositionRevisionId,
      ui: devUi ? 'dev-proxy' : hasUI ? 'bundled' : 'not-imported',
      startedAt,
      startedAtMs: started,
      hasPool: Boolean(pool),
      model: {
        databaseClient: Boolean(databaseModelClient),
        provider: provider ?? null
      },
      modelCatalog: Boolean(modelCatalog),
      gateway: {
        keys: Boolean(gatewayKeys),
        usageLedger: Boolean(usageLedger),
        usageMeter: Boolean(d.usageMeter)
      },
      redis: Boolean(redisConnection),
      artifacts: {
        configured: Boolean(artifacts),
        description: artifacts ? artifactBackendDescription(config.artifacts) : ''
      },
      agentPlatform: Boolean(agentPlatform),
      workflowAuthoring: Boolean(workflowAuthoring),
      session: Boolean(pool),
      sandbox: {
        osIsolationActive: Boolean(sandbox?.osIsolationActive),
        ...(remoteSandbox ? { remoteToolCount: remoteSandbox.capabilityIds.length } : {}),
        ...(config.sandbox
          ? {
              configured: {
                toolCount: config.sandbox.tools.length,
                isolation: config.sandbox.isolation
              }
            }
          : {})
      },
      identity: Boolean(identity),
      documentHost: Boolean(documentHost),
      officeHost: {
        present: Boolean(d.officeHost),
        released: Boolean(d.officeHost?.released)
      }
    });
  return { status };
}

/** @internal */
export type LifecycleScope = DispatchScope & Awaited<ReturnType<typeof composeLifecycle>>;
