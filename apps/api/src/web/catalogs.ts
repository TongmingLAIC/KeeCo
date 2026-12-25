import { memoryContextProvider } from '../composition/web/agent-context-assembly.js';
import { assembleSkillsHub } from '../composition/web/skills-hub-assembly.js';
import { createDocumentContentStore } from '@keeco/document';
import { PgCoreMemoryProvider } from '@keeco/execution-plane';
import { ModelDescriptorRevisionService } from '@keeco/model-gateway';
import { pgAgentStoreAuthority } from '../agent-store-authority.js';
import { pgModelStoreAuthority } from '../model-store-authority.js';
import { CatalogSpeechModels } from '../speech-models.js';
import { AsrService, SqlAsrStore, asrAccountDirectory } from '@keeco/asr';
import type { Fiber } from '@keeco/cordis';
import { SqlDocumentStore, createDocumentPlugin } from '@keeco/document';
import { openNotificationDelivery } from '@keeco/plugins/composition';
import { postgresEngine } from '@keeco/storage';
import { EnterpriseSpeechBinding } from '../enterprise-speech-binding.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  NativeAgentBuildService,
  SqlAgentPlatformStore,
  type AgentAuthoringAuthorization
} from '@keeco/agent-platform';
import { knowledgeProvider } from '@keeco/plugins/composition/knowledge-provider';
import { type WebSearchService } from '@keeco/websearch';
import type { ResidentAgents } from '../resident-agents.js';
import { residentAgentStore as createResidentAgentStore } from '../resident-agent-store.js';
import type { PluginPlatformScope } from './plugin-platform.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  quotaGuard: import('@keeco/quota').QuotaGuard;
  usageMeter: import('@keeco/usage').UsageMeter | null;
};

