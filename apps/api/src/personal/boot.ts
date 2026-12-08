import { searchStandardPlugins } from '../workspace-search-plugins.js';
import { selectApplicationStorage } from '@keeco/config';
import {
  ConnectorConnectionInteractions,
  ConnectorToolPreparation,
  ConnectorToolTarget,
  SqliteApplicationInvocation,
  connectionToolPins,
  resolveSessionConnectors
} from '@keeco/execution-plane';
import { pluginKeyEnabled } from '@keeco/plugins/composition';
import { monitorPackage } from '@keeco/plugins/monitor';
import { KnowledgeSubscriptionPlans } from '@keeco/plugins/knowledge-subscription/host/plans';
import { CommunityError } from '@keeco/plugins/linkee-community';
import { BundleSession } from '../bundle-session.js';
import type { SkillsAdmin } from '@keeco/plugins/skills';
import { LocalPluginCredentialAuthority } from '../plugin-credential-authority.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import {
  localResourceSourceBindings,
  type InstalledApplicationSourceAdapter
} from '../plugin-resource-source-bindings.js';
import { SessionPluginContextCache } from '../session-plugin-context.js';
import { SandboxedGraphRuntime } from '@keeco/agent-runtime/graph';
import type { ExecutionBindingAuthority, ExecutionTarget, RunScope } from '@keeco/agent-runtime';
import { type ArtifactReferenceRetainer } from '@keeco/artifacts';
import { type AppConfig } from '@keeco/config';
import type { Principal, SessionPluginSelection } from '@keeco/contracts';
import {
  CapabilityPermissions,
  GraphSessionCompositions,
  NativeAgentTools,
  SessionEvidenceReader,
  applicationDomain,
  createGoalModelBudgetResolver,
  createGovernedDispatchModelClient,
  createPersonalLocalModelTarget,
  createPersonalLocalSessionLoop,
  createPersonalLocalSubmissionResolver,
  documentModelMediaReader,
  documentModelOutputWriter,
  modelAuthorityOf
} from '@keeco/execution-plane';
import {
  openSqliteCatalogOwnerResolver,
  type HostCatalogOwnerResolver,
  SqlIdentityStore,
  openSqliteIdentityStore,
  LocalOwnerStore
} from '@keeco/identity';
import type { CatalogOwnerResolver } from '@keeco/model-gateway';
import { PersonalLocalModelAccessPolicy, ProviderCredentialResolver } from '@keeco/model-gateway';
import { type PersonalLocalModelCatalogServices } from '@keeco/plugins';
import { type LocalPluginContribution } from '@keeco/plugins/composition';
import { externalAgentPlugins } from '@keeco/plugins/external-agents';
import { SecretsAccess } from '@keeco/secrets';
import type { SqliteDatabase } from '@keeco/storage/local';
import {
  ensurePersonalDataLayout,
  measurePersonalDataCapacity,
  resolvePersonalDataRoot
} from '@keeco/storage/local';
import { AsyncLocalStorage } from 'node:async_hooks';
import process from 'node:process';
import { type LocalActor } from '../app-core.js';
import { hostOperatingSystem } from '../builtin-bundles.js';
import { resolveSessionPluginComposition } from '../cordis-session-binding.js';
import { dataSourceDependencies } from '../data-dependencies.js';
import { DocumentHostAttachments } from '../document-attachments.js';
import { ResidentAgents } from '../resident-agents.js';
import { openLocalAgents } from '../local-agents.js';
import { openLocalAuthoring } from '../local-authoring.js';
import { openLocalAutomation } from '../local-automation.js';
import { LocalConnectedModels } from '../local-connected-models.js';
import { mountLocalDataChat } from '../local-data-chat.js';
import { localModelGovernance } from '../local-data-models.js';
import { LocalDataPluginAuthority } from '../local-data-plugin-authority.js';
import { localFilesAuthority } from '../local-files-authority.js';
import { openLocalMemory } from '../local-memory.js';
import { LocalPluginAuthority } from '../local-plugin-authority.js';
import { localPluginComponents, withPluginComponentScope } from '../local-plugin-components.js';
import { memoizePluginOwner, withPluginOwnerScope } from '../local-plugin-owner.js';
import { openLocalPluginHost } from '../local-plugin-platform.js';
import { openLocalSkills } from '../local-skills.js';
import { openLocalStandardPlugins } from '../local-standard-plugins.js';
import { openLocalWorkflowExecution } from '../local-workflow-execution.js';
import { personalWorkspaceRegistrations } from '../local-workspace-profile.js';
import { SecretsAccessOutboundSealer } from '../outbound-enrollment.js';
import { loadRepositoryOAuthFile, repositoryDnsOptions } from '../repository-authorization.js';
import { type PlatformRuntime } from '../runtime.js';
import {
  type LocalDelegationState,
  type PersonalLocalDelegationBilling
} from '../local-delegation.js';
import {
  assertPersonalLocalConfig,
  createProviderBackedHostIdentity,
  type PersonalLocalOptions
} from '../local-entry.js';

type Entry = { config: AppConfig; options: PersonalLocalOptions };

