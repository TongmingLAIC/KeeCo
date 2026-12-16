import { currentHostPlatform } from '@keeco/connections';
import { createDocumentContentStore } from '@keeco/document';
import { PgCoreMemoryProvider } from '@keeco/execution-plane';
import { ModelDescriptorRevisionService } from '@keeco/model-gateway';
import {
  AgentPublicationSource,
  ModelPublicationSource,
  SkillPublicationSource
} from '@keeco/plugins/composition';
import { communitySkillSource } from '@keeco/plugins/linkee-community';
import { DNSAddressResolver, SafeWebTransport } from '@keeco/websearch';
import { pgAgentStoreAuthority } from '../agent-store-authority.js';
import { type InstalledCatalogOptions } from '../installed-skill-catalog.js';
import { pgModelStoreAuthority } from '../model-store-authority.js';
import { publicSkillSource } from '../public-skill-network.js';
import { pgSkillStoreAuthority } from '../skill-store-authority.js';
import { CatalogSpeechModels } from '../speech-models.js';
import {
  createSkillHubCredentialReader,
  createSkillHubCredentialWriter
} from '../storage/skill-hub-credentials.js';
import { type SkillUseRecorder } from '@keeco/agent-runtime';
import { AsrService, SqlAsrStore, asrAccountDirectory } from '@keeco/asr';
import type { Fiber } from '@keeco/cordis';
import { SqlDocumentStore, createDocumentPlugin } from '@keeco/document';
import { NotificationService, SqlNotificationStore } from '@keeco/plugins/notifications';
import {
  SqlSkillHubStore,
  SqlSkillPublicationStore,
  SkillHubAcquisitionService,
  SkillHubClient,
  SkillPublicationService,
  type HubSourceConfig
} from '@keeco/plugins/skills';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { EnterpriseSpeechBinding } from '../enterprise-speech-binding.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  NativeAgentBuildService,
  SqlAgentPlatformStore,
  type AgentAuthoringAuthorization
} from '@keeco/plugins/agents';
import { createKnowledgeService } from '@keeco/plugins/knowledge';
import { type WebSearchService } from '@keeco/plugins/websearch';
import type { FastifyRequest } from 'fastify';
import { ResidentAgents, residentOwnerOf } from '../resident-agents.js';
import { residentAgentStore as createResidentAgentStore } from '../resident-agent-store.js';
import { installedMemoryGuide } from '../memory-guide.js';
import type { PluginPlatformScope } from './plugin-platform.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  quotaGuard: import('@keeco/quota').QuotaGuard;
  usageMeter: import('@keeco/usage').UsageMeter | null;
};