/** @internal */
export async function composeCatalogs(d: PluginPlatformScope) {
  const {
    webBundles,
    accountParticipation,
    app,
    artifacts,
    authorizeSkill,
    catalogCredentials,
    catalogStore,
    composition,
    config,
    hasTenantPermission,
    identity,
    modelPolicy,
    options,
    pool,
    roleDirectory,
    runtime,
    secretsBox,
    skills,
    standardPlugins,
    standardSkillOwner,
    startupCleanup,
    traceSink
  } = d;
  const later = d as unknown as Later;
  // Agent authoring (P12a): drafts/editor/revisions over durable rows;
  // database-backed only, same honesty rule as the catalog surface.
  const agentPlatformStore = pool
    ? new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    : null;
  const modelSourceAuthority =
    pool && accountParticipation
      ? pgModelStoreAuthority(pool, accountParticipation, (scope, permission) =>
          hasTenantPermission({ id: scope.userId, tenantId: scope.tenantId }, permission)
        )
      : null;
  const modelDescriptors = catalogStore ? new ModelDescriptorRevisionService(catalogStore) : null;
  const modelStoreSource =
    modelDescriptors &&
    modelSourceAuthority &&
    runtime.context.pluginResources.attachModelSource &&
    runtime.context.pluginResources.ModelPublicationSource
      ? new runtime.context.pluginResources.ModelPublicationSource(
          runtime.context.pluginResources.catalog,
          modelDescriptors,
          modelSourceAuthority
        )
      : null;
  if (modelStoreSource) runtime.context.pluginResources.attachModelSource?.(modelStoreSource);
  const skillHub = assembleSkillsHub({
    pool,
    config,
    app,
    runtime,
    skills,
    artifacts,
    secretsBox,
    authorizeSkill,
    standardPlugins,
    standardSkillOwner,
    webBundles,
    standardMcpSession: () => d.standardMcpSession,
    builtinSkills: (actor) => residentAgents?.installedSkills(actor) ?? Promise.resolve([])
  });
  const agentPlatform = agentPlatformStore ? new AgentAuthoringService(agentPlatformStore) : null;
  let residentAgents: ResidentAgents | null = null;
  const residentAgentStore = pool
    ? createResidentAgentStore(postgresEngine(pool, { detached: true }))
    : null;
  const agentLifecycle = agentPlatformStore ? new AgentLifecycleService(agentPlatformStore) : null;
  const authorizeAgentAuthoring: AgentAuthoringAuthorization = async (actor, agent) => {
    const user = await identity?.userById(actor.userId);
    if (!user || user.tenantId !== actor.tenantId || user.status !== 'active') return false;
    if ((await roleDirectory?.getTenantStatus(actor.tenantId)) !== 'active') return false;
    return (
      agent.createdBy === actor.userId ||
      hasTenantPermission({ id: actor.userId, tenantId: actor.tenantId }, 'agent.manage')
    );
  };
  const agentStoreSource =
    agentPlatformStore &&
    pool &&
    runtime.context.pluginResources?.attachAgentSource &&
    runtime.context.pluginResources.AgentPublicationSource
      ? new runtime.context.pluginResources.AgentPublicationSource(
          runtime.context.pluginResources.catalog,
          agentPlatformStore,
          pgAgentStoreAuthority(pool, authorizeAgentAuthoring),
          {
            verifyDependency: (...args) =>
              runtime.context.pluginResources.verifySkillDependency?.(...args) ??
              Promise.reject(new Error('app_store_host_unavailable')),
            verifyInstalledDependency: (...args) =>
              runtime.context.pluginResources.verifyInstalledSkillDependency?.(...args) ??
              Promise.reject(new Error('app_store_host_unavailable'))
          }
        )
      : null;
  if (agentStoreSource) runtime.context.pluginResources.attachAgentSource?.(agentStoreSource);
  const nativeAgentBuild = agentPlatformStore
    ? new NativeAgentBuildService(agentPlatformStore, authorizeAgentAuthoring)
    : null;
  // Document authority (P14 batch 2): the Host callback surface mounts only
  // with the database (revision/proposal/receipt store), a configured host
  // token key, and the artifact plane carrying attachment bytes — the legacy
  // constructor refused to build the handler without all three.
  const documentFiber = pool
    ? await composition.mount({
        name: '@keeco/document',
        plugin: createDocumentPlugin(
          new SqlDocumentStore(postgresEngine(pool), createDocumentContentStore(config.artifacts))
        )
      })
    : null;
  const documentPluginHost = documentFiber ? runtime.context.document : null;
  if (documentPluginHost) startupCleanup.borrow('document', () => documentPluginHost.close());
  const documentStore = documentPluginHost?.store ?? null;
  // Notifications (P15 batch 1): database-backed only, owner-scoped self reads.
  const notifications = pool ? openNotificationDelivery(postgresEngine(pool)) : null;
  if (notifications) runtime.kernel.notifications.connect(notifications);
  // KeeCoMem (P16): the memory Cordis plugins mount after collaboration
  // access exists. Without a database the routes stay unmounted (honest 404).
  // The fibers are disposed on shutdown before the pool ends.
  const coreMemory = pool && memoryContextProvider() ? new PgCoreMemoryProvider(pool) : null;
  let websearch: WebSearchService | null = null;
  let memoryFiber: Fiber | null = null;
  // Knowledge bases (P16 batches 3+4): the builtin module owns construction —
  // the engine assembles from configuration (unset = degraded mode; an unknown
  // type fails configuration parsing rather than silently degrading).
  const knowledge = pool
    ? (knowledgeProvider?.open(postgresEngine(pool, { detached: true }), config.knowledge) ?? null)
    : null;

  // ASR bridging (P15 batch 4): settings/preferences persist sealed provider
  // credentials, so the surface needs both the database and the secrets box;
  // without them the routes stay unmounted (honest 404, never faked).
  const asr =
    pool && secretsBox
      ? new AsrService(
          new SqlAsrStore({
            engine: postgresEngine(pool, { detached: true }),
            directory: asrAccountDirectory(postgresEngine(pool, { detached: true })),
            cipher: {
              seal: async (plaintext, aad) => secretsBox.encrypt(plaintext, aad),
              unseal: async (ciphertext, aad) => secretsBox.decrypt(ciphertext, aad)
            },
            openLegacyField: (ciphertext) => secretsBox.decrypt(ciphertext)
          })
        )
      : null;
  const enterpriseSpeechBinding =
    pool && catalogStore ? new EnterpriseSpeechBinding(pool, catalogStore) : undefined;
  const speechModels =
    catalogStore && modelPolicy && catalogCredentials
      ? new CatalogSpeechModels({
          ...(enterpriseSpeechBinding ? { enterpriseBinding: enterpriseSpeechBinding } : {}),
          ...(options.speechModelDial ? { dial: options.speechModelDial } : {}),
          store: catalogStore,
          policy: modelPolicy,
          credentials: catalogCredentials,
          quotaGuard: { enforceRequest: (input) => later.quotaGuard.enforceRequest(input) },
          get usageMeter() {
            return later.usageMeter;
          },
          ...(traceSink ? { traceSink } : {})
        })
      : undefined;
  let registerDeviceSpeech: (() => void) | undefined;
  return {
    agentPlatformStore,
    modelSourceAuthority,
    modelDescriptors,
    modelStoreSource,
    ...skillHub,
    agentPlatform,
    get residentAgents() {
      return residentAgents;
    },
    set residentAgents(value) {
      residentAgents = value;
    },
    residentAgentStore,
    agentLifecycle,
    authorizeAgentAuthoring,
    agentStoreSource,
    nativeAgentBuild,
    documentFiber,
    documentPluginHost,
    documentStore,
    notifications,
    coreMemory,
    get websearch() {
      return websearch;
    },
    set websearch(value) {
      websearch = value;
    },
    get memoryFiber() {
      return memoryFiber;
    },
    set memoryFiber(value) {
      memoryFiber = value;
    },
    knowledge,
    asr,
    enterpriseSpeechBinding,
    speechModels,
    get registerDeviceSpeech() {
      return registerDeviceSpeech;
    },
    set registerDeviceSpeech(value) {
      registerDeviceSpeech = value;
    }
  };
}

/** @internal */
export type CatalogsScope = PluginPlatformScope & Awaited<ReturnType<typeof composeCatalogs>>;