/** Declared by a later part; read only once that part has run. */
type Later = {
  database: SqliteDatabase;
  validateFileModelInputs: ((
    actor: {
      tenantId: string;
      userId: string;
    },
    invocation: import('@keeco/agent-protocol').ModelGenerateRequest['invocation'],
    request?: import('@keeco/agent-protocol').ModelGenerateRequest,
    signal?: AbortSignal
  ) => Promise<void>) & {
    media: (
      actor: {
        tenantId: string;
        userId: string;
      },
      invocation: import('@keeco/agent-protocol').ModelGenerateRequest['invocation'],
      source: {
        kind: 'attachment';
        processing?: 'plain-text-v1' | 'document-parse-v1';
        attachmentId: string;
        digest?: string;
        mediaType: string;
        name?: string;
        byteSize?: number;
      },
      signal?: AbortSignal
    ) => Promise<void>;
  };
  sessionAttachments: {
    publish: (
      actor: import('@keeco/document').DocumentActor,
      attachment: import('@keeco/document').DocumentAttachmentBytes<Buffer<ArrayBufferLike>>
    ) => Promise<import('@keeco/document').DocumentAttachmentBytes<Buffer<ArrayBufferLike>>>;
    read: (
      actor: Parameters<DocumentHostAttachments['read']>[0],
      id: string
    ) => Promise<import('@keeco/document').DocumentAttachmentBytes<Buffer<ArrayBufferLike>>>;
    find: (
      actor: Parameters<DocumentHostAttachments['read']>[0],
      id: string
    ) => Promise<import('@keeco/document').DocumentAttachmentBytes<Buffer<ArrayBufferLike>> | null>;
    metadata: (
      actor: Parameters<DocumentHostAttachments['metadata']>[0],
      id: string
    ) => Promise<{
      id: string;
      artifactId: string;
      importKey: string;
      name: string;
      mediaType: string;
      sizeBytes: number;
      digest: string;
    }>;
    openReader: (
      actor: Parameters<DocumentHostAttachments['openReader']>[0],
      id: string,
      context?: Parameters<DocumentHostAttachments['openReader']>[2]
    ) => Promise<{
      reader: {
        close: () => Promise<void>;
        next: () => Promise<IteratorResult<Uint8Array<ArrayBufferLike>, unknown>>;
      };
      metadata: {
        id: string;
        artifactId: string;
        importKey: string;
        name: string;
        mediaType: string;
        sizeBytes: number;
        digest: string;
      };
    }>;
  };
  runtime: PlatformRuntime;
  connectedModels: LocalConnectedModels;
  localTools: NativeAgentTools | undefined;
  owners: LocalOwnerStore;
  localHostFacts: {
    profile: 'web' | 'desktop' | 'mobile' | 'worker';
    platform: 'ios' | 'android' | 'linux' | 'darwin' | 'win32';
    arch: 'arm64' | 'x64';
    publicIngress: boolean;
    loopbackCallback: boolean;
    keystore: 'none' | 'secure-enclave' | 'android-keystore' | 'tpm' | 'keychain' | 'server-kms';
    clis: Record<
      string,
      {
        version: string;
        sha256: string;
      }
    >;
    confidentialAppStorage?: boolean | undefined;
  };
  composeLocalPlugins: (
    principal: Parameters<typeof resolveSessionPluginComposition>[2],
    selections: readonly SessionPluginSelection[],
    metadataOnly?: boolean
  ) => Promise<{
    tools: import('@keeco/agent-runtime').BoundTool[];
    composition: import('@keeco/agent-runtime').BoundSessionPlugin[];
  }>;
  sessionPluginContextKey: (
    principal: import('@keeco/agent-runtime').ExecutionPrincipal,
    input: unknown
  ) => Promise<string>;
};