/** @internal */
export async function composeCatalogs(d: PluginPlatformScope) {
  const {
    accountBundles,
    accountParticipation,
    app,
    artifacts,
    authorizeSkill,
    catalogCredentials,
    catalogStore,
    composition,
    config,
    feishuBundle,
    hasTenantPermission,
    identity,
    modelPolicy,
    nativeBundles,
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
  // Skills domain (E01 round-4/6): the binding authority pins skill revisions
  // with verified entry-content digests; database-backed only, same honesty
  // rule as every other surface — without a pool no skill pins are minted and
  // pinned-skill runs fail closed. Round-6: the artifact byte port makes the
  // skills domain itself authorize v2 entry bytes through THIS tenant's live
  // artifact records (upload/proof live in the artifact plane); without the
  // artifact plane v2 publish/read fail closed — a digest alone authorizes
  // nothing.
  // Agent authoring (P12a): drafts/editor/revisions over durable rows;
  // database-backed only, same honesty rule as the catalog surface.
  const agentPlatformStore = pool
    ? new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
    : null;
  const skillPublications =
    pool && skills
      ? new SkillPublicationService(
          skills,
          new SqlSkillPublicationStore(postgresEngine(pool, { detached: true }))
        )
      : null;
  const modelSourceAuthority =
    pool && accountParticipation
      ? pgModelStoreAuthority(pool, accountParticipation, (scope, permission) =>
          hasTenantPermission({ id: scope.userId, tenantId: scope.tenantId }, permission)
        )
      : null;
  const modelDescriptors = catalogStore ? new ModelDescriptorRevisionService(catalogStore) : null;
  const modelStoreSource =
    modelDescriptors && modelSourceAuthority
      ? new ModelPublicationSource(
          runtime.context.pluginResources.catalog,
          modelDescriptors,
          modelSourceAuthority
        )
      : null;
  if (modelStoreSource) runtime.context.pluginResources.attachModelSource(modelStoreSource);
  const skillStoreSource =
    pool && skills && skillPublications
      ? new SkillPublicationSource(
          runtime.context.pluginResources.catalog,
          skills,
          skillPublications,
          pgSkillStoreAuthority(pool, authorizeSkill)
        )
      : null;
  if (skillStoreSource) {
    runtime.context.pluginResources.attachSkillSource(skillStoreSource);
  }
  // Skill Hub (community / linkee.ac.cn, 2026-10-01 §7): the hub is a skill
  // SOURCE adapter, never a second registry. YAML carries only origins,
  // timeouts and caps; per-tenant API keys are sealed through the SecretsBox
  // and resolve per request. Clients are per-tenant because the API key (and
  // therefore the cache) must never cross tenants. Without a pool, artifacts,
  // publications or configured sources the hub surface answers "not
  // configured" — it never pretends an empty catalog is a live one.
  const skillHubStore = pool ? new SqlSkillHubStore(postgresIsolatedEngine(pool)) : null;
  const skillHubTarget = {
    operatingSystem: currentHostPlatform(),
    clientType: 'web' as const
  };
  const skillHubSources: HubSourceConfig[] = config.skillHub
    ? config.skillHub.sources.map((source) => ({
        key: source.key,
        origin: source.origin,
        ...(source.publishOrigin
          ? {
              publishOrigin:
                source.key === 'community'
                  ? communitySkillSource(source).publishOrigin
                  : source.publishOrigin
            }
          : {}),
        timeoutMs: source.timeoutMs,
        searchRows: source.searchRows,
        ...(source.searchCacheMs !== undefined ? { searchCacheMs: source.searchCacheMs } : {}),
        ...(source.detailCacheMs !== undefined ? { detailCacheMs: source.detailCacheMs } : {}),
        ...(source.maxPackageBytes !== undefined ? { maxPackageBytes: source.maxPackageBytes } : {})
      }))
    : [communitySkillSource(config.pluginCommunity)];
  const skillHubClientCache = new Map<
    string,
    { client: SkillHubClient; acquisitions: SkillHubAcquisitionService }
  >();
  const skillHubCredentialWriter =
    pool && secretsBox
      ? createSkillHubCredentialWriter(postgresEngine(pool, { detached: true }), secretsBox)
      : null;
  const publicSkillNetwork = new SafeWebTransport({
    proxyMode: config.websearch.proxyMode,
    proxyUrl: config.websearch.proxyUrl,
    noProxy: config.websearch.noProxy,
    resolver: new DNSAddressResolver(config.websearch.dnsServers)
  });
  app.addHook('onClose', () => publicSkillNetwork.close());
  const skillHubFor = (
    tenantId: string
  ): { client: SkillHubClient; acquisitions: SkillHubAcquisitionService } | null => {
    if (!pool || !skills || !artifacts || !skillPublications || !skillHubStore) return null;
    const cached = skillHubClientCache.get(tenantId);
    if (cached) return cached;
    const client = new SkillHubClient({
      publicSkills: publicSkillSource(publicSkillNetwork, async () => tenantId),
      sources: skillHubSources,
      credentials: createSkillHubCredentialReader(
        postgresEngine(pool, { detached: true }),
        secretsBox,
        tenantId
      )
    });
    const acquisitions = new SkillHubAcquisitionService(
      client,
      skills,
      artifacts,
      skillPublications,
      skillHubStore,
      { target: skillHubTarget }
    );
    const entry = { client, acquisitions };
    if (skillHubClientCache.size >= 64) {
      const oldest = skillHubClientCache.keys().next().value;
      if (oldest !== undefined) skillHubClientCache.delete(oldest);
    }
    skillHubClientCache.set(tenantId, entry);
    return entry;
  };

  const installedCatalogOptions: InstalledCatalogOptions = {
    service: skills,
    builtinSkills: (actor) => residentAgents?.installedSkills(actor) ?? Promise.resolve([]),
    memoryGuide: (actor, service) =>
      installedMemoryGuide(d.standardMcpSession, actor, 'http-session', service),
    hostBundles: [...nativeBundles, ...accountBundles, feishuBundle],
    acquisitionsFor: (tenantId) => skillHubFor(tenantId)?.acquisitions ?? null,
    resourceManagement: () => runtime.context.get('pluginResources')?.management,
    standard: standardPlugins,
    workspaceId: config.runtime.workspaceId,
    ...(standardSkillOwner
      ? {
          standardSkillPublication: (tenantId: string, acquisitionKey: string) =>
            standardSkillOwner.publicationOf(tenantId, acquisitionKey)
        }
      : {})
  };
  // §7.5 use-fact evidence sink for the execution authority: 'read'/'applied'
  // facts arrive only from real dispatch assembly (verified bytes served /
  // sealed pin accepted with a ledger run row). Hub ownership is tested per
  // fact — locally authored skills record nothing. Facts are best-effort
  // telemetry: a recorder failure is swallowed (the authority also guards)
  // and never fails a run.
  const skillHubUseRecorder: SkillUseRecorder | null = skillHubStore
    ? {
        record: async (fact) => {
          const hub = skillHubFor(fact.tenantId);
          if (!hub) return;
          const acquisition = await hub.acquisitions.acquisitionOfSkill(
            fact.tenantId,
            fact.skillId
          );
          if (!acquisition) return;
          await hub.acquisitions.recordUse({
            tenantId: fact.tenantId,
            principalUserId: fact.principal
              ? fact.principal.kind === 'user'
                ? fact.principal.id
                : `${fact.principal.kind}:${fact.principal.id}`
              : '',
            runId: fact.runId,
            skillId: fact.skillId,
            revisionId: fact.revisionId,
            entryContentDigest: fact.entryContentDigest,
            useKind: fact.useKind,
            dedupeKey: `hub:${fact.useKind}:${fact.runId ?? 'unbound'}:${fact.revisionId}`
          });
        }
      }
    : null;
  const agentPlatform = agentPlatformStore ? new AgentAuthoringService(agentPlatformStore) : null;
  let residentAgents: ResidentAgents | null = null;
  const residentAgentStore = pool
    ? createResidentAgentStore(postgresEngine(pool, { detached: true }))
    : null;
  const residentOwnerForRequest = (request: FastifyRequest) =>
    residentOwnerOf(d.host.principal(request));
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
    agentPlatformStore && pool && runtime.context.pluginResources
      ? new AgentPublicationSource(
          runtime.context.pluginResources.catalog,
          agentPlatformStore,
          pgAgentStoreAuthority(pool, authorizeAgentAuthoring),
          {
            verifyDependency: (...args) =>
              runtime.context.pluginResources.verifySkillDependency(...args),
            verifyInstalledDependency: (...args) =>
              runtime.context.pluginResources.verifyInstalledSkillDependency(...args)
          }
        )
      : null;
  if (agentStoreSource) runtime.context.pluginResources.attachAgentSource(agentStoreSource);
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
  const notifications = pool
    ? new NotificationService(new SqlNotificationStore(postgresEngine(pool)))
    : null;
  // KeeCoMem (P16): the memory Cordis plugins mount after collaboration
  // access exists. Without a database the routes stay unmounted (honest 404).
  // The fibers are disposed on shutdown before the pool ends.
  const coreMemory = pool ? new PgCoreMemoryProvider(pool) : null;
  let websearch: WebSearchService | null = null;
  let memoryFiber: Fiber | null = null;
  // Knowledge bases (P16 batches 3+4): the builtin module owns construction —
  // the engine assembles from configuration (unset = degraded mode; an unknown
  // type fails configuration parsing rather than silently degrading).
  const knowledge = pool
    ? createKnowledgeService(postgresEngine(pool, { detached: true }), config.knowledge)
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
    skillPublications,
    modelSourceAuthority,
    modelDescriptors,
    modelStoreSource,
    skillStoreSource,
    skillHubTarget,
    skillHubCredentialWriter,
    skillHubFor,
    installedCatalogOptions,
    skillHubUseRecorder,
    agentPlatform,
    get residentAgents() {
      return residentAgents;
    },
    set residentAgents(value) {
      residentAgents = value;
    },
    residentAgentStore,
    residentOwnerForRequest,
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
