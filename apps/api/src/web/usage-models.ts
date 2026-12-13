import {
  createBudgetPlugin,
  createGoalModelBudgetResolver,
  createGovernedVideoGateway,
  nativeCurrentRunContext
} from '@keeco/execution-plane';
import { startVideoGatewayPump } from '@keeco/model-gateway';
import { createSqlRateWindows } from '@keeco/quota';
import { assertGatewayKeyAddress, assertGatewayKeyScope } from '../gateway-key-policy.js';
import {
  createChannelBindingAuditWriter,
  createChannelBindingUserReader
} from '../storage/channel-binding-store.js';
import {
  AnthropicMessagesModelAdapter,
  OpenAIChatModelAdapter,
  type ModelClient
} from '@keeco/agent-runtime';
import {
  ChannelError,
  ChannelRateLimitError,
  unwiredChannelIdentities,
  type ChannelAdmissionLimiter,
  type ChannelIdentityResolver
} from '@keeco/channels';
import {
  assembleModelClient,
  boundCatalogRouteRegistration,
  catalogInvocationResolver,
  createGovernedAdHocModelCall,
  createGovernedDispatchModelClient,
  createGovernedNativeModelCall,
  documentModelMediaReader,
  documentModelOutputWriter
} from '@keeco/execution-plane';
import {
  ChannelBindingError,
  ChannelBindingService,
  SqlChannelEnterpriseTenantReader,
  SqlExternalIdentityBindingRepository,
  resolveChannelActor
} from '@keeco/identity';
import {
  createProviderUsageLookup,
  resolveDefaultModelIdentifier,
  type ModelCatalogStore,
  type ModelPrincipal
} from '@keeco/model-gateway';
import { SqlBudgetReservations, createInMemoryRateWindows } from '@keeco/quota';
import { RedisNamespace, connectRedis, createRateLimiter } from '@keeco/redis';
import { PgFairScheduler, postgresEngine } from '@keeco/storage';
import { SqlUsageOutbox, WebUsageLedger, type UsagePricingResolver } from '@keeco/usage';
import { RedisChannelBindingCodeStore } from '../channel-binding-redis.js';
import { type ChannelHostBinder } from '../channel-host.js';
import { PgSessionAdmission, pgSessionStore } from '@keeco/plugins/sessions';
import { SqlProtocolRouteGraphReader } from '@keeco/model-gateway';
import type { SessionCatalogScope } from './session-catalog.js';