/** @internal */
export async function composeBoot(d: Entry) {
  const { config, options } = d;
  const later = d as unknown as Later;
  const repositoryOAuthConfigs = loadRepositoryOAuthFile(config.repositoryOAuthFile);
  const repositoryDns = repositoryDnsOptions(config.repositoryDnsServers);
  // Background work rechecks the authority of durable runs. It must not
  // inherit the SQLite commit guards of the request that wakes it.
  const runInHostContext = AsyncLocalStorage.snapshot();
  if (selectApplicationStorage(config).engine !== 'sqlite')
    throw new Error('Trusted host requires its configured SQLite storage adapter');
  assertPersonalLocalConfig(config);
  options.onStartupStage?.('local-data');
  const layout = resolvePersonalDataRoot(config.personal!.dataRoot!);
  await ensurePersonalDataLayout(layout);
  // Disk headroom preflight (feat/disk-policy, replaces the §1 10%-ratio
  // line): the minimum free requirement is derived from the dataRoot's own
  // occupancy — clamp(2 × dataRootBytes, 1 GiB, 32 GiB) — never from a share
  // of the volume, so a large disk is not harassed over KeeCo's ~130 MB
  // footprint. Tier facts ride the existing diagnostics: this `[personal-local]`
  // stderr channel is what the desktop supervisor pipes into its rotating
  // backend log, and the same measurement is re-served verbatim through the
  // existing `/api/v1/system/local-performance` endpoint (`disk` field). The
  // IPC stage enum (LocalHostStartupStage) is a frozen contracts value set
  // consumed by apps/desktop — extending it is outside this change's scope.
  // Advisory, as before: no tier here ever blocks startup.
  const capacity = await measurePersonalDataCapacity(layout.root, config.personal?.diskPolicy);
  if (capacity.tier === 'warn') {
    console.warn(
      `[personal-local] disk headroom below project requirement at ${layout.root}: ` +
        `${capacity.freeBytes} bytes free, dataRoot uses ${capacity.dataDirBytes} bytes ` +
        `(scan complete: ${capacity.dataDirBytesComplete}), minimum required ${capacity.minFreeBytes} bytes`
    );
  } else if (capacity.tier === 'critical') {
    // Escalated log line — same channel, error level. Startup still proceeds;
    // the EC-08 write reservation below bounds further growth instead.
    console.error(
      `[personal-local] CRITICAL disk headroom at ${layout.root}: ` +
        `${capacity.freeBytes} bytes free, minimum required ${capacity.minFreeBytes} bytes ` +
        `(critical below ${capacity.criticalBelowBytes} bytes), dataRoot uses ${capacity.dataDirBytes} bytes ` +
        `(scan complete: ${capacity.dataDirBytesComplete}); EC-08 write reservation ` +
        `${capacity.writeReservationBytes} bytes will be set — startup continues (advisory)`
    );
  }

  // Desktop host vault (A05 startup protocol, wired 2026-10-18): resolve the
  // master-key ring BEFORE any composition or harness starts, so a broken,
  // locked or unavailable vault aborts boot with the typed code and nothing
  // half-composed is left behind. SecretsAccess is A02's fail-closed facade —
  // box() creates the key exactly once on first boot (host is the only
  // writer); the same instance serves every later consumer, and per-operation
  // reads keep failing closed if the keychain locks afterwards. A bare CLI
  // launch passes no provider and keeps the historical argv-free behavior.
  const hostKey = options.hostKey ?? null;
  const secrets = hostKey === null ? null : new SecretsAccess(hostKey);
  if (!secrets) throw new Error('local_owner_host_key_required');
  await secrets.box();
  const outboundSealer = new SecretsAccessOutboundSealer(secrets);
  // Same channel, same key ring: the trusted host identity reads the provider
  // exactly like SecretsAccess above (the boot-time box() call already proved
  // the ring available), so identity and encryption can never disagree on
  // which key is active. Absent channel ⇒ absent identity, honestly.
  const hostIdentity = hostKey === null ? null : createProviderBackedHostIdentity(hostKey);
  const secretsBootState: 'available' | 'not-configured' =
    secrets !== null ? 'available' : 'not-configured';

  // A02 identity-backed account resolution for personal model preferences
  // (EC-05): opened lazily over the owner database — the catalog store only
  // consults the resolver per operation (savePreference/getPreference),
  // never during composition build, so referencing `database` (bound right
  // after the runtime starts) is safe by execution order.
  let catalogResolver: HostCatalogOwnerResolver | null = null;
  const catalogAccounts: CatalogOwnerResolver = {
    resolveOwnerId: async (tenantId, userId) => {
      catalogResolver ??= await openSqliteCatalogOwnerResolver(later.database);
      return catalogResolver.resolveOwnerId(tenantId, userId);
    }
  };

  // A2 run-scope bridge: the ledger's AgentRunService needs the singleton
  // actor's tenant, but the actor resolver is created further down (and the
  // actor itself exists only after first bootstrap). The holder starts
  // null-safe — every submit honestly refuses missing_service until the real
  // resolver is installed and an actor exists.
  const delegation: LocalDelegationState = {};
  const actorResolution: { resolve: () => Promise<LocalActor | null> } = {
    resolve: async () => null
  };
  // Same holder pattern for the model catalog services (A03's stores mount
  // inside the composition; this entry reads them only lazily, on the same
  // first-submission path that needs an actor — by which time the runtime
  // below has long since provided them).
  const catalogServices: { get: () => PersonalLocalModelCatalogServices | null } = {
    get: () => null
  };
  // B04 parity for the desktop host (A03 ruling request, 2026-10-18): the
  // catalog's provider-change hook. The governed route set is owned by the A2
  // bridge block below — it composes the client lazily from the singleton
  // actor, which does not exist until first bootstrap — so the hook is a
  // holder that block fills (`local-entry`'s usual lazy pattern). Every
  // application swaps the WHOLE catalog route set via updateCatalogRoutes:
  // a per-provider add would leave a deleted provider's route serving.
  const catalogRouteRefresh: { refresh: (() => void) | null } = { refresh: null };
  // A2 model-target binding (user priority ④, 2026-10-18): the ledger's
  // ExecutionTarget over the host's OWN SQLite catalog — dispatch re-resolves
  // model→route→provider→baseUrl+sealed credential per generate, so rotation
  // is absorbed and there is never a cached token or an echo fallback. The
  // accessor is LAZY (called exactly once, on the first submission that also
  // resolves the actor): a transiently unreadable keychain throws through —
  // the agent does not cache on a throw, the next submit retries — while a
  // still-absent actor keeps the service uncomposed and every submit refused
  // missing_service. Absent entirely (no vault channel, or an A1 host) ⇒ the
  // option is undefined and the composition stays targetless: model-call
  // intents stay pending in the durable ledger, never a fabricated result.
  const modelTarget =
    secrets === null || options.admissionRuns !== true
      ? undefined
      : async () => {
          const actor = await actorResolution.resolve();
          if (!actor) return null;
          const services = catalogServices.get();
          if (!services) return null;
          return createPersonalLocalModelTarget({
            readMedia: async (principal, source, signal, invocation) => {
              await later.validateFileModelInputs.media(principal, invocation, source, signal);
              const media = await documentModelMediaReader(later.sessionAttachments)(
                principal,
                source,
                signal
              );
              await later.validateFileModelInputs.media(principal, invocation, source, signal);
              return media;
            },
            validateInput: later.validateFileModelInputs,
            writeOutput: documentModelOutputWriter(later.sessionAttachments),
            governance: {
              ...(await localModelGovernance(later.database)),

              goalBudget: createGoalModelBudgetResolver({
                runs: {
                  getRun: async (id) =>
                    later.runtime.context.personalLocalRuns?.store.getRun(id) ?? null
                },
                admission: later.runtime.context.personalLocalSessions.admission,
                goals: later.runtime.context.personalLocalSessions.store
              })
            },
            governedClient: createGovernedDispatchModelClient,
            store: services.catalog,
            composeClient: (local, governance) => later.connectedModels.client(local, governance),
            credentials: new ProviderCredentialResolver(await secrets.box()),
            principal: { tenantId: actor.tenantId, userId: actor.userId },
            // A04 request 17: the billing wrap fills in with the delegation
            // composition below (same holder pattern as submissionWake) —
            // until then model calls run unmetered into the delegation
            // ledger, exactly as before the seam existed.
            ...(delegationBilling.billing === undefined
              ? {}
              : { wrap: delegationBilling.billing.wrap })
          });
        };
  // A04 request 15a (A2 session execution lane, 2026-10-18): the submission
  // resolver for the SAME AgentRunService the target above joins — a real
  // ExecutionBindingAuthority over this host's own facts. Same-source
  // discipline as the target: the SAME SQLite catalog, and a credential
  // resolver over the SAME `secrets.box()` ring the dispatch client reads
  // (rotation between submission and dispatch is absorbed by design — never
  // cached into a binding); account liveness reads the identity directory's
  // getUser (a missing or non-active account refuses; this host never
  // invents an alive principal). The plugin hands the factory the exact
  // target instance it mounted, so a binding can never seal a capability
  // this host cannot execute. Undefined exactly when modelTarget is — the
  // service stays resolver-less (trusted-local profile), and hosts with a
  // model slice but an empty catalog now refuse model submissions AT ACCEPT
  // (model_unavailable) instead of converging a failure receipt at dispatch:
  // both honest, the former stricter (A04 二十二轮 behavior note).
  // All IO remains brokered by the existing targets; only pure graph code is
  // admitted to the OS worker. This delegate never reads model-owned authority.
  let sandboxModelTarget: ExecutionTarget | null = null;
  let localConnectorTarget: ConnectorToolTarget | undefined;
  let resourceCredentialAuthority: LocalPluginCredentialAuthority | undefined;
  const installedApplicationSources: InstalledApplicationSourceAdapter[] = [];
  let localPermissions: CapabilityPermissions | undefined;
  let localDocumentInput: import('@keeco/document').DocumentConsumerGuard | undefined;
  const documentAccess: import('@keeco/document').DocumentConsumerGuard = (
    actor,
    operation,
    validate,
    action
  ) => {
    if (!localDocumentInput) return Promise.reject(new Error('documents_authority_unavailable'));
    return localDocumentInput(actor, operation, validate, action);
  };
  let localFileInput: ReturnType<typeof localFilesAuthority>['input'] | undefined;
  let localApplicationInvocation: SqliteApplicationInvocation | undefined;
  let agendaPrincipalOf: (runId: string) => Promise<Principal | null> = async () => null;
  let localConnectionInteractions: ConnectorConnectionInteractions | undefined;
  let localConnectionPreparation: ConnectorToolPreparation | undefined;
  const sandbox = new SandboxedGraphRuntime({
    id: 'sandbox-resource-broker',
    kind: 'local-trusted',
    trusted: true,
    canExecute: (id) =>
      [
        sandboxModelTarget,
        later.localTools,
        localConnectorTarget,
        localMcp?.target,
        localData?.target
      ].some((t) => t?.canExecute(id)),
    describeCapability: (id) =>
      [
        sandboxModelTarget,
        later.localTools,
        localConnectorTarget,
        localMcp?.target,
        localData?.target
      ]
        .map((t) => t?.describeCapability(id))
        .find(Boolean) ?? null,
    execute: (command, context) => {
      const target = [
        sandboxModelTarget,
        later.localTools,
        localConnectorTarget,
        localMcp?.target,
        localData?.target
      ].find((t) => t?.canExecute(command.capabilityId));
      if (!target) throw new Error('sandbox_broker_capability_unavailable');
      return target.execute(command, context);
    }
  });
  const sandboxLane = () => ({
    id: sandbox.target.id,
    osIsolation: sandbox.available,
    capabilityIds: []
  });
  let identityDirectory: SqlIdentityStore | undefined;
  let localData: Awaited<ReturnType<typeof mountLocalDataChat>> | undefined;
  let pluginPlatform: Awaited<ReturnType<typeof openLocalPluginHost>> | undefined;
  let localBundles: BundleSession | undefined;
  let dataPlugin: LocalDataPluginAuthority | undefined;
  const hostInstallationIds = new Map<string, string>();
  const hostInstallationId = (key: string) => {
    const id = hostInstallationIds.get(key);
    if (!id) throw new Error('plugin_installation_unavailable');
    return id;
  };
  const requireNativeService = <K extends 'whiteboard' | 'meeting' | 'meetingAgenda'>(key: K) => {
    const service = later.runtime.context.get(key);
    if (!service) throw new PluginUnavailableError();
    return service;
  };
  const memoizedOwner = () =>
    memoizePluginOwner(later.owners, 'device', () => later.owners.current());
  const localHostPlugin = (packageKey: string) =>
    new LocalPluginAuthority({
      packageKey,
      prepare: async (actor, key) => pluginPlatform?.prepareLocalBundle?.(actor, key),
      service: () => {
        if (!pluginPlatform) throw new Error('plugin_service_unavailable');
        return pluginPlatform.service;
      },
      store: () => {
        if (!pluginPlatform) throw new Error('plugin_store_unavailable');
        return pluginPlatform.store;
      },
      host: () => {
        if (!pluginPlatform?.hostBundles) throw new Error('plugin_host_unavailable');
        return pluginPlatform.hostBundles;
      },
      get database() {
        return later.database;
      },
      currentOwner: memoizedOwner,
      lifetime: () => {
        if (!pluginPlatform?.hostBundles) throw new Error('plugin_host_unavailable');
        return pluginPlatform.hostBundles.lifetime(packageKey);
      }
    });
  let knowledgePlans: KnowledgeSubscriptionPlans | undefined;
  let ttsSpeechList:
    | ((
        actor: LocalActor
      ) => Promise<
        Array<{ modelId: string; name: string; source: string; upstreamModelId: string }>
      >)
    | undefined;
  const starmapPlugin = localHostPlugin('@keeco/plugins/starmap');
  const linkeePlugin = localHostPlugin('@keeco/plugins/linkee-community');
  const resolveCommunity: import('../community-plugin-catalog.js').ResolveCommunity = async (
    request,
    mode
  ) => {
    if (!request.localActor) throw new CommunityError(401, '请先登录 KeeCo。');
    const actor = {
      tenantId: request.localActor.tenantId,
      subjectId: request.localActor.userId,
      subjectKind: 'user' as const
    };
    if (!(await linkeePlugin.resolve(actor, undefined, mode))) return null;
    const service = later.runtime.context.get('linkeeCommunity');
    return service ? { actor, service } : null;
  };
  const knowledgePlugin = localHostPlugin('@keeco/plugins/knowledge-subscription');
  const kleinPlugin = localHostPlugin('@keeco/plugins/klein');
  const appweavePlugin = localHostPlugin('@keeco/plugins/appweave');
  const todoPlugin = localHostPlugin('@keeco/plugins/todos');
  const notificationPlugin = localHostPlugin('@keeco/plugins/notifications');
  const documentsPlugin = localHostPlugin('@keeco/plugins/documents');
  const directoryPlugin = localHostPlugin('@keeco/plugins/directory');
  const whiteboardPlugin = localHostPlugin('@keeco/plugins/whiteboard');
  const meetingPlugin = localHostPlugin('@keeco/plugins/meeting');
  const agendaPlugin = localHostPlugin('@keeco/plugins/agenda');
  const calendarPlugin = localHostPlugin('@keeco/plugins/calendar');
  const feishuPlugin = localHostPlugin('@keeco/plugins/feishu');
  const connectionPlugins = new Map([
    ['feishu', feishuPlugin],
    ['github', localHostPlugin('@keeco/plugins/github')],
    ['gitee', localHostPlugin('@keeco/plugins/gitee')],
    ['tencent-meeting', localHostPlugin('@keeco/plugins/tencent-meeting')]
  ]);
  const sessionsPlugin = localHostPlugin('@keeco/plugins/sessions');
  const projectsPlugin = localHostPlugin('@keeco/plugins/projects');
  const domainPlugins: Partial<Record<string, LocalPluginAuthority>> = {
    'knowledge-subscription': knowledgePlugin,
    klein: kleinPlugin,
    appweave: appweavePlugin,
    todos: todoPlugin,
    notifications: notificationPlugin,
    documents: documentsPlugin,
    directory: directoryPlugin,
    whiteboard: whiteboardPlugin,
    meeting: meetingPlugin,
    agenda: agendaPlugin,
    sessions: sessionsPlugin,
    projects: projectsPlugin
  };
  const builtinComponentAuthority = (capability: string) =>
    domainPlugins[applicationDomain(capability) ?? ''];
  let localPluginModelClient: import('@keeco/agent-runtime').ModelClient | null = null;
  let localDataDependencies: ReturnType<typeof dataSourceDependencies> | undefined;
  let pluginContributions: LocalPluginContribution[] = [];
  const sessionPluginContexts = new SessionPluginContextCache();
  let localMcp: Awaited<ReturnType<typeof openLocalStandardPlugins>> | undefined;
  let standardPluginService: Parameters<typeof searchStandardPlugins>[0];
  let localSkills: Awaited<ReturnType<typeof openLocalSkills>> | undefined;
  let localGraphCompositions: GraphSessionCompositions | undefined;
  let localAuthoring: Awaited<ReturnType<typeof openLocalAuthoring>> | undefined;
  let skillsAdmin: SkillsAdmin | null = null;
  let residentAgents: ResidentAgents | undefined;
  let localAgents: Awaited<ReturnType<typeof openLocalAgents>> | undefined;
  let localWorkflows: Awaited<ReturnType<typeof openLocalWorkflowExecution>> | undefined;
  let localAutomation: Awaited<ReturnType<typeof openLocalAutomation>> | undefined;
  const automationSessions: import('@keeco/automation').AutomationSessionLookup = (actor, ids) =>
    localAutomation?.store.sessionMetadata(actor, ids) ?? Promise.resolve({});
  let localBindingAuthority: ExecutionBindingAuthority | undefined;
  const withLocalBindingCommitGuard: ExecutionBindingAuthority['withBindingCommitGuard'] = (
    binding,
    action,
    guardOptions
  ) => {
    if (!localBindingAuthority) throw new Error('installed_agent_commit_guard_unavailable');
    return localBindingAuthority.withBindingCommitGuard(binding, action, guardOptions);
  };
  let localMemory: Awaited<ReturnType<typeof openLocalMemory>> | undefined;
  let localSessionEvidence: SessionEvidenceReader | undefined;
  let localOfficeCatalogReader:
    import('@keeco/execution-plane').OfficeCatalogHistoryReader | undefined;
  let dataRetainer: ArtifactReferenceRetainer | undefined;
  const submissionResolver =
    modelTarget === undefined || secrets === null
      ? undefined
      : async ({
          target,
          scope
        }: {
          readonly target: ExecutionTarget;
          readonly scope: RunScope;
        }): Promise<ExecutionBindingAuthority | null> => {
          sandboxModelTarget = target;
          const services = catalogServices.get();
          if (!services) return null;
          // Same lazy-open discipline as catalogAccounts above: reads happen
          // per resolution, never during composition build (the owner
          // database is bound long before the first submission can occur).
          identityDirectory ??= await openSqliteIdentityStore(later.database);
          localBindingAuthority = createPersonalLocalSubmissionResolver({
            sessionGuidanceVersion: options.sessionGuidanceVersion,
            sessionContinuityVersion: options.sessionContinuityVersion,
            components: localPluginComponents({
              owner: memoizedOwner,
              authority: builtinComponentAuthority,
              context: async (actor) => {
                if (!pluginPlatform) throw new Error('plugin_context_unavailable');
                return pluginPlatform.store.userComponentContext(actor.tenantId, actor.subjectId);
              }
            }),
            applicationSources: localResourceSourceBindings({
              installations: later.runtime.context.pluginResources.installations,
              adapters: () => installedApplicationSources,
              withOwnerCommitGuard: async (principal, task) => {
                const local = principal.localOwnerAuthentication;
                if (!local || !resourceCredentialAuthority)
                  throw new Error('application_source_owner_required');
                return resourceCredentialAuthority.consumeOwner(
                  { kind: 'local-owner', id: local.ownerId },
                  local.deviceId,
                  task
                );
              },
              owner: async (principal) => {
                const current = await memoizedOwner();
                if (
                  !current ||
                  principal.subject.kind !== 'user' ||
                  principal.subject.id !== current.userId ||
                  principal.tenantId !== current.tenantId ||
                  principal.localOwnerAuthentication?.ownerId !== current.ownerId ||
                  principal.localOwnerAuthentication.deviceId !== current.deviceId
                )
                  throw new Error('application_source_owner_required');
                return { kind: 'local-owner', id: current.ownerId };
              }
            }),
            connectionTools: () =>
              Promise.resolve(
                connectionToolPins(later.runtime.context.connections.registry, later.localHostFacts)
              ),
            sessionConnectors: (principal, selections) =>
              resolveSessionConnectors(
                () => later.runtime.context.connections.service,
                principal,
                selections
              ),
            ...(localSkills ? { skills: localSkills.authority } : {}),
            pluginEnabled: (pluginKey) =>
              pluginKeyEnabled(
                async (sql, values) =>
                  (await later.database.query(sql.replace(/\$\d+/g, '?'), [...values])).rows,
                config.runtime.workspaceId,
                pluginKey
              ),
            ...(localMcp
              ? {
                  plugins: localBundles
                    ? localBundles.authority(localMcp.catalog)
                    : localMcp.catalog
                }
              : {}),
            ...(localAgents
              ? { agents: localWorkflows?.pins ?? localAgents.pins, agentDebug: localAgents.debug }
              : {}),
            catalog: services.catalog,
            credentials: new ProviderCredentialResolver(await secrets.box()),
            modelAuthority: later.connectedModels.authority(
              modelAuthorityOf(
                services.catalog,
                new PersonalLocalModelAccessPolicy(services.catalog, async (principal) => [
                  principal
                ]),
                new ProviderCredentialResolver(await secrets.box())
              ),
              services.catalog
            ),
            identity: identityDirectory,
            sandbox: sandboxLane,
            targets: [
              target,
              sandbox.target,
              ...(later.localTools ? [later.localTools] : []),
              ...(localConnectorTarget ? [localConnectorTarget] : []),
              ...(localData ? [localData.target] : []),
              ...(localMcp ? [localMcp.target] : []),
              ...(localBundles ? [localBundles.target] : [])
            ],
            sessionComposition: (principal, selections) =>
              later.composeLocalPlugins(principal, selections),
            sessionPluginContext: async (principal, selections) =>
              sessionPluginContexts.read(
                await later.sessionPluginContextKey(principal, ['composition', selections]),
                () => later.composeLocalPlugins(principal, selections, true)
              ),
            scope
          });
          const resolveForSubmission =
            localBindingAuthority.resolveForSubmission.bind(localBindingAuthority);
          localBindingAuthority.resolveForSubmission = (input) =>
            withPluginComponentScope(() => withPluginOwnerScope(() => resolveForSubmission(input)));
          const revalidate =
            localBindingAuthority.revalidateForDispatch.bind(localBindingAuthority);
          localBindingAuthority.revalidateForDispatch = async (claim) => {
            try {
              await delegation.peer?.assertRun(claim.run.id, claim.run.tenantId);
            } catch {
              return {
                ok: false,
                reason: 'credential_revoked',
                message: 'Peer task authorization unavailable'
              };
            }
            return revalidate(claim);
          };
          return localBindingAuthority;
        };
  // A04 request 17 holder: the delegation block fills this once its stores
  // exist; the wrap above reads it lazily on first target resolution.
  const delegationBilling: { billing?: PersonalLocalDelegationBilling } = {};
  // A04 request 18 wake holder: filled after the pump and the bridge exist
  // (both compose later than the runtime options below) — until then a
  // durable admit simply waits the pump interval, same as before the seam.
  let sessionLoop: ReturnType<typeof createPersonalLocalSessionLoop> | undefined;
  const sessionKick = () => runInHostContext(() => sessionLoop?.kick());
  const submissionWake: { wake?: (runId: string) => void; settled?: () => void } = {};
  const workspacePlugins =
    options.admissionRuns && options.hostKey?.chooseProjectDirectory
      ? personalWorkspaceRegistrations(
          config,
          layout.root,
          options.hostKey.resolveSystemProxy
            ? (url) => options.hostKey!.resolveSystemProxy!(url)
            : undefined,
          options.projectDependencies
        )
      : [];
  const agentPlatform = hostOperatingSystem(process.platform);
  const hostPlatform = options.hostProfile === 'mobile' ? 'mobile' : process.platform;
  const desktopAgents =
    options.hostKey && options.hostProfile !== 'mobile'
      ? externalAgentPlugins.filter(
          (item) =>
            item.platforms.some((platform) => platform === agentPlatform) &&
            (!item.executable || (options.admissionRuns && secrets))
        )
      : [];
  return {
    repositoryOAuthConfigs,
    repositoryDns,
    runInHostContext,
    layout,
    capacity,
    hostKey,
    secrets,
    outboundSealer,
    hostIdentity,
    secretsBootState,
    catalogAccounts,
    delegation,
    actorResolution,
    catalogServices,
    catalogRouteRefresh,
    modelTarget,
    get localConnectorTarget() {
      return localConnectorTarget;
    },
    set localConnectorTarget(value) {
      localConnectorTarget = value;
    },
    get resourceCredentialAuthority() {
      return resourceCredentialAuthority;
    },
    set resourceCredentialAuthority(value) {
      resourceCredentialAuthority = value;
    },
    installedApplicationSources,
    get localPermissions() {
      return localPermissions;
    },
    set localPermissions(value) {
      localPermissions = value;
    },
    get localDocumentInput() {
      return localDocumentInput;
    },
    set localDocumentInput(value) {
      localDocumentInput = value;
    },
    documentAccess,
    get localFileInput() {
      return localFileInput;
    },
    set localFileInput(value) {
      localFileInput = value;
    },
    get localApplicationInvocation() {
      return localApplicationInvocation;
    },
    set localApplicationInvocation(value) {
      localApplicationInvocation = value;
    },
    get agendaPrincipalOf() {
      return agendaPrincipalOf;
    },
    set agendaPrincipalOf(value) {
      agendaPrincipalOf = value;
    },
    get localConnectionInteractions() {
      return localConnectionInteractions;
    },
    set localConnectionInteractions(value) {
      localConnectionInteractions = value;
    },
    get localConnectionPreparation() {
      return localConnectionPreparation;
    },
    set localConnectionPreparation(value) {
      localConnectionPreparation = value;
    },
    sandbox,
    sandboxLane,
    get localData() {
      return localData;
    },
    set localData(value) {
      localData = value;
    },
    get pluginPlatform() {
      return pluginPlatform;
    },
    set pluginPlatform(value) {
      pluginPlatform = value;
    },
    get localBundles() {
      return localBundles;
    },
    set localBundles(value) {
      localBundles = value;
    },
    get dataPlugin() {
      return dataPlugin;
    },
    set dataPlugin(value) {
      dataPlugin = value;
    },
    hostInstallationIds,
    hostInstallationId,
    requireNativeService,
    memoizedOwner,
    get knowledgePlans() {
      return knowledgePlans;
    },
    set knowledgePlans(value) {
      knowledgePlans = value;
    },
    get ttsSpeechList() {
      return ttsSpeechList;
    },
    set ttsSpeechList(value) {
      ttsSpeechList = value;
    },
    linkeePlugin,
    starmapPlugin,
    permissionPlugin: localHostPlugin('@keeco/plugins/permission-control'),
    monitorPanel: localHostPlugin(monitorPackage),
    resolveCommunity,
    knowledgePlugin,
    kleinPlugin,
    appweavePlugin,
    todoPlugin,
    notificationPlugin,
    documentsPlugin,
    directoryPlugin,
    whiteboardPlugin,
    meetingPlugin,
    agendaPlugin,
    calendarPlugin,
    feishuPlugin,
    async prepareConnectionProvider(
      scope: { tenantId: string; userId: string },
      providerId: string
    ) {
      const plugin = connectionPlugins.get(providerId);
      if (!plugin || options.hostProfile === 'mobile' || !pluginPlatform) return;
      const binding = await plugin.resolve({
        tenantId: scope.tenantId,
        subjectKind: 'user',
        subjectId: scope.userId
      });
      if (!binding) throw new PluginUnavailableError();
    },
    sessionsPlugin,
    projectsPlugin,
    get localPluginModelClient() {
      return localPluginModelClient;
    },
    set localPluginModelClient(value) {
      localPluginModelClient = value;
    },
    get localDataDependencies() {
      return localDataDependencies;
    },
    set localDataDependencies(value) {
      localDataDependencies = value;
    },
    get pluginContributions() {
      return pluginContributions;
    },
    set pluginContributions(value) {
      pluginContributions = value;
    },
    sessionPluginContexts,
    get localMcp() {
      return localMcp;
    },
    set localMcp(value) {
      localMcp = value;
    },
    get standardPluginService() {
      return standardPluginService;
    },
    set standardPluginService(value) {
      standardPluginService = value;
    },
    get localSkills() {
      return localSkills;
    },
    set localSkills(value) {
      localSkills = value;
    },
    get localGraphCompositions() {
      return localGraphCompositions;
    },
    set localGraphCompositions(value) {
      localGraphCompositions = value;
    },
    get localAuthoring() {
      return localAuthoring;
    },
    set localAuthoring(value) {
      localAuthoring = value;
    },
    get skillsAdmin() {
      return skillsAdmin;
    },
    set skillsAdmin(value) {
      skillsAdmin = value;
    },
    get residentAgents() {
      return residentAgents;
    },
    set residentAgents(value) {
      residentAgents = value;
    },
    get localAgents() {
      return localAgents;
    },
    set localAgents(value) {
      localAgents = value;
    },
    get localWorkflows() {
      return localWorkflows;
    },
    set localWorkflows(value) {
      localWorkflows = value;
    },
    get localAutomation() {
      return localAutomation;
    },
    set localAutomation(value) {
      localAutomation = value;
    },
    automationSessions,
    get localBindingAuthority() {
      return localBindingAuthority;
    },
    set localBindingAuthority(value) {
      localBindingAuthority = value;
    },
    withLocalBindingCommitGuard,
    get localMemory() {
      return localMemory;
    },
    set localMemory(value) {
      localMemory = value;
    },
    get localSessionEvidence() {
      return localSessionEvidence;
    },
    set localSessionEvidence(value) {
      localSessionEvidence = value;
    },
    get localOfficeCatalogReader() {
      return localOfficeCatalogReader;
    },
    set localOfficeCatalogReader(value) {
      localOfficeCatalogReader = value;
    },
    get dataRetainer() {
      return dataRetainer;
    },
    set dataRetainer(value) {
      dataRetainer = value;
    },
    submissionResolver,
    delegationBilling,
    get sessionLoop() {
      return sessionLoop;
    },
    set sessionLoop(value) {
      sessionLoop = value;
    },
    sessionKick,
    submissionWake,
    workspacePlugins,
    hostPlatform,
    desktopAgents
  };
}

/** @internal */
export type BootScope = Entry & Awaited<ReturnType<typeof composeBoot>>;
