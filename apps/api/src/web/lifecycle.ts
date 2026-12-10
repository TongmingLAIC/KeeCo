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
import type { SystemStatus } from '@keeco/contracts';
import { databaseStatus, postgresEngine, releaseIdentity } from '@keeco/storage';
import {
  SqlCompositionPublicationStore,
  executionCompositionScope,
  tagsRegistration
} from '@keeco/plugins';
import { creatorReviewDevicePath } from '../creator-review-device-transfer.js';
import { registerManagementApplication } from '../management-application.js';
import { CORDIS_VERSION } from '../runtime.js';
import { readSessionToken } from '../session-auth.js';
import {
  CONNECTION_PUBLIC_PATHS,
  PROTECTED_API_PREFIXES
} from '../composition/web/request-policy.js';
import { DEVICE_RESOURCE_PATHS } from '../device-resources.js';
import { buildSystemStatus } from '../composition/web/system-surface.js';
import { artifactBackendDescription } from '../composition/web/artifact-assembly.js';
import type { DispatchScope } from './dispatch.js';

/** @internal */
export async function composeLifecycle(d: DispatchScope) {
  const {
    accountIdentity,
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
    captureFeishu,
    channelAdapterFibers,
    channelsFiber,
    cleanupBudgetMs,
    cleanupTick,
    composition,
    config,
    databaseModelClient,
    dbSchema,
    devUi,
    directoryReader,
    dispatcher,
    documentFiber,
    documentHost,
    documentPluginHost,
    gatewayKeys,
    graphSessionCompositions,
    hasTenantPermission,
    hasUI,
    host,
    identity,
    installedMcp,
    managementSessionService,
    managementStores,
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
  if (pool && identity && accountIdentity && managementSessionService && managementStores) {
    await composition.mount(
      tagsRegistration({
        ...managementStores.tags,
        permission: {
          authorize: async ({ tenantId, userId, permission }) =>
            (await hasTenantPermission({ id: userId, tenantId }, permission)) ? 'allow' : 'deny'
        }
      })
    );
    d.product.managementApplication((app) =>
      registerManagementApplication(app, {
        ops: managementStores.ops,
        usage: {
          store: managementStores.usage,
          resolveActor: (request) => request.sessionPrincipal?.user ?? null,
          authorize: hasTenantPermission,
          authorizePlatform: async (userId) => {
            const scope = managementRequestContext.getStore()?.scope;
            return (
              !!scope &&
              scope.tenantId === '' &&
              scope.userId === userId &&
              !!d.resourceAuthorization &&
              (
                await d.resourceAuthorization.authorize({
                  subjectId: userId,
                  scope: { kind: 'platform' },
                  permission: 'tenant.manage'
                })
              ).allowed
            );
          }
        },
        databaseMonitor: managementStores.databaseMonitor,
        audit: managementStores.audit,
        enterpriseAuth: managementStores.enterpriseAuth,
        orgSyncProvider: async (tenantId, provider) => {
          if (!secretsBox || !directoryReader(provider)) return;
          try {
            await captureFeishu(tenantId);
            return 'feishu';
          } catch (error) {
            if (!(error instanceof PluginUnavailableError)) throw error;
          }
        },
        teams: managementStores.teams,
        directory: managementStores.directory,
        monthly: managementStores.monthly,
        branding: managementStores.branding,
        ...(secretsBox
          ? { loginHosts: { store: managementStores.loginHosts, secrets: secretsBox } }
          : {}),
        tags: {
          service: runtime.context.tags.tags,
          resolveActor: host.actor
        },
        credentials: {
          resolvePrincipal: async (request) => {
            const token = readSessionToken(request.headers.cookie, config.identity.cookieName);
            return token ? accountIdentity.resolve(token) : null;
          },
          applyScope: async (request, scope) => {
            const user = await identity.userById(scope.userId);
            if (!user || user.status !== 'active' || user.tenantId !== scope.tenantId) return false;
            if (request.sessionPrincipal)
              request.sessionPrincipal = { ...request.sessionPrincipal, user };
            return true;
          },
          service: managementSessionService,
          cookie: { name: config.identity.cookieName, secure: config.identity.cookieSecure }
        },
        tenants: {
          store: managementStores.tenants,
          authorize: async (actor, permission) =>
            hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, permission),
          authorizePlatform: async (actor, permission) =>
            Boolean(
              d.resourceAuthorization &&
              (
                await d.resourceAuthorization.authorize({
                  subjectId: actor.userId,
                  scope: { kind: 'platform' },
                  permission
                })
              ).allowed
            ),
          resolveActor: host.actor
        }
      })
    );
  }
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
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    if (!sessionGuard) return;
    const pathname = request.url.split('?')[0]!;
    // Logout clears expired cookies too and never creates authority.
    if (
      request.method === 'POST' &&
      (pathname === '/api/v1/auth/logout' || pathname === '/api/center/v1/auth/logout')
    )
      return;
    // Random receipts survive session erasure and expose only ID/status.
    if (
      request.method === 'GET' &&
      (pathname === '/api/v1/account/deletion-status' ||
        pathname === '/api/v1/account/closure-status')
    )
      return;
    // Node pairing consume (WP10 §14): the node holds NO session yet — the
    // single-use, expiring pairing code issued to an authenticated owner is
    // the entitlement; the route itself refuses unknown/expired codes.
    if (request.method === 'POST' && pathname === '/api/v1/interactions/node-pairings/consume')
      return;
    // Remote node link (WP10 §14): this path authenticates with the pairing
    // credential — the hello possession proof inside the NodeControlSession —
    // never a session cookie. @fastify/websocket dispatches upgrades through
    // the normal router (and its hooks), so the exemption must live here even
    // though the raw-socket session gate in the upgrade dispatcher already
    // skips it. Scoped to actual websocket upgrades: a plain GET on the path
    // stays under the session gate.
    if (
      request.method === 'GET' &&
      pathname === INTERACTION_NODE_PATH &&
      String(request.headers.connection ?? '')
        .toLowerCase()
        .includes('upgrade') &&
      String(request.headers.upgrade ?? '').toLowerCase() === 'websocket'
    )
      return;
    // Node broker (WP11): args/results/capabilities ride per-request HMAC
    // proofs under the pairing credential (x-keeco-node/x-keeco-proof,
    // verified fail-closed by the route itself) — never a session cookie.
    // Scoped to broker paths actually carrying the credential headers; a
    // cookie-less probe without them keeps this gate's 401.
    if (
      (pathname === INTERACTION_NODE_BROKER_PREFIX ||
        pathname.startsWith(`${INTERACTION_NODE_BROKER_PREFIX}/`)) &&
      request.headers['x-keeco-node'] !== undefined &&
      request.headers['x-keeco-proof'] !== undefined
    )
      return;
    // Connection-transport proofs: see CONNECTION_PUBLIC_PATHS. Every one of
    // these routes verifies its presented proof inside the identity port and
    // answers its own typed 401/403; the session gate must run after them,
    // never before.
    if (CONNECTION_PUBLIC_PATHS.has(pathname)) return;
    if (
      d.registerDeviceSpeech &&
      pathname === '/api/v1/device-resources/speech' &&
      request.method === 'GET' &&
      request.headers.upgrade?.toLowerCase() === 'websocket'
    )
      return;
    if (
      request.method === 'POST' &&
      [
        ...DEVICE_RESOURCE_PATHS,
        ...CLOUD_PEER_SESSION_PATHS,
        creatorReviewDevicePath + '/list',
        creatorReviewDevicePath + '/submit'
      ].some((path) => path === pathname)
    )
      return;
    // G4 claim material consume (ruling a01-ruling-a02-g4-g5 §一): the
    // desktop verifies a material over the SAME 03b outbound credential
    // channel it uses for delegation orders — a device key, no cookie. The
    // route resolves that credential itself (unknown ⇒ typed refusal, never
    // an oracle), so the cookie gate must not preempt it. Mount-gated and
    // path-exact without a second matcher: Fastify's `hasRoute` compares the
    // REGISTERED pattern (concrete `/…/abc/consume` answers false against a
    // parameterized route — verified 2026-10-18), so the exemption asks for
    // the one route shape and the prefix/suffix pair only keeps a stray
    // look-alike from matching it.
    if (
      request.method === 'POST' &&
      pathname.startsWith('/api/v1/account-claims/materials/') &&
      pathname.endsWith('/consume') &&
      app.hasRoute({ method: 'POST', url: '/api/v1/account-claims/materials/:materialId/consume' })
    )
      return;
    if (
      !PROTECTED_API_PREFIXES.some(
        (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
      )
    )
      return;
    const principal = await sessionGuard.require(request, reply);
    if (principal) request.sessionPrincipal = principal;
  });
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
    calendarSource: async (owner) =>
      (
        await runtime.context
          .get('pluginResources')
          ?.catalog.findSource(owner, 'keeco.native-descriptions', 'feishu', '')
      )?.item.id,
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