/** @internal */
export async function composeUsageAndModels(d: SessionCatalogScope) {
  const {
    app,
    artifacts,
    assemblyModelCapacity,
    captureMessagingInstallation,
    catalogCredentials,
    catalogGovernedClient,
    catalogStore,
    channelRegistry,
    composition,
    config,
    documentAttachments,
    gatewayKeys,
    modelPolicy,
    monitor,
    options,
    pool,
    runStore,
    runtime,
    serviceAccounts,
    startupCleanup,
    traceSink,
    videoJobs
  } = d;
  // Metering durability (P09): the write path is the resilient store — a
  // transient ledger failure lands in the usage_outbox table and the flusher
  // replays it with backoff; the admin read model passes straight through.
  const usageOutbox = pool ? new SqlUsageOutbox(postgresEngine(pool, { detached: true })) : null;
  const pgUsageStore = pool ? new WebUsageLedger(pool) : null;
  // Redis throttles (P08): configured = fail-fast connect; absent = the
  // single-process in-memory windows (multi-replica deployments must set redis).
  const redisConnection = config.redis
    ? await connectRedis({
        address: config.redis.address,
        ...(config.redis.password ? { password: config.redis.password } : {}),
        database: config.redis.database,
        tls: config.redis.tls,
        connectTimeoutMs: config.redis.connectTimeoutMs
      })
    : null;
  if (redisConnection) startupCleanup.borrow('redis', () => redisConnection.close());
  // Live previews belong to this API's execution. Durable shared events remain
  // readable by other APIs; Redis is used for rate limits, not implicit routing.
  const rateWindows = redisConnection
    ? Object.assign(
        createRateLimiter(redisConnection, new RedisNamespace(config.redis!.keyPrefix)),
        pool
          ? {
              scheduler: new PgFairScheduler(pool),
              reservations: new SqlBudgetReservations(postgresEngine(pool, { detached: true }))
            }
          : {}
      )
    : pool
      ? createSqlRateWindows(postgresEngine(pool, { detached: true }), new PgFairScheduler(pool))
      : createInMemoryRateWindows();
  // Channel admission limiter (P15 batch 3): Redis window, fail CLOSED — the
  // binding-code claim flow travels this path, so a Redis outage rejects
  // admissions instead of silently dropping the brute-force bound. Without
  // Redis the limiter is absent (legacy: absent only in tests).
  const redisRateLimiter = redisConnection
    ? createRateLimiter(redisConnection, new RedisNamespace(config.redis!.keyPrefix)).forTenant(
        'platform'
      )
    : null;
  const wiredChannelLimiter: ChannelAdmissionLimiter | null = redisRateLimiter
    ? {
        allowChannelInbound: async (provider, providerUserId) => {
          let result;
          try {
            result = await redisRateLimiter.consume(
              // RedisNamespace rejects ':' inside a key segment; '-' keeps the
              // legacy bucket shape without tripping the separator guard.
              `channel-inbound-${provider}-${providerUserId}`,
              config.channels?.inboundRateLimit ?? 60,
              config.channels?.inboundRateWindowMs ?? 60_000
            );
          } catch {
            throw new ChannelRateLimitError(null); // fail closed
          }
          if (!result.allowed)
            throw new ChannelRateLimitError(Math.max(result.resetAtMs - Date.now(), 0));
        }
      }
    : null;
  const channelAdmissionLimiter =
    options.channelAdmissionLimiter !== undefined
      ? options.channelAdmissionLimiter
      : wiredChannelLimiter;
  // P01 channel binding plane (P19 batch 42): composed on the durable stores
  // — PG binding table (single source of truth) + Redis single-use codes
  // (the failure-lockout bound of record). Without the database, or without
  // Redis for the code store, the plane stays unwired and every binding
  // surface keeps its legacy bounded answer (503 channel_binding_unavailable
  // on issue/bind) — the gap is reported, never faked.
  const channelBindingService =
    pool && redisConnection && config.redis
      ? new ChannelBindingService({
          captureInstallation: captureMessagingInstallation,
          identityPolicy: (provider) => channelRegistry.application(provider)?.identity ?? null,
          codes: new RedisChannelBindingCodeStore(
            redisConnection,
            new RedisNamespace(config.redis.keyPrefix)
          ),
          bindings: new SqlExternalIdentityBindingRepository(
            postgresEngine(pool, { detached: true })
          ),
          users: createChannelBindingUserReader(postgresEngine(pool, { detached: true })),
          audit: createChannelBindingAuditWriter(postgresEngine(pool, { detached: true }))
        })
      : null;
  const channelBindingUserReader = createChannelBindingUserReader(
    pool && postgresEngine(pool, { detached: true })
  );

  // Identity resolution for admission (P01 batch 42 + enterprise batch 44):
  // channel-only providers resolve through the durable binding; enterprise
  // providers (feishu/wecom/dingtalk) resolve through the enabled-provider
  // corp → tenant mapping over enterprise_auth_settings (0059) plus the
  // binding in that tenant — the legacy ResolveActor contract verbatim.
  const channelIdentityResolver: ChannelIdentityResolver = pool
    ? {
        resolveActor: async (provider, providerTenantId, providerUserId) => {
          try {
            return await resolveChannelActor(
              {
                identityPolicy: (provider) =>
                  channelRegistry.application(provider)?.identity ?? null,
                bindings: new SqlExternalIdentityBindingRepository(
                  postgresEngine(pool, { detached: true })
                ),
                users: channelBindingUserReader,
                tenants: {
                  getById: async (tenantId) => {
                    const result = await pool.query(
                      `SELECT id, status FROM identity_tenants WHERE id = $1`,
                      [tenantId]
                    );
                    const row = result.rows[0];
                    return row === undefined
                      ? null
                      : { id: String(row['id']), status: String(row['status']) };
                  }
                },
                enterprise: new SqlChannelEnterpriseTenantReader(
                  postgresEngine(pool, { detached: true })
                )
              },
              provider,
              providerTenantId,
              providerUserId
            );
          } catch (error) {
            if (error instanceof ChannelBindingError && error.code === 'channel_identity_unbound')
              throw new ChannelError(
                'channel_identity_unbound',
                'messaging: channel identity is not bound'
              );
            throw new ChannelError(
              'channel_unavailable',
              'messaging: channel identity resolution is unavailable'
            );
          }
        }
      }
    : unwiredChannelIdentities;
  const channelBinder: ChannelHostBinder | null = channelBindingService
    ? {
        bindChannelIdentity: (
          provider,
          providerUserId,
          displayName,
          code,
          tenantId,
          assertActive
        ) =>
          channelBindingService.bind(
            provider,
            providerUserId,
            displayName,
            code,
            tenantId,
            assertActive
          )
      }
    : null;
  // channelInbound is composed after the collaboration service below (P12
  // batch 43): the conversation starter bridge consumes that service.
  // Pricing comes from the catalog row itself (0006 models.pricing); an
  // unpriced model meters with a null cost, never a zero.
  const usagePricing: UsagePricingResolver | null = catalogStore
    ? {
        pricingFor: async ({ tenantId, modelCatalogId, providerId }) => {
          if (!modelCatalogId) return null;
          const model = await catalogStore.getModel(tenantId, modelCatalogId);
          if (!model?.pricing) return null;
          const provider = providerId ? await catalogStore.getProvider(tenantId, providerId) : null;
          return { ...model.pricing, ...(provider ? { providerKey: provider.providerKey } : {}) };
        }
      }
    : null;
  const budgetFiber = await composition.mount({
    name: '@keeco/execution-plane/budget',
    plugin: createBudgetPlugin({
      windows: rateWindows,
      usage: pgUsageStore && usageOutbox ? { store: pgUsageStore, outbox: usageOutbox } : null,
      pricing: usagePricing,
      ...(catalogStore && catalogCredentials
        ? { usageLookup: createProviderUsageLookup(catalogStore, catalogCredentials) }
        : {}),
      onError: (message) => app.log.warn(message)
    })
  });
  const budgetHost = runtime.context.budget;
  startupCleanup.borrow('budget', () => budgetHost.close());
  const quotaGuard = budgetHost.quota;
  Object.defineProperty(d, 'quotaGuard', {
    value: quotaGuard,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const usageLedger = budgetHost.ledger;
  const usageMeter = budgetHost.meter;
  Object.defineProperty(d, 'usageMeter', {
    value: usageMeter,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const nonModelUsage = budgetHost.nonModel;
  // Model binding (E01): dispatched runs authorize as their OWN principal —
  // the trusted invocation context derived from the persisted binding — and
  // the dispatch client verifies the sealed model semantics at its single,
  // final resolution before the wire (quota, adapter and metering all consume
  // that one result). Legacy/ad-hoc calls keep the runtime worker principal
  // with the same default resolution. Without catalog authority, Agent execution
  // refuses; configuration must enter the shared catalog and governance path.
  const runtimeModelPrincipal: ModelPrincipal = {
    tenantId: config.runtime.tenantId,
    userId: config.runtime.workerId
  };
  const resolveDefaultModelId = async (
    store: ModelCatalogStore,
    principal: ModelPrincipal
  ): Promise<string> => {
    if (!modelPolicy) throw new Error('Model authority unavailable');
    const identifier = await resolveDefaultModelIdentifier(store, modelPolicy, principal);
    if (!identifier) throw new Error('No authorized default model');
    return identifier;
  };
  const contextBudget = { ...config.modelGateway?.contextBudget, ...options.contextBudget };
  const databaseModelClient: ModelClient | null =
    catalogStore && catalogCredentials && modelPolicy
      ? createGovernedDispatchModelClient({
          ...(options.modelProviderFetch ? { fetchImpl: options.modelProviderFetch } : {}),
          ...(documentAttachments
            ? {
                readMedia: documentModelMediaReader(documentAttachments),
                writeOutput: documentModelOutputWriter(documentAttachments)
              }
            : {}),
          contextBudget,
          store: catalogStore,
          policy: modelPolicy,
          credentials: catalogCredentials,
          fallbackPrincipal: runtimeModelPrincipal,
          resolveDefaultIdentifier: resolveDefaultModelId,
          ...(pool
            ? {
                goalBudget: createGoalModelBudgetResolver({
                  runs: runStore,
                  admission: new PgSessionAdmission(pool),
                  goals: pgSessionStore(pool)
                })
              }
            : {}),
          quotaGuard,
          usageMeter,
          traceSink,
          onError: (message) => app.log.warn({ component: 'traces' }, message)
        })
      : null;
  // Session-user inference (self gateway): an AD-HOC call — per-request
  // principal and identifier without fabricating a trusted InvocationContext
  // (the dispatch client reserves that for sealed run bindings and refuses
  // hand-built ones). Same single verified resolution underneath.
  const sessionModelCall =
    catalogStore && catalogCredentials && modelPolicy
      ? createGovernedAdHocModelCall({
          ...(options.modelProviderFetch ? { fetchImpl: options.modelProviderFetch } : {}),
          ...(pool
            ? {
                goalBudget: createGoalModelBudgetResolver({
                  runs: runStore,
                  admission: new PgSessionAdmission(pool),
                  goals: pgSessionStore(pool)
                })
              }
            : {}),
          ...(documentAttachments
            ? {
                readMedia: documentModelMediaReader(documentAttachments),
                writeOutput: documentModelOutputWriter(documentAttachments)
              }
            : {}),
          contextBudget,
          store: catalogStore,
          policy: modelPolicy,
          credentials: catalogCredentials,
          quotaGuard,
          usageMeter,
          traceSink,
          onError: (message) => app.log.warn({ component: 'traces' }, message)
        })
      : null;
  Object.defineProperty(d, 'sessionModelCall', {
    value: sessionModelCall,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const nativeModelCall =
    catalogStore && catalogCredentials && modelPolicy
      ? createGovernedNativeModelCall({
          ...(options.modelProviderFetch ? { fetchImpl: options.modelProviderFetch } : {}),
          ...(pool
            ? { graphs: new SqlProtocolRouteGraphReader(postgresEngine(pool, { detached: true })) }
            : {}),
          store: catalogStore,
          policy: modelPolicy,
          credentials: catalogCredentials,
          quotaGuard,
          usageMeter,
          traceSink,
          onError: (message) => app.log.warn({ component: 'model-gateway' }, message)
        })
      : null;
  const videoGateway =
    pool && artifacts && catalogStore && catalogCredentials && modelPolicy
      ? createGovernedVideoGateway({
          store: catalogStore,
          credentials: catalogCredentials,
          policy: modelPolicy,
          jobs: videoJobs!,
          artifacts,
          graphs: new SqlProtocolRouteGraphReader(postgresEngine(pool, { detached: true })),
          quotaGuard,
          usageMeter,
          traceSink,
          ...(options.modelProviderFetch ? { fetchImpl: options.modelProviderFetch } : {}),
          authorizeDeferred: async (job) => {
            if (!job.gatewayKeyId) return;
            if (!gatewayKeys) throw new Error('video_key_authority_unavailable');
            const key = await gatewayKeys.inspect(job.principal.tenantId, job.gatewayKeyId);
            if ((key.serviceAccountId ?? key.userId) !== job.principal.userId)
              throw new Error('video_key_identity_changed');
            assertGatewayKeyAddress(key.scopes, job.remoteAddress ?? null);
            if (key.serviceAccountId) {
              const account = await serviceAccounts?.authority.read({
                tenantId: job.principal.tenantId,
                subjectId: key.serviceAccountId
              });
              if (!account || account.status !== 'active' || account.workspaceScope.length)
                throw new Error('video_key_scope_unverifiable');
              assertGatewayKeyAddress(
                { ipAllowlist: account.ipAllowlist },
                job.remoteAddress ?? null
              );
              assertGatewayKeyScope(
                { models: account.modelScope, endpoints: account.endpointScope },
                'video.generations',
                job.input.model
              );
            }
            assertGatewayKeyScope(key.scopes ?? {}, 'video.generations', job.input.model);
          },
          onError: (message) => app.log.warn({ component: 'model-gateway' }, message)
        })
      : null;
  if (videoGateway) {
    let stopVideoPump: (() => Promise<void>) | undefined;
    app.addHook('onReady', async () => {
      stopVideoPump = startVideoGatewayPump(videoGateway);
    });
    app.addHook('onClose', async () => {
      await stopVideoPump?.();
    });
  }
  const provider = databaseModelClient ? null : (config.models?.default ?? null);
  const modelClient: ModelClient =
    options.modelClient ??
    assembleModelClient(
      { governed: databaseModelClient, configuredProvider: provider },
      {
        anthropic: AnthropicMessagesModelAdapter,
        openai: OpenAIChatModelAdapter
      }
    );
  // B04: map the database provider catalog onto the harness generation's
  // governed LLM routes — native ctx.llm calls from plugins dispatch through
  // the SAME governed client as Run calls (quota/metering/trace once). The
  // registration queues until a generation mounts, so assembly order never
  // drops routes; credentials stay inside the governed client (C08.7).
  if (catalogStore && modelClient) {
    try {
      const providers = await catalogStore.listProviders(config.runtime.tenantId, {
        ownerUserId: null
      });
      runtime.harness.updateCatalogRoutes(
        boundCatalogRouteRegistration(
          providers,
          modelClient,
          // R03.1: every native ctx.llm call on catalog routes resolves its
          // identity through the trusted session→Run binding — unmapped
          // sessions refuse instead of falling back to a default model or
          // the process principal.
          catalogInvocationResolver({
            ledger: d.apiRunLedger!,
            runs: d.apiRunBindingReader!
          }),
          // Review 2026-10-09 #5: the SAME advisory capacity resolver the
          // catalog hot-update path passes — cold start, hot update and the
          // worker give the capacity-aware policy identical inputs.
          nativeCurrentRunContext(runStore, () => runtime.agentContext, assemblyModelCapacity)
        )
      );
    } catch (error) {
      monitor.record({
        layer: 'L3',
        level: 'error',
        component: 'model-gateway',
        name: 'harness.route_registration_failed',
        message: `governed LLM route registration failed: ${String(error)}`
      });
    }
  }
  catalogGovernedClient.current = modelClient;
  return {
    redisConnection,
    channelAdmissionLimiter,
    channelBindingService,
    channelIdentityResolver,
    channelBinder,
    budgetFiber,
    budgetHost,
    quotaGuard,
    usageLedger,
    usageMeter,
    nonModelUsage,
    databaseModelClient,
    sessionModelCall,
    nativeModelCall,
    videoGateway,
    provider,
    modelClient
  };
}

/** @internal */
export type UsageAndModelsScope = SessionCatalogScope &
  Awaited<ReturnType<typeof composeUsageAndModels>>;
