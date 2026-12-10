import type { ArtifactService } from '@keeco/artifacts';
import {
  AnthropicMessagesModelAdapter,
  OpenAIChatModelAdapter,
  type ModelClient
} from '@keeco/agent-runtime';
import type { AppConfig } from '@keeco/config';
import {
  assembleModelClient,
  boundCatalogRouteRegistration,
  catalogInvocationResolver,
  createGoalModelBudgetResolver,
  createGovernedAdHocModelCall,
  createGovernedDispatchModelClient,
  createGovernedNativeModelCall,
  createGovernedVideoGateway,
  documentModelMediaReader,
  documentModelOutputWriter,
  nativeCurrentRunContext
} from '@keeco/execution-plane';
import {
  SqlProtocolRouteGraphReader,
  resolveDefaultModelIdentifier,
  startVideoGatewayPump,
  type ContextBudgetPolicy,
  type ModelCatalogStore,
  type ModelPrincipal
} from '@keeco/model-gateway';
import type { MonitorService } from '@keeco/monitor';
import { PgSessionAdmission, pgSessionStore } from '@keeco/plugins/sessions';
import type { ServiceAccountService } from '@keeco/identity';
import type { createGatewayTraceSink } from '@keeco/traces';
import { postgresEngine, type createPool } from '@keeco/storage';
import type { FastifyInstance } from 'fastify';
import type { DocumentHostAttachments } from '../../document-attachments.js';
import { assertGatewayKeyAddress, assertGatewayKeyScope } from '../../gateway-key-policy.js';
import type { PlatformRuntime } from '../../runtime.js';
import type { assembleArtifactStorage } from './artifact-assembly.js';
import type { ModelCatalogCore, assembleGatewayKeys } from './model-catalog-assembly.js';
import type { RunOrchestrationAssembly } from './run-orchestration-assembly.js';

type Pool = ReturnType<typeof createPool>;

export interface ModelBindingAssemblyDeps {
  readonly pool: Pool | null;
  readonly config: AppConfig;
  readonly app: FastifyInstance;
  readonly runtime: PlatformRuntime;
  readonly monitor: MonitorService;
  readonly catalogStore: ModelCatalogCore['catalogStore'];
  readonly catalogCredentials: ModelCatalogCore['catalogCredentials'];
  readonly modelPolicy: ModelCatalogCore['modelPolicy'];
  readonly assemblyModelCapacity: ModelCatalogCore['assemblyModelCapacity'];
  readonly catalogGovernedClient: ModelCatalogCore['catalogGovernedClient'];
  readonly runStore: Parameters<typeof nativeCurrentRunContext>[0];
  readonly apiRunLedger: RunOrchestrationAssembly['apiRunLedger'];
  readonly apiRunBindingReader: RunOrchestrationAssembly['apiRunBindingReader'];
  readonly documentAttachments: DocumentHostAttachments | null;
  readonly artifacts: ArtifactService | null;
  readonly videoJobs: ReturnType<typeof assembleArtifactStorage>['videoJobs'];
  readonly gatewayKeys: ReturnType<typeof assembleGatewayKeys>['gatewayKeys'];
  readonly serviceAccounts: ServiceAccountService | null;
  readonly quotaGuard: PlatformRuntime['context']['budget']['quota'];
  readonly usageMeter: PlatformRuntime['context']['budget']['meter'];
  readonly traceSink: ReturnType<typeof createGatewayTraceSink> | null;
  readonly options: {
    readonly modelProviderFetch?: typeof fetch;
    readonly contextBudget?: ContextBudgetPolicy;
    readonly modelClient?: ModelClient;
  };
}

export interface ModelBindingAssembly {
  readonly databaseModelClient: ModelClient | null;
  readonly sessionModelCall: ReturnType<typeof createGovernedAdHocModelCall> | null;
  readonly nativeModelCall: ReturnType<typeof createGovernedNativeModelCall> | null;
  readonly videoGateway: ReturnType<typeof createGovernedVideoGateway> | null;
  readonly provider: NonNullable<NonNullable<AppConfig['models']>['default']> | null;
  readonly modelClient: ModelClient;
}

/**
 * Model binding (E01): dispatched runs authorize as their OWN principal —
 * the trusted invocation context derived from the persisted binding — and
 * the dispatch client verifies the sealed model semantics at its single,
 * final resolution before the wire (quota, adapter and metering all consume
 * that one result). Legacy/ad-hoc calls keep the runtime worker principal
 * with the same default resolution. Without catalog authority, Agent
 * execution refuses; configuration must enter the shared catalog and
 * governance path.
 */
export async function assembleModelBinding(
  deps: ModelBindingAssemblyDeps
): Promise<ModelBindingAssembly> {
  const { pool, config, app, runtime, monitor, options } = deps;
  const {
    catalogStore,
    catalogCredentials,
    modelPolicy,
    runStore,
    documentAttachments,
    artifacts,
    videoJobs,
    gatewayKeys,
    serviceAccounts,
    quotaGuard,
    usageMeter,
    traceSink
  } = deps;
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
            ledger: deps.apiRunLedger!,
            runs: deps.apiRunBindingReader!
          }),
          // Review 2026-10-09 #5: the SAME advisory capacity resolver the
          // catalog hot-update path passes — cold start, hot update and the
          // worker give the capacity-aware policy identical inputs.
          nativeCurrentRunContext(runStore, () => runtime.agentContext, deps.assemblyModelCapacity)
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
  deps.catalogGovernedClient.current = modelClient;
  return {
    databaseModelClient,
    sessionModelCall,
    nativeModelCall,
    videoGateway,
    provider,
    modelClient
  };
}
