import {
  kleinAnalysisInstruction,
  kleinAnalysisPending,
  kleinAnalysisTools
} from '@keeco/plugins/klein/host/tools';
import {
  createModelMediaOperation,
  modelToolContributions,
  requireBoundModelMediaCall,
  type ModelToolOwners
} from '@keeco/plugins/model-routing';
import { sessionHumanInputTool } from '@keeco/plugins/interactions';
import { sessionAttachmentReader } from '@keeco/plugins/sessions';
import { localPathSearchAccess } from '@keeco/plugins/system-shared/local-path-search';
import { coreFilePermissions } from '../core-file-permissions.js';
import { ownerItemSessionOwnedTools, ownerItemTools } from '../owner-item-tools.js';
import { DEFAULT_MAX_TOKENS } from '@keeco/contracts/language-protocol';
import {
  SqliteApplicationInvocation,
  SqliteApplicationPermissionDeclarations,
  createCreatorNativeProvenanceReader,
  createGovernedVideoGateway,
  createRunPrincipalReader,
  memoryQueryFor,
  replyFeedbackSignal,
  prepareAttachmentInput,
  shellSandboxAvailability,
  type ApplicationPermissionScope
} from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { ClientPortError } from '@keeco/interaction-view';
import { SqlReplyFeedbackStore } from '../feedback-store.js';
import { agendaTools } from '@keeco/plugins/agenda';
import {
  ExternalSkillPublicationSource,
  shippedPermissionDefinitions,
  knowledgeRegistration,
  webSearchRegistration
} from '@keeco/plugins/composition';
import { websearchTools } from '@keeco/plugins/websearch';
import { communitySkillSource } from '@keeco/plugins/linkee-community';
import { memoryProjection } from '@keeco/plugins/memory';
import { notificationToolDefinitions, notificationTools } from '@keeco/plugins/notifications';
import {
  createPeerHandoffPlugin,
  createPeerSyncPlugin,
  type PeerFileAuthority
} from '@keeco/plugins/project-files';
import { personalTodoToolDefinitions, personalTodoTools } from '@keeco/plugins/todos';
import {
  openSqliteSessionHandoff,
  openSqliteSyncReplicas,
  readingPositionOf
} from '@keeco/session';
import { z } from 'zod';
import { registerApplicationSettingsRoutes } from '../application-permissions.js';
import { BundleSession } from '../bundle-session.js';
import { LocalArtifactHandoff } from '../local-artifact-handoff.js';
import { LocalDocumentHandoff } from '../local-document-handoff.js';
import { isPersonalFileArtifact } from '../local-file-ownership.js';
import { createLocalFileSessionAttachmentReader } from '../local-file-session-attachments.js';
import { feishuAttachments } from '../feishu-attachments.js';
import { calendarDecisionGuard } from '../local-goal-calendar.js';
import { LocalMemoryHandoff } from '../local-memory-handoff.js';
import { LocalPeerHandoff } from '../local-peer-handoff.js';
import { localPeerMemorySync } from '../local-peer-memory-sync.js';
import { LocalPeerSyncContent } from '../local-peer-sync-content.js';
import { LocalPeerSync } from '../local-peer-sync.js';
import { LocalRunContinuation } from '../local-run-continuation.js';
import { LocalSessionHandoff, sessionHandoffCapture } from '../local-session-handoff.js';
import { type HostActor } from '../host.js';
import {
  skillUpgradeAdmin,
  skillUpgradeApproval,
  skillUpgradeRegistration
} from '../skill-upgrades.js';
import type { RunRecord } from '@keeco/agent-runtime';
import { installedMemoryGuide } from '../memory-guide.js';
import { catalogActor, sessionRuntimeSummaries } from '../session-catalog.js';
import { workspaceSkillProvider } from '../workspace-skill-provider.js';
import { createAuthoringPluginExecution, runtimeDecisionPlugin } from '@keeco/execution-plane';
import { modelRoutingStore } from '../model-routing.js';
import { ResumableMaterialTransfer } from '@keeco/artifacts';
import { automationCreatorNativeTools, createAutomationCreatorPlugin } from '@keeco/automation';
import {
  catalogDiscoveryTools,
  type Principal,
  type SessionPluginSelection
} from '@keeco/contracts';
import {
  AgentRunOrchestrator,
  CapabilityPermissions,
  NativeAgentTools,
  SessionModelMessages,
  SqliteCapabilityPermissionStorage,
  applicationDomain,
  applicationDomains,
  workspaceProjectPermission,
  applicationPolicyCapability,
  supportsPeerProjectFileCall,
  coreMemoryInputGuard,
  createGoalModelBudgetResolver,
  createGovernedAdHocModelCall,
  callDecisionFrom,
  createRunToolApprovalPolicy,
  sessionOwnershipPolicy,
  createLedgerNativeRunResolver,
  defineNativeTargetToolDefinitions,
  documentModelMediaReader,
  documentModelOutputWriter,
  nativeReferenceRequest,
  officeEvidenceAuthorizer,
  officeRunEvidenceAuthorizer,
  projectContextContributor,
  type BridgedRunRouter
} from '@keeco/execution-plane';
import { activationBinding } from '@keeco/interaction-runtime';
import {
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  resolveNativeBinding,
  validateNativeBinding,
  type ModelPrincipal
} from '@keeco/model-gateway';
import { gatewayTtsMediaSynthesis, resolveSpeechModelByName } from '../gateway-tts.js';
import { permissionSource } from '@keeco/plugins/catalog';
import { createLocalPluginContributions } from '@keeco/plugins/composition';
import { createDataPluginHost, dataChatCapabilities, dataChatSchemas } from '@keeco/plugins/data';
import type { DataProjectFilesPort } from '@keeco/plugins/data/host/project-files';
import { personalContactTools } from '@keeco/plugins/directory';
import {
  DesktopExternalAgentDiscovery,
  DesktopExternalAgentSetup,
  ExternalProjectGrants,
  desktopSearchDirectories,
  loadExternalConnection,
  nodeDiscoveryIo,
  nodeDiscoverySystem,
  type ExternalConnectionHost,
  openExternalAgentStore,
  projectExternalActivity
} from '@keeco/plugins/external-agents';
import { fileBuiltinTools } from '../core-file-tools.js';
import {
  createSessionMeetingEvidenceReader,
  createSessionMeetingTaskTools,
  meetingToolContributions,
  meetingRunEvidence,
  type MeetingToolOwners
} from '@keeco/plugins/meeting';
import {
  createMemoryContextPlugin,
  memoryPreferenceInstructions,
  createMemoryPlugin,
  memoryWriteContributor
} from '@keeco/plugins/memory';
import { createPeerFilesPlugin } from '@keeco/plugins/project-files';
import {
  SessionItemProjection,
  SessionPreviewHub,
  sqliteProjectFiles,
  SessionTitles,
  effectiveRole
} from '@keeco/plugins/sessions';
import { whiteboardTools } from '@keeco/plugins/whiteboard';
import {
  SqlWorkManagementReader,
  WorkManagement,
  workManagementToolsFor
} from '@keeco/plugins/work-management';
import {
  SessionContextService,
  SyncService,
  buildSyncDomains,
  sqliteTimeParam
} from '@keeco/session';
import { sqliteEngine } from '@keeco/storage/driver';
import { delimiter, dirname, join } from 'node:path';
import process from 'node:process';
import { WebsiteAdmissionError } from '../cordis-native-services.js';
import type { CordisPluginDocument } from '../cordis-plugin-catalog.js';
import { dataSourceDependencies, hasDataSourceDependencies } from '../data-dependencies.js';
import { dataPluginPermissionScope } from '../data-plugin-permission-scope.js';
import { createExternalFileApproval } from '../external-agent-approvals.js';
import { createExternalMemoryBroker } from '../external-agent-memory.js';
import { registerExternalAgentRoutes } from '../external-agents.js';
import { registerExternalProjectRoutes } from '../external-projects.js';
import { knowledgeConfigSchema, openKnowledge } from '@keeco/plugins/knowledge';
import { bundledResidentAgents } from '../bundled-resident-agents.js';
import { ResidentAgents } from '../resident-agents.js';
import { openLocalAgents } from '../local-agents.js';
import { registerLocalCreatorReviews } from '../local-creator-reviews.js';
import { connectedAuthoringModels } from '../local-authoring-models.js';
import { openLocalAuthoring } from '../local-authoring.js';
import { mountLocalBuiltinTools } from '../local-builtin-tools.js';
import { localDataArtifactRetainer, mountLocalDataChat } from '../local-data-chat.js';
import { localDataGateway, localModelGovernance } from '../local-data-models.js';
import { LocalDataPluginAuthority } from '../local-data-plugin-authority.js';
import { requirePeerConnections } from '../local-delegation.js';
import { createDelegationSourceReader } from '../local-delegation-sources.js';
import { mountLocalDocumentFiles } from '../local-document-files.js';
import { localDocumentsAuthority } from '../local-documents-authority.js';
import { coreFilesPermissionScope, localFilesAuthority } from '../local-files-authority.js';
import { LocalFolderRunLedger, originalFolderWrite } from '../local-folder-write-recovery.js';
import { mountLocalInteraction } from '../local-interaction.js';
import { openLocalMemory } from '../local-memory.js';
import { createLocalOfficePublicationReview } from '../local-office-publication-review.js';
import { officeUseRunReader, officeUseSessionReader } from '../office-use-writes.js';
import { localProjectContextSource, localWorkspaceTargetGuard } from '../local-project-context.js';
import { LocalRevisionTasks } from '../local-revision-tasks.js';
import { officeUseAuthorizer } from '@keeco/plugins/documents';
import { residentDocumentRead } from './resident-document-read.js';
import { createLocalSkillServices, openLocalSkills } from '../local-skills.js';
import { openLocalStandardPlugins } from '../local-standard-plugins.js';
import { pluginPermissionScope } from '../plugin-permission-scope.js';
import { localResourceInsights } from '../plugin-resource-insights.js';
import { resourceUsageNavigation } from '../plugin-resource-usage-navigation.js';
import { protocolAgentRunTool } from '../protocol-agent-execution.js';
import {
  openProtocolAgentRegistry,
  registerProtocolAgentRoutes
} from '../protocol-agent-registry.js';
import type { ApplicationsScope } from './applications.js';
import { applyAkoSchema, applyDataSchema } from '@keeco/local-schema';
import { personalWebSearchOptions } from './websearch.js';
import { SqlAkoStore } from '@keeco/plugins/skills';

/** Declared by a later part; read only once that part has run. */
type Later = {
  sessionContext: SessionContextService;
  sessionMessages: SessionModelMessages | undefined;
  readLocalCordisCatalog: (
    actor: {
      tenantId: string;
      userId: string;
    },
    metadataOnly?: boolean
  ) => Promise<CordisPluginDocument[]>;
  composeLocalPlugins: Parameters<typeof createAuthoringPluginExecution>[0]['compose'];
  localCatalog: (
    actor: import('../session-catalog.js').SessionCatalogActor,
    query: import('@keeco/contracts').SessionCatalogQuery,
    purpose?: 'context'
  ) => Promise<import('@keeco/contracts').SessionCatalogResult>;
  localDelegates: Parameters<typeof sessionRuntimeSummaries>[0];
  sessionSkills: import('@keeco/plugins/skills').SessionSkillProviders;
  bridge:
    | {
        readonly orchestrator: AgentRunOrchestrator;
        readonly router: BridgedRunRouter;
        readonly previewHub: SessionPreviewHub;
      }
    | undefined;
  sessionTitles: SessionTitles;
};

/** @internal */
export async function composeAgentRuntime(d: ApplicationsScope) {
  // Before anything that reads the data plugin's tables.
  await applyDataSchema(d.database);
  let knowledgeService: Awaited<ReturnType<typeof openKnowledge>>['service'] | undefined;
  let releaseComputerRun: ((runId: string) => Promise<void>) | undefined;
  const {
    agendaPlugin,
    app,
    appweavePlugin,
    artifacts,
    automationSessions,
    catalogAccounts,
    catalogServices,
    commandPlugins,
    config,
    connectionActorActive,
    connectorRuns,
    delegation,
    delegationBilling,
    desktopAgents,
    directoryPlugin,
    documentAccess,
    documentsPlugin,
    externalPluginActive,
    externalSkillPackages,
    fileInput,
    frameworkSkills,
    guardSessionModelInputs,
    handoffGovernance,
    handoffs,
    host,
    hostBundles,
    hostInstallationIds,
    hostedMemory,
    restoreLocalBundles,
    kleinPlugin,
    kleinWorkflows,
    knowledgePlugin,
    layout,
    localExecutionOwnerActive,
    localExecutionPrincipal,
    localFolders,
    localProviderFetch,
    materialPolicy,
    materials,
    meetingPlugin,
    meetingSkillService,
    memoizedOwner,
    memoryTarget,
    meta,
    nativeCatalogLinks,
    nativeLibrary,
    notificationPlugin,
    observeCalendar,
    openPluginPlatform,
    options,
    outboundSealer,
    ownerSettings,
    pluginBrowser,
    pluginNetwork,
    producerContributions,
    projects,
    projectsPlugin,
    readPersonalArtifact,
    remoteCloudLinks,
    remoteConnectionTargets,
    requireNativeService,
    ownerItems,
    residentAgentStore,
    resolveActor,
    resolveCommunity,
    runtimePluginControls,
    sandbox,
    sandboxLane,
    secrets,
    sessionPluginContexts,
    sessions,
    sessionsPlugin,
    snapshotReadiness,
    sqlitePlaceholder,
    syncQuery,
    syncState,
    todoPlugin,
    videoJobs,
    whiteboardPlugin,
    withLocalBindingCommitGuard
  } = d;
  const later = d as unknown as Later;
  if (d.runtime.context.personalLocalRuns && meetingSkillService) {
    const runs = d.runtime.context.personalLocalRuns;
    const paths = d.desktopFilePlugins?.pathSearch;
    const canSearchPaths =
      localFolders && paths
        ? (actor: { tenantId: string; userId: string }, id: string) =>
            paths.enabled() ? localFolders.canSearchPaths(actor, id) : Promise.resolve(false)
        : undefined;
    const canSearchLocalPaths = canSearchPaths
      ? localPathSearchAccess({ canSearchPaths }, residentAgentStore?.byHome)
      : undefined;
    const linkedWorkspace = sqliteProjectFiles(d.database);
    const workspaceOf = async (actor: { tenantId: string; userId: string }, sessionId: string) => {
      const folder = await localFolders?.sessionFolder(actor, sessionId);
      if (folder)
        return {
          kind: 'session-folder' as const,
          rootId: folder.id,
          revision: 1,
          lifecycle: 'active' as const
        };
      try {
        const project = await linkedWorkspace.sessionProject(actor, sessionId);
        return {
          kind: 'project' as const,
          rootId: project.id,
          revision: project.folderRevision ?? 0,
          lifecycle: project.lifecycle
        };
      } catch (error) {
        if (error instanceof Error && error.message === 'project_session_required') return null;
        throw error;
      }
    };
    d.localPermissionStorage = await SqliteCapabilityPermissionStorage.open(
      d.database,
      runs.store,
      async (tenants) => {
        if (!d.localAgents) return [];
        const result: { key: string; name: string }[] = [];
        for (const tenant of tenants)
          for (const installation of await d.localAgents.store.listInstallations(tenant)) {
            if (installation.status !== 'installed') continue;
            const agent = await d.localAgents.store.getAgent(tenant, installation.agentId);
            if (agent)
              result.push({ key: `agent:${agent.id}:${installation.id}`, name: agent.name });
          }
        return result;
      },
      async (actor, sessionId) => {
        const workspace = await workspaceOf(actor, sessionId);
        if (!workspace || workspace.lifecycle !== 'active') return null;
        return workspace.kind === 'session-folder'
          ? workspace.rootId
          : `project:${workspace.rootId}:${workspace.revision}`;
      }
    );
    const declaredPermissions = [
      ...coreFilePermissions('desktop'),
      ...Object.values(shippedPermissionDefinitions('desktop')).flat()
    ];
    d.localPermissions = new CapabilityPermissions(
      d.localPermissionStorage,
      (id) => {
        const registered = d.runtime.harness.capabilityCatalog.list(id);
        const registeredIds = new Set(registered.map((definition) => definition.id));
        return [...registered, ...declaredPermissions.filter((p) => !registeredIds.has(p.id))]
          .filter((definition) => id === undefined || definition.id === id)
          .map((definition) => ({
            ...definition,
            ...d.externalDiscovery?.capabilityAvailability(definition.id),
            ...shellSandboxAvailability(definition.id),
            ...(definition.id === 'project.process.run'
              ? (snapshotReadiness()?.capabilityAvailability(definition.id) ?? {
                  registered: false,
                  unavailableReason: '工作区命令执行服务不可用。'
                })
              : {})
          }));
      },
      {
        async refresh(ids?: readonly string[]) {
          if (!ids || ids.includes('project.process.run')) await snapshotReadiness()?.refresh();
        }
      }
    );
    const applicationOwner = (await d.owners.current())!;
    const resolveDataSourceDependencies: ReturnType<typeof dataSourceDependencies> = async (
      run,
      capability,
      args
    ) => {
      if (!hasDataSourceDependencies(capability)) return null;
      if (!d.localDataDependencies) throw new Error('application_dependency_source_unavailable');
      return d.localDataDependencies(run, capability, args);
    };
    resolveDataSourceDependencies.executing = async (run, capability, args, origin) => {
      if (!hasDataSourceDependencies(capability)) return null;
      if (!d.localDataDependencies) throw new Error('application_dependency_source_unavailable');
      return d.localDataDependencies.executing?.(run, capability, args, origin) ?? null;
    };
    resolveDataSourceDependencies.recorded = async (run, capability, args, evidence) => {
      if (!hasDataSourceDependencies(capability)) return null;
      if (!d.localDataDependencies) throw new Error('application_dependency_source_unavailable');
      return d.localDataDependencies.recorded?.(run, capability, args, evidence) ?? null;
    };
    resolveDataSourceDependencies.historical = async (...args) => {
      // Static Data calls and metadata receipts also require their original
      // declaration; the live-source subset is deliberately insufficient here.
      if (!Object.hasOwn(dataChatSchemas, args[2])) return null;
      if (!d.localDataDependencies) throw new Error('application_dependency_source_unavailable');
      return d.localDataDependencies.historical?.(...args) ?? null;
    };
    resolveDataSourceDependencies.maintenance = async (...args) => {
      if (!Object.hasOwn(dataChatSchemas, args[2])) return null;
      if (!d.localDataDependencies) throw new Error('application_dependency_source_unavailable');
      return d.localDataDependencies.maintenance?.(...args) ?? null;
    };
    const dataScope = dataPluginPermissionScope({
      owner: () => d.owners.current(),
      authority: () => {
        if (!d.dataPlugin) throw new Error('data_plugin_unavailable');
        return d.dataPlugin;
      }
    });
    const filesScope = coreFilesPermissionScope(() => d.owners.current());
    const documentsScope = pluginPermissionScope({
      owner: () => d.owners.current(),
      authority: () => documentsPlugin,
      destination: '本机个人文档与模板',
      capabilities: applicationDomains.documents,
      permission: applicationPolicyCapability
    });
    const todoScope = pluginPermissionScope({
      owner: () => d.owners.current(),
      authority: () => todoPlugin,
      destination: '本机个人待办',
      capabilities: personalTodoToolDefinitions.map((entry) => entry.id)
    });
    const notificationScope = pluginPermissionScope({
      owner: () => d.owners.current(),
      authority: () => notificationPlugin,
      destination: '本机通知',
      capabilities: notificationToolDefinitions.map((entry) => entry.id)
    });
    const pluginScopes = {
      ...(d.knowledgePlans
        ? {
            'knowledge-subscription': pluginPermissionScope({
              owner: () => d.owners.current(),
              authority: () => knowledgePlugin,
              destination: '当前会话的知识简报与媒体',
              capabilities: applicationDomains['knowledge-subscription']
            })
          }
        : {}),
      ...(d.kleinPlugins
        ? {
            klein: pluginPermissionScope({
              owner: () => d.owners.current(),
              authority: () => kleinPlugin,
              destination: (id) =>
                id === 'klein.install'
                  ? '当前项目的编译产物'
                  : id === 'klein.observe' || id === 'klein.rehearse'
                    ? '当前会话网站标签'
                    : '当前会话授权的项目源码',
              capabilities: applicationDomains.klein
            })
          }
        : {}),
      ...(d.appweavePlugins
        ? {
            appweave: pluginPermissionScope({
              owner: () => d.owners.current(),
              authority: () => appweavePlugin,
              destination: (id) =>
                id === 'appweave.capture' ? '当前会话授权的网站标签' : '本机织语任务与授权资料',
              capabilities: applicationDomains.appweave
            })
          }
        : {}),
      data: dataScope,
      files: filesScope,
      documents: documentsScope,
      todos: todoScope,
      notifications: notificationScope,
      directory: pluginPermissionScope({
        owner: () => d.owners.current(),
        authority: () => directoryPlugin,
        destination: '本机个人通讯录',
        capabilities: applicationDomains.directory,
        permission: applicationPolicyCapability
      }),
      whiteboard: pluginPermissionScope({
        owner: () => d.owners.current(),
        authority: () => whiteboardPlugin,
        destination: '本机白板选区',
        capabilities: applicationDomains.whiteboard,
        permission: applicationPolicyCapability
      }),
      meeting: pluginPermissionScope({
        owner: () => d.owners.current(),
        authority: () => meetingPlugin,
        destination: '本机会议记录',
        capabilities: applicationDomains.meeting,
        permission: applicationPolicyCapability
      }),
      agenda: pluginPermissionScope({
        owner: () => d.owners.current(),
        authority: () => agendaPlugin,
        destination: (capability) =>
          ['agenda.events.update', 'agenda.events.delete'].includes(capability)
            ? '已授权的外部日历'
            : '本机个人日程',
        capabilities: applicationDomains.agenda,
        permission: applicationPolicyCapability
      }),
      sessions: pluginPermissionScope({
        owner: () => d.owners.current(),
        authority: () => sessionsPlugin,
        destination: '本机会话与消息',
        capabilities: applicationDomains.sessions,
        permission: applicationPolicyCapability
      }),
      projects: pluginPermissionScope({
        owner: () => d.owners.current(),
        authority: () => projectsPlugin,
        destination: '本机项目与代码',
        capabilities: applicationDomains.projects,
        permission: applicationPolicyCapability
      })
    };
    const currentApplicationScope = async (
      principal: import('@keeco/agent-runtime').ExecutionPrincipal,
      capability: string,
      retained?: ApplicationPermissionScope,
      exact = false,
      sessionId?: string
    ) => {
      if (!(await localExecutionOwnerActive(principal))) return null;
      const domain = applicationDomain(capability);
      const ownerId = principal.localOwnerAuthentication?.ownerId;
      if (!ownerId || !domain || !(domain in pluginScopes)) return null;
      const projectPermission = workspaceProjectPermission(capability);
      if (projectPermission) {
        if (!sessionId || principal.subject.kind !== 'user') return null;
        const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
        const target = await workspaceOf(actor, sessionId);
        if (!target || (target.kind === 'session-folder' && principal.peerAccess)) return null;
        const { rootId, revision } = target;
        if (
          retained &&
          (retained.workspace?.rootId !== rootId || retained.workspace.revision !== revision)
        )
          return null;
        const sessionScope = await pluginScopes.sessions.current(
          ownerId,
          capability,
          retained,
          exact
        );
        if (!sessionScope) return null;
        const workspace: NonNullable<ApplicationPermissionScope['workspace']> = {
          rootId,
          revision
        };
        if (target.kind === 'project') {
          const scope = await pluginScopes.projects.current(
            ownerId,
            projectPermission,
            retained?.workspace?.project,
            exact
          );
          if (!scope || (retained && !retained.workspace?.project)) return null;
          workspace.project = scope;
        } else if (retained?.workspace?.project) return null;
        return { ...sessionScope, workspace };
      }
      return pluginScopes[domain as keyof typeof pluginScopes]!.current(
        ownerId,
        capability,
        retained ? structuredClone(retained) : undefined,
        exact
      );
    };
    const runApplicationScope = async (
      run: import('@keeco/agent-runtime').RunRecord,
      capability: string,
      retained?: ApplicationPermissionScope,
      exact = false
    ) => {
      const principal = run.binding?.principal;
      if (!principal || (principal.peerAccess && !supportsPeerProjectFileCall(capability)))
        return null;
      return currentApplicationScope(
        principal,
        capability,
        retained,
        exact,
        run.input.sessionContext?.sessionId
      );
    };
    const applicationDeclarations = await SqliteApplicationPermissionDeclarations.open(
      d.database,
      runs.store,
      runApplicationScope,
      Object.keys(pluginScopes).map((domain) => ({
        ownerId: applicationOwner.ownerId,
        get itemId() {
          return domain === 'files'
            ? applicationOwner.ownerId
            : hostInstallationIds.get(`@keeco/plugins/${domain}`);
        },
        domain: domain as keyof typeof pluginScopes
      })),
      resolveDataSourceDependencies,
      async (request, capability, retained) =>
        request.principal.peerAccess
          ? null
          : currentApplicationScope(
              request.principal,
              capability,
              retained,
              false,
              request.sessionId
            )
    );
    if (canSearchLocalPaths) applicationDeclarations.bindLocalPathSearch(canSearchLocalPaths);
    const officeUse = officeUseAuthorizer(sqliteEngine(d.database));
    if (residentAgentStore)
      applicationDeclarations.bindResidentDocumentRead(
        residentDocumentRead(residentAgentStore, officeUse)
      );
    applicationDeclarations.bindInstallationPredicates(async (capability, scope) => {
      const domain = applicationDomain(capability);
      if (!domain || !(domain in pluginScopes)) throw new Error('plugin_contribution_unavailable');
      const guards = await pluginScopes[domain as keyof typeof pluginScopes]!.predicates(
        capability,
        scope
      );
      const permission = workspaceProjectPermission(capability);
      if (permission && scope.workspace?.project)
        guards.push(
          ...(await pluginScopes.projects.predicates(permission, scope.workspace.project))
        );
      return guards;
    });
    applicationDeclarations.bindReadRecovery((run, capability, original) =>
      runApplicationScope(run, capability, original, true)
    );
    d.localPermissions.attachApplications(applicationDeclarations);
    d.localPermissions.bindSessionOwnership(
      sessionOwnershipPolicy({
        runs: runs.store,
        officeUse,
        sessionOwnedTools: () => [
          ...(d.localAuthoring?.sessionOwnedTools() ?? []),
          ...ownerItemSessionOwnedTools
        ]
      })
    );
    d.localApplicationInvocation = new SqliteApplicationInvocation(
      d.database,
      runs.store,
      d.localPermissions,
      d.agendaPrincipalOf,
      withLocalBindingCommitGuard,
      observeCalendar ? calendarDecisionGuard(sessions.store, observeCalendar) : undefined
    );
    const taskContext = memoryQueryFor({
      runs: runs.store,
      sessions: sessions.store,
      admission: sessions.admission,
      feedbackFor: replyFeedbackSignal(new SqlReplyFeedbackStore(sqliteEngine(d.database))),
      calls: () =>
        d.runtime.context.get('memory')?.available
          ? d.runtime.context.get('memoryCalls')
          : undefined
    });
    d.localMemory = await openLocalMemory({
      routes: d.product.coreMemory,
      app,
      context: d.runtime.context,
      db: d.database,
      runs: runs.store,
      sessions: sessions.store,
      permissions: d.localPermissions,
      projects,
      actor: resolveActor
    });
    await d.runtime.context.plugin(
      createMemoryContextPlugin({
        memory: () => (d.runtime.context.get('memory')?.available ? d.localMemory!.provider : null),
        composer: d.runtime.agentContext,
        queryFor: taskContext
      })
    );
    await d.runtime.composition.mount({
      name: '@keeco/plugins/memory',
      projection: memoryProjection,
      plugin: runtimePluginControls.wrap(
        'keeco.memory',
        createMemoryPlugin({
          core: () => d.localMemory!.reopen(),
          async start(ctx) {
            ctx.effect(
              () =>
                d.runtime.agentContext.addContributor(
                  memoryWriteContributor(d.localMemory!.provider)
                ),
              'local-memory-write-policy'
            );
          }
        })
      ),
      config: {}
    });
    const nativeRunFor = createLedgerNativeRunResolver(sqliteEngine(d.database), runs.store);
    if (!d.runtime.context.get('memory')) {
      d.localMemory.core.close();
      await d.localMemory.core.drain();
    }
    d.runtime.context.effect(
      () =>
        d.runtime.agentContext.addInputGuard(
          coreMemoryInputGuard(
            runs.store,
            () => d.localMemory!.provider,
            () => d.localSessionEvidence
          )
        ),
      'local-memory-input'
    );
    d.runtime.harness.registerContextEntries([
      {
        kind: 'trusted-section',
        name: 'personal-local-date',
        order: 300,
        trust: 'platform-trusted',
        text: () => {
          const calendar = new Intl.DateTimeFormat('en-CA', { dateStyle: 'short' });
          return `Today on the user's device is ${calendar.format(new Date())} (${calendar.resolvedOptions().timeZone}). Use this date for “today” unless the user specifies another time zone. Check each source's publication date against it.`;
        }
      },
      {
        kind: 'references',
        instructions: memoryPreferenceInstructions,
        composer: d.runtime.agentContext,
        requestFor: nativeReferenceRequest(nativeRunFor),
        timeoutMs: config.runtime.context?.contributorTimeoutMs ?? 10_000,
        required: true
      }
    ]);
    const nativeBrowser =
      options.hostKey?.nativeBrowserRequest && (await options.hostKey.nativeBrowserAvailable?.())
        ? {
            request: (input: import('@keeco/contracts').NativeBrowserRequest) =>
              options.hostKey!.nativeBrowserRequest!(input)
          }
        : undefined;
    const localBuiltins = await mountLocalBuiltinTools({
      projects,
      workspaceOf,
      canSearchLocalPaths,
      ...(nativeBrowser ? { nativeBrowser } : {}),
      ...(d.desktopFilePlugins ? { desktopFilePlugins: d.desktopFilePlugins } : {}),
      ...(d.nativeComputer && d.desktopSystem.computer
        ? {
            nativeComputer: {
              binary: d.nativeComputer,
              gate: d.desktopSystem.computer,
              ownerId: applicationOwner.ownerId,
              composition: d.runtime.composition
            }
          }
        : {}),
      ...(d.projectApplicationGuard ? { projectApplication: d.projectApplicationGuard } : {}),
      ...(d.sessionApplicationGuard ? { sessionApplication: d.sessionApplicationGuard } : {}),
      documentAccess,
      ...(options.hostKey?.resolveSystemProxy
        ? { resolveSystemProxy: (url: string) => options.hostKey!.resolveSystemProxy!(url) }
        : {}),
      db: d.database,
      context: d.runtime.context,
      runs: runs.store,
      permissions: d.localPermissions,
      artifacts,
      config,
      root: layout.root,
      documentVersionsRoot: layout.documentVersionsRoot
    });
    releaseComputerRun = localBuiltins.computer?.releaseRun;
    d.codingRoot = localBuiltins.codingRoot;
    d.restoreBrowserPage = localBuiltins.browserPages.restore;
    d.pluginProjectSource = async (input, value) => {
      const command = z.strictObject({ projectId: z.string().optional() }).parse(value);
      const sessionId = input.invocation.sessionId;
      if (!sessionId || !localFolders) throw new Error('app_host_local_project_required');
      const actor = {
        tenantId: input.invocation.principal.tenantId,
        userId: input.invocation.principal.subjectId
      };
      await input.assertCurrent();
      const target = await localBuiltins.projectFileTarget(actor, sessionId);
      if (command.projectId && command.projectId !== target.projectId)
        throw new Error('app_host_project_not_in_session');
      const access = await localFolders.access(actor, target.projectId);
      await access.validate();
      await input.assertCurrent();
      return { projectId: target.projectId, root: access.path };
    };
    d.borrowPluginBrowser = async (input, task) => {
      const sessionId = input.invocation.sessionId;
      if (!sessionId) throw Error('app_engine_session_resource_required');
      const subjectId = await localBuiltins.directory.subjectOfUser(
        input.invocation.principal.subjectId
      );
      if (!subjectId) throw Error('app_engine_resource_owner_required');
      const sessionResources = () =>
        localBuiltins.interactionStore.listSessionResources({
          ownerSubjectId: subjectId,
          sessionId
        });
      let resourceId = input.arguments.resourceId;
      if (
        input.browserOrigin ||
        (resourceId === undefined && (input.readOnlyBrowser || input.useUniqueBrowser))
      ) {
        await input.assertCurrent();
        const resources = await sessionResources();
        let tabs = resources.filter(
          (r) =>
            r.kind === 'browser' &&
            (r.status === 'active' || r.status === 'ready') &&
            (resourceId === undefined || r.id === resourceId)
        );
        if (!tabs.length) throw new WebsiteAdmissionError('select');
        if (input.browserOrigin) {
          const matches = await Promise.all(
            tabs.map(async (tab) => {
              const guard = await localBuiltins.browser.service.resourceUseGuard({
                subjectId,
                resourceId: tab.id
              });
              if ('refused' in guard || tab.launchSpec.providerId !== 'playwright')
                return undefined;
              const activation = await localBuiltins.interactionStore.currentActivation(tab.id);
              if (!activation) return undefined;
              const info = await localBuiltins.browser.provider
                .navigationInfo?.(activationBinding(tab, activation))
                .catch(() => null);
              return info && new URL(info.url).origin === input.browserOrigin ? tab : undefined;
            })
          );
          tabs = matches.filter((tab) => tab !== undefined);
        }
        if (tabs.length !== 1) throw new WebsiteAdmissionError('select');
        resourceId = tabs[0]!.id;
      }
      if (typeof resourceId !== 'string') throw new WebsiteAdmissionError('select');
      const association = async () => {
        await input.assertCurrent();
        const resources = await sessionResources();
        if (
          !resources.some(
            (r) =>
              r.id === resourceId &&
              r.kind === 'browser' &&
              (r.status === 'active' || r.status === 'ready')
          )
        )
          throw new WebsiteAdmissionError('select');
      };
      await association();
      const access = { subjectId, resourceId, readOnly: input.readOnlyBrowser === true };
      const borrow = async (expectedLeaseId?: string) => {
        const admission = await localBuiltins.browser.service.applicationResourceAdmission({
          ...access,
          ...(expectedLeaseId ? { expectedLeaseId } : {})
        });
        if (admission.binding.providerId !== 'playwright')
          throw new Error('app_engine_local_browser_required');
        const assertCurrent = async () => {
          await association();
          await admission.assertCurrent();
        };
        input.browserBinding = { resourceId: access.resourceId, fence: admission.fence };
        return localBuiltins.browser.provider.borrowApplicationPage(
          admission.binding,
          assertCurrent,
          task,
          {
            fence: admission.fence,
            readOnly: access.readOnly,
            allowSameOriginPopups: input.allowSameOriginPopups === true
          }
        );
      };
      if (!input.useUniqueBrowser) return borrow();
      let admitted = false;
      try {
        return await localBuiltins.browser.service.withApplicationRunLease(
          { ...access, runId: input.invocation.runId },
          (leaseId) => {
            admitted = true;
            return borrow(leaseId);
          }
        );
      } catch (error) {
        if (
          !admitted &&
          input.requireAgentControl &&
          error instanceof Error &&
          error.message === 'resource_busy'
        ) {
          const active = (await localBuiltins.interactionStore.listActiveLeases()).find(
            (lease) => lease.resourceId === resourceId
          );
          throw new WebsiteAdmissionError(active?.holder.kind === 'controller' ? 'human' : 'busy');
        }
        throw error;
      }
    };
    if (localFolders && d.runtime.context.workspaceFiles) {
      // The Run service has opened its ledger and the mounted file owner has
      // finished migrating its evidence. Other local hosts retain the base port.
      d.localFolderRunLedger = new LocalFolderRunLedger(d.database, runs.store);
      applicationDeclarations.bindFolderWriteRecovery((...args) =>
        originalFolderWrite(d.database, ...args)
      );
    }
    d.runtime.context.effect(
      () =>
        d.runtime.agentContext.addContributor(
          projectContextContributor(
            localProjectContextSource({
              ...(canSearchPaths ? { canSearchPaths } : {}),
              sessionCheckpoint: async (actor, rootId, sessionId, additional) =>
                d.runtime.context
                  .get('workspaceExecution')
                  ?.sessionCheckpoint(actor, rootId, sessionId, additional),
              sessionFolder: localFolders
                ? (actor, id) => localFolders.sessionFolder(actor, id)
                : undefined,
              runsCommands: localBuiltins.runsCommands,
              ...(localFolders
                ? {
                    grantedFolders: (actor, id) => localFolders.sessionDirectories(actor, id),
                    projectDirectories: (actor, id, revision) =>
                      localFolders.projectDirectories(actor, id, revision)
                  }
                : {}),
              ...(d.projectApplicationGuard ? { application: d.projectApplicationGuard } : {}),
              projects,
              files: { target: localBuiltins.projectFileTarget },
              materials: localBuiltins.materials
            })
          )
        ),
      'local-project-context'
    );
    if (outboundSealer) {
      const transfers = new ResumableMaterialTransfer(
        d.database,
        join(layout.root, 'material-transfers'),
        materials
      );
      await transfers.initialize();
      const peerAuthority: PeerFileAuthority = async (run, capability, args, callId) => {
        if (!d.localPermissions) throw new Error('peer_execution_authority_unavailable');
        const live = await runs.store.getRun(run.id);
        if (
          !live?.binding ||
          live.status !== 'running' ||
          live.barrier.active ||
          live.binding.closureDigest !== run.binding?.closureDigest ||
          !live.binding.tools.some(
            (tool) => tool.capability === capability && tool.capabilityVersion === '1.0.0'
          ) ||
          !live.input.sessionContext ||
          live.input.sessionContext.sessionId !== run.input.sessionContext?.sessionId ||
          !(await runs.store.revalidateSessionRun?.(live.id))?.ok
        )
          throw new Error('peer_execution_authority_invalid');
        await d.localPermissions.assertCall(live, capability, args, callId);
        const principal = live.input.principal;
        if (!principal || principal.subject.kind !== 'user')
          throw new Error('peer_execution_user_required');
        const identity = await d.localPermissions.identity(permissionSource(principal));
        const audience = await sessions.store.listMemberships(
          { tenantId: principal.tenantId },
          live.input.sessionContext.sessionId
        );
        // The peer grant authorizes this account's copy, not unrelated session members.
        if (
          audience.some(
            (member) =>
              member.status === 'active' &&
              member.principalType === 'human' &&
              member.principalId !== principal.subject.id
          )
        )
          throw new Error('peer_material_audience_denied');
        return {
          ownerId: identity.subjectId,
          tenantId: principal.tenantId,
          userId: principal.subject.id
        };
      };
      const filesFiber = d.runtime.context.plugin(
        createPeerFilesPlugin({
          transfers,
          authority: peerAuthority,
          policy: materialPolicy,
          actor: async () => {
            const actor = await resolveActor();
            return actor?.ownerId ? { ...actor, ownerId: actor.ownerId } : null;
          },
          projects,
          files: () => d.runtime.context.workspaceFiles
        })
      );
      await filesFiber;
      const replicas = await openSqliteSyncReplicas(d.database);
      const peerSyncDomains = localPeerMemorySync({
        query: syncQuery,
        core: () => d.localMemory?.core,
        actor: resolveActor
      });
      const peerSync = new LocalPeerSync({
        content: new LocalPeerSyncContent({
          assertArtifactTransferable: d.whiteboardMaterial.assertTransferable,
          documentAccess,
          get peer() {
            return requirePeerConnections(d.runtime);
          },
          transfers,
          policy: materialPolicy,
          artifacts,
          documents: localBuiltins.documents,
          runs: runs.store,
          replicas,
          memory: () => d.localMemory?.core,
          sessions: {
            store: sessions.store,
            context: () => later.sessionContext,
            workspaceId: config.runtime.workspaceId,
            attachmentMetadata: async (actor, id) => {
              await d.whiteboardMaterial.assertTransferable(actor, id);
              return d.sessionAttachments.metadata(actor, id);
            }
          }
        }),
        get peer() {
          return requirePeerConnections(d.runtime);
        },
        replicas,
        actor: async () => {
          const actor = await resolveActor();
          return actor?.ownerId ? { ...actor, ownerId: actor.ownerId } : null;
        },
        prepareSelection: async (actor, selection) => {
          if (selection.resourceKind === 'session' && selection.includeContent)
            for (const id of selection.resourceIds) {
              await later.sessionMessages?.reconcile({ tenantId: actor.tenantId }, id);
              await new SessionItemProjection({ store: sessions.store }).advance(
                { tenantId: actor.tenantId },
                id
              );
            }
        },
        catalog: () =>
          new SyncService({
            state: syncState,
            handoff: handoffs,
            domains: buildSyncDomains({
              ...peerSyncDomains,
              placeholder: sqlitePlaceholder,
              kinds: ['session', 'artifact', 'model-config', 'document', 'memory'],
              documentSourceTable: 'document_sync_heads',
              clock: () => Promise.resolve(Date.now()),
              maxTransactionDurationMs: 0,
              timeParam: sqliteTimeParam
            }),
            governance: handoffGovernance,
            pageLimit: 200
          }),
        reset: (scope, checkpoint) => syncState.deleteCursor(scope, checkpoint),
        service: (selection, binding) => {
          const selected = buildSyncDomains({
            ...peerSyncDomains,
            placeholder: sqlitePlaceholder,
            kinds: ['session', 'artifact', 'model-config', 'document', 'memory'],
            documentSourceTable: 'document_sync_heads',
            selection: { [selection.resourceKind]: { resourceIds: selection.resourceIds } },
            clock: () => Promise.resolve(Date.now()),
            maxTransactionDurationMs: 0,
            timeParam: sqliteTimeParam
          });
          const domain = selected[selection.resourceKind];
          if (domain)
            selected[selection.resourceKind] = {
              projectionGeneration: `${domain.projectionGeneration}:${binding}`,
              snapshot: (scope, request) => domain.snapshot(scope, request),
              incremental: (scope, request) => domain.incremental(scope, request),
              highWater: (scope) => domain.highWater(scope)
            };
          return new SyncService({
            state: syncState,
            handoff: handoffs,
            domains: selected,
            governance: handoffGovernance,
            pageLimit: 32
          });
        }
      });
      const documentHandoff = new LocalDocumentHandoff({
        store: handoffs,
        documents: localBuiltins.documents,
        nodeId: () => requirePeerConnections(d.runtime).authorityNodeId(),
        governance: handoffGovernance
      });
      await d.runtime.context.personalLocalRuns?.store.installSessionAuthorityHandoffFence(
        d.database
      );
      const sessionHandoffOwner = await openSqliteSessionHandoff(d.database, sessions.store, {
        workspaceId: config.runtime.workspaceId,
        nodeId: () => requirePeerConnections(d.runtime).authorityNodeId(),
        assertRunsStopped: async (actor, id) => {
          const ledger = d.runtime.context.personalLocalRuns;
          if (!ledger) throw new Error('session_handoff_execution_unavailable');
          await ledger.store.assertSessionAuthorityHandoffReady(actor.tenantId, id);
        },
        capture: sessionHandoffCapture({
          store: sessions.store,
          context: { buildSnapshot: (...input) => later.sessionContext.buildSnapshot(...input) },
          attachment: (actor, attachment) => d.sessionAttachments.metadata(actor, attachment)
        }),
        assertMaterials: async (actor, refs) => {
          for (const ref of refs) {
            const artifact = await artifacts.get(actor.tenantId, ref.resourceId);
            if (await isPersonalFileArtifact(meta, actor, artifact))
              await readPersonalArtifact(actor, ref.resourceId, async () => undefined);
            if (
              artifact.createdBy !== actor.userId ||
              artifact.status !== 'available' ||
              artifact.digest !== ref.digest
            )
              throw new Error('session_handoff_material_unavailable');
          }
        }
      });
      const sessionHandoff = new LocalSessionHandoff({
        store: handoffs,
        sessions: sessionHandoffOwner,
        nodeId: () => requirePeerConnections(d.runtime).authorityNodeId(),
        governance: handoffGovernance
      });
      const memoryHandoff = new LocalMemoryHandoff({
        store: handoffs,
        core: () => d.localMemory!.core,
        bindAccess: (check) => d.localMemory!.bindHandoffAccess(check),
        actor: async () => {
          const actor = await resolveActor();
          return actor?.ownerId ? { ...actor, ownerId: actor.ownerId } : null;
        },
        nodeId: () => requirePeerConnections(d.runtime).authorityNodeId(),
        governance: handoffGovernance
      });
      const artifactHandoff = new LocalArtifactHandoff({
        authorizeSource: (actor, id, action) =>
          readPersonalArtifact(actor, id, async () => {
            await d.whiteboardMaterial.assertTransferable(actor, id);
            return action();
          }),
        store: handoffs,
        artifacts,
        nodeId: () => requirePeerConnections(d.runtime).authorityNodeId(),
        governance: handoffGovernance
      });
      await d.runtime.context.plugin(
        createPeerHandoffPlugin(
          new LocalPeerHandoff({
            documentAccess,
            artifactRead: (actor, id, action) =>
              readPersonalArtifact(actor, id, async () => {
                await d.whiteboardMaterial.assertTransferable(actor, id);
                return action();
              }),
            get peer() {
              return requirePeerConnections(d.runtime);
            },
            store: handoffs,
            handoff: documentHandoff,
            documents: localBuiltins.documents,
            transfers,
            artifacts,
            policy: materialPolicy,
            resourceHandoffs: {
              session: {
                handoff: sessionHandoff,
                read: (actor, id) => sessionHandoffOwner.read(actor, id)
              },
              memory: {
                handoff: memoryHandoff,
                read: (actor, id) =>
                  d.localMemory!.core.authorityHandoff.read(
                    { user: { id: actor.userId, tenantId: actor.tenantId } },
                    id
                  )
              },
              artifact: {
                handoff: artifactHandoff,
                read: async (actor, id) => {
                  const record = await readPersonalArtifact(actor, id, () =>
                    artifacts.get(actor.tenantId, id)
                  );
                  if (record.createdBy !== actor.userId || record.status !== 'available')
                    throw new Error('artifact_handoff_unavailable');
                  return record;
                }
              }
            },
            actor: async () => {
              const actor = await resolveActor();
              return actor?.ownerId ? { ...actor, ownerId: actor.ownerId } : null;
            }
          }),
          peerAuthority
        )
      );
      const syncFiber = d.runtime.context.plugin(createPeerSyncPlugin(peerSync, peerAuthority));
      await syncFiber;
      const replicaSweep = setInterval(() => {
        void replicas.sweep(new Date().toISOString()).catch(() => undefined);
      }, 60000);
      replicaSweep.unref();
      app.addHook('onClose', async () => {
        clearInterval(replicaSweep);
        await syncFiber.dispose();
      });
      app.addHook('onClose', async () => {
        await filesFiber.dispose();
      });
    }
    const fileAuthority = localFilesAuthority({
      authorization: d.runtime.context.authorization,
      owner: () => d.owners.current(),
      hostProfile: options.hostProfile ?? 'desktop',
      fence: async () => {
        await d.database.query('SELECT 1');
      },
      policy: async (ownerId, capability, action) => {
        const actor = await resolveActor();
        if (!d.localPermissions || !actor || actor.ownerId !== ownerId)
          throw Object.assign(new Error('文件权限服务暂不可用。'), {
            statusCode: 503,
            applicationPublicMessage: '文件权限服务暂不可用。'
          });
        const permissions = d.localPermissions;
        return ownerSettings.withApplicationPolicy(
          actor.userId,
          { ownerId, itemId: ownerId },
          applicationPolicyCapability(capability),
          () => permissions.withApplicationPolicy(actor.userId, capability, action)
        );
      }
    });
    d.localFileAdmission = fileAuthority.admission;
    d.localFileInput = fileAuthority.input;
    if (d.connectorRuns)
      d.connectorFiles.attachmentsFor = feishuAttachments({
        store: d.connectorRuns.store,
        inputs: sessions.admission,
        files: d.sessionAttachments,
        async guard(run, actor, capability, validate, task) {
          const live = async () => {
            await validate();
            if (!run.input.principal || !(await d.connectionActorActive(run.input.principal)))
              throw new Error('file_owner_required');
          };
          if (capability === 'files.import')
            return fileAuthority.input(actor, live, task, capability);
          // Session reads already hold the file, meeting and whiteboard material guards.
          return documentAccess(actor, 'read', live, task);
        }
      });
    const documentsAuthority = localDocumentsAuthority({
      beforePublish: async (id) => {
        if (!d.revisionTasks) return;
        const run = await runs.store.getRun(id);
        if (!run) throw new Error('office_run_unavailable');
        await d.revisionTasks.beforePublish(run);
      },
      plugin: () => documentsPlugin,
      authorization: d.runtime.context.authorization,
      owner: () => d.owners.current(),
      hostProfile: options.hostProfile ?? 'desktop',
      fence: async () => {
        await d.database.query('SELECT 1');
      },
      policy: async (ownerId, capability, action) => {
        const actor = await resolveActor();
        if (!d.localPermissions || !actor || actor.ownerId !== ownerId)
          throw new Error('documents_policy_unavailable');
        return d.localPermissions.withApplicationPolicy(actor.userId, capability, action);
      },
      fileInput: fileAuthority.input
    });
    d.localDocumentInput = documentsAuthority.input;
    const localDocuments = await mountLocalDocumentFiles({
      product: d.product,
      ...(options.hostProfile !== 'mobile'
        ? {
            nativeFiles: {
              root: layout.artifactsDir,
              templates: layout.templatesDir,
              owner: resolveActor,
              ...(d.desktopFilePlugins?.hasDelivery ? { plugins: d.desktopFilePlugins } : {})
            }
          }
        : {}),
      authorizeTool: async (run, capability, args, native) => {
        if (!d.localApplicationInvocation) throw new Error('documents_authority_required');
        return (await d.localApplicationInvocation.invocation(run, capability, args, native))
          .invocation;
      },
      officeUse: {
        readRun: officeUseRunReader(runs.store),
        canReadSession: officeUseSessionReader(sessions.store)
      },
      reviewPublication: await createLocalOfficePublicationReview({
        db: d.database,
        runs: runs.store,
        guard: guardSessionModelInputs,
        gateway: async () => {
          const services = catalogServices.get();
          return services && secrets
            ? {
                catalog: services.catalog,
                credentials: new ProviderCredentialResolver(await secrets.box())
              }
            : null;
        },
        sources: async (run, sourceRun = run) => {
          const current = sourceRun.input.sessionContext;
          if (!current) return [sourceRun.input.prompt];
          const scope = { tenantId: run.tenantId };
          const session = await sessions.store.getSession(scope, current.sessionId);
          const members = await sessions.store.listMemberships(scope, current.sessionId);
          const position =
            session &&
            readingPositionOf(session, members, 'human', run.input.principal!.subject.id);
          if (
            !position ||
            (sourceRun.id !== run.id &&
              (current.answeringInputSeq === undefined ||
                current.answeringInputSeq < position.historyFromInputSeq))
          )
            throw new Error('office_review_history_unavailable');
          const snapshot = await later.sessionContext.buildSnapshot(scope, current.sessionId, {
            position,
            ...(current.answeringInputSeq !== undefined
              ? { beforeInputSeq: current.answeringInputSeq + 1 }
              : {})
          });
          const sources = [
            ...snapshot.sections
              .filter((section) => section.role === 'input')
              .map((section) => section.text),
            sourceRun.input.prompt,
            ...(d.revisionTasks && run.id === sourceRun.id
              ? await d.revisionTasks.publicationSources(run)
              : [])
          ];
          const attachmentIds = new Set(
            snapshot.sections
              .filter((section) => section.role === 'input')
              .flatMap((section) => section.attachmentVersionIds ?? [])
          );
          // Only steering actually adopted by this Run can extend its sources.
          // A queued message for a later Run is not publication authority.
          let afterSeq = current.answeringInputSeq ?? 0;
          for (;;) {
            const page = await sessions.admission.listInputs(scope, current.sessionId, {
              afterSeq,
              limit: 1000
            });
            for (const input of page) {
              const claim = input.claim as { adoptedByRun?: string } | null;
              if (
                input.kind === 'steer' &&
                claim?.adoptedByRun === sourceRun.id &&
                ['applied', 'processed'].includes(input.status) &&
                input.inputSeq >= position.historyFromInputSeq
              ) {
                sources.push(
                  typeof input.content === 'string' ? input.content : JSON.stringify(input.content)
                );
                for (const id of input.attachmentVersionIds) attachmentIds.add(id);
              }
            }
            if (page.length < 1000) break;
            afterSeq = page[page.length - 1]!.inputSeq;
          }
          const actor = { tenantId: run.tenantId, userId: run.input.principal!.subject.id };
          for (const id of attachmentIds) {
            const validate = async () => {
              if (!(await runs.store.revalidateSessionRun(run.id))?.ok)
                throw new Error('office_review_source_access_changed');
            };
            const attachment = await d.sessionAttachments.read(actor, id);
            const parser = d.attachmentParsing;
            const material = await prepareAttachmentInput({
              attachment,
              protocol: '',
              ...(parser
                ? {
                    understand: () =>
                      documentAccess(actor, 'read', validate, () =>
                        parser.understandAttachment(actor, id)
                      ),
                    extractText: () =>
                      documentAccess(actor, 'read', validate, () =>
                        parser.extractAttachmentText(actor, id)
                      )
                  }
                : {})
            });
            // A filename/native placeholder is never evidence of file contents.
            if (material.contentParts.some((part) => part.type !== 'text'))
              throw new Error('office_review_source_requires_visual_reading');
            sources.push(material.text);
            await validate();
          }
          return sources;
        }
      }),
      documentsAuthority,
      fileAuthority,
      fileCanManage: async (invocation, actor) => {
        if (options.hostProfile === 'mobile') return false;
        // Availability is independent from read admission; a denied manage policy never hides files.
        try {
          return await fileAuthority.admission(
            invocation,
            actor,
            'files.manage',
            {},
            async () => true
          );
        } catch (error) {
          if (
            error &&
            typeof error === 'object' &&
            'statusCode' in error &&
            error.statusCode === 403
          )
            return false;
          throw error;
        }
      },
      app,
      context: d.runtime.context,
      composition: d.runtime.composition,
      db: d.database,
      documents: localBuiltins.documents,
      attachments: d.sessionAttachments,
      ...(meetingSkillService && artifacts
        ? { skills: meetingSkillService, skillArtifacts: artifacts }
        : {})
    });
    d.synchronizePublishedAttachment = localDocuments.synchronizePublishedAttachment;
    d.localOfficeCatalogReader = localDocuments.readCatalogHistory;
    d.sessionDocuments = localBuiltins.documents;
    d.attachmentParsing = localDocuments;
    let releaseDataCatalog: (() => void) | undefined;
    d.pluginContributions = createLocalPluginContributions({
      config,
      logger: app.log,
      localMcp: () => d.localMcp,
      service: () => {
        if (!d.pluginPlatform) throw new Error('plugin_platform_unavailable');
        return d.pluginPlatform.service;
      }
    });
    for (const contribution of d.pluginContributions)
      void contribution
        .start()
        .catch((error: unknown) =>
          app.log.warn({ err: error, plugin: contribution.id }, 'Plugin startup failed')
        );
    app.addHook('onClose', async () => {
      for (const contribution of [...d.pluginContributions].reverse()) {
        try {
          await contribution.stop();
        } catch (error) {
          app.log.warn({ err: error, plugin: contribution.id }, 'Plugin shutdown failed');
        }
      }
    });
    if (secrets)
      d.localMcp = await openLocalStandardPlugins({
        product: d.product,
        credentials: d.credentialStore,
        consoleOwner: resolveActor,
        onCatalogChange: () => sessionPluginContexts.invalidate(),
        stdioContributions: d.pluginContributions.map((contribution) => contribution.stdio),
        writeMedia: documentModelOutputWriter(d.sessionAttachments),
        ...(memoryTarget
          ? {
              resolveHttpEndpoint: (context) => {
                const hosted = hostedMemory?.resolve(context);
                return hosted === undefined ? memoryTarget.resolve(context) : hosted;
              }
            }
          : {}),
        commandReady: (id) => commandPlugins.isOwnedReady(id),
        skillReady: (tenantId, revisionId) =>
          skillServices.owner.isRevisionReady(tenantId, revisionId),
        app,
        database: d.database,
        artifacts,
        config,
        secrets: () => secrets.box(),
        authorize: async (actor) => {
          const current = await resolveActor();
          return (
            !!current && current.tenantId === actor.tenantId && current.userId === actor.userId
          );
        },
        register: (definitions) => d.runtime.harness.registerCapabilityTools(definitions),
        runFor: async (input) => {
          input.signal.throwIfAborted();
          if (!input.runtimeSessionId) throw new Error('native_run_context_required');
          const row = (
            await d.database.query(
              'SELECT run_id FROM agent_session_mappings WHERE runtime_session_id=?',
              [input.runtimeSessionId]
            )
          ).rows[0];
          const run = row ? await runs.store.getRun(String(row.run_id)) : null;
          if (
            !run?.binding ||
            run.status !== 'running' ||
            !(await runs.store.revalidateSessionRun?.(run.id))?.ok
          )
            throw new Error('session_authorization_revoked');
          return run;
        }
      });
    const skillServices = await createLocalSkillServices(
      d.database,
      artifacts,
      meetingSkillService,
      externalSkillPackages
    );
    d.dataPlugin = new LocalDataPluginAuthority({
      prepare: d.prepareLocalBundle,
      service: () => d.pluginPlatform!.service,
      store: () => d.pluginPlatform!.store,
      host: () => d.pluginPlatform!.hostBundles!,
      database: d.database,
      currentOwner: memoizedOwner,
      lifetime() {
        const host = d.runtime.context.dataPluginHost;
        if (!d.localData || host?.service !== d.localData) throw new Error('data_host_unavailable');
        host.assertLive();
        return host;
      }
    });
    const readWorkspace = async (
      actor: { tenantId: string; userId: string },
      sessionId: string
    ) => {
      const target = await workspaceOf(actor, sessionId);
      if (!target) throw new Error('project_session_required');
      return target;
    };
    const workspaceReadTarget: DataProjectFilesPort['target'] = async (actor, sessionId) => {
      const { rootId, revision } = await readWorkspace(actor, sessionId);
      return { projectId: rootId, revision };
    };
    const withWorkspaceRead: NonNullable<DataProjectFilesPort['withWorkspaceRead']> = async (
      actor,
      sessionId,
      expectedId,
      task
    ) => {
      if (!d.sessionApplicationGuard) throw new Error('session_application_unavailable');
      return d.sessionApplicationGuard.withPermissions(actor, ['sessions.files.read'], async () => {
        const target = await readWorkspace(actor, sessionId);
        if (expectedId !== undefined && expectedId !== target.rootId)
          throw new Error('data_project_changed');
        const consume = () =>
          d.database.withCommitGuard(
            [localWorkspaceTargetGuard(sessionId, target, Boolean(localFolders))],
            async () => {
              const result = await task();
              const current = await readWorkspace(actor, sessionId);
              if (current.rootId !== target.rootId || current.revision !== target.revision)
                throw new Error('data_project_changed');
              return result;
            }
          );
        if (localFolders)
          return localFolders.withFolderPermission(
            actor,
            target.rootId,
            'projects.files.read',
            consume
          );
        if (!d.projectApplicationGuard) throw new Error('project_application_unavailable');
        return d.projectApplicationGuard.withPermissions(actor, ['projects.files.read'], consume);
      });
    };
    const workspaceReads = {
      target: workspaceReadTarget,
      files: localBuiltins.workspaceSourceFiles,
      withWorkspaceRead
    };
    const dataProjectFiles: DataProjectFilesPort = {
      ...workspaceReads,
      hasProject: async (actor, sessionId) => Boolean(await workspaceOf(actor, sessionId)),
      extract: localDocuments.extractFileText,
      withCachedExtraction: localDocuments.withCachedFileText
    };
    d.revisionTasks = new LocalRevisionTasks({
      db: d.database,
      runs: runs.store,
      sessions: sessions.store,
      delegations: () => {
        if (!d.localSessionCapabilities) throw new Error('session_delegation_unavailable');
        return d.localSessionCapabilities.delegations;
      },
      read: createDelegationSourceReader({
        runs: runs.store,
        permissions: d.localPermissions!,
        projects: workspaceReads,
        documents: d.sessionDocuments!,
        access: documentAccess,
        extract: localDocuments.extractFileText,
        wholeDocument: async (run) => {
          const principal = run.input.principal!;
          const scopes = await officeUseAuthorizer(sqliteEngine(d.database))({
            runId: run.id,
            principal: {
              tenantId: run.tenantId,
              workspaceId: run.workspaceId,
              subjectKind: 'user',
              subjectId: principal.subject.id
            }
          });
          return !!scopes && scopes.length === 0;
        }
      })
    });
    await d.revisionTasks.initialize();
    d.pluginPlatform = await openPluginPlatform({
      'agent-skill': skillServices.owner,
      ...(d.localMcp ? { 'mcp-server': d.localMcp.owner } : {})
    });
    d.localData = await mountLocalDataChat({
      plugin: d.dataPlugin,
      documentAccess,
      skills: skillServices.service,
      app,
      db: d.database,
      artifacts,
      documents: localBuiltins.documents,
      attachments: d.sessionAttachments,
      extractAttachmentText: localDocuments.extractAttachmentText,
      projectFiles: dataProjectFiles,
      runs: runs.store,
      permissions: d.localPermissions,
      workspaceId: config.runtime.workspaceId,
      publishCapabilities: (target) => {
        releaseDataCatalog?.();
        releaseDataCatalog = target
          ? d.runtime.harness.registerCapabilityTools(
              dataChatCapabilities.flatMap((capability) =>
                defineNativeTargetToolDefinitions({
                  target,
                  capabilityId: capability.id,
                  withBindingCommitGuard: withLocalBindingCommitGuard,
                  runFor: async (input) => {
                    input.signal.throwIfAborted();
                    if (!input.runtimeSessionId) throw new Error('native_run_context_required');
                    const row = (
                      await d.database.query(
                        'SELECT run_id FROM agent_session_mappings WHERE runtime_session_id=?',
                        [input.runtimeSessionId]
                      )
                    ).rows[0];
                    const run = row ? await runs.store.getRun(String(row.run_id)) : null;
                    if (!run?.binding || run.status !== 'running')
                      throw new Error('native_run_context_required');
                    return run;
                  }
                })
              )
            )
          : undefined;
      },
      identity: async (userId) => {
        const local = await resolveActor();
        return local && local.userId === userId && local.ownerId
          ? { ownerId: local.ownerId, tenantId: local.tenantId }
          : null;
      },
      gateway: async () => {
        const services = catalogServices.get();
        return services && secrets
          ? {
              catalog: services.catalog,
              credentials: new ProviderCredentialResolver(await secrets.box())
            }
          : null;
      }
    });
    await d.runtime.composition.mountAll([
      {
        name: '@keeco/plugins/data',
        plugin: createDataPluginHost(d.localData)
      }
    ]);
    // Only the desktop host composition may mount external execution. A cloud
    // backend or a renderer capability flag cannot activate this plugin.
    // Cross-platform search path: PATH + platform conventions + npm prefix
    // probe (see executable-discovery.ts; npm is host toolchain, not a
    // candidate binary). No user-specific path is hardcoded here.
    const externalAgentPath =
      options.hostKey && secrets
        ? (
            await desktopSearchDirectories({
              system: nodeDiscoverySystem(),
              io: nodeDiscoveryIo(),
              programDir: dirname(process.execPath)
            })
          ).join(delimiter)
        : '';
    const externalTools: import('@keeco/plugins/catalog').BuiltinToolContribution[] = [];
    if (options.hostKey && secrets) {
      d.externalDiscovery = new DesktopExternalAgentDiscovery(
        config.personal?.externalAgents ?? {},
        layout.root,
        externalAgentPath,
        externalPluginActive
      );
      const discovery = d.externalDiscovery;
      const setup = new DesktopExternalAgentSetup(
        d.database,
        discovery,
        externalAgentPath,
        secrets
      );
      await setup.initialize();
      d.externalSetup = setup;
      app.addHook('onClose', () => setup.close());
      registerExternalAgentRoutes(
        app,
        discovery,
        d.localPermissions,
        setup,
        nativeLibrary,
        nativeCatalogLinks
      );
      d.registeredAgents = await openProtocolAgentRegistry(
        d.database,
        externalAgentPath,
        localProviderFetch
      );
      registerProtocolAgentRoutes(app, d.registeredAgents);
      const projectGrants = new ExternalProjectGrants(d.database, layout.root);
      await projectGrants.initialize();
      if (options.hostKey.chooseProjectDirectory)
        registerExternalProjectRoutes(
          app,
          projectGrants,
          () => options.hostKey!.chooseProjectDirectory!(),
          nativeCatalogLinks,
          async (actor, projectId) => {
            const project = await projects.get(actor, projectId);
            if (project.localFolder)
              return d.runtime.context.localProjectFolders.access(actor, projectId);
            const source = (await nativeCatalogLinks?.sources(actor, 'project', [projectId]))?.[
              projectId
            ];
            if (project.folderRevision || !source?.projectPath) return undefined;
            return {
              path: source.projectPath,
              async validate() {
                const current = await projects.get(actor, projectId);
                const currentSource = (
                  await nativeCatalogLinks?.sources(actor, 'project', [projectId])
                )?.[projectId];
                if (current.folderRevision || currentSource?.projectPath !== source.projectPath)
                  throw new Error('project_directory_changed');
              }
            };
          },
          async (actor, sessionId) =>
            (await projects.sessionProjects(actor, [sessionId]))[sessionId]
        );
      const fallback = (provider: string) => ({
        executable: join(layout.root, 'external-agents', 'not-installed', provider),
        home: join(layout.root, 'external-agents', provider, 'profile'),
        workspaceRoot: join(layout.root, 'external-agents', provider, 'workspaces'),
        writable: false,
        timeoutMs: 180_000
      });
      // Open once: recovery belongs to host startup, not each plugin mount.
      const store = await openExternalAgentStore(d.database);
      d.externalStore = store;
      const permissions = d.localPermissions;
      const authority: import('@keeco/plugins/external-agents').ExternalAgentAuthority = {
        memory: createExternalMemoryBroker({
          policy: d.permissionPolicy,
          database: d.database,
          runs: runs.store,
          memory: () => (d.runtime.context.get('memory') ? (d.localMemory?.provider ?? null) : null)
        }),
        async present(run, activity) {
          await projectExternalActivity(sessions.store, { tenantId: run.tenantId }, activity, run);
        },
        async modelAccess(run, identifier) {
          const catalog = catalogServices.get()?.catalog;
          if (!catalog || !secrets || !run.input.principal)
            throw new Error('external_agent_model_authority_required');
          const principal = { tenantId: run.tenantId, userId: run.input.principal.subject.id };
          const policy = new PersonalLocalModelAccessPolicy(catalog, async (actor) => [actor]);
          const binding = await resolveNativeBinding(catalog, policy, principal, identifier);
          const protocol = binding.route.protocol;
          if (protocol !== 'anthropic.messages' && protocol !== 'openai.chat')
            throw new Error('external_agent_model_protocol_unsupported');
          const invoke = await localDataGateway(
            d.database,
            catalog,
            new ProviderCredentialResolver(await secrets.box())
          );
          return {
            identifier,
            protocol,
            contextLength: binding.model.contextLength ?? 128_000,
            maxOutputTokens: binding.model.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
            async call(request) {
              await validateNativeBinding(catalog, policy, principal, binding);
              return invoke({
                ...principal,
                modelIdentifier: identifier,
                request: {
                  ...request,
                  validateInput: async (signal) => {
                    await request.validateInput?.(signal);
                    await validateNativeBinding(catalog, policy, principal, binding);
                  }
                }
              });
            }
          };
        },
        approveFile: createExternalFileApproval(d.database, runs.store, d.permissionPolicy),
        async nativeSession(run, provider, project) {
          const sessionId = run.input.sessionContext?.sessionId;
          if (!sessionId || !run.input.principal) return undefined;
          const actor = { tenantId: run.tenantId, userId: run.input.principal.subject.id };
          const source = (await nativeCatalogLinks?.sources(actor, 'session', [sessionId]))?.[
            sessionId
          ];
          if (!source) return undefined;
          if (
            !source.resumeSupported ||
            source.provider !== provider ||
            !source.sessionRef ||
            !project ||
            source.projectPath !== project.path
          )
            throw new Error('native_session_authorization_required');
          // Refresh provenance before dispatch. A changed/missing native cwd cannot reuse the grant.
          const current = (await nativeLibrary!.read(source.provider)).sessions.find(
            (entry) => entry.externalRef === source.sessionRef
          );
          if (!current || current.projectPath !== project.path)
            throw new Error('native_session_project_changed');
          await project.validate();
          // Capture the native prefix before dispatch even when the user sends
          // directly without first opening the transcript in the UI.
          if (
            ['workbuddy', 'deepseek-harness', 'hermes-agent', 'openclaw', 'cursor'].includes(
              provider
            )
          ) {
            await nativeCatalogLinks!.freezeHistory(actor, sessionId);
          }
          return source.sessionRef;
        },
        async projectAccess(run, provider) {
          const id = run.input.sessionContext?.externalProjectGrantId;
          const sessionId = run.input.sessionContext?.sessionId;
          if (!id) {
            if (run.input.principal && sessionId) {
              const actor = { tenantId: run.tenantId, userId: run.input.principal.subject.id };
              const parent = (await projects.sessionProjects(actor, [sessionId]))[sessionId];
              if (parent) {
                const source = (await nativeCatalogLinks?.sources(actor, 'project', [parent]))?.[
                  parent
                ];
                if ((await projects.get(actor, parent)).localFolder || source?.projectPath)
                  throw new Error('project_grant_required');
              }
            }
            return undefined;
          }
          if (!run.input.principal || !sessionId)
            throw new Error('project_grant_identity_required');
          const accountId = (await permissions.identity(permissionSource(run.input.principal)))
            .subjectId;
          const actor = { tenantId: run.tenantId, userId: run.input.principal.subject.id };
          const parent = (await projects.sessionProjects(actor, [sessionId]))[sessionId];
          const access = await projectGrants.resolve(accountId, provider, id, sessionId, parent);
          const validate = async () => {
            await access.validate();
            if ((await projects.sessionProjects(actor, [sessionId]))[sessionId] !== parent)
              throw new Error('project_grant_path_mismatch');
          };
          const source = parent
            ? (await nativeCatalogLinks?.sources(actor, 'project', [parent]))?.[parent]
            : undefined;
          const parentProject = parent ? await projects.get(actor, parent) : undefined;
          if (parentProject?.localFolder) {
            const folder = await d.runtime.context.localProjectFolders!.access(actor, parent!);
            if (folder.path !== access.path) throw new Error('project_grant_path_mismatch');
            return {
              ...access,
              validate: async () => {
                await validate();
                await folder.validate();
              }
            };
          }
          if (parentProject?.folderRevision) throw new Error('project_folder_unlinked');
          if (
            (source?.projectPath && source.projectPath !== access.path) ||
            (access.projectId && !source?.projectPath)
          )
            throw new Error('native_project_grant_path_mismatch');
          return {
            ...access,
            validate: async () => {
              await validate();
              if (!parent || !source?.projectPath) return;
              const current = (await nativeCatalogLinks?.sources(actor, 'project', [parent]))?.[
                parent
              ];
              if (current?.projectPath !== access.path)
                throw new Error('native_project_grant_path_mismatch');
            }
          };
        },
        async authorize(run, capability, args, callId) {
          await permissions.assertCall(run, capability, args, callId);
          if (!run.input.principal) throw new Error('external_agent_principal_required');
          return (await permissions.identity(permissionSource(run.input.principal))).subjectId;
        }
      };
      const host: ExternalConnectionHost = {
        shared: {
          environment: { PATH: externalAgentPath, HOME: layout.root },
          store,
          runs: runs.store,
          authority
        },
        configured: config.personal?.externalAgents ?? {},
        fallback,
        configuration: async (owner, provider) => {
          await discovery.require(provider);
          return setup.configuration(owner, provider);
        }
      };
      for (const release of desktopAgents.filter((item) => item.executable)) {
        const plugin = await loadExternalConnection(release, host);
        await d.runtime.composition.mountAll([{ name: release.entry.name, plugin }]);
        externalTools.push(...plugin.sessionTools(d.runtime.context));
      }
      externalTools.push(
        protocolAgentRunTool({
          registry: d.registeredAgents,
          workspaceRoot: join(layout.root, 'protocol-agents'),
          fetch: localProviderFetch,
          store,
          authority,
          runs: runs.store
        })
      );
    }
    const bundleActor = {
      tenantId: applicationOwner.tenantId,
      subjectId: applicationOwner.userId,
      subjectKind: 'user' as const
    };
    for (const contribution of d.pluginContributions)
      void contribution
        .restore(bundleActor)
        .catch((error: unknown) =>
          app.log.warn({ err: error, plugin: contribution.id }, 'Plugin restore failed')
        );
    await restoreLocalBundles(d.pluginPlatform.service, bundleActor);
    registerApplicationSettingsRoutes(
      app,
      async (request, id) => {
        const actor = request.localActor;
        if (!actor || !d.pluginPlatform || !d.localPermissions)
          throw Object.assign(new Error('plugin_actor_required'), { statusCode: 403 });
        await d.pluginPlatform.service.inspect(
          { tenantId: actor.tenantId, subjectId: actor.userId, subjectKind: 'user' },
          id
        );
        if (![...hostInstallationIds.values()].includes(id))
          throw Object.assign(new Error('plugin_permissions_unavailable'), { statusCode: 404 });
        const policy = await d.localPermissions.applicationPolicy(actor.userId, id);
        return { permissions: d.localPermissions, source: actor.userId, policy };
      },
      '/api/v1/plugins/installations/:id/permissions'
    );
    d.localBundles = new BundleSession({
      withWebsite: (dispatch) => pluginBrowser.withWebsite(dispatch),
      browserStartUrl: (actor, id, digest) => pluginBrowser.startUrl(actor, id, digest),
      service: d.pluginPlatform.service,
      store: d.pluginPlatform.store,
      bootstrap: d.runtime.harness,
      ready: (id) => d.pluginPlatform?.bundleHost?.isReady(id) === true,
      hostBundle: (digest) => d.pluginPlatform?.hostBundles?.ownsDigest(digest) === true
    });
    const dependencyDataHost = d.localData;
    d.localDataDependencies = dataSourceDependencies({
      archiveAccess: { artifacts, permissions: d.localPermissions },
      directoryAccess: {
        permissions: d.localPermissions,
        executingCompletion: (run, capability, args, origin) =>
          dependencyDataHost.executingDirectoryCompletion(run, capability, args, origin)
      },
      db: d.database,
      runs: runs.store,
      owners: d.owners,
      application: d.dataPlugin,
      projectFiles: dataProjectFiles,
      probe: async () => {
        if (
          d.localData !== dependencyDataHost ||
          d.runtime.context.dataPluginHost?.service !== dependencyDataHost
        )
          throw new Error('application_dependency_source_unavailable');
        return dependencyDataHost.probe();
      }
    });
    d.dataRetainer = localDataArtifactRetainer(d.database);
    d.localSkills = await openLocalSkills({
      routes: d.product.skills,
      ...(options.hostProfile !== 'mobile' ? { directory: layout.skillsDir } : {}),
      publicSkillNetwork: pluginNetwork,
      community: resolveCommunity,
      workspaceId: config.runtime.workspaceId,
      hostBundles,
      builtinSkills: (actor) => d.residentAgents?.installedSkills(actor) ?? Promise.resolve([]),
      memoryGuide: (actor, service) =>
        installedMemoryGuide(d.localMcp?.session, actor, 'trusted-local', service),
      skillOrigins: async (actor) => frameworkSkills?.installationOrigins(actor) ?? [],
      pluginResources: d.runtime.context.pluginResources,
      pluginResourcesCurrent: () => d.runtime.context.pluginResources,
      ...(config.skillHub
        ? {
            hubSources: config.skillHub.sources.map(({ publishOrigin, ...source }) => ({
              ...source,
              ...(publishOrigin === undefined
                ? {}
                : {
                    publishOrigin:
                      source.key === 'community'
                        ? communitySkillSource({ ...source, publishOrigin }).publishOrigin
                        : publishOrigin
                  })
            }))
          }
        : { hubSources: [communitySkillSource(config.pluginCommunity)] }),
      services: skillServices,
      prepareMeetingSkills: async (tenantId) => {
        await d.runtime.context.get('meetingSkills')?.ensure(tenantId);
      },
      ...(meetingSkillService
        ? {
            prepareOfficeSkills: async (tenantId: string) => {
              await d.runtime.context.get('officeSkills')?.ensure(tenantId);
            }
          }
        : {}),
      app,
      composition: d.runtime.composition,
      db: d.database,
      artifacts,
      standard: d.pluginPlatform.service,
      actor: resolveActor
    });
    d.runtime.context.pluginResources.attachInsights(
      localResourceInsights({
        db: d.database,
        catalog: d.runtime.context.pluginResources.catalog,
        currentOwner: memoizedOwner,
        navigation: resourceUsageNavigation({
          db: d.database,
          sessions: sessions.store,
          application: () => d.sessionApplicationGuard,
          currentOwner: memoizedOwner
        })
      })
    );
    if (options.hostProfile !== 'mobile') {
      const service = d.localSkills.service;
      const incarnation = newEntityId();
      let active = true;
      app.addHook('onClose', async () => {
        active = false;
      });
      d.runtime.context.pluginResources.attachSkillHost({
        owner: { kind: 'local-owner', id: applicationOwner.ownerId },
        target: { kind: 'local-device', host: 'desktop', hostId: applicationOwner.deviceId },
        tenantId: applicationOwner.tenantId,
        externalSource: new ExternalSkillPublicationSource(
          d.runtime.context.pluginResources.catalog,
          d.runtime.context.pluginResources.externalPublication!.source,
          service,
          async () => {
            const actor = await resolveActor();
            if (!active || !actor || actor.ownerId !== applicationOwner.ownerId) return null;
            const execution = await localExecutionPrincipal(actor);
            const identity = execution.localOwnerAuthentication;
            if (
              !identity ||
              identity.ownerId !== applicationOwner.ownerId ||
              identity.deviceId !== applicationOwner.deviceId
            )
              return null;
            return {
              kind: 'local-owner',
              ownerId: identity.ownerId,
              deviceId: identity.deviceId,
              scope: { tenantId: actor.tenantId, userId: actor.userId },
              proof: identity.proof
            };
          }
        ),
        async authorize(principal) {
          const actor = await resolveActor();
          return (
            active &&
            !principal.peerAccess &&
            principal.subject.kind === 'user' &&
            !!actor &&
            actor.ownerId === applicationOwner.ownerId &&
            actor.tenantId === principal.tenantId &&
            actor.userId === principal.subject.id &&
            (await connectionActorActive(principal))
          );
        },
        async probe() {
          const owner = await d.owners.current();
          if (
            !active ||
            !owner ||
            owner.ownerId !== applicationOwner.ownerId ||
            owner.deviceId !== applicationOwner.deviceId ||
            d.localSkills?.service !== service ||
            d.runtime.composition.healthIssues(['keeco-coding', 'keeco-automation-skills']).length
          )
            throw new Error('skill_application_host_unavailable');
          await d.database.query('SELECT tenant_id FROM skill_owner_state LIMIT 0');
          if (!active) throw new Error('skill_application_host_unavailable');
          return { service, incarnation };
        }
      });
      const store = d.runtime.context.pluginResources;
      d.localSkills.attachInstalledRuntime({
        resolveInstallation: (principal, id, skillId, installationRevisionId) =>
          store.resolveSkillInstallation(principal, id, skillId, installationRevisionId),
        assertInstallation: (principal, pin) => store.assertSkillInstallation(principal, pin)
      });
    }
    if (secrets)
      d.localAgents = await openLocalAgents({
        product: d.product,
        ...(options.hostProfile !== 'mobile' ? { directory: layout.agentsDir } : {}),
        pluginResources: d.runtime.context.pluginResources,
        pluginResourcesCurrent: () => d.runtime.context.pluginResources,
        ...(d.localMcp ? { pluginCatalog: d.localMcp.catalog } : {}),
        sandbox: sandboxLane,
        app,
        db: d.database,
        catalog: d.runtime.context.personalLocalModelCatalog.catalog,
        skills: d.localSkills,
        ...(residentAgentStore
          ? {
              isManagedAgent: async (tenantId, agentId) =>
                !!(await residentAgentStore.byAgent(tenantId, agentId))
            }
          : {}),
        sessions: sessions.store,
        workspaceId: config.runtime.workspaceId,
        ...(d.runtime.context.personalLocalRuns
          ? {
              workflowExecutions: {
                async create(input) {
                  if (!d.localWorkflows)
                    throw Object.assign(new Error('Workflow execution unavailable'), {
                      code: 'workflow_runtime_unavailable'
                    });
                  return d.localWorkflows.debugExecutions.create(input);
                }
              },
              workflowUsage: (tenantId: string, workflowIds: readonly string[]) =>
                d.localWorkflows
                  ? d.localWorkflows.executions.usageByWorkflow(tenantId, workflowIds)
                  : Promise.resolve(new Map())
            }
          : {}),
        actor: resolveActor
      });
    if (d.localAgents && residentAgentStore) {
      d.residentAgents = new ResidentAgents({
        store: residentAgentStore,
        sessions: sessions.store,
        automation: () => d.runtime.context.get('automation') ?? null,
        packages: bundledResidentAgents(
          sessions.store,
          async (owner) =>
            (
              await d.database.query(
                'SELECT account_id FROM host_owner_legacy_accounts WHERE owner_id=? ORDER BY migrated_at DESC,account_id',
                [owner.ownerId]
              )
            ).rows.map((row) => String(row.account_id)),
          { items: !!ownerItems }
        ),
        workspaceId: config.runtime.workspaceId,
        lookupOwner: async (tenantId, userId) => {
          const actor = await resolveActor();
          return actor?.tenantId === tenantId && actor.userId === userId ? actor : null;
        },
        platform: { ...d.localAgents, skills: d.localSkills.service }
      });
      d.product.residentAgents(d.residentAgents);
      if (ownerItems) d.product.ownerItems(ownerItems);
    }
    if (d.localAgents && options.hostProfile !== 'mobile') {
      registerLocalCreatorReviews(app, {
        assets: {
          agents: d.localAgents.authoring,
          skills: d.localSkills.service,
          plugins: d.pluginPlatform.service,
          artifacts
        },
        links: remoteCloudLinks,
        targets: remoteConnectionTargets,
        currentOwner: async () => {
          const actor = await resolveActor();
          return actor?.ownerId
            ? { ownerId: actor.ownerId, tenantId: actor.tenantId, userId: actor.userId }
            : null;
        },
        ...(options.outboundEnrollment?.fetchImpl
          ? { fetchImpl: options.outboundEnrollment.fetchImpl }
          : {})
      });
    }
    if (d.localAgents && secrets) {
      const authoringGovernance = {
        ...(await localModelGovernance(d.database)),

        goalBudget: createGoalModelBudgetResolver({
          runs: {
            getRun: async (id) => d.runtime.context.personalLocalRuns?.store.getRun(id) ?? null
          },
          admission: d.runtime.context.personalLocalSessions.admission,
          goals: d.runtime.context.personalLocalSessions.store
        })
      };
      const connectedAuthoring = connectedAuthoringModels(d.connectedModels, authoringGovernance);
      const authoringModelCall = connectedAuthoring.wrap(
        createGovernedAdHocModelCall({
          ...authoringGovernance,
          store: d.runtime.context.personalLocalModelCatalog.catalog,
          policy: new PersonalLocalModelAccessPolicy(
            d.runtime.context.personalLocalModelCatalog.catalog,
            async (principal) => [principal]
          ),
          credentials: new ProviderCredentialResolver(await secrets.box()),
          ...(delegationBilling.billing ? { wrap: delegationBilling.billing.wrap } : {})
        })
      );
      const authorizeSkill = (actor: HostActor) => host.permits(actor, '');
      const canApproveSkillUpgrade = skillUpgradeApproval(authorizeSkill, sessions.store);
      await applyAkoSchema(d.database);
      const akoStore = new SqlAkoStore(sqliteEngine(d.database));
      await d.runtime.composition.mount(
        skillUpgradeRegistration({
          store: akoStore,
          skills: d.localSkills.service,
          modelCall: authoringModelCall,
          artifacts,
          authorizeUpgradeDecision: canApproveSkillUpgrade
        })
      );
      const skillsHost = d.runtime.context.skills;
      d.skillsAdmin = skillUpgradeAdmin(
        skillsHost,
        sessions.store,
        authorizeSkill,
        canApproveSkillUpgrade
      );
      d.localAuthoring = await openLocalAuthoring({
        product: d.product,
        composition: d.runtime.composition,
        controls: runtimePluginControls,
        publishCreationTools: (tools) => {
          if (tools.length) d.localTools?.registerOwnedContributions(tools);
          sessionPluginContexts.invalidate();
        },
        creationWorkspace: {
          workspaceId: config.runtime.workspaceId,
          connectedModels: d.connectedModels,
          plugins: () => {
            if (!d.pluginPlatform) throw new Error('plugin_platform_unavailable');
            return d.pluginPlatform.service;
          }
        },
        creationProofActive: connectionActorActive,
        ...(connectorRuns
          ? {
              creation: createCreatorNativeProvenanceReader({
                store: connectorRuns.store,
                principalOf: createRunPrincipalReader({
                  store: connectorRuns.store,
                  hostAuthority: 'device',
                  proofActive: connectionActorActive
                })
              })
            }
          : {}),
        additionalTestModels: connectedAuthoring.models,
        sandbox,
        ...(d.runtime.context.personalLocalRuns
          ? {
              plugins: createAuthoringPluginExecution({
                store: d.runtime.context.personalLocalRuns.store,
                runs: async () => {
                  const runs = await d.runtime.context.personalLocalRuns!.agent();
                  if (!runs) throw new Error('authoring_runtime_unavailable');
                  return runs;
                },
                targets: () => [
                  ...(d.localTools ? [d.localTools] : []),
                  ...(d.localConnectorTarget ? [d.localConnectorTarget] : []),
                  ...(d.localMcp ? [d.localMcp.target] : []),
                  ...(d.localBundles ? [d.localBundles.target] : [])
                ],
                principal: localExecutionPrincipal,
                authorize: async (actor) => {
                  const current = await resolveActor();
                  const session = await sessions.store.getSession(actor, actor.sessionId);
                  if (
                    current?.tenantId !== actor.tenantId ||
                    current.userId !== actor.userId ||
                    session?.ownerId !== actor.userId ||
                    session.lifecycle !== 'open'
                  )
                    throw new Error('authoring_unauthorized');
                },
                selections: async (actor) =>
                  (await later.readLocalCordisCatalog(actor, true))
                    .flatMap((d) =>
                      d.sessionExecution?.selection ? [d.sessionExecution.selection] : []
                    )
                    .filter((s) => 'installationId' in s),
                compose: (principal, selections) =>
                  later.composeLocalPlugins(principal, selections),
                approval: {
                  decide: (input) =>
                    callDecisionFrom(
                      createRunToolApprovalPolicy(
                        d.runtime.context.personalLocalRuns!.store,
                        sessionOwnershipPolicy({
                          runs: d.runtime.context.personalLocalRuns!.store,
                          officeUse: officeUseAuthorizer(sqliteEngine(d.database)),
                          sessionOwnedTools: () => []
                        }),
                        d.localPermissions,
                        d.permissionPolicy
                      )
                    ).decide(input)
                }
              }),
              resolvePluginExecution: async (actor, content) => {
                const documents = await later.readLocalCordisCatalog(actor, true);
                const plugins: SessionPluginSelection[] = [];
                for (const requested of content.pluginSelections) {
                  const selection = documents
                    .map((d) => d.sessionExecution?.selection)
                    .find(
                      (s) =>
                        s &&
                        'installationId' in s &&
                        s.installationId === requested.installationHandle
                    );
                  if (!selection || !('installationId' in selection))
                    throw new Error('authoring_plugin_unavailable');
                  const operations = requested.operations.map(
                    (op) => `${requested.componentKey}#${op}`
                  );
                  if (operations.some((op) => !selection.operations.includes(op)))
                    throw new Error('authoring_plugin_operation_unavailable');
                  const previous = plugins.find(
                    (p) => 'installationId' in p && p.installationId === selection.installationId
                  );
                  if (previous)
                    previous.operations = [...new Set([...previous.operations, ...operations])];
                  else plugins.push({ ...selection, operations, versionPolicy: 'pinned' });
                }
                const composed = await later.composeLocalPlugins(
                  await localExecutionPrincipal(actor),
                  plugins
                );
                return {
                  ...content.authoringExecution,
                  plugins,
                  tools: [
                    ...new Set([
                      ...(content.authoringExecution?.tools ?? []),
                      ...composed.tools.map((t) => t.capability)
                    ])
                  ],
                  maxToolCalls: content.authoringExecution?.maxToolCalls ?? 24
                };
              }
            }
          : {}),
        ownerId: async (actor) => {
          const id = await catalogAccounts.resolveOwnerId(actor.tenantId, actor.userId);
          if (!id) throw new Error('authoring_owner_required');
          return id;
        },
        ...(config.projects?.sandboxImage ? { sandboxImage: config.projects.sandboxImage } : {}),
        ...(config.computerUse?.driverSocket
          ? {
              computerDriver: {
                driverBinary: config.computerUse.driverBinary,
                driverSocket: config.computerUse.driverSocket,
                driverSha256: config.computerUse.driverSha256,
                driverVersion: config.computerUse.driverVersion
              }
            }
          : {}),
        app,
        db: d.database,
        artifacts,
        root: layout.root,
        catalog: d.runtime.context.personalLocalModelCatalog.catalog,
        sessions: sessions.store,
        skills: d.localSkills,
        agents: d.localAgents,
        actor: resolveActor,
        modelCall: authoringModelCall,
        ako: { store: akoStore, service: skillsHost.service }
      });
      d.product.skillUpgrades({
        host: skillsHost,
        admin: d.skillsAdmin,
        store: sessions.store
      });
    }
    const automationCreatorFiber = d.runtime.context.plugin(
      createAutomationCreatorPlugin({ port: () => d.localAutomation?.tools ?? null })
    );
    await automationCreatorFiber;
    app.addHook('onClose', () => automationCreatorFiber.dispose());
    app.addHook('onClose', async () => releaseDataCatalog?.());
    pluginBrowser.authorizeWorkflowReturn = async (call) => {
      const principal = call.invocation.principal;
      const owner = await d.owners.current();
      const sessionId = call.invocation.sessionId;
      if (
        !owner ||
        owner.userId !== principal.subjectId ||
        owner.tenantId !== principal.tenantId ||
        !sessionId
      )
        throw Error('workflow_return_owner_changed');
      const scope = { tenantId: principal.tenantId };
      const session = await sessions.store.getSession(scope, sessionId);
      const role = effectiveRole(
        await sessions.store.listMemberships(scope, sessionId),
        'human',
        principal.subjectId
      );
      if (
        !session ||
        session.lifecycle !== 'open' ||
        session.dispatchPaused ||
        !role ||
        !['owner', 'editor'].includes(role)
      )
        throw Error('workflow_return_session_unavailable');
    };
    mountLocalInteraction(
      app,
      d.product,
      localBuiltins,
      config.runtime.workspaceId,
      async (token) => d.owners.resolve(token),
      config.identity.cookieName,
      runs.store,
      async (principal, sessionId) => {
        if (!('ownerId' in principal))
          throw new ClientPortError('resource_use_forbidden', '需要本机会话身份。');
        const current = await d.owners.current();
        if (
          !current ||
          current.ownerId !== principal.ownerId ||
          current.userId !== principal.userId ||
          current.tenantId !== principal.tenantId
        )
          throw new ClientPortError('resource_use_forbidden', '本机身份已失效。');
        const scope = { tenantId: principal.tenantId };
        const session = await sessions.store.getSession(scope, sessionId);
        const role = effectiveRole(
          await sessions.store.listMemberships(scope, sessionId),
          'human',
          principal.userId
        );
        if (
          !session ||
          session.lifecycle !== 'open' ||
          !role ||
          !['owner', 'editor'].includes(role)
        )
          throw new ClientPortError('resource_use_forbidden', '当前会话不可编辑。');
      },
      (tenant, user, resource, fence, execute) =>
        kleinWorkflows.handback(tenant, user, resource, fence, execute),
      (tenant, user, resource) => kleinWorkflows.requestTakeover(tenant, user, resource),
      (principal, { sessionId, resourceId, nodeId, handoffId }) =>
        kleinWorkflows.locateWaitingForm(
          principal.tenantId,
          principal.userId,
          sessionId,
          resourceId,
          nodeId,
          handoffId
        ),
      (tenant, user, resource, fence) =>
        kleinWorkflows.prepareHandback(tenant, user, resource, fence),
      (tenant, user, resource, fence) =>
        kleinWorkflows.isHandbackPrepared(tenant, user, resource, fence)
    );
    d.product.projects(
      {
        projects,
        office: () => (d.runtime.context.office?.available ? d.runtime.context.office : undefined),
        automationSessions,
        ...(nativeCatalogLinks ? { nativeSources: nativeCatalogLinks } : {}),
        ...(d.sessionApplicationGuard ? { sessionApplication: d.sessionApplicationGuard } : {}),
        ...(d.projectApplicationGuard ? { projectApplication: d.projectApplicationGuard } : {}),
        localFolders,
        workspaceFilesAvailable: () => Boolean(d.runtime.context.get('workspaceFiles')),
        get workspaceEnvironments() {
          return d.runtime.context.workspaceEnvironments;
        },
        get workspaceExecution() {
          return d.runtime.context.workspaceExecution;
        },
        get workspaceChanges() {
          return d.runtime.context.workspaceChanges;
        },
        get workspaceGit() {
          return d.runtime.context.workspaceGit;
        },
        files: localBuiltins.files,
        materials: localBuiltins.materials
      },
      undefined,
      async (actor, id, request) => {
        try {
          const validate = async () => {
            const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
            const owner = await d.owners.current();
            if (
              !owner ||
              principal?.kind !== 'local-owner' ||
              principal.ownerId !== owner.ownerId ||
              principal.deviceId !== owner.deviceId ||
              principal.scope.tenantId !== actor.tenantId ||
              principal.scope.userId !== actor.userId
            )
              throw new Error('document_project_principal_required');
          };
          return await documentAccess(actor, 'read', validate, () =>
            localBuiltins.documents.readDocument(actor, id, 0)
          );
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'document_not_found')
            return null;
          throw error;
        }
      }
    );
    const management = new WorkManagement({
      documentAccess,
      documents: localBuiltins.documents,
      permissions: d.localPermissions,
      services: {
        projects,
        materials: localBuiltins.materials,
        sessions: sessions.store,
        questions: sessions.delegations,
        admission: sessions.admission,
        reader: new SqlWorkManagementReader(sqliteEngine(d.database))
      },
      reconcileMessages: async (scope, sessionId) => {
        await later.sessionMessages?.reconcile(scope, sessionId);
      }
    });
    const managementTools = ['project', 'session'].flatMap((domain) =>
      workManagementToolsFor(domain as 'project' | 'session', () => management)
    );
    const modelOperations = secrets
      ? await localDataGateway(
          d.database,
          d.runtime.context.personalLocalModelCatalog.catalog,
          new ProviderCredentialResolver(await secrets.box())
        )
      : null;
    if (modelOperations) {
      const settings = await modelRoutingStore({ sqlite: d.database });
      d.runtime.harness.registerDecisionPlugin(
        runtimeDecisionPlugin({
          call: modelOperations,
          async resolve(principal) {
            const actor = await resolveActor();
            if (
              !actor?.ownerId ||
              principal.subject.kind !== 'user' ||
              principal.tenantId !== actor.tenantId ||
              principal.subject.id !== actor.userId
            )
              return;
            return settings.read(actor.ownerId);
          }
        })
      );
    }
    if (modelOperations && secrets)
      d.localVideoGateway = createGovernedVideoGateway({
        store: d.runtime.context.personalLocalModelCatalog.catalog,
        credentials: new ProviderCredentialResolver(await secrets.box()),
        policy: new PersonalLocalModelAccessPolicy(
          d.runtime.context.personalLocalModelCatalog.catalog,
          async (principal) => [principal]
        ),
        jobs: videoJobs,
        artifacts,
        ...(await localModelGovernance(d.database))
      });
    // The Volcengine speech port for the model media tool. It takes the same
    // governance the other local model ports use and is wired only on the
    // personal desktop, where a Volcengine synthesis can be reached at all.
    const speechSynthesizer =
      secrets && modelOperations
        ? async (
            actor: ModelPrincipal,
            input: {
              protocol:
                | 'volcengine.tts.http'
                | 'volcengine.tts-3.http'
                | 'dashscope.audio-tts.http'
                | 'dashscope.tts.http';
              modelIdentifier: string;
              text: string;
              voice: string;
              signal?: AbortSignal;
            }
          ): Promise<{ audio: Uint8Array; mediaType: string }> => {
            return gatewayTtsMediaSynthesis(
              {
                ...(await localModelGovernance(d.database)),
                store: d.runtime.context.personalLocalModelCatalog.catalog,
                credentials: new ProviderCredentialResolver(await secrets.box()),
                principal: actor,
                // A protocol whose audio is downloaded from a URL it names uses
                // the host's own public-network channel.
                fetchMedia: localProviderFetch
              },
              { ...input, signal: input.signal ?? new AbortController().signal }
            );
          }
        : undefined;
    // Translates a model's upstream name to its catalog id before the shared
    // transport is asked, for the protocols it serves. It resolves only; the
    // transport still authorizes whatever model is named.
    const mediaModelResolver = secrets
      ? async (actor: ModelPrincipal, input: { modelIdentifier: string; protocol: string }) =>
          resolveSpeechModelByName(
            {
              store: d.runtime.context.personalLocalModelCatalog.catalog,
              credentials: new ProviderCredentialResolver(await secrets.box()),
              principal: actor
            },
            input
          )
      : undefined;
    const meetingOwners: MeetingToolOwners = {
      meetingTask: createSessionMeetingTaskTools(
        d.localPermissions!,
        () => requireNativeService('meeting'),
        async (run, capability, input, native) => {
          if (!d.localApplicationInvocation) throw new Error('meeting_authority_required');
          return (await d.localApplicationInvocation.invocation(run, capability, input, native))
            .invocation;
        }
      ),
      meetingEvidence: createSessionMeetingEvidenceReader(
        d.localPermissions!,
        (actor, sessionId, query) => d.runtime.context.meeting.evidence(actor, sessionId, query)
      )
    };
    const modelToolOwners: ModelToolOwners | null = modelOperations
      ? {
          call: modelOperations,
          async media(run, input, signal, dispatch) {
            const validate = () => requireBoundModelMediaCall(runs.store, run, input, dispatch);
            return createModelMediaOperation(
              modelOperations,
              d.sessionAttachments,
              documentModelMediaReader(d.sessionAttachments),
              documentModelOutputWriter(d.sessionAttachments),
              async () => {
                await validate();
                if (input.files?.length)
                  await fileInput(
                    { tenantId: run.tenantId, userId: run.input.principal!.subject.id },
                    async () => undefined,
                    validate
                  );
              },
              d.localVideoGateway,
              undefined,
              speechSynthesizer,
              mediaModelResolver
            )(run, input, signal);
          }
        }
      : null;
    const localKnowledge = await openKnowledge(
      d.database,
      config.knowledge ?? knowledgeConfigSchema.parse({})
    );
    knowledgeService = localKnowledge.service;
    const knowledgeFiber = d.localPermissions
      ? await d.runtime.composition.mount(
          knowledgeRegistration({
            engine: localKnowledge.engine,
            permissions: d.localPermissions,
            service: localKnowledge.service,
            onPollError: (error) => app.log.warn({ err: error }, 'knowledge lifecycle sweep failed')
          })
        )
      : null;
    d.product.knowledge(localKnowledge.service);
    const webEnabled =
      options.hostProfile !== 'mobile' &&
      d.localPermissions &&
      d.runtime.compositionProfile.entries.some(
        (entry) => entry.id === 'keeco-websearch' && !entry.disabled
      );
    if (webEnabled) {
      const { quotaGuard } = await localModelGovernance(d.database);
      await d.runtime.composition.mount(
        webSearchRegistration(
          await personalWebSearchOptions(
            d.database,
            host,
            config.websearch,
            quotaGuard,
            options.hostKey?.resolveSystemProxy
          )
        )
      );
    }
    d.localTools = new NativeAgentTools({
      searchAssets: (actor, query, purpose) => later.localCatalog(actor, query, purpose),
      store: runs.store,
      withBindingCommitGuard: withLocalBindingCommitGuard,
      permissions: d.localPermissions,
      coreToolIds: [
        ...catalogDiscoveryTools,
        'catalog.consult',
        'catalog.result',
        'tools.load',
        'agent.plan',
        'agent.finish',
        'agent.result',
        'session.prompt',
        sessionHumanInputTool.id,
        'session.targets',
        'session.delegation.events',
        'session.delegation.respond',
        'session.delegation.cancel',
        'session.delegate',
        'session.continue.remote',
        'session.delegations',
        ...(options.sessionPlans === false ? [] : ['agent.executePlan', 'session.member.result']),
        'session.surface.publish',
        'genui.catalog',
        'genui.publish',
        'session.resource.read',
        'session.resource.link',
        'session.title',
        sessionAttachmentReader.id,
        'skill.read',
        'skill.list_installed',
        'skill-hub.search',
        'skill-hub.request_install',
        'memory.read',
        'memory.write',
        'session.evidence.read'
      ],
      memory: () => (d.runtime.context.get('memory')?.available ? d.localMemory!.provider : null),
      memoryCommands: () =>
        d.runtime.context.get('memory')?.available ? d.localMemory!.provider : null,
      instructions: () => d.localBindingAuthority ?? null,
      workspaceSkills: (authorize) => workspaceSkillProvider(localBuiltins.projectFiles, authorize),
      sessionFileScope: localBuiltins.sessionFileScope,
      localSourceRoot: localBuiltins.codingRoot,
      canUseDesktopFileTool: d.desktopFilePlugins?.canUseTool,
      canUseDesktopTool: d.desktopSystem.canUseTool,
      canSearchLocalPaths,
      sourceToolDeferral: async (run) =>
        kleinAnalysisPending(
          run.binding,
          (await runs.store.listSessionNativeToolCalls?.(run.id, kleinAnalysisTools)) ?? []
        )
          ? kleinAnalysisInstruction
          : undefined,
      availableAutomaticTools: (binding, capabilities) =>
        d.localBindingAuthority?.availableAutomaticTools(binding, capabilities) ??
        Promise.resolve(new Set()),
      runtimeCatalog: (principal, model, kind) =>
        sessionRuntimeSummaries(later.localDelegates, principal, model, kind),
      installedSkillCatalog: async (run) => {
        const actor = await resolveActor();
        if (
          !d.localSkills ||
          !actor ||
          !run.input.sessionContext ||
          run.tenantId !== actor.tenantId ||
          run.input.principal?.tenantId !== actor.tenantId ||
          run.input.principal.subject.kind !== 'user' ||
          run.input.principal.subject.id !== actor.userId
        )
          throw new Error('skill_catalog_unavailable');
        return later.sessionSkills.list(catalogActor(run.input.principal));
      },
      ...(d.skillsAdmin
        ? {
            skillsAdmin: () => d.skillsAdmin,
            skillSession: async (run: RunRecord) =>
              run.input.sessionContext && (await runs.store.revalidateSessionRun?.(run.id))?.ok
                ? run.input.sessionContext.sessionId
                : null
          }
        : {}),
      skillHub: async (run) => {
        const actor = await resolveActor();
        if (
          !d.localSkills ||
          !actor ||
          run.tenantId !== actor.tenantId ||
          run.input.principal?.subject.kind !== 'user' ||
          run.input.principal.subject.id !== actor.userId
        )
          return null;
        return {
          client: d.localSkills.hubClient,
          acquisitions: d.localSkills.hub,
          target: d.localSkills.target
        };
      },
      session: () =>
        d.localSessionCapabilities
          ? {
              ...d.localSessionCapabilities,
              readProjectMaterial: localBuiltins.readProjectMaterial,
              ...(d.revisionTasks ? { revisionTasks: d.revisionTasks } : {}),
              remoteDelegation: {
                continuation: async (run, input) => {
                  if (!delegation.peer) throw new Error('run_continuation_unavailable');
                  return new LocalRunContinuation({
                    runs: runs.store,
                    agent: () => runs.agent(),
                    peer: requirePeerConnections(d.runtime),
                    sessions: sessions.store,
                    context: later.sessionContext,
                    tasks: delegation.peer,
                    actor: resolveActor,
                    convergeStop: async (id) => {
                      await later.bridge?.orchestrator.cancelBridgedRun(id);
                    },
                    attachmentMetadata: (actor, id) => d.sessionAttachments.metadata(actor, id),
                    refresh: async (tenantId, sessionId) => {
                      await later.sessionMessages?.reconcile({ tenantId }, sessionId);
                      await new SessionItemProjection({ store: sessions.store }).advance(
                        { tenantId },
                        sessionId
                      );
                    }
                  }).prepare(run, input);
                },
                identifier: async (run, key) => {
                  if (!delegation.commands || !run.input.sessionContext)
                    throw new Error('remote_delegation_unavailable');
                  return delegation.commands.resolve(
                    run.tenantId,
                    run.input.sessionContext.sessionId,
                    key
                  );
                },
                targets: async (run) => {
                  const actor = await resolveActor();
                  if (
                    !actor?.ownerId ||
                    run.tenantId !== actor.tenantId ||
                    run.input.principal?.subject.id !== actor.userId
                  )
                    throw new Error('peer_task_source_identity_invalid');
                  return delegation.peer?.targets(actor.ownerId) ?? [];
                },
                prepare: async (run, target, key, materials) => {
                  if (!delegation.peer) throw new Error('peer_task_unavailable');
                  return delegation.peer.prepareSource(run, target, key, materials);
                },
                exchange: async (run, id, action, input) => {
                  const sessionId = run.input.sessionContext?.sessionId;
                  if (!sessionId || !delegation.peer || !delegation.outbox)
                    throw new Error('remote_delegation_unavailable');
                  const record = await sessions.delegations.getDelegation(
                    { tenantId: run.tenantId },
                    sessionId,
                    id
                  );
                  if (
                    !record ||
                    record.createdByType !== 'human' ||
                    record.createdById !== run.input.principal?.subject.id ||
                    !record.executionScope
                  )
                    throw new Error('delegation_not_owned');
                  const order = await delegation.outbox.getOrder(run.tenantId, `delegation:${id}`);
                  if (!order || order.sessionId !== sessionId)
                    throw new Error('delegation_not_owned');
                  return delegation.peer.source(run.tenantId, record.executionScope, action, {
                    ...input,
                    protocolVersion: 1,
                    orderKey: order.orderKey
                  });
                },
                deadline: async (run, target) => {
                  const deadline =
                    run.budget.runDeadlineMs === null
                      ? null
                      : run.createdAt.getTime() + run.budget.runDeadlineMs;
                  if (!/^device:[a-f0-9-]{36}:[a-f0-9-]{36}$/.test(target)) {
                    if (deadline === null) throw new Error('remote_delegation_deadline_required');
                    return deadline;
                  }
                  const actor = await resolveActor();
                  const available = actor?.ownerId
                    ? await delegation.peer?.targets(actor.ownerId)
                    : [];
                  const selected = available?.find(
                    (item) => item.target === target && 'execution' in item
                  );
                  if (!selected || !('execution' in selected) || !selected.execution)
                    throw new Error('peer_task_target_unavailable');
                  return Math.min(
                    deadline ?? Infinity,
                    Date.now() +
                      selected.execution.runDeadlineMs -
                      Math.min(1000, selected.execution.runDeadlineMs / 10),
                    Date.parse(selected.expiresAt!)
                  );
                },
                reconcile: async (run) => {
                  const resolved = await delegation.initiator?.();
                  if (resolved && resolved.tenantId === run.tenantId && run.input.sessionContext)
                    await resolved.initiator.reconcile(
                      { tenantId: run.tenantId },
                      run.input.sessionContext.sessionId,
                      20
                    );
                },
                cancel: async (run, id) => {
                  const sessionId = run.input.sessionContext?.sessionId;
                  if (!sessionId) throw new Error('session_tool_context_required');
                  const record = await sessions.delegations.getDelegation(
                    { tenantId: run.tenantId },
                    sessionId,
                    id
                  );
                  if (
                    !record ||
                    record.createdByType !== 'human' ||
                    record.createdById !== run.input.principal?.subject.id ||
                    !record.executionScope
                  )
                    throw new Error('delegation_not_owned');
                  const resolved = await delegation.initiator?.();
                  if (!resolved || resolved.tenantId !== run.tenantId)
                    throw new Error('remote_delegation_unavailable');
                  return resolved.initiator.cancel({ tenantId: run.tenantId }, sessionId, id);
                }
              },
              planRuntime: {
                store: runs.store,
                sessions: sessions.store,
                commandId: (tenantId, sessionId, key) => {
                  if (!delegation.commands) throw new Error('session_plan_storage_unavailable');
                  return delegation.commands.resolve(tenantId, sessionId, key);
                }
              },
              resourceRunEvidence: meetingRunEvidence(meetingOwners),
              titles: later.sessionTitles,
              ...(d.localSessionEvidence ? { evidence: d.localSessionEvidence } : {}),
              ...(d.sessionDocuments
                ? {
                    officeRunEvidence: officeRunEvidenceAuthorizer(
                      null,
                      d.sessionDocuments,
                      runs.store,
                      officeEvidenceAuthorizer(
                        null,
                        d.sessionDocuments,
                        officeUseAuthorizer(sqliteEngine(d.database)),
                        documentAccess,
                        runs.store,
                        d.sessionAttachments.metadata,
                        localDocuments.readCatalogHistory
                      )
                    )
                  }
                : {}),
              attachments: createLocalFileSessionAttachmentReader({
                documentAccess,
                invocation: () => d.localApplicationInvocation,
                admission: () => d.localFileAdmission,
                attachments: d.sessionAttachments,
                office: d.runtime.context.office
              })
            }
          : null,
      contributions: [
        ...producerContributions,
        ...(webEnabled
          ? websearchTools({
              web: () => d.runtime.context.get('websearch')?.service ?? null,
              authorizeRun: async ({ input }) =>
                !!input.principal && (await connectionActorActive(input.principal))
            })
          : []),
        ...(knowledgeFiber?.ctx.knowledge.tools ?? []),
        ...meetingToolContributions(() => meetingOwners),
        ...(modelToolOwners ? modelToolContributions(() => modelToolOwners) : []),
        ...agendaTools(
          () => d.runtime.context.get('meetingAgenda'),
          async (run, capability, input, _callId, native) => {
            if (!d.localApplicationInvocation) throw new Error('agenda_authority_required');
            return d.localApplicationInvocation.invocation(run, capability, input, native);
          }
        ),
        ...notificationTools(
          () => d.runtime.context.notifications,
          async (run, capability, input, native) => {
            if (!d.localApplicationInvocation) throw new Error('notifications_authority_required');
            const access = await d.localApplicationInvocation.invocation(
              run,
              capability,
              input,
              native
            );
            const owner = await d.owners.current();
            if (!owner || owner.ownerId !== access.ownerId)
              throw new Error('notifications_owner_required');
            return { ...access, tenantId: owner.tenantId, userId: owner.userId };
          }
        ),
        ...personalTodoTools(
          () => d.runtime.context.personalTodos,
          async (run, capability, input, native) => {
            if (!d.localApplicationInvocation) throw new Error('todos_authority_required');
            return d.localApplicationInvocation.invocation(run, capability, input, native);
          }
        ),
        ...personalContactTools(
          () => d.runtime.context.personalContacts,
          async (run, capability, input, native) => {
            if (!d.localApplicationInvocation) throw new Error('directory_authority_required');
            return d.localApplicationInvocation.invocation(run, capability, input, native);
          }
        ),
        ...managementTools,
        ...(ownerItems
          ? ownerItemTools(ownerItems, async (run) => {
              const principal = run.input.principal;
              const owner = await d.owners.current();
              return principal?.subject.kind === 'user' &&
                owner?.tenantId === principal.tenantId &&
                owner.userId === principal.subject.id
                ? { tenantId: owner.tenantId, ownerId: owner.ownerId }
                : null;
            })
          : []),
        ...(d.localAuthoring?.tools ?? []),
        ...automationCreatorNativeTools(() => d.runtime.context.automationCreator ?? null),
        ...externalTools,
        ...localBuiltins.tools,
        ...localDocuments.tools,
        ...whiteboardTools(
          () => d.runtime.context.get('whiteboard'),
          async (run, capability, input, _callId, native) => {
            if (!d.localApplicationInvocation) throw new Error('whiteboard_authority_required');
            return d.localApplicationInvocation.invocation(run, capability, input, native);
          }
        ),
        ...fileBuiltinTools(
          () => d.runtime.context.personalFiles,
          async (run, capability, input, native) => {
            if (!d.localApplicationInvocation) throw new Error('files_authority_required');
            const access = await d.localApplicationInvocation.invocation(
                run,
                capability,
                input,
                native
              ),
              owner = await d.owners.current();
            if (!owner || owner.ownerId !== access.ownerId) throw new Error('files_owner_required');
            return { ...access, tenantId: owner.tenantId, userId: owner.userId };
          }
        )
      ]
    });
    await d.localTools.mountOwners(d.runtime.context);
    const localTools = d.localTools;
    for (const service of ['peerFiles', 'peerSync', 'peerHandoff'] as const)
      await d.runtime.context.inject([service], (ctx) => {
        localTools.registerOwnedContributions(ctx[service].tools);
        sessionPluginContexts.invalidate();
        ctx.effect(() => () => sessionPluginContexts.invalidate());
      });
    d.localTools.registerCapabilities({
      register: (definitions) => d.runtime.harness.registerCapabilityTools(definitions),
      runFor: async (input) => {
        input.signal.throwIfAborted();
        if (!input.runtimeSessionId) throw new Error('native_run_context_required');
        const mapping = (
          await d.database.query(
            'SELECT run_id FROM agent_session_mappings WHERE runtime_session_id=?',
            [input.runtimeSessionId]
          )
        ).rows[0];
        const run = mapping ? await runs.store.getRun(String(mapping.run_id)) : null;
        if (!run?.binding || run.status !== 'running')
          throw new Error('native_run_context_required');
        if (run.input.sessionContext && !(await runs.store.revalidateSessionRun?.(run.id))?.ok)
          throw new Error('session_authorization_revoked');
        return run;
      }
    });
    d.product.capabilityPermissions(d.localPermissions, async () => false);
    app.addHook('onClose', async () => {
      await d.localTools?.close();
      await localDocuments.close();
      await localBuiltins.close();
    });
  }
  return {
    releaseComputerRun,
    get knowledgeService() {
      return knowledgeService;
    }
  };
}

/** @internal */
export type AgentRuntimeScope = ApplicationsScope & Awaited<ReturnType<typeof composeAgentRuntime>>;
