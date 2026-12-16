import { SqlBudgetReservations } from '@keeco/quota';
import {
  automationSignals,
  ownerReviewAutomation,
  pgAutomationOwner,
  pgAutomationSignalReader
} from './automation-signals.js';
import {
  createModelMediaOperation,
  modelToolContributions,
  type ModelToolOwners
} from '@keeco/plugins/model-routing';
import { DelegationCommands } from '@keeco/plugins/sessions';
import {
  ModelServiceOwner,
  readInstalledModelServicesFrom,
  SqlVideoJobStore
} from '@keeco/model-gateway';
import { createGovernedVideoGateway } from './model-video-governance.js';
import { pgProjectFileToolStorage } from './project-file-tools-pg.js';
import { webTodoRuntime } from './web-todos.js';
import { createPersonalTodosPlugin, type PersonalTodos } from '@keeco/plugins/todos';
import { ConnectorToolPreparation } from './connector-preparation.js';
import { SqlAuthorizationAuditStore, pgPluginOwner } from '@keeco/identity';
import { SqlEgressAuditStore } from '@keeco/connections';
import { createDocumentContentStore } from '@keeco/document';
import { RepositorySubmissions, type RepositoryHostingOptions } from '@keeco/repository-hosting';
import { createGoalModelBudgetResolver } from './goal-model-budget.js';
import { createGoalCompletionPreflight } from './goal-completion-preflight.js';
import { automaticCodingContextStrategy } from './coding-current-run-context.js';
import {
  createBusinessToolContributions,
  mountBusinessCapabilities,
  pluginKeyEnabled
} from '@keeco/plugins/composition';
import { CapabilityPermissions } from './capability-permissions.js';
import type { SystemCapabilitySource } from './system-capability-catalog.js';
import { BoundSessionEntry } from './session-entry.js';
import { createSkillEvaluationComposition } from './skill-evaluation.js';
import { createIntentRouterPlugin } from '@keeco/intent-router';
import { createGenuiPlugin, SqlGenuiStore } from '@keeco/plugins/interactions';
import { createGenuiActionHandlers } from '@keeco/plugins/interactions';
import {
  readResourceIdentity,
  readResourceUserAccount,
  enterpriseModelAccessAllowed
} from '@keeco/identity';
import {
  createMeetingEvidenceReader,
  createMeetingService,
  createMeetingStore,
  createSessionMeetingEvidenceReader,
  createSessionMeetingTaskTools,
  createMeetingTaskPort,
  meetingServiceToolScope,
  meetingToolContributions,
  meetingRunEvidence,
  type MeetingToolOwners
} from '@keeco/plugins/meeting';
import { retainBuiltinOptimizationCode } from './optimization-code.js';
import {
  OptimizationRegistry,
  createOptimizationRegistryPlugin
} from '@keeco/optimization-runtime';
import { createSkillOptimizerPlugin } from '@keeco/skill-optimizer';
import { createAgentOptimizerPlugin } from '@keeco/agent-optimizer';
import {
  createPersonalOptimizationServices,
  combineDevelopmentServices
} from './optimization-platform.js';
import { AgentSessionDebugAuthority } from './agent-session-debug.js';
import { CreatorRegistry, createCreatorRegistryPlugin } from '@keeco/creator-runtime';
import { join } from 'node:path';
import { retainBuiltinCreatorCode } from './creator-code.js';
import { createAgentCreatorPlugin } from '@keeco/agent-creator';
import { createSkillCreatorPlugin } from '@keeco/skill-creator';
import { createPersonalCreatorServices } from './creator-platform.js';
import { ResearchTools } from '@keeco/plugins/research';
import { creatorSessionOwnedTools, optimizationSessionOwnedTools } from '@keeco/plugins/authoring';
import {
  ModelPublicationRevisionService,
  SqlModelPublicationRevisionStore
} from '@keeco/model-gateway';
import { createGovernedNativeModelCall } from './model-operation-governance.js';
import { createSessionAttachmentReader } from './session-attachment-reader.js';
import { documentModelMediaReader, documentModelOutputWriter } from './model-media.js';
import { PgCoreMemoryProvider } from './core-memory-provider.js';
import { scopedMemoryLineageGuard } from './scoped-memory-lineage.js';
import { createSessionAgentResolver } from './session-agent-resolver.js';
import { createBudgetPlugin, type BudgetHost } from './budget-plugin.js';
import { resolveDefaultModelIdentifier, type ModelAccessPolicy } from '@keeco/model-gateway';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import {
  discoverNativeTargetTools,
  createLedgerNativeRunResolver
} from './harness/native-tool-bridge.js';
import { nativeToolDispatchOf, nativeChildWaitOf } from './harness/tool-dispatch-reference.js';
import {
  type AutomationHost,
  type AutomationExecutionPort,
  type AutomationRunSettled
} from '@keeco/automation';
import { NativeAutomationExecution, SqlAutomationExecutionRecords } from './automation.js';
import {
  agentContextConfigSchema,
  agentContextPlugin,
  workingSetStrategy,
  type AgentContextService
} from '@keeco/agent-context';
import {
  nativeReferenceRequest,
  nativeSessionHistoryContext,
  type NativeSessionHistoryContext
} from './harness/context.js';
import {
  createMemoryContextPlugin,
  memoryPreferenceInstructions,
  memoryWriteContributor
} from '@keeco/plugins/memory';
import { createAutomationCreatorPlugin, createSessionAutomationTools } from '@keeco/automation';
import { coreMemoryInputGuard, withCoreMemoryEvidence } from './core-memory-input.js';
import { MemoryCallService } from './memory-call-records.js';
import { memoryQueryFor, type MemoryFeedback } from './memory-query.js';
import { officeHistoryInputGuard } from './office-history-input.js';
import { withOfficeHistoryEvidence } from './office-history-evidence.js';
import { createPgOfficeWorkingResourceContributor } from './office-working-context.js';
import { taskWorkingStateContributor } from './task-working-context.js';
import { SqlWorkingCheckpointStore } from '@keeco/agent-runtime';
import { createTaskContinuationContributor } from './task-continuation-context.js';
import {
  pgProjectContextSource,
  projectContextContributor,
  pgProjectWorkspaceFactsSource,
  projectWorkspaceContributor
} from './project-context.js';
import {
  createProjectGitToolsAccess,
  createProjectProcessToolsAccess
} from './project-process-tools.js';
import { ProjectWorkspaceManager } from './project-workspace.js';
import { ProjectRepositories } from './project-repositories.js';
import { ProjectRepositoryClones, repositoryCloneAuthorityReader } from './repository-clones.js';
import { createProjectToolsAccess } from './project-tools.js';
import { WorkManagement } from '@keeco/plugins/work-management';
import { currentLocationContributor } from './current-location-context.js';
import { createProjectFileToolsAccess } from './project-file-tools.js';
import { SessionEvidenceReader } from './session-evidence.js';
import { officeRunEvidenceAuthorizer } from './office-run-evidence.js';
import { officeCurrentRunStrategy } from './office-current-run-context.js';
import { officeCombinedStrategy } from './office-combined-context.js';
import { nativeCurrentRunContext } from './harness/current-context.js';
import { SessionModelMessages, SqlSessionMessageEvidenceSource } from './session-messages.js';
import {
  officeEvidenceAuthorizer,
  officeHistoryStrategy,
  officeHistoryInspectionStrategy,
  officeHistoryFactsStrategy
} from './office-history-context.js';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { HistoricalRunContexts } from './historical-run-contexts.js';
import { createNativeAgentToolsPlugin } from './native-agent-tools.js';
import { createAgentDriverPlugin, createAgentLoopPlugin } from './agent-run-plugin.js';
import {
  SqlProviderStore,
  SqlWebSearchAudit,
  createWebSearchPlugin,
  createWebSearchUsageAdapter,
  type WebSearchService
} from '@keeco/plugins/websearch';
import { createSqlRateWindows } from '@keeco/quota';
import { RedisNamespace, connectRedis, createRateLimiter } from '@keeco/redis';
import { SqlUsageOutbox, WebUsageLedger } from '@keeco/usage';
import { createGatewayTraceSink } from '@keeco/traces';
import {
  createGovernedAdHocModelCall,
  createGovernedDispatchModelClient
} from './model-governance.js';
import {
  authorizeOfficeUse,
  createOfficeUseTarget,
  createSessionDocumentVerifier
} from '@keeco/plugins/documents';
import { sessionOwnershipPolicy } from './session-approval-policy.js';
import { callDecisionFrom, createRunToolApprovalPolicy } from './harness/approval.js';
import {
  createDocumentPlugin,
  SqlDocumentStore,
  type DocumentStore,
  type DocumentService
} from '@keeco/document';
import { DocumentHostAttachments } from './document-attachments.js';
import {
  createOfficePluginExecutorForHost,
  firstPartyOfficeAuthorizer,
  officeAttachmentsFromDocumentHost,
  officePluginGrantVerifier,
  OFFICE_DEPLOYMENT_INSTALLATION,
  type OfficeHost,
  type OfficePluginOptions
} from '@keeco/plugins/documents';
import type { Pool } from 'pg';
import type { AppConfig } from '@keeco/config';
import type { Context, Fiber, Plugin } from '@keeco/cordis';
import {
  PgFairScheduler,
  createPool,
  postgresEngine,
  postgresIsolatedEngine
} from '@keeco/storage';
import {
  AgentRunService,
  AnthropicMessagesModelAdapter,
  ExecutionBindingAuthority,
  IsolatedProcessTarget,
  LocalTrustedTarget,
  OpenAIChatModelAdapter,
  PgRunStore,
  createPluginTarget,
  createRunHistoryReader,
  runMatchesComposition,
  LiveExecutorRegistry,
  type AgentPinAuthority,
  type ExecutionTarget,
  type ExecutionBinding,
  type ExecutionInstructionProvider,
  type ModelClient,
  type ServiceObservation,
  type SkillUseFact
} from '@keeco/agent-runtime';
import {
  AccountParticipationService,
  IdentityAuthorizationService,
  IdentityService,
  SqlIdentityAuditWriter,
  SqlIdentityStore,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  SqlServiceAccountStore,
  ServiceAccountService,
  INSTALLED_MCP_ACTION_PERMISSIONS,
  STANDARD_ACTION_PERMISSIONS
} from '@keeco/identity';
import { SecretsBox } from '@keeco/secrets';
import {
  SqlGatewayApiKeyStore,
  SqlModelCatalogStore,
  ProviderCredentialResolver,
  createProviderUsageLookup,
  createWebModelProviderTransport,
  TenantScopeModelAccessPolicy,
  createAssemblyModelCapacity,
  type ModelCatalogStore,
  type ModelPrincipal,
  type ProviderRecord
} from '@keeco/model-gateway';
import {
  SqlSkillHubStore,
  SqlSkillPublicationStore,
  SqlSkillStore,
  SkillHubAcquisitionService,
  SkillHubClient,
  SkillPublicationService,
  SkillService
} from '@keeco/plugins/skills';
import {
  pgPluginPlatformStore,
  StandardPluginService,
  type StandardAuthority
} from '@keeco/plugin-platform';
import {
  InstalledMcpOwner,
  SqlInstalledMcpStore,
  SqlMcpIntentStore,
  SqlMcpInputDecisionStore,
  McpInputDecisionMailbox,
  createMcpPluginExecutorResolver,
  createNodeProcessHost,
  type InstalledMcpPolicy
} from '@keeco/protocol-mcp';
import {
  ArtifactService,
  FsBlobStore,
  S3ArtifactBlobStore,
  SqlArtifactMetaStore
} from '@keeco/artifacts';
import {
  AgentLifecycleService,
  CandidateConfigurationService,
  SqlAgentPlatformStore
} from '@keeco/plugins/agents';
import {
  accountAuthorityOf,
  agentPinAuthorityOf,
  artifactsSkillAccess,
  modelAuthorityOf,
  serviceAccountLivenessAuthorityOf,
  skillAuthorityOf
} from './adapters.js';
import { assembleExecutionTargets } from './harness/bootstrap.js';
import { runtimeDecisionPlugin } from './harness/strategy-decisions.js';
import { modelRoutingSettingsSchema } from '@keeco/contracts';
import {
  createConnectorRunAuthorityPlugin,
  createRunPrincipalReader
} from './connector-run-authority.js';
import { createAgentCreationProvenanceReader } from './agent-creation-provenance.js';
import { createCreatorNativeProvenanceReader } from './creator-native-provenance.js';
import {
  ConnectorToolTarget,
  connectionToolPins,
  resolveSessionConnectors
} from './connector-target.js';
import { SqlCredentialStore, createCredentialsPlugin } from '@keeco/credentials';
import {
  createConnectionsPlugin,
  createConnectionsToolsPlugin,
  createEgressPlugin,
  createHostFactsPlugin,
  SqlConnectionCoreStore
} from '@keeco/plugins/connections';
import { createGithubProviderPlugin } from '@keeco/plugins/github';
import { createGiteeProviderPlugin } from '@keeco/plugins/gitee';
import { createAuthorizationPortPlugin } from '@keeco/identity';
import type { HostFacts } from '@keeco/contracts';
import { startMcpDshToolSync } from './harness/mcp-sync.js';
import { websearchTenantAuthorization } from './harness/websearch-authorization.js';
import {
  createWorkflowRunsPlugin,
  SessionWorkflowProjection,
  WorkflowAgentPinAuthority,
  workflowBindingAuthority,
  WorkflowTaskTarget,
  type PgWorkflowRuntime,
  type SandboxLaneResolver,
  type WorkflowRunHost,
  type WorkflowSubtaskPort
} from './harness/index.js';
import {
  pgProjects,
  SqlProjectMaterials,
  PgSessionAdmission,
  pgSessionStore,
  PgSessionDelegationStore,
  SqlSessionResourceStore,
  SessionService,
  SessionDelegation,
  SessionResources,
  SessionTitles,
  firstInputTextOf,
  createSessionCallProvenance
} from '@keeco/plugins/sessions';
import {
  SessionResourceAuthority,
  SqlDocumentRevisionSource
} from './session-resource-authority.js';
import { createAgentRunSessionExecutionPort } from './session-run-port.js';
import { createSessionAutoCompaction } from './session-auto-compaction.js';
import { sessionCompactionEvents } from './context-compaction-progress.js';
import { createNativeRunCompaction } from './harness/run-compaction.js';
import { assembleModelClient } from './model-governance.js';

/**
 * Replace the plugin-platform slot in an assembled target list by id. The
 * canonical assembly builds the base plugin target; the authenticated branch
 * widens it with MCP executors. Matching by identity — never a positional
 * index — keeps the canonical order load-bearing.
 */
function replacePluginTarget(targets: ExecutionTarget[], next: ExecutionTarget): void {
  const index = targets.findIndex((target) => target.id === next.id);
  if (index === -1) throw new Error(`cannot replace missing plugin target ${next.id}`);
  targets[index] = next;
}
import { createExecutionScopedTarget } from './execution-plugin-scope.js';

/**
 * O06/P17 independent execution worker. The API process and this worker are
 * two run forms of the SAME domain service: identical store contract
 * (PgRunStore), identical admission semantics (ExecutionBindingAuthority over
 * the same read adapters), identical dispatch model rule
 * (createDispatchModelClient — final-resolution seal check before the wire),
 * identical bounded concurrency and lease-renewal behavior. Nothing
 * here re-implements admission, recovery or metering rules; the worker only
 * assembles dependencies from the same YAML configuration.
 *
 * Honest profile boundaries:
 * - The worker ALWAYS requires a database: an execution worker without the
 *   shared ledger is not a worker, it is a second in-process runtime.
 * - First-party Office is registered when its Document/artifact dependencies
 *   exist. Standard MCP components are recovered through the same owner and
 *   executor as the API when artifacts, secrets and identity are composed.
 *   Unsupported plugins remain unavailable; an executor alone grants nothing.
 * - Catalog model calls use shared authorization, quota, usage and trace
 *   decorators, with history and context assembled by the same domain ports.
 */

/**
 * Capability services mounted by the published owner composition and
 * CONSUMED by this worker: one instance, one owner — the composition
 * that mounted the row. Fields absent locally fall back to the local
 * construct-and-mount path, so unpublished deployments are unchanged.
 */
export interface ProvidedWorkerCapabilities {
  /** The mounted `@keeco/execution-plane/budget` service. */
  readonly budget?: BudgetHost;
  /** The mounted `@keeco/document` service. */
  readonly document?: DocumentService;
  /** The mounted `@keeco/agent-context` service. */
  readonly agentContext?: AgentContextService;
  /** The mounted `@keeco/websearch` service (search + fetch surface). */
  readonly websearch?: Pick<WebSearchService, 'search' | 'fetch'>;
  /**
   * The mounted `@keeco/execution-plane/native-tools` target plus the binder
   * that receives this worker's assembled lazy references (memory, model
   * binding instructions): the owner-mounted plugin was constructed with
   * deferred holders, and only this worker knows the instances.
   */
  readonly nativeTools?: {
    readonly target: ExecutionTarget;
    /**
     * The mounted inventory ids: the concrete NativeAgentTools surface
     * exposes them, but the narrow ExecutionTarget interface does not — the
     * provider passes the list explicitly so session lanes can seal child-run
     * bindings with exactly this process's executable inventory.
     */
    readonly capabilities: readonly string[];
    contribute?(
      tools: readonly import('./native-agent-tools.js').NativeAgentToolContribution[]
    ): void | Promise<void>;
    bind(refs: {
      session?: import('./native-agent-tools.js').NativeSessionCapabilities | null;
      memory?: unknown;
      memoryCommands?: unknown;
      instructions?: unknown;
      web?: Pick<WebSearchService, 'search' | 'fetch'> | null;
    }): void;
  };
}

export interface ExecutionWorkerOptions {
  timing?: import('@keeco/contracts').MonitorTimingSink;
  feedbackFor?: MemoryFeedback;
  /** Trusted transport injection for isolated fixtures or an explicit host network policy. */
  modelProviderFetch?: typeof fetch;
  /** Host-owned capacity policy shared by catalog Run, native, ad-hoc and consolidation calls. */
  contextBudget?: import('@keeco/model-gateway').ContextBudgetPolicy;
  /**
   * The permission policy that answers for tool calls in the run loops. The composing host
   * supplies it; without one nothing asks, a read proceeds and the rest is refused.
   */
  permissionControl?: import('@keeco/harness/runtime/tools').ToolDecisionPolicy;
  /** Root Context belongs to application bootstrap, including programmatic hosts. */
  context: Context;
  config: AppConfig;
  /** When supplied, the bootstrap owns the pool and closes it after plugin owners. */
  pool?: Pool;
  /** Exact locally prepared publication; null is the unpublished static profile. */
  compositionAdmission?:
    | {
        scope: string;
        localPublicationId: null;
        scopeFor?: (tenantId: string, workspaceId: string) => string;
        owner?: never;
      }
    | {
        scope: string;
        localPublicationId: string;
        /** Fenced receipt from a verified, ready local composition owner. */
        owner: { ownerId: string; fence: number; role: 'worker' };
        /** Confirms that every submitted Run belongs to this exact scope. */
        scopeFor: (tenantId: string, workspaceId: string) => string;
      };
  /** Bootstrap checks its exact local composition against the durable pointer. */
  beforePass?: (pool: Pool) => Promise<void>;
  /**
   * US11: drained at the END of every recover+dispatch pass, with this
   * worker's own AgentRunService and mounted native-tool inventory — the
   * entry converges its unified-session lanes here (scheduler / goal wake /
   * delegation pump), the same durable-state convergence the API's runPass
   * provides. Every lane is idempotent over shared PG state, so running on
   * both processes is safe by construction. A failure is logged and left to
   * the next tick; it never fails the dispatch pass itself.
   */
  afterRunPass?: (lane: {
    service: AgentRunService;
    resolveAgent?: ReturnType<typeof createSessionAgentResolver>;
    documents: Pick<DocumentStore, 'readDocument'>;
    verifyDocumentReferences: import('./session-run-port.js').SessionDocumentReferenceVerifier;
    graphRuns?: AgentRunService | null;
    nativeTools: readonly string[];
    documentReferenceTools: readonly string[];
    office?: OfficeHost;
    /** Per-user governed completion for session housekeeping (titles); null without a catalog. */
    sessionModelCall?: ReturnType<typeof createGovernedAdHocModelCall> | null;
    /**
     * Capability ownership (2026-10-16): true when THIS process's mounted
     * targets can execute every listed capability — the same predicate shape
     * runToolsServableLocally applies to sealed runs, bound here to the live
     * target array so plugin-target replacement is reflected. The unified-
     * session admission gate (createCapabilityGatedAdmission) consumes it to
     * keep capability-mismatched sessions converging on a capable process.
     */
    canServeCapabilities: (capabilities: readonly string[]) => boolean;
  }) => Promise<void>;
  /** Exact first-party targets from a verified published composition. */
  publishedTargets?: readonly ExecutionTarget[];
  /**
   * B03 registry parity: the live first-party executor authority for this
   * worker process. The plugin target resolves through it at call time and
   * bindings can seal its epoch — the same authority pattern the API's
   * composition root uses; both plugin-target slots below receive it.
   */
  pluginExecutorRegistry?: LiveExecutorRegistry;
  /**
   * B04: invoked when the worker's governed model client is ready, with the
   * tenant's catalog provider rows — the entry registers them as governed
   * LLM routes on its harness generation so native ctx.llm calls share the
   * Run pipeline (quota/metering/trace).
   */
  registerDecisionPlugin?: import('./harness/bootstrap.js').HarnessBootstrap['registerDecisionPlugin'];
  workflowDecision?: import('./harness/strategy-decisions.js').WorkflowDecision;
  registerModelRoutes?: (
    client: ModelClient,
    providers: readonly ProviderRecord[],
    historyProjection?: import('./harness/models.js').GovernedHistoryProjection
  ) => void;
  /** One disposable registration port for built-in and installed plugin tools.
   * The worker retracts every contribution before releasing its owners. */
  registerCapabilityTools?: (definitions: readonly ToolDefinition[]) => () => void;
  capabilityCatalog?: SystemCapabilitySource;
  /**
   * B07: receives this worker's process-level context entries (platform
   * identity section + memory reference contribution); the entry registers
   * them on its harness generation's SystemPrompt (scope withdrawal with
   * the generation).
   */
  registerContext?: (
    entries: readonly import('./harness/context.js').GenerationContextEntry[]
  ) => void;
  /** B08: single-loop routing for automation runs (I-12 either/or;
   * 'unrouted' = refused or awaiting a matching execution owner, R09.2).
   * R09.5: the callback also receives this worker's binding authority so it
   * can load the run's sealed Skills pins' verified entry documents for the
   * bridge start — null in trusted-local mode, where pinned runs refuse. */
  routeAutomationRun?: (
    run: { readonly id: string },
    authority: {
      instructions: ExecutionInstructionProvider | null;
      toolPreparation: import('./harness/runs.js').BridgeToolPreparation;
      historyContext?: NativeSessionHistoryContext;
    }
  ) => Promise<'bridge' | 'legacy' | 'unrouted'>;
  /** Recheck recoverable durable sessions on each eligible, serialized worker pass. */
  adoptRecoverableRuns?: (authority: {
    instructions: ExecutionInstructionProvider | null;
    toolPreparation: import('./harness/runs.js').BridgeToolPreparation;
    historyContext?: NativeSessionHistoryContext;
  }) => Promise<void>;
  /** B08: run ids the bridge loop holds; the ledger loop excludes them. */
  bridgedRunIds?: () => readonly string[];
  /** Seal the configured driver's identity when admitting an ordinary submission. */
  defaultExecutionKind?: (info: { binding: ExecutionBinding | null }) => 'harness' | 'legacy';
  /** Production bootstrap mounts trusted worker capabilities through its checked Loader profile. */
  mountCapability?: (
    scope: Context,
    registration: { name: string; plugin: Plugin; config?: unknown }
  ) => Promise<Fiber>;
  /** Application bootstrap owns official plugin composition and Fiber disposal. */
  mountAutomation?: (
    execution: AutomationExecutionPort,
    pool: Pool,
    review: {
      signals: Plugin.Object;
      allowNotification: (settled: AutomationRunSettled) => Promise<boolean>;
    }
  ) => Promise<AutomationHost>;
  /** Production bootstrap mounts the trusted Cordis Office service and owns its Fiber. */
  mountOffice?: (options: OfficePluginOptions) => Promise<{
    host: OfficeHost;
    release(): Promise<void>;
  }>;
  /**
   * Test/dev seam mirroring the API's options.modelClient: replaces the
   * catalog dispatch client entirely. Never set in production composition.
   */
  modelClient?: ModelClient;
  /** Trusted host transport seam, never accepted from task or HTTP input. */
  repositoryHosting?: Partial<Record<string, Pick<RepositoryHostingOptions, 'transport'>>>;
  /** Trusted runtime fixture; task arguments never select a clone runner. */
  repositoryCloneRunner?: import('@keeco/plugins/project-files').RepositoryCloneRunner;
  /**
   * Owner-mounted capability services consumed instead of locally mounted
   * (B01 consume-refactor): the published owner composition mounts the
   * capability rows from the worker module table; this worker then reads
   * those single instances instead of constructing and mounting a second
   * copy. Ownership and disposal stay with the owner composition — no local
   * release entries are created for provided services.
   */
  providedCapabilities?: ProvidedWorkerCapabilities;
  /**
   * Documented single-operator profile WITHOUT the binding authority (the
   * worker equivalent of the API's no-identity trusted-local profile):
   * submissions carry no sealed binding and dispatch skips revalidation.
   * Never combine with an authenticated deployment.
   */
  trustedLocal?: boolean;
  /** Observation sink; defaults to stderr JSON lines via runExecutionWorker. */
  onObservation?: (observation: ServiceObservation) => void;
  /** Infrastructure log sink (pool errors, sandbox events). */
  onLog?: (message: string) => void;
}

export interface ExecutionWorker {
  readonly service: AgentRunService;
  readonly pool: Pool;
  readonly automation: AutomationHost | null;
  /** One recover + bounded-concurrent dispatch pass (awaits started work). */
  runOnce(): Promise<number>;
  /** Starts the recover+dispatch tick loop; no-op when already running. */
  start(): void;
  readonly running: boolean;
  /**
   * Graceful drain (O02 ordering): stops the tick loop (no new claims after
   * the in-flight pass), waits out the current pass — dispatchAll already
   * awaits every attempt it started — then closes an internally owned pool.
   * A bootstrap-supplied pool remains open for composition owner receipts. Leases of
   * anything still unsettled expire and are recovered by any live worker.
   */
  close(): Promise<void>;
}

// P11/V95: exported for the ACP entry's governed model cascade — the same
// tenant→personal→first-enabled-platform default resolution the worker uses,
// so standalone ACP sessions resolve model identity identically.
export const resolveDefaultIdentifier = async (
  store: ModelCatalogStore,
  principal: ModelPrincipal,
  policy: ModelAccessPolicy = new TenantScopeModelAccessPolicy(store)
): Promise<string> => {
  const identifier = await resolveDefaultModelIdentifier(store, policy, principal);
  if (!identifier) throw new Error('No authorized default model');
  return identifier;
};

export async function composeExecutionWorker(
  options: ExecutionWorkerOptions
): Promise<ExecutionWorker> {
  const { config } = options;
  if (!config.database)
    throw new Error(
      'The execution worker requires database configuration in YAML; without the shared ledger it would be a second in-process runtime, not a worker'
    );
  const admission = options.compositionAdmission;
  if (
    admission?.localPublicationId !== null &&
    admission?.localPublicationId !== undefined &&
    (!admission.scope.trim() ||
      !admission.localPublicationId.trim() ||
      !admission.owner?.ownerId.trim() ||
      admission.owner.role !== 'worker' ||
      !Number.isSafeInteger(admission.owner.fence) ||
      admission.owner.fence < 1 ||
      !admission.scopeFor ||
      admission.scopeFor(config.runtime.tenantId, config.runtime.workspaceId) !== admission.scope)
  )
    throw new Error('Published execution worker requires an exact fenced composition owner');
  if (options.publishedTargets?.length && (!admission || admission.localPublicationId === null))
    throw new Error('Published execution targets require an exact fenced composition owner');
  const databaseConfig = config.database;
  if (config.artifacts && !options.mountOffice)
    throw new Error('Execution worker requires the application Cordis Office mount');
  if (!options.context) throw new Error('Execution worker requires the application Cordis Context');
  const log = options.onLog ?? (() => undefined);
  const ownsPool = options.pool === undefined;
  const pool =
    options.pool ??
    createPool(config.database, () => log('Database connection lost'), config.runtime.authority);
  const ownedReleases: { name: string; close: () => Promise<unknown> }[] = ownsPool
    ? [{ name: 'pool', close: () => pool.end() }]
    : [];
  try {
    return await composeExecutionWorkerWithPool(options, pool, databaseConfig, ownedReleases, log);
  } catch (cause) {
    const failures: { name: string; reason: unknown }[] = [];
    for (const resource of ownedReleases.reverse()) {
      try {
        await resource.close();
      } catch (reason) {
        failures.push({ name: resource.name, reason });
        log(`worker preparation cleanup failed (${resource.name})`);
      }
    }
    if (failures.length)
      throw new AggregateError(
        [cause, ...failures.map((failure) => failure.reason)],
        `Execution worker preparation failed and cleanup was incomplete: ${failures.map((failure) => failure.name).join(', ')}`,
        { cause }
      );
    throw cause;
  }
}

async function composeExecutionWorkerWithPool(
  options: ExecutionWorkerOptions,
  pool: Pool,
  databaseConfig: NonNullable<AppConfig['database']>,
  ownedReleases: { name: string; close: () => Promise<unknown> }[],
  log: (message: string) => void
): Promise<ExecutionWorker> {
  const { config } = options;
  const toolRegistrations = new Set<() => void>();
  const retractTools = async () => {
    for (const dispose of [...toolRegistrations]) dispose();
  };
  const toolRelease = { name: 'capability-tools', close: retractTools };
  ownedReleases.push(toolRelease);
  const registerTools = options.registerCapabilityTools
    ? (definitions: readonly ToolDefinition[]) => {
        const retract = options.registerCapabilityTools!(definitions);
        const dispose = () => {
          if (!toolRegistrations.has(dispose)) return;
          retract();
          toolRegistrations.delete(dispose);
        };
        toolRegistrations.add(dispose);
        return dispose;
      }
    : undefined;
  const runStore = new PgRunStore(pool, options.compositionAdmission);
  let todoOwner: (() => PersonalTodos | undefined) | undefined;
  const webTodos =
    !options.trustedLocal && options.capabilityCatalog
      ? await webTodoRuntime(pool, options.capabilityCatalog, () => todoOwner?.())
      : null;
  const scope = { tenantId: config.runtime.tenantId, workspaceId: config.runtime.workspaceId };

  // Model client: the SAME dispatch rule as the API — per-generate principal
  // from the trusted invocation context, one authorized resolution, seal
  // check at the final resolution before the wire. The YAML models.default
  // block stays the explicit dev override for catalog-less environments;
  // echo remains the labeled development stand-in.
  const secretsBox = config.secrets
    ? new SecretsBox({
        ...(config.secrets.masterKey !== undefined ? { masterKey: config.secrets.masterKey } : {}),
        previousMasterKeys: config.secrets.previousMasterKeys,
        allowDevFallback: config.secrets.allowDevFallback
      })
    : null;
  const catalogStore = secretsBox
    ? new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
        preferences: { owner: 'account' }
      })
    : null;
  const catalogCredentials = secretsBox ? new ProviderCredentialResolver(secretsBox) : null;
  const providerTransport = createWebModelProviderTransport(
    catalogStore,
    config.modelGateway?.privateProviders,
    options.modelProviderFetch
  );
  const modelPolicy = catalogStore
    ? new TenantScopeModelAccessPolicy(
        catalogStore,
        async (principal) => {
          const identity = await readResourceIdentity(pool!, {
            ...(principal.accountAuthentication
              ? { account: principal.accountAuthentication }
              : {}),
            user: { id: principal.userId, tenantId: principal.tenantId }
          });
          return (
            identity?.members.map((member) => ({
              userId: member.id,
              tenantId: member.tenant_id
            })) ?? []
          );
        },
        undefined,
        async (principal, model) =>
          model.ownerUserId !== null ||
          enterpriseModelAccessAllowed(
            pool,
            {
              ...(principal.accountAuthentication
                ? { account: principal.accountAuthentication }
                : {}),
              user: { id: principal.userId, tenantId: principal.tenantId }
            },
            model.tenantId,
            model.id
          )
      )
    : null;
  const fallbackPrincipal: ModelPrincipal = {
    tenantId: config.runtime.tenantId,
    userId: config.runtime.workerId
  };
  // B01 consume-refactor: when the published owner composition mounted the
  // budget row, this worker consumes that single instance — no local plugin,
  // no local release entry, and no dedicated rate-limiter connection.
  const consumeBudget = options.providedCapabilities?.budget;
  const redisConnection =
    !consumeBudget && config.redis
      ? await connectRedis({
          address: config.redis.address,
          ...(config.redis.password ? { password: config.redis.password } : {}),
          database: config.redis.database,
          tls: config.redis.tls,
          connectTimeoutMs: config.redis.connectTimeoutMs
        })
      : null;
  if (redisConnection) ownedReleases.push({ name: 'redis', close: () => redisConnection.close() });
  // Published rows already own these service slots. Only isolate services
  // that this worker mounts itself, so injected dependencies retain the
  // original owner's Cordis availability and release lifecycle.
  const localService = (parent: Context, name: string, provided: unknown) =>
    provided ? parent : parent.isolate(name);
  const budgetScope = localService(
    localService(options.context, 'budget', consumeBudget),
    'document',
    options.providedCapabilities?.document
  );
  let budgetHost: BudgetHost;
  if (consumeBudget) {
    budgetHost = consumeBudget;
  } else {
    const budgetPlugin = createBudgetPlugin({
      windows: redisConnection
        ? Object.assign(
            createRateLimiter(redisConnection, new RedisNamespace(config.redis!.keyPrefix)),
            {
              scheduler: new PgFairScheduler(pool),
              reservations: new SqlBudgetReservations(postgresEngine(pool, { detached: true }))
            }
          )
        : createSqlRateWindows(postgresEngine(pool, { detached: true }), new PgFairScheduler(pool)),
      usage: {
        store: new WebUsageLedger(pool),
        outbox: new SqlUsageOutbox(postgresEngine(pool, { detached: true }))
      },
      ...(catalogStore && catalogCredentials
        ? {
            usageLookup: createProviderUsageLookup(
              catalogStore,
              catalogCredentials,
              options.modelProviderFetch
            )
          }
        : {}),
      pricing: catalogStore
        ? {
            pricingFor: async ({ tenantId, modelCatalogId }) =>
              modelCatalogId
                ? ((await catalogStore.getModel(tenantId, modelCatalogId))?.pricing ?? null)
                : null
          }
        : null,
      onError: log
    });
    const budgetFiber = options.mountCapability
      ? await options.mountCapability(budgetScope, {
          name: '@keeco/execution-plane/budget',
          plugin: budgetPlugin
        })
      : budgetScope.plugin(budgetPlugin);
    ownedReleases.push({ name: 'budget-fiber', close: () => budgetFiber.dispose() });
    await budgetFiber;
    budgetHost = budgetScope.budget;
    ownedReleases.push({ name: 'budget-host', close: () => budgetHost.close() });
  }
  const quotaGuard = budgetHost.quota;
  const usageMeter = budgetHost.meter;
  const documentStore = new SqlDocumentStore(
    postgresEngine(pool),
    createDocumentContentStore(config.artifacts)
  );
  const consumeDocument = options.providedCapabilities?.document;
  let documentHost: DocumentService;
  if (consumeDocument) {
    documentHost = consumeDocument;
  } else {
    const documentPlugin = createDocumentPlugin(documentStore);
    const documentFiber = options.mountCapability
      ? await options.mountCapability(budgetScope, {
          name: '@keeco/document',
          plugin: documentPlugin
        })
      : budgetScope.plugin(documentPlugin);
    ownedReleases.push({ name: 'document-fiber', close: () => documentFiber.dispose() });
    await documentFiber;
    documentHost = budgetScope.document;
    ownedReleases.push({ name: 'document-host', close: () => documentHost.close() });
  }
  const traceSink = createGatewayTraceSink(postgresEngine(pool, { detached: true }));
  const contextBudget = { ...config.modelGateway?.contextBudget, ...options.contextBudget };
  const sessionModelCall =
    catalogStore && catalogCredentials && modelPolicy
      ? createGovernedAdHocModelCall({
          ...providerTransport,
          goalBudget: createGoalModelBudgetResolver({
            runs: runStore,
            admission: new PgSessionAdmission(pool),
            goals: pgSessionStore(pool)
          }),
          readMedia: (principal, source, signal) => {
            if (!artifacts || !artifactMeta) throw new Error('model_attachment_reader_unavailable');
            return documentModelMediaReader(new DocumentHostAttachments(artifacts, artifactMeta))(
              principal,
              source,
              signal
            );
          },
          writeOutput: (principal, response, signal) => {
            return documentModelOutputWriter(
              artifacts && artifactMeta
                ? new DocumentHostAttachments(artifacts, artifactMeta)
                : undefined
            )(principal, response, signal);
          },
          contextBudget,
          store: catalogStore,
          policy: modelPolicy,
          credentials: catalogCredentials,
          quotaGuard,
          usageMeter,
          traceSink,
          onError: log
        })
      : null;
  const modelClient: ModelClient =
    options.modelClient ??
    assembleModelClient(
      {
        governed:
          catalogStore && catalogCredentials && modelPolicy
            ? createGovernedDispatchModelClient({
                ...providerTransport,
                readMedia: (principal, source, signal) => {
                  if (!artifacts || !artifactMeta)
                    throw new Error('model_attachment_reader_unavailable');
                  return documentModelMediaReader(
                    new DocumentHostAttachments(artifacts, artifactMeta)
                  )(principal, source, signal);
                },
                writeOutput: (principal, response, signal) => {
                  return documentModelOutputWriter(
                    artifacts && artifactMeta
                      ? new DocumentHostAttachments(artifacts, artifactMeta)
                      : undefined
                  )(principal, response, signal);
                },
                contextBudget,
                goalBudget: createGoalModelBudgetResolver({
                  runs: runStore,
                  admission: new PgSessionAdmission(pool),
                  goals: pgSessionStore(pool)
                }),
                quotaGuard,
                usageMeter,
                traceSink,
                onError: log,
                store: catalogStore,
                policy: modelPolicy,
                credentials: catalogCredentials,
                fallbackPrincipal,
                resolveDefaultIdentifier: (store, principal) =>
                  resolveDefaultIdentifier(store, principal, modelPolicy)
              })
            : null,
        configuredProvider: catalogStore ? null : (config.models?.default ?? null)
      },
      {
        anthropic: AnthropicMessagesModelAdapter,
        openai: OpenAIChatModelAdapter
      }
    );
  // Tool code runs in an isolated child process, never in the worker itself —
  // same rule and same configuration surface as the API composition.
  const sandbox = config.sandbox
    ? new IsolatedProcessTarget({
        tools: config.sandbox.tools,
        timeoutMs: config.sandbox.timeoutMs,
        isolation: config.sandbox.isolation,
        readyTimeoutMs: config.sandbox.readyTimeoutMs,
        maxOutputBytes: config.sandbox.maxOutputBytes,
        denyReadPaths: config.sandbox.denyReadPaths,
        id: 'isolated-sandbox',
        // T5: same rule as the API composition — the lane serves its pinned
        // runs' model transport through this delegate, so a sandbox placement
        // never needs a local fallback target.
        modelTarget: new LocalTrustedTarget(modelClient, [], 'sandbox-model-delegate'),
        onEvent: (name, message) => log(`sandbox ${name}: ${message}`)
      })
    : null;
  if (sandbox) ownedReleases.push({ name: 'sandbox', close: () => sandbox.close() });
  // T5: lane facts for sandbox-pinned admission (same rule as the API
  // composition) — only verified OS isolation serves sandbox-pinned specs.
  // capabilityIds are the operator-composed lane tools, the default sealed
  // tool surface for a sandbox-pinned debug run with no tool selection.
  const sandboxLane: SandboxLaneResolver | null = sandbox
    ? () => ({
        id: sandbox.id,
        osIsolation: sandbox.osIsolationActive,
        capabilityIds: sandbox.capabilityIds
      })
    : null;
  const artifactMeta = config.artifacts
    ? new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool))
    : null;
  const videoJobs = new SqlVideoJobStore(postgresEngine(pool, { detached: true }), async (fact) =>
    artifactMeta ? artifactMeta.publicationOwners(fact) : []
  );
  const blobStore =
    config.artifacts === null
      ? null
      : config.artifacts.s3 !== null
        ? new S3ArtifactBlobStore(config.artifacts.s3)
        : config.artifacts.directory !== null
          ? new FsBlobStore(config.artifacts.directory)
          : null;
  const artifacts =
    artifactMeta && blobStore
      ? new ArtifactService(artifactMeta, blobStore, undefined, config.artifacts?.limits, {
          retained: (fact) => videoJobs.retained(fact)
        })
      : null;
  const officeOptions =
    artifacts && artifactMeta
      ? {
          store: documentHost.store,
          attachments: officeAttachmentsFromDocumentHost(
            new DocumentHostAttachments(artifacts, artifactMeta)
          ),
          // B03/V86: first-party Office authorization pins the deployment
          // identity plus the collaboration target's server-minted
          // `collaboration:<runId>` family — nothing else passes, and every
          // mount's own enter() gate refuses closed hosts. Agent plugin
          // bindings additionally seal the tenant's live plugin-platform
          // installation id, admitted only as a durable grant row re-read on
          // every dispatch.
          installationAuthorizer: firstPartyOfficeAuthorizer({
            installations: [OFFICE_DEPLOYMENT_INSTALLATION],
            installationPrefixes: ['session:'],
            liveGrant: officePluginGrantVerifier(pool),
            onRefused: (reason) => log(`office dispatch refused: ${reason}`)
          })
        }
      : null;
  const officeMount = officeOptions ? await options.mountOffice!(officeOptions) : null;
  if (officeMount)
    ownedReleases.push({
      name: 'office-cordis-fiber',
      close: async () => {
        await officeMount.release();
        if (!officeMount.host.released)
          throw new Error('Office Cordis resource release was not acknowledged');
      }
    });
  const office = officeMount ? createOfficePluginExecutorForHost(officeMount.host) : null;
  const collaborationOfficeTarget = officeOptions
    ? createOfficeUseTarget({
        engine: postgresEngine(pool, { detached: true }),
        committedEdits: (runId) => new PgRunLedgerPort(pool).loadCorrelations(runId),
        // B05/V87: the business failure propagates as the call's error; the
        // per-call scope's release is REPORTED with its actual outcome — a
        // release failure never rewrites the settled business receipt.
        onResourceFailure: (message) => log(`collaboration office: ${message}`),
        invoke: async (context, operation, body, key, report) => {
          const mounted = await options.mountOffice!(officeOptions);
          let result: unknown;
          let invocationFailure: unknown;
          try {
            result = await mounted.host.invokeWithContext(context, operation, body, key);
          } catch (cause) {
            invocationFailure = cause;
          }
          try {
            await mounted.release();
            if (!mounted.host.released)
              throw new Error('Collaboration Office Cordis scope was not released');
            report({ resource: 'office-cordis-scope', released: true });
          } catch (cause) {
            report({
              resource: 'office-cordis-scope',
              released: false,
              failure: String(cause)
            });
          }
          if (invocationFailure) throw invocationFailure;
          return result;
        }
      })
    : null;
  // B01: the one canonical target assembly shared by API, Worker, CLI and
  // ACP — model routing through the local trusted target, then native tools,
  // the plugin-platform target, the workflow sub-task target, collaboration
  // office, sandbox, and verified publication targets. No entry builds its
  // own ordering anymore.
  // T4: the sub-task target and the debug admission port both resolve the
  // workflow runtime lazily — the workflow lane fiber composes far below,
  // and the closures only run at dispatch/admission time, so the declaration
  // order is safe by construction.
  const workflowRuntimeRef: { current: PgWorkflowRuntime | null } = { current: null };
  const workflowSubtasksRef: { current: WorkflowSubtaskPort | null } = { current: null };
  const workflowTaskTarget = new WorkflowTaskTarget({
    store: runStore,
    subtasks: () => workflowSubtasksRef.current,
    wake: () => kickDispatch()
  });
  const projectWorkspace = options.config.projects
    ? ProjectWorkspaceManager.forPostgres(pool, {
        directory: options.config.projects.workspacesDirectory,
        commandTimeoutMs: options.config.projects.commandTimeoutMs,
        sandboxImage: options.config.projects.sandboxImage,
        commandOutputBytes: options.config.projects.commandOutputBytes
      })
    : null;
  const projectRepositories =
    secretsBox && projectWorkspace && options.config.projects
      ? new ProjectRepositories(pool, projectWorkspace, {
          directory: options.config.projects.workspacesDirectory,
          image: options.config.projects.sandboxImage
        })
      : null;
  if (projectRepositories)
    ownedReleases.push({
      name: 'project-repositories',
      close: () => projectRepositories.dispose()
    });
  const credentialEngine = postgresIsolatedEngine(pool);
  const connectionCredentials = secretsBox
    ? new SqlCredentialStore(credentialEngine, secretsBox)
    : null;
  const projectRepositoryClones =
    connectionCredentials && options.config.projects
      ? new ProjectRepositoryClones(pool, {
          directory: options.config.projects.workspacesDirectory,
          image: options.config.projects.sandboxImage,
          ...(options.repositoryCloneRunner ? { runner: options.repositoryCloneRunner } : {}),
          authorityReader: (tx) => repositoryCloneAuthorityReader(tx, connectionCredentials)
        })
      : null;
  if (projectRepositoryClones)
    ownedReleases.push({
      name: 'project-repository-clones',
      close: () => projectRepositoryClones.dispose()
    });
  const cloneOptions: Pick<RepositoryHostingOptions, 'cloneProject' | 'cloneJobs'> =
    projectRepositoryClones
      ? {
          cloneJobs: projectRepositoryClones,
          cloneProject: ({ request, ...input }) =>
            projectRepositoryClones.start({ ...input, ...request })
        }
      : {};
  const connectionScope = budgetScope.isolate('credentials').isolate('connections');
  // worker 宿主事实（§4.5）：服务器进程，无回环回调、无公网入口，无 CLI。
  const WORKER_HOST_FACTS: HostFacts = {
    profile: 'worker',
    platform: 'linux',
    arch: 'arm64',
    publicIngress: false,
    loopbackCallback: false,
    keystore: 'server-kms',
    clis: {}
  };
  const mountConnectionRegistration = async (registration: {
    name: string;
    plugin: import('@keeco/cordis').Plugin.Object;
  }): Promise<void> => {
    const fiber = options.mountCapability
      ? await options.mountCapability(connectionScope, registration)
      : connectionScope.plugin(registration.plugin);
    ownedReleases.push({ name: registration.name, close: () => fiber.dispose() });
    await fiber;
  };
  if (connectionCredentials) {
    // 2026-10-30 身份、设备与连接器的插件设计：worker 只调用已有连接，
    // 不装认证方式；统一授权端口（§3.1 worker 装 enterprise 评估器）。
    await mountConnectionRegistration({
      name: '@keeco/credentials',
      plugin: createCredentialsPlugin(connectionCredentials)
    });
    await mountConnectionRegistration({
      name: '@keeco/identity/authorization',
      plugin: createAuthorizationPortPlugin({
        hostAuthority: 'account',
        auditRequired: true,
        auditSink: (entry) => {
          if (!pool) throw new Error('authorization_audit_unavailable');
          return new SqlAuthorizationAuditStore(postgresEngine(pool, { detached: true })).append(
            entry
          );
        }
      })
    });
    await mountConnectionRegistration({
      name: '@keeco/connections/host-facts',
      plugin: createHostFactsPlugin(WORKER_HOST_FACTS)
    });
    await mountConnectionRegistration({
      name: '@keeco/connections/egress',
      plugin: createEgressPlugin({
        auditRequired: true,
        auditSink: (entry) => {
          if (!pool) throw new Error('egress_audit_unavailable');
          return new SqlEgressAuditStore(postgresEngine(pool, { detached: true })).append(entry);
        }
      })
    });
    const registrations = [
      {
        name: '@keeco/plugins/connections',
        plugin: createConnectionsPlugin({
          coreStore: new SqlConnectionCoreStore(credentialEngine),
          egress: connectionScope.egress,
          hostFacts: WORKER_HOST_FACTS,
          authorization: connectionScope.authorization,
          evaluatorPort: connectionScope.authorization,
          resolveAccountId: async (tenantId, userId, reader) =>
            (await readResourceUserAccount(reader ?? pool, { id: userId, tenantId }))?.accountId ??
            null
        })
      },
      {
        name: '@keeco/plugins/github',
        plugin: createGithubProviderPlugin({
          ...options.repositoryHosting?.github,
          ...cloneOptions,
          submissions: new RepositorySubmissions(pool, 'postgres'),
          ...(projectRepositories ? { push: projectRepositories } : {})
        })
      },
      {
        name: '@keeco/plugins/gitee',
        plugin: createGiteeProviderPlugin({
          ...options.repositoryHosting?.gitee,
          ...cloneOptions,
          submissions: new RepositorySubmissions(pool, 'postgres'),
          ...(projectRepositories ? { push: projectRepositories } : {})
        })
      },
      {
        // §7.1.6 生成作用域的工具目录：worker 侧同一份清单。
        name: '@keeco/connections/tools',
        plugin: createConnectionsToolsPlugin({
          registry: () => connectionScope.connections?.registry ?? null,
          host: () => WORKER_HOST_FACTS
        })
      }
    ];
    for (const registration of registrations) await mountConnectionRegistration(registration);
  }
  const connectionService = secretsBox ? connectionScope.connections.service : null;
  const runActorActive = async (principal: import('@keeco/agent-runtime').ExecutionPrincipal) =>
    Boolean(
      principal.accountAuthentication &&
      (await readResourceIdentity(pool, {
        account: principal.accountAuthentication,
        user: { id: principal.subject.id, tenantId: principal.tenantId }
      }))
    );
  const connectorRunAuthority = createConnectorRunAuthorityPlugin({
    store: runStore,
    hostAuthority: 'account',
    proofActive: runActorActive
  });
  if (connectionCredentials)
    await mountConnectionRegistration({
      name: '@keeco/execution-plane/connector-run-authority',
      plugin: connectorRunAuthority.plugin
    });
  const connectorPreparation = new ConnectorToolPreparation({
    store: runStore,
    invocation: connectorRunAuthority.invocationOf,
    principalOf: connectorRunAuthority.principalOf
  });
  const connectorTarget = new ConnectorToolTarget({
    store: runStore,
    connections: () => connectionService,
    connectionInvocation: connectorRunAuthority.invocationOf,
    connectionPrincipalOf: (facts) => connectorRunAuthority.principalOf(facts.runId)
  });
  const targets = assembleExecutionTargets({
    ...(quotaGuard.scheduler ? { scheduler: quotaGuard.scheduler } : {}),
    modelClient,
    pluginTarget: createPluginTarget(
      office ? [office.executor] : [],
      'plugin-platform',
      [],
      options.pluginExecutorRegistry
    ),
    workflowTaskTarget,
    connectorTarget,
    sandbox,
    publishedTargets: [
      ...(collaborationOfficeTarget ? [collaborationOfficeTarget] : []),
      ...(options.publishedTargets ?? [])
    ]
  });
  const discoveredProductTools = discoverNativeTargetTools(
    targets,
    createLedgerNativeRunResolver(postgresEngine(pool, { detached: true }), runStore)
  );
  registerTools?.(discoveredProductTools.definitions);
  const verifyDocumentReferences: import('./session-run-port.js').SessionDocumentReferenceVerifier =
    createSessionDocumentVerifier(() => documentHost.store);

  // Binding authority over the SAME read adapters as the API (O06 parity).
  let resolver: ExecutionBindingAuthority | null = null;
  let lifecycle: AgentLifecycleService | null = null;
  const skillEvaluation = createSkillEvaluationComposition(pool, config.evaluation);
  const optimizationRegistry = new OptimizationRegistry();
  let optimizationServices: ReturnType<typeof createPersonalOptimizationServices> | null = null;
  const creatorRegistry = new CreatorRegistry();
  let creatorSkills: SkillService | null = null;
  let creatorServices: ReturnType<typeof createPersonalCreatorServices> | null = null;
  let installedMcp: InstalledMcpOwner | null = null;
  let mcpDecisions: McpInputDecisionMailbox | null = null;
  // P14/F06: the workflow graph service shares this ledger and admission
  // semantics; its resolver swaps the release-pin source for the workflow
  // lifecycle tables, and the loop's own agent pins serve the installed
  // graph-AGENT lane through the graph port.
  let workflowGraphResolver: ExecutionBindingAuthority | null = null;
  let agentSessionDebug: AgentSessionDebugAuthority | null = null;
  let workflowAgentPins: AgentPinAuthority | null = null;
  let webAuthorization: IdentityAuthorizationService | null = null;
  if (!options.trustedLocal) {
    const pluginParticipation = new AccountParticipationService(pool);
    const identityEngine = postgresEngine(pool, { detached: true });
    const identityStore = new SqlIdentityStore(identityEngine);
    const identity = new IdentityService({
      store: identityStore,
      tenantId: config.runtime.tenantId
    });
    const identityTransactor = new SqlIdentityTransactor(identityEngine);
    const identityAudit = new SqlIdentityAuditWriter();
    const userAuthorization = new IdentityAuthorizationService({
      users: identityStore,
      directory: new SqlRoleDirectoryStore(identityEngine),
      transactor: identityTransactor,
      audit: identityAudit
    });
    webAuthorization = userAuthorization;
    const serviceAccounts = new ServiceAccountService({
      store: new SqlServiceAccountStore(identityEngine),
      authorization: userAuthorization,
      transactor: identityTransactor,
      audit: identityAudit
    });
    const pluginPlatformStore = pgPluginPlatformStore(pool, (tenantId) =>
      pgPluginOwner(pool, tenantId)
    );
    const standardAuthority: StandardAuthority = {
      authorize: async (actor, action, target) => {
        if (
          actor.subjectKind === 'user' &&
          (await pluginParticipation.ownsResourceCatalog(
            { tenantId: actor.tenantId, userId: actor.subjectId },
            { personalOnly: true }
          ))
        )
          return target.scopeKind !== 'user' || target.scopeId === actor.subjectId;
        return userAuthorization
          .authorize({
            subjectId: actor.subjectId,
            subjectKind: actor.subjectKind,
            scope: { kind: 'tenant', tenantId: actor.tenantId },
            permission: STANDARD_ACTION_PERMISSIONS[action]
          })
          .then((decision) => decision.allowed);
      }
    };
    const standardPluginsRef: { current: StandardPluginService | null } = { current: null };
    if (artifacts && secretsBox) {
      const mcpPolicy: InstalledMcpPolicy = {
        activationPrincipal: (context) =>
          Promise.resolve({
            tenantId: context.actor.tenantId,
            workspaceId: scope.workspaceId,
            subjectId: context.actor.subjectId,
            subjectKind: context.actor.subjectKind,
            source: 'trusted-local'
          }),
        authorize: async ({ principal, operation }) => {
          if (
            principal.subjectKind === 'user' &&
            (await pluginParticipation.ownsResourceCatalog(
              { tenantId: principal.tenantId, userId: principal.subjectId },
              { personalOnly: true }
            ))
          )
            return true;
          return userAuthorization
            .authorize({
              subjectId: principal.subjectId,
              subjectKind: principal.subjectKind,
              scope: { kind: 'tenant', tenantId: principal.tenantId },
              permission: INSTALLED_MCP_ACTION_PERMISSIONS[operation]
            })
            .then((decision) => decision.allowed);
        }
      };
      const mcpCatalogChanged: { current: () => void } = { current: () => undefined };
      mcpDecisions = new McpInputDecisionMailbox(
        64,
        new SqlMcpInputDecisionStore(postgresEngine(pool, { detached: true }))
      );
      ownedReleases.push({ name: 'mcp-input-decisions', close: () => mcpDecisions!.close() });
      installedMcp = new InstalledMcpOwner({
        store: new SqlInstalledMcpStore(postgresEngine(pool, { detached: true })),
        platform: {
          inspect: (actor, id) => {
            const service = standardPluginsRef.current;
            if (!service) throw new Error('Standard plugin service is not assembled');
            return service.inspect(actor, id);
          },
          authorizeComponent: (actor, id, componentId, expected, digest) => {
            const service = standardPluginsRef.current;
            if (!service) throw new Error('Standard plugin service is not assembled');
            return service.authorizeComponent(actor, id, componentId, expected, digest);
          }
        },
        artifacts,
        policy: mcpPolicy,
        secrets: secretsBox,
        intents: new SqlMcpIntentStore(postgresEngine(pool, { detached: true })),
        decisions: mcpDecisions,
        // B06/V89: the composition root's stdio process owner — only the
        // operator-approved executables can ever spawn; the child inherits
        // exactly the leased environment and its exit is confirmed on close.
        host: createNodeProcessHost({
          executables: Object.fromEntries(
            (config.mcp?.executables ?? []).map((executable) => [
              executable.id,
              { entry: executable.entry, args: executable.args }
            ])
          ),
          killGraceMs: 5_000,
          onDiagnostic: (event) => log(`installed MCP process host ${event.name}: ${event.message}`)
        }),
        limits: { closeTimeoutMs: 5_000 },
        ownerLeaseTtlMs: 30_000,
        ownerLeaseRenewMs: 5_000,
        onCatalogChange: () => mcpCatalogChanged.current(),
        onOwnerDiagnostic: (event) =>
          log(`installed MCP ${event.name} (${event.bindingId}): ${event.message}`)
      });
      ownedReleases.push({ name: 'installed-mcp', close: () => installedMcp!.close() });
      // B06: mirror the owner's live MCP tool catalog into THIS process's
      // harness generation — without this the sealed dispatch path executes
      // approved tools but the model never sees them (the API composition
      // has always run this sync; the worker is the process that actually
      // dispatches runs). Revocation/catalog withdrawals kick the sync
      // through onCatalogChange instead of waiting out the poll interval.
      if (registerTools) {
        const mcpDshSync = startMcpDshToolSync({
          owner: installedMcp,
          writeMedia: documentModelOutputWriter(
            artifacts && artifactMeta
              ? new DocumentHostAttachments(artifacts, artifactMeta)
              : undefined
          ),
          runFor: createLedgerNativeRunResolver(postgresEngine(pool, { detached: true }), runStore),
          register: registerTools,
          onError: (error) => log(`installed MCP tool sync failed: ${String(error)}`),
          pollMs: 5_000
        });
        mcpCatalogChanged.current = () => mcpDshSync.resync();
        ownedReleases.push({
          name: 'mcp-dsh-sync',
          close: () => {
            mcpDshSync.stop();
            return Promise.resolve();
          }
        });
      } else {
        log(
          'installed MCP tool sync is not wired: no disposable harness registration surface was supplied; approved MCP tools stay model-invisible on this worker'
        );
      }
      replacePluginTarget(
        targets,
        createPluginTarget(
          office ? [office.executor] : [],
          'plugin-platform',
          [createMcpPluginExecutorResolver(installedMcp)],
          options.pluginExecutorRegistry
        )
      );
    }
    if (artifacts)
      standardPluginsRef.current = new StandardPluginService(pluginPlatformStore, {
        artifacts,
        authority: standardAuthority,
        owners: {
          ...(installedMcp ? { 'mcp-server': installedMcp } : {}),
          'model-service': new ModelServiceOwner()
        }
      });
    if (standardPluginsRef.current) {
      await standardPluginsRef.current.restoreProcessResources(['model-service']);
      readInstalledModelServicesFrom(standardPluginsRef.current);
    }
    const agentPlatformStore = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    lifecycle = new AgentLifecycleService(agentPlatformStore);
    const skills = new SkillService(
      new SqlSkillStore(postgresEngine(pool, { detached: true })),
      undefined,
      artifacts ? artifactsSkillAccess(artifacts) : undefined
    );
    creatorSkills = skills;
    const loopAgentPins = agentPinAuthorityOf(
      lifecycle,
      new CandidateConfigurationService(agentPlatformStore),
      sandboxLane,
      () => workflowRuntimeRef.current
    );
    // §7.5 use-fact sink for worker-dispatched runs. The worker never serves
    // hub reads (no sources configured on its client — acquisition itself is
    // an API-surface exchange), so this service only WRITES facts and tests
    // hub ownership from the shared acquisition table. Best-effort by
    // contract: the authority swallows recorder failures, runs never notice.
    const skillHubFacts = new SkillHubAcquisitionService(
      new SkillHubClient({
        sources: [],
        credentials: { resolveApiKey: async () => null }
      }),
      skills,
      artifacts,
      new SkillPublicationService(
        skills,
        new SqlSkillPublicationStore(postgresEngine(pool, { detached: true }))
      ),
      new SqlSkillHubStore(postgresIsolatedEngine(pool))
    );
    const debugAuthority =
      catalogStore && modelPolicy
        ? new AgentSessionDebugAuthority({
            store: agentPlatformStore,
            models: new ModelPublicationRevisionService(
              catalogStore,
              modelPolicy,
              new SqlModelPublicationRevisionStore(postgresEngine(pool, { detached: true }))
            ),
            skills: new SkillPublicationService(
              skills,
              new SqlSkillPublicationStore(postgresEngine(pool, { detached: true }))
            ),
            sandbox: sandboxLane,
            // T4: bound-workflow snapshots admit and re-prove through the
            // workflow runtime's production lane — the same
            // lazy port the API composition wires; the worker can hold the
            // lease on a debug run, so its authority must seal equally.
            workflows: {
              admitLatestProduction: (actor, workflowId) => {
                const runtime = workflowRuntimeRef.current;
                if (!runtime) throw new Error('工作流执行服务不可用，无法调试此智能体');
                return runtime.admitProduction(actor.tenantId, workflowId);
              },
              verifyPinned: async (actor, pin) => {
                const runtime = workflowRuntimeRef.current;
                if (!runtime) throw new Error('工作流执行服务不可用，无法调试此智能体');
                const admitted = await runtime.admitProductionRevision(
                  actor.tenantId,
                  pin.runtimeRevisionId
                );
                if (
                  admitted.workflowId !== pin.workflowId ||
                  admitted.runtimeRevisionId !== pin.runtimeRevisionId ||
                  admitted.runtimeRevisionDigest !== pin.runtimeRevisionDigest ||
                  admitted.workflowPlanDigest !== pin.workflowPlanDigest
                )
                  throw new Error('调试快照固定的工作流版本与当前授权不一致');
              }
            }
          })
        : null;
    agentSessionDebug = debugAuthority;
    const bindingDeps = {
      ...(webTodos ? { components: webTodos.components } : {}),
      ...(debugAuthority ? { agentDebug: debugAuthority } : {}),
      account: accountAuthorityOf(identity, pool),
      services: serviceAccountLivenessAuthorityOf(
        serviceAccounts.authority,
        new SqlGatewayApiKeyStore(postgresEngine(pool, { detached: true }))
      ),
      // REQUIRED fail-closed: an authenticated worker without the catalog
      // authority refuses every submission — never degrades to echo.
      model:
        catalogStore && modelPolicy
          ? modelAuthorityOf(catalogStore, modelPolicy, catalogCredentials)
          : null,
      skills: skillAuthorityOf(skills, undefined, standardPluginsRef.current),
      pluginEnabled: (pluginKey: string) =>
        pluginKeyEnabled(
          async (sql, values) => (await pool.query(sql, [...values])).rows,
          scope.workspaceId,
          pluginKey
        ),
      skillUses: {
        record: async (fact: SkillUseFact) => {
          // Hub-owned skills only; locally authored skills record nothing.
          const acquisition = await skillHubFacts.acquisitionOfSkill(fact.tenantId, fact.skillId);
          if (!acquisition) return;
          await skillHubFacts.recordUse({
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
            referenceDigests: [...(fact.referenceDigests ?? [])],
            useKind: fact.useKind,
            dedupeKey: `hub:${fact.useKind}:${fact.runId ?? 'unbound'}:${fact.revisionId}:${(fact.referenceDigests ?? []).join(',')}`
          });
        }
      },
      plugins: pluginPlatformStore,
      targets,
      // T5: sandbox lane facts — the debug branch defaults a sandbox-pinned
      // run's sealed tool surface to the lane's registered capabilities when
      // the submission carries no tool selection (session debug surface).
      ...(sandboxLane ? { sandbox: sandboxLane } : {}),
      // T6: connector selections resolve through the same live authorization
      // check as the API (sealed references only; refusal on any drift).
      ...(connectionService
        ? {
            sessionConnectors: (
              principal: import('@keeco/agent-runtime').ExecutionPrincipal,
              selections: readonly import('@keeco/contracts').SessionConnectorSelection[]
            ) => resolveSessionConnectors(() => connectionService, principal, selections)
          }
        : {}),
      // §7.4.1：注册表里的连接器操作以未绑定引脚进入自由运行代次。
      connectionTools: () =>
        Promise.resolve(
          connectionToolPins(connectionScope.connections?.registry ?? null, WORKER_HOST_FACTS)
        ),
      scope
    };
    resolver = new ExecutionBindingAuthority({ ...bindingDeps, agents: loopAgentPins });
    // P14/F06: the workflow graph service reuses the SAME binding deps with
    // the workflow lifecycle tables as the release-pin source. The catalog is
    // required (model pins live-resolve per admission); without it the
    // workflow lane simply does not compose on this worker.
    workflowAgentPins = loopAgentPins;
    if (catalogStore) {
      workflowGraphResolver = workflowBindingAuthority(
        bindingDeps,
        new WorkflowAgentPinAuthority({
          store: new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
            personalDataOwner: 'accountId'
          }),
          models: catalogStore,
          installedAgents: loopAgentPins,
          sandbox: sandboxLane
        })
      );
    }
  }

  // Execution-side Cordis composition root: every plugin dispatch composes an
  // isolated Fiber subtree scoped by the sealed binding digest and disposes it
  // after the attempt (docs/plans/2026-09-24-plugin-revision-cordis-design.md).
  // The application owns the root; this worker releases only its own fibers.
  const executionRoot = budgetScope;
  targets[1] = createExecutionScopedTarget({
    root: executionRoot,
    inner: targets[1]!,
    onScopeEvent: (event) =>
      log(
        `execution plugin scope ${event.kind}: ${event.scope} ${event.capabilityId}` +
          (event.message ? ` (${event.message})` : '')
      )
  });

  // US11 slice (c): the collaboration context reader and output publisher
  // retired with the aggregate. Historical in-flight outer-run inner runs
  // (input.context references) now settle as honest terminal failures with
  // evidence at revalidation ('Context reader unavailable' → missing_service)
  // instead of poison-pilling the queue; unified Session runs never carry a
  // collaboration context reference. The read-only legacy reader below serves
  // only agent-memory owner checks against historical rows.
  const legacyCollaborations = new HistoricalRunContexts(postgresEngine(pool, { detached: true }));
  const composerScope = localService(
    executionRoot,
    'agentContext',
    options.providedCapabilities?.agentContext
  );
  const nativeScope = localService(
    composerScope,
    'nativeAgentTools',
    options.providedCapabilities?.nativeTools
  );
  const contextScope = localService(
    nativeScope,
    'websearch',
    options.providedCapabilities?.websearch
  )
    .isolate('agentRuns')
    .isolate('agentDriver')
    .isolate('intentRouter')
    .isolate('genui');
  const contextConfig = agentContextConfigSchema.parse(config.runtime.context);
  const consumeAgentContext = options.providedCapabilities?.agentContext;
  let contextFiber: Fiber | null = null;
  let agentContextService: AgentContextService;
  if (consumeAgentContext) {
    agentContextService = consumeAgentContext;
  } else {
    contextFiber = options.mountCapability
      ? await options.mountCapability(contextScope, {
          name: '@keeco/agent-context',
          plugin: agentContextPlugin,
          config: contextConfig
        })
      : contextScope.plugin(agentContextPlugin, contextConfig);
    ownedReleases.push({ name: 'agent-context', close: () => contextFiber!.dispose() });
    await contextFiber;
    agentContextService = contextScope.agentContext;
  }
  // A published composer owns its service. This worker owns everything it adds
  // to that service, including guards used by already sealed session inputs.
  const contributions = (contextFiber?.ctx ?? contextScope).plugin({
    name: 'worker-context-contributions',
    apply(ctx) {
      // Domain history sources are registered after their owners below.
      void ctx;
    }
  });
  const releaseContributions = {
    name: 'worker-context-contributions',
    close: () => contributions.dispose()
  };
  ownedReleases.push(releaseContributions);
  await contributions;
  const contextOwner = contributions.ctx;
  if (webTodos) {
    const todoScope = contextOwner.isolate('personalTodos');
    const registration = {
      name: '@keeco/plugins/todos',
      plugin: createPersonalTodosPlugin(webTodos.service)
    };
    const fiber = options.mountCapability
      ? await options.mountCapability(todoScope, registration)
      : todoScope.plugin(registration.plugin);
    await fiber;
    todoOwner = () => todoScope.get('personalTodos');
    contextOwner.effect(() => () => fiber.dispose(), registration.name);
  }
  const intentProvider = contextOwner.plugin(createIntentRouterPlugin(pool));
  await intentProvider;
  const intentRouter = intentProvider.ctx.intentRouter;
  const genuiProvider = contextOwner.plugin(createGenuiPlugin());
  await genuiProvider;
  const genui = genuiProvider.ctx.genui;
  const nativeSessionStore = pgSessionStore(pool);
  const nativeSessionAdmission = new PgSessionAdmission(pool);
  const memory = options.trustedLocal ? null : new PgCoreMemoryProvider(pool);
  if (memory)
    contextOwner.effect(
      () => async () => {
        memory.close();
        await memory.drain();
      },
      'worker-memory'
    );
  // Register only once the shared Composer is available to native dispatch.
  if (options.registerModelRoutes && catalogStore) {
    try {
      options.registerModelRoutes(
        modelClient,
        await catalogStore.listProviders(scope.tenantId, { ownerUserId: null }),
        nativeCurrentRunContext(
          runStore,
          () => agentContextService,
          catalogStore && modelPolicy
            ? createAssemblyModelCapacity({ store: catalogStore, policy: modelPolicy })
            : undefined
        )
      );
    } catch (error) {
      log(`governed LLM route registration failed: ${String(error)}`);
    }
  }
  const taskContext = memoryQueryFor({
    runs: runStore,
    sessions: nativeSessionStore,
    admission: nativeSessionAdmission,
    feedbackFor: options.feedbackFor,
    calls: () => contextOwner.get('memoryCalls')
  });
  if (!options.trustedLocal) {
    contextOwner.effect(
      () =>
        agentContextService.addContributor(
          taskWorkingStateContributor(
            runStore,
            new SqlWorkingCheckpointStore(postgresEngine(pool, { detached: true }))
          )
        ),
      'worker-task-working-context'
    );

    contextOwner.effect(
      () =>
        agentContextService.addContributor(
          createTaskContinuationContributor(
            postgresEngine(pool, { detached: true }),
            (source) => readResourceIdentity(pool, source),
            runStore
          )
        ),
      'worker-task-continuation-context'
    );
    contextOwner.effect(
      () => agentContextService.addContributor(currentLocationContributor(pool)),
      'worker-current-location'
    );
    // Phase 2 (2026-10-09): owner-scoped project description + material index
    // — the same shared source the API composer uses, so dispatch location
    // never changes which sessions see project context.
    contextOwner.effect(
      () =>
        agentContextService.addContributor(projectContextContributor(pgProjectContextSource(pool))),
      'worker-project-context'
    );
    // Phase 3: workspace facts (AGENTS.md index, branch/dirty/last command) —
    // the same shared source as the API composer.
    contextOwner.effect(
      () =>
        agentContextService.addContributor(
          projectWorkspaceContributor(pgProjectWorkspaceFactsSource(pool))
        ),
      'worker-project-workspace'
    );
    contextOwner.effect(
      () => agentContextService.addInputGuard(scopedMemoryLineageGuard(pool, runStore, memory!)),
      'worker-memory-lineage'
    );
  }
  if (memory) {
    new MemoryCallService(contextOwner, {
      sessions: nativeSessionStore,
      runs: runStore,
      ledger: new PgRunLedgerPort(pool),
      memory: () => memory
    });
    await contextOwner.plugin(
      createMemoryContextPlugin({
        memory,
        composer: agentContextService,
        contexts: legacyCollaborations.memoryContexts,
        queryFor: taskContext
      })
    );
    contextOwner.effect(
      () => agentContextService.addContributor(memoryWriteContributor(memory)),
      'worker-memory-write-context'
    );
  }
  if (options.registerContext) {
    // Native generations consume the same reference port as ordinary execution.
    // Preserve trusted-local mode's exclusion of reference retrieval.
    options.registerContext([
      {
        kind: 'trusted-section',
        name: 'keeco-platform-identity',
        order: -900,
        trust: 'platform-trusted',
        text: 'You are operating inside the KeeCo execution worker. Platform, workspace and file permissions are enforced server-side; identity, tenant and installation facts come only from the sealed execution context.'
      },
      ...(!options.trustedLocal
        ? [
            {
              kind: 'references' as const,
              instructions: memoryPreferenceInstructions,
              composer: agentContextService,
              requestFor: nativeReferenceRequest(
                createLedgerNativeRunResolver(postgresEngine(pool, { detached: true }), runStore)
              ),
              timeoutMs: contextConfig.contributorTimeoutMs,
              required: true
            }
          ]
        : [])
    ]);
  }
  const nonModelUsage = budgetHost.nonModel!;
  const consumeWebsearch = options.providedCapabilities?.websearch;
  let websearchService: Pick<WebSearchService, 'search' | 'fetch'> | null = null;
  if (consumeWebsearch) {
    websearchService = consumeWebsearch;
  } else if (webAuthorization) {
    const plugin = createWebSearchPlugin({
      dnsServers: options.config.websearch.dnsServers,
      proxyUrl: options.config.websearch.proxyUrl,
      proxyMode: options.config.websearch.proxyMode,
      noProxy: options.config.websearch.noProxy,
      store: new SqlProviderStore(postgresIsolatedEngine(pool)),
      provider: options.config.websearch.defaultProvider,
      audit: new SqlWebSearchAudit(postgresIsolatedEngine(pool)),
      usage: createWebSearchUsageAdapter(nonModelUsage.meter),
      rate: quotaGuard,
      // B03/V86: per-dispatch tenant authorization through the one shared
      // mapping (same adapter the API composition root and the owner-mounted
      // capability row use) — sealed actor facts only, revocation lands on
      // the next call.
      authorization: websearchTenantAuthorization(webAuthorization)
    });
    const webFiber = options.mountCapability
      ? await options.mountCapability(contextScope, { name: '@keeco/websearch', plugin })
      : contextScope.plugin(plugin);
    ownedReleases.push({ name: 'websearch', close: () => webFiber.dispose() });
    await webFiber;
    websearchService = contextScope.websearch.service;
  }
  const researchTools = new ResearchTools({
    web: () => websearchService,
    artifacts,
    workspaceId: config.runtime.workspaceId
  });

  if (creatorSkills && catalogStore && modelPolicy && sessionModelCall) {
    const retained =
      artifacts && config.artifacts?.directory
        ? await retainBuiltinCreatorCode({
            artifacts,
            tenantId: config.runtime.tenantId,
            createdBy: config.runtime.workerId,
            directory: join(config.artifacts.directory, 'creator-code')
          })
        : null;
    for (const registration of [
      ...skillEvaluation.registrations,
      { name: '@keeco/creator-runtime', plugin: createCreatorRegistryPlugin(creatorRegistry) },
      { name: '@keeco/skill-creator', plugin: createSkillCreatorPlugin(retained?.skill) },
      { name: '@keeco/agent-creator', plugin: createAgentCreatorPlugin(retained?.agent) }
    ]) {
      const fiber = options.mountCapability
        ? await options.mountCapability(contextScope, registration)
        : contextScope.plugin(registration.plugin);
      await fiber;
      ownedReleases.push({ name: registration.name, close: () => fiber.dispose() });
    }
    creatorServices = createPersonalCreatorServices({
      pool,
      creationProofActive: runActorActive,
      registry: creatorRegistry,
      optimizers: optimizationRegistry,
      evaluation: skillEvaluation.service,
      models: catalogStore,
      modelPolicy,
      modelCall: sessionModelCall,
      skills: creatorSkills,
      research: researchTools,
      ...(retained ? { code: retained.code } : {})
    });
  }
  if (creatorServices && creatorSkills && catalogStore && modelPolicy && sessionModelCall) {
    const retainedOptimizers =
      artifacts && config.artifacts?.directory
        ? await retainBuiltinOptimizationCode({
            artifacts,
            tenantId: config.runtime.tenantId,
            createdBy: config.runtime.workerId,
            directory: join(config.artifacts.directory, 'optimization-code')
          })
        : null;
    if (retainedOptimizers) {
      optimizationRegistry.setRecovery(
        async (pin) => (await retainedOptimizers.code.load(pin)).contribution
      );
      for (const registration of [
        {
          name: '@keeco/optimization-runtime',
          plugin: createOptimizationRegistryPlugin(optimizationRegistry)
        },
        {
          name: '@keeco/skill-optimizer',
          plugin: createSkillOptimizerPlugin(retainedOptimizers?.skill)
        },
        {
          name: '@keeco/agent-optimizer',
          plugin: createAgentOptimizerPlugin(retainedOptimizers?.agent)
        }
      ]) {
        const fiber = options.mountCapability
          ? await options.mountCapability(contextScope, registration)
          : contextScope.plugin(registration.plugin);
        await fiber;
        ownedReleases.push({ name: registration.name, close: () => fiber.dispose() });
      }
      optimizationServices = createPersonalOptimizationServices({
        pool,
        registry: optimizationRegistry,
        evaluation: skillEvaluation.service,
        models: catalogStore,
        modelPolicy,
        modelCall: sessionModelCall,
        skills: creatorSkills
      });
    }
  }
  const automationCreatorRegistration = {
    name: '@keeco/automation/creator',
    plugin: createAutomationCreatorPlugin({ port: () => capabilities.automations ?? null })
  };
  const automationCreatorFiber = options.mountCapability
    ? await options.mountCapability(contextScope, automationCreatorRegistration)
    : contextScope.plugin(automationCreatorRegistration.plugin);
  await automationCreatorFiber;
  ownedReleases.push({
    name: automationCreatorRegistration.name,
    close: () => automationCreatorFiber.dispose()
  });
  const consumeNativeTools = options.providedCapabilities?.nativeTools;
  // Builtin modules own their service/tool factories; the worker supplies the
  // shared ledger pool, configuration and the one authorization port.
  const businessPermissions = new CapabilityPermissions(pool, options.capabilityCatalog);
  const businessKnowledge = createKnowledgeService(
    postgresEngine(pool, { detached: true }),
    config.knowledge
  );
  const businessModules = await mountBusinessCapabilities({
    context: contextScope.isolate('knowledge').isolate('directory'),
    pool,
    permissions: businessPermissions,
    knowledge: businessKnowledge
  });
  ownedReleases.push({ name: 'business-modules', close: businessModules.close });
  let sessionMeetingTools: MeetingToolOwners | null = null;
  let modelToolOwners: ModelToolOwners | null = null;
  const businessContributions = createBusinessToolContributions({
    services: [
      ...businessModules.tools,
      ...(webTodos?.tools ?? []),
      ...meetingToolContributions(() => sessionMeetingTools),
      ...modelToolContributions(() => modelToolOwners)
    ],
    authoring: {
      pool,
      permissions: businessPermissions,
      creation: createAgentCreationProvenanceReader({
        store: runStore,
        principalOf: createRunPrincipalReader({
          store: runStore,
          hostAuthority: 'account',
          proofActive: runActorActive
        })
      })
    },
    research: {
      service: researchTools,
      pins: () => workflowAgentPins,
      debug: () => agentSessionDebug,
      store: runStore
    },
    automation: () => contextScope.automationCreator ?? null,
    ...(creatorServices
      ? {
          creator: {
            creation: createCreatorNativeProvenanceReader({
              store: runStore,
              principalOf: createRunPrincipalReader({
                store: runStore,
                hostAuthority: 'account',
                proofActive: runActorActive
              })
            }),
            registry: creatorRegistry,
            service: () => creatorServices!.service,
            catalog: (actor) => creatorServices!.catalog(actor)
          }
        }
      : {}),
    ...(optimizationServices ? { optimization: optimizationServices } : {})
  });
  // US11: the mounted inventory ids for afterRunPass — session lanes seal
  // fresh child-run bindings with EXACTLY what this process can execute.
  let nativeToolIds: readonly string[] = [];
  if (consumeNativeTools) {
    if (businessContributions.length) {
      if (!consumeNativeTools.contribute) throw new Error('creator_tool_owner_binding_unavailable');
      await consumeNativeTools.contribute(businessContributions);
    }
    // Hand this worker's assembled lazy references to the owner-mounted
    // plugin before its target joins the dispatch list.
    consumeNativeTools.bind({
      ...(memory ? { memory, memoryCommands: memory } : { memory: null, memoryCommands: null }),
      ...(resolver ? { instructions: resolver } : { instructions: null }),
      ...(websearchService ? { web: websearchService } : { web: null })
    });
    targets.push(consumeNativeTools.target);
    nativeToolIds = consumeNativeTools.capabilities;
  } else {
    const nativeToolPlugin = createNativeAgentToolsPlugin({
      contributions: businessContributions,
      store: runStore,
      memoryContexts: legacyCollaborations.memoryContexts,
      ...(memory ? { memory: () => memory, memoryCommands: () => memory } : {}),
      ...(websearchService ? { web: () => websearchService! } : {}),
      ...(resolver ? { instructions: () => resolver } : {})
    });
    const nativeToolFiber = options.mountCapability
      ? await options.mountCapability(contextScope, {
          name: '@keeco/execution-plane/native-tools',
          plugin: nativeToolPlugin
        })
      : contextScope.plugin(nativeToolPlugin);
    ownedReleases.push({
      name: 'native-agent-tools',
      close: () => nativeToolFiber.dispose()
    });
    await nativeToolFiber;
    targets.push(contextScope.nativeAgentTools.target);
    nativeToolIds = contextScope.nativeAgentTools.target.capabilities;
  }
  if (options.capabilityCatalog) {
    const owner = (consumeNativeTools?.target ?? contextScope.nativeAgentTools.target) as {
      bindPermissions?: (permissions: CapabilityPermissions) => void;
      bindBindingCommitGuard?: import('./native-agent-tools.js').NativeAgentTools['bindBindingCommitGuard'];
    };
    if (webTodos) {
      if (!resolver || !owner.bindBindingCommitGuard)
        throw new Error('application_source_commit_guard_unavailable');
      owner.bindBindingCommitGuard(resolver.withBindingCommitGuard.bind(resolver));
    }
    owner.bindPermissions?.(new CapabilityPermissions(pool, options.capabilityCatalog));
  }
  // The business plugin owns the advertisement; the worker also retains its
  // disposer so failed preparation and worker shutdown retract the same tools.
  if (registerTools) {
    const host = (consumeNativeTools?.target ?? contextScope.nativeAgentTools.target) as {
      registerCapabilities?: import('./native-agent-tools.js').NativeAgentTools['registerCapabilities'];
    };
    host.registerCapabilities?.({
      register: registerTools,
      dispatchOf: nativeToolDispatchOf,
      childWaitOf: nativeChildWaitOf,
      runFor: createLedgerNativeRunResolver(postgresEngine(pool, { detached: true }), runStore)
    });
  }
  const driverPlugin = createAgentDriverPlugin();
  const driverFiber = options.mountCapability
    ? await options.mountCapability(contextScope, {
        name: '@keeco/execution-plane/agent-driver',
        plugin: driverPlugin
      })
    : contextScope.plugin(driverPlugin);
  ownedReleases.push({ name: 'agent-driver', close: () => driverFiber.dispose() });
  await driverFiber;
  const agentRunPlugin = createAgentLoopPlugin({
    onDispatchSettled: () => {
      if (interval !== null) kickSession();
    },
    store: runStore,
    targets,
    // Four-module separation D-1/C-1: advisory capacity facts from the
    // sealed model identity into context assembly. Without the catalog
    // (secrets-gated) assembly proceeds capacity-less; the dispatch-time
    // budget check stays the sole authority.
    ...(catalogStore && modelPolicy
      ? { modelCapacity: createAssemblyModelCapacity({ store: catalogStore, policy: modelPolicy }) }
      : {}),
    approvalPolicy: callDecisionFrom(
      createRunToolApprovalPolicy(
        new PgRunStore(pool),
        sessionOwnershipPolicy({
          runs: new PgRunStore(pool),
          officeUse: (invocation) =>
            authorizeOfficeUse(postgresEngine(pool, { detached: true }), invocation),
          sessionOwnedTools: () => [
            ...creatorSessionOwnedTools(creatorRegistry),
            ...(optimizationServices ? optimizationSessionOwnedTools(optimizationServices) : [])
          ]
        }),
        new CapabilityPermissions(pool, options.capabilityCatalog),
        options.permissionControl
      )
    ),
    authority: config.runtime.authority,
    scope,
    principalScope: true,
    skipUnserviceable: true,
    history: createRunHistoryReader(runStore),
    // P14/F06: graph-bound runs belong to the workflow graph service mounted
    // below — this loop holds no graph port, and a sealed graph must never
    // fall back to the agent loop. The composition-admission and bridge
    // partitions are conjoined exactly as before, never overwritten.
    canServeRun: (run) =>
      !run.binding?.graph &&
      (!options.compositionAdmission ||
        (runMatchesComposition(run, options.compositionAdmission.localPublicationId) &&
          !(options.bridgedRunIds?.().includes(run.id) ?? false))),
    workerId: config.runtime.workerId,
    leaseTtlMs: config.runtime.leaseTtlMs,
    maxConcurrentAttempts: config.runtime.maxConcurrentAttempts,
    // T8: debug reserved capacity — null means no debug-specific bound.
    ...(config.runtime.maxConcurrentDebugAttempts !== null
      ? { maxConcurrentDebugAttempts: config.runtime.maxConcurrentDebugAttempts }
      : {}),
    ...(options.defaultExecutionKind ? { defaultExecutionKind: options.defaultExecutionKind } : {}),
    ...(config.runtime.leaseRenewIntervalMs !== null
      ? { leaseRenewIntervalMs: config.runtime.leaseRenewIntervalMs }
      : {}),
    ...(resolver ? { resolver, revalidator: resolver, instructions: resolver } : {}),
    ...(options.onObservation ? { onObservation: options.onObservation } : {})
  });
  const agentRunFiber = options.mountCapability
    ? await options.mountCapability(contextScope, {
        name: '@keeco/execution-plane/agent-runs',
        plugin: agentRunPlugin
      })
    : contextScope.plugin(agentRunPlugin);
  ownedReleases.push({ name: 'agent-runs-fiber', close: () => agentRunFiber.dispose() });
  await agentRunFiber;
  const agentRunHost = contextScope.agentRuns;
  ownedReleases[ownedReleases.length - 1] = {
    name: 'agent-runs',
    close: async () => {
      await agentRunFiber.dispose();
      if (!agentRunHost.released) throw new Error('Agent run cleanup not confirmed');
    }
  };
  const service = agentRunHost.runs;
  // Same Session/Run owners as the API, independent of who holds the lease.
  const projectRepository = pgProjects(pool);
  const projectTools = createProjectToolsAccess(
    new SqlProjectMaterials(projectRepository),
    documentHost.store
  );
  const nativeDelegationStore = new PgSessionDelegationStore(pool);
  const officeAttachmentOwner =
    artifacts && artifactMeta ? new DocumentHostAttachments(artifacts, artifactMeta) : undefined;
  const officeSource = officeEvidenceAuthorizer(
    pool,
    documentHost.store,
    undefined,
    undefined,
    runStore,
    officeAttachmentOwner?.metadata.bind(officeAttachmentOwner)
  );
  const sessionEvidence: SessionEvidenceReader = new SessionEvidenceReader({
    store: nativeSessionStore,
    messages: new SessionModelMessages(
      new SqlSessionMessageEvidenceSource(postgresEngine(pool, { detached: true })),
      new PgRunLedgerPort(pool, { leaseMs: 30_000 }),
      nativeSessionStore
    ),
    authorizeSources: withOfficeHistoryEvidence(
      withCoreMemoryEvidence(officeSource, () => memory ?? null, {
        runs: runStore,
        reader: () => sessionEvidence
      }),
      { runs: runStore, reader: () => sessionEvidence }
    )
  });
  contextOwner.effect(
    () =>
      agentContextService.addInputGuard(
        coreMemoryInputGuard(
          runStore,
          () => memory ?? null,
          () => sessionEvidence,
          legacyCollaborations.memoryContexts
        )
      ),
    'worker-core-memory-input'
  );
  const officeOwner = officeRunEvidenceAuthorizer(pool, documentHost.store, runStore, officeSource);
  contextOwner.effect(
    () =>
      agentContextService.addInputGuard(
        officeHistoryInputGuard(
          runStore,
          () => sessionEvidence,
          { runs: runStore, reader: () => sessionEvidence },
          officeOwner
        )
      ),
    'worker-office-history-input'
  );
  if (!options.trustedLocal)
    contextOwner.effect(
      () =>
        agentContextService.addContributor(
          createPgOfficeWorkingResourceContributor(
            pool,
            runStore,
            documentHost.store,
            sessionEvidence
          )
        ),
      'worker-office-resources'
    );
  const officeEvidence = officeRunEvidenceAuthorizer(pool, documentHost.store, runStore);
  const combinedInspections = officeCombinedStrategy(
    runStore,
    sessionEvidence,
    officeEvidence,
    'office-combined-v2'
  );
  for (const strategy of [
    automaticCodingContextStrategy(runStore, [combinedInspections]),
    officeHistoryStrategy(runStore, sessionEvidence),
    officeHistoryFactsStrategy(runStore, sessionEvidence),
    officeHistoryInspectionStrategy(runStore, sessionEvidence),
    officeCurrentRunStrategy(runStore, officeEvidence),
    officeCombinedStrategy(runStore, sessionEvidence, officeEvidence),
    combinedInspections,
    workingSetStrategy([combinedInspections])
  ]) {
    contextOwner.effect(() => agentContextService.addStrategy(strategy), 'worker-' + strategy.id);
  }
  const nativeSessionResources = new SessionResources({
    store: nativeSessionStore,
    resources: new SqlSessionResourceStore(postgresEngine(pool, { detached: true })),
    authority: new SessionResourceAuthority({
      documents: new SqlDocumentRevisionSource(
        postgresEngine(pool, { detached: true }),
        createDocumentContentStore(config.artifacts)
      ),
      artifacts
    })
  });
  const nativeSessionExecution = createAgentRunSessionExecutionPort({
    ...(options.timing ? { timing: options.timing } : {}),
    ...(sessionModelCall && catalogStore && modelPolicy
      ? {
          autoCompaction: createSessionAutoCompaction(
            sessionModelCall,
            createAssemblyModelCapacity({ store: catalogStore, policy: modelPolicy }),
            pool,
            undefined,
            sessionCompactionEvents(nativeSessionStore)
          )
        }
      : {}),
    runs: service,
    graphRuns: () => workflowRunsHost?.runs ?? null,
    ...(workflowAgentPins
      ? {
          resolveAgent: async (tenantId: string, agentId: string) => {
            const installed = await workflowAgentPins!.resolveInstalledRelease({
              tenantId,
              agentId
            });
            return {
              agentId,
              installationId: installed.installation.id,
              expected: {
                installationVersion: installed.installation.version,
                releaseId: installed.release.id,
                revisionId: installed.revision.id,
                revisionDigest: installed.revision.revisionDigest
              }
            };
          }
        }
      : {}),
    runStore,
    workspaceId: scope.workspaceId,
    nativeTools: nativeToolIds
      .filter((id) => !['research.fetch', 'report.html'].includes(id))
      .concat(discoveredProductTools.ids),
    serviceToolScope: meetingServiceToolScope,
    documentReferenceTools: discoveredProductTools.documentReferenceTools,
    ...(creatorServices
      ? optimizationServices
        ? (() => {
            const combined = combineDevelopmentServices(creatorServices, optimizationServices);
            return { sessionNotices: combined.contextNotices, commands: combined.commands };
          })()
        : { sessionNotices: creatorServices.contextNotices, commands: creatorServices.commands }
      : {}),
    session: {
      store: nativeSessionStore,
      admission: nativeSessionAdmission,
      verifyDocumentReferences,
      resources: nativeSessionResources
    }
  });
  const nativeSessions = new SessionService({
    store: nativeSessionStore,
    admission: nativeSessionAdmission,
    execution: nativeSessionExecution
  });
  const meetingLedger = new PgRunLedgerPort(pool, { leaseMs: 30_000 });
  const nativeMeeting = await createMeetingService({
    store: createMeetingStore(postgresEngine(pool), { failAbandonedAnalysis: true }),
    sessions: nativeSessionStore,
    validateActor: async (actor) => {
      const identity = await readResourceIdentity(pool, {
        ...(actor.accountAuthentication ? { account: actor.accountAuthentication } : {}),
        user: { id: actor.userId, tenantId: actor.tenantId }
      });
      if (identity?.accountId !== actor.accountId)
        throw Object.assign(new Error('账号认证或成员关系已失效。'), { statusCode: 403 });
    },
    verifyAudio: async () => {
      throw new Error('Worker does not accept audio uploads');
    },
    tasks: createMeetingTaskPort({
      service: () => nativeSessions,
      admission: nativeSessionAdmission,
      runs: () => runStore,
      ledger: () => meetingLedger,
      workspaceId: scope.workspaceId,
      ceiling: async (actor) => ({ tenantId: actor.tenantId, workspaceId: scope.workspaceId })
    })
  });
  ownedReleases.push({ name: 'native-meeting', close: () => nativeMeeting.dispose() });
  const nativeDelegations = new SessionDelegation({
    store: nativeSessionStore,
    delegations: nativeDelegationStore,
    sessions: nativeSessions,
    execution: nativeSessionExecution
  });
  genui.interactions.bind({ questions: nativeDelegations });
  genui.bindSession({
    store: nativeSessionStore,
    surfaces: new SqlGenuiStore(postgresEngine(pool, { detached: true })),
    provenance: createSessionCallProvenance(pool),
    handlers: createGenuiActionHandlers({
      sessions: nativeSessions,
      questions: nativeDelegations,
      workspaceId: scope.workspaceId
    })
  });
  const nativeModelCall =
    catalogStore && catalogCredentials && modelPolicy
      ? createGovernedNativeModelCall({
          ...providerTransport,
          graphs: new SqlProtocolRouteGraphReader(postgresEngine(pool, { detached: true })),
          store: catalogStore,
          credentials: catalogCredentials,
          policy: modelPolicy,
          quotaGuard,
          usageMeter,
          traceSink,
          onError: log
        })
      : null;
  const videoGateway =
    catalogStore && catalogCredentials && modelPolicy && artifacts
      ? createGovernedVideoGateway({
          store: catalogStore,
          credentials: catalogCredentials,
          policy: modelPolicy,
          jobs: videoJobs,
          artifacts,
          graphs: new SqlProtocolRouteGraphReader(postgresEngine(pool, { detached: true })),
          quotaGuard,
          usageMeter,
          traceSink,
          ...providerTransport,
          onError: log
        })
      : undefined;
  sessionMeetingTools = {
    meetingTask: createSessionMeetingTaskTools(
      new CapabilityPermissions(pool, options.capabilityCatalog),
      () => nativeMeeting
    ),
    meetingEvidence: createSessionMeetingEvidenceReader(
      new CapabilityPermissions(pool, options.capabilityCatalog),
      createMeetingEvidenceReader({
        store: createMeetingStore(postgresEngine(pool), { failAbandonedAnalysis: true }),
        sessions: nativeSessionStore
      })
    )
  };
  if (nativeModelCall) {
    if (options.registerDecisionPlugin) {
      const unregister = options.registerDecisionPlugin(
        runtimeDecisionPlugin({
          call: nativeModelCall,
          async resolve(principal) {
            if (principal.subject.kind !== 'user') return;
            const identity = await readResourceIdentity(pool, {
              user: { tenantId: principal.tenantId, id: principal.subject.id },
              ...(principal.accountAuthentication
                ? { account: principal.accountAuthentication }
                : {})
            });
            if (!identity?.accountId) return;
            const row = (
              await pool.query('SELECT settings FROM account_model_routing WHERE account_id=$1', [
                identity.accountId
              ])
            ).rows[0];
            return row ? modelRoutingSettingsSchema.parse(JSON.parse(row.settings)) : undefined;
          }
        })
      );
      ownedReleases.push({ name: 'runtime-decision-models', close: async () => unregister() });
    }
    const attachments =
      artifacts && artifactMeta ? new DocumentHostAttachments(artifacts, artifactMeta) : null;
    modelToolOwners = {
      call: nativeModelCall,
      ...(attachments
        ? {
            media: createModelMediaOperation(
              nativeModelCall,
              attachments,
              documentModelMediaReader(attachments),
              documentModelOutputWriter(attachments),
              undefined,
              videoGateway
            )
          }
        : {})
    };
  }
  const delegationCommands = new DelegationCommands(postgresEngine(pool, { detached: true }));
  const capabilities: import('./native-agent-tools.js').NativeSessionCapabilities = {
    planRuntime: {
      store: runStore,
      sessions: nativeSessionStore,
      commandId: (tenantId, sessionId, commandKey) =>
        delegationCommands.resolve(tenantId, sessionId, commandKey)
    },
    goalCompletionPreflight: createGoalCompletionPreflight({
      admission: nativeSessionAdmission,
      goals: nativeSessionStore
    }),
    resourceRunEvidence: meetingRunEvidence(sessionMeetingTools),
    automations: createSessionAutomationTools({
      sessionProjects: (actor, ids) => projectRepository.sessionProjects(actor, ids),
      service: () => automation,
      lifecycle,
      resolver,
      workspaceId: scope.workspaceId
    }),
    ...(artifacts && artifactMeta && officeMount
      ? {
          attachments: createSessionAttachmentReader(
            new DocumentHostAttachments(artifacts, artifactMeta),
            officeMount.host
          )
        }
      : {}),
    evidence: sessionEvidence,
    officeRunEvidence: officeOwner,
    // Phase 2 material tools share the API's document authority, so a
    // worker-dispatched run reads the same pinned versions.
    projects: projectTools,
    readProjectMaterial: projectTools.readMaterial,
    management: new WorkManagement({
      pool,
      permissions: new CapabilityPermissions(pool, options.capabilityCatalog),
      documents: documentHost.store,
      reconcileMessages: (scope, id) =>
        new SessionModelMessages(
          new SqlSessionMessageEvidenceSource(postgresEngine(pool, { detached: true })),
          new PgRunLedgerPort(pool, { leaseMs: 30_000 }),
          nativeSessionStore
        ).reconcile(scope, id)
    }),
    intentRouter,
    // Phase 3 file workspace: same store, same per-call ownership rechecks as
    // the API process.
    projectFiles: createProjectFileToolsAccess(pgProjectFileToolStorage(pool)),
    // Phase 3 process/git tools: only when the operator configured a local
    // workspaces directory; otherwise they fail closed per call.
    ...(projectWorkspace
      ? {
          projectProcess: createProjectProcessToolsAccess(projectWorkspace),
          git: createProjectGitToolsAccess(projectWorkspace)
        }
      : {}),
    delegations: nativeDelegations,
    resources: nativeSessionResources,
    genui,
    titles: new SessionTitles({
      store: nativeSessionStore,
      firstInputText: firstInputTextOf(nativeSessionAdmission)
    })
  };
  if (consumeNativeTools) consumeNativeTools.bind({ session: capabilities });
  else
    (
      contextScope.nativeAgentTools.target as unknown as {
        bindSessionCapabilities?: (
          resolve: () => import('./native-agent-tools.js').NativeSessionCapabilities
        ) => void;
      }
    ).bindSessionCapabilities?.(() => capabilities);

  // P14/F06: the workflow graph service — a second AgentRunService over the
  // SAME ledger/store whose graph port is the workflow adapter. canServeRun is
  // the loop's partition inverted (graph-bound runs only, same
  // composition/bridge guards), so the two services never double-lease a run;
  // whichever process claims first advances it. Graph submissions seal
  // 'legacy' (no bridge path). Composed only when authenticated AND the model
  // catalog is present — the same profile the workflow lanes require on the
  // API.
  let workflowRunFiber: Fiber | null = null;
  let workflowRunsHost: WorkflowRunHost | null = null;
  if (workflowGraphResolver && catalogStore) {
    const workflowPlugin = createWorkflowRunsPlugin({
      ...(options.workflowDecision ? { workflowDecision: options.workflowDecision } : {}),
      canServeRun: (run) =>
        !!run.binding?.graph &&
        (!options.compositionAdmission ||
          (runMatchesComposition(run, options.compositionAdmission.localPublicationId) &&
            !(options.bridgedRunIds?.().includes(run.id) ?? false))),
      store: runStore,
      targets,
      authority: config.runtime.authority,
      scope,
      principalScope: true,
      history: createRunHistoryReader(runStore),
      workerId: config.runtime.workerId,
      leaseTtlMs: config.runtime.leaseTtlMs,
      maxConcurrentAttempts: config.runtime.maxConcurrentAttempts,
      // T8: debug reserved capacity on the graph lane (debug runs execute here).
      ...(config.runtime.maxConcurrentDebugAttempts !== null
        ? { maxConcurrentDebugAttempts: config.runtime.maxConcurrentDebugAttempts }
        : {}),
      ...(config.runtime.leaseRenewIntervalMs !== null
        ? { leaseRenewIntervalMs: config.runtime.leaseRenewIntervalMs }
        : {}),
      resolver: workflowGraphResolver,
      revalidator: workflowGraphResolver,
      instructions: workflowGraphResolver,
      // Graph agent nodes assemble through the same site as the ordinary
      // loop; the workflow lane composes only with a catalog, so the port is
      // always present here.
      ...(modelPolicy
        ? {
            modelCapacity: createAssemblyModelCapacity({
              store: catalogStore!,
              policy: modelPolicy
            })
          }
        : {}),
      defaultExecutionKind: () => 'legacy',
      ...(options.onObservation ? { onObservation: options.onObservation } : {}),
      onDispatchSettled: () => {
        if (interval !== null) kickSession();
      },
      approvalPolicy: callDecisionFrom(
        createRunToolApprovalPolicy(
          new PgRunStore(pool),
          sessionOwnershipPolicy({
            runs: new PgRunStore(pool),
            officeUse: (invocation) =>
              authorizeOfficeUse(postgresEngine(pool, { detached: true }), invocation),
            sessionOwnedTools: () => [
              ...creatorSessionOwnedTools(creatorRegistry),
              ...(optimizationServices ? optimizationSessionOwnedTools(optimizationServices) : [])
            ]
          }),
          new CapabilityPermissions(pool, options.capabilityCatalog),
          options.permissionControl
        )
      ),
      pool,
      models: catalogStore,
      workspaceId: scope.workspaceId,
      agentPins: workflowAgentPins,
      ...(agentSessionDebug ? { agentDebug: agentSessionDebug } : {}),
      // T5: sandbox-pinned graph specs map to the composed sandbox lane.
      sandbox: sandboxLane,
      // US11 workflow entry: each submitted graph run becomes the root run
      // of its execution's unified Session. The worker's workflow lane only
      // composes under an authenticated pool-backed profile, so the adapter
      // constructs directly — both processes' lanes are idempotent over the
      // shared session rows (alias convergence + no-op re-bind).
      sessionProjection: new SessionWorkflowProjection({
        store: pgSessionStore(pool),
        admission: new PgSessionAdmission(pool),
        workflows: new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        })
      })
    });
    workflowRunFiber = options.mountCapability
      ? await options.mountCapability(contextScope, {
          name: '@keeco/execution-plane/workflow-runs',
          plugin: workflowPlugin
        })
      : contextScope.plugin(workflowPlugin);
    ownedReleases.push({
      name: 'workflow-runs-fiber',
      close: () => workflowRunFiber!.dispose()
    });
    await workflowRunFiber;
    workflowRunsHost = contextScope.workflowRuns;
    // T4: bind the sub-task lane and the debug admission port to the runtime
    // now that the workflow lane exists. The runtime structurally satisfies
    // WorkflowSubtaskPort; without this lane both refs stay null and every
    // workflow.task dispatch / bound-workflow debug admission refuses
    // fail-closed instead of silently narrowing.
    workflowRuntimeRef.current = workflowRunsHost.runtime;
    workflowSubtasksRef.current = workflowRunsHost.runtime;
    ownedReleases[ownedReleases.length - 1] = {
      name: 'workflow-runs',
      close: async () => {
        await workflowRunFiber!.dispose();
        if (!workflowRunsHost!.released) throw new Error('Workflow run cleanup not confirmed');
      }
    };
  }

  const historyContext = nativeSessionHistoryContext(
    runStore,
    agentContextService,
    contextConfig.contributorTimeoutMs,
    catalogStore && modelPolicy
      ? createAssemblyModelCapacity({ store: catalogStore, policy: modelPolicy })
      : undefined,
    contextConfig.strategy === 'auto' && catalogStore && modelPolicy && sessionModelCall
      ? createNativeRunCompaction(
          runStore,
          sessionModelCall,
          createAssemblyModelCapacity({ store: catalogStore, policy: modelPolicy }),
          sessionCompactionEvents(nativeSessionStore)
        )
      : undefined
  );
  const signalReader = pgAutomationSignalReader(pool);
  const signals = automationSignals(signalReader, 'pg', ({ tenantId, userId }) =>
    pgAutomationOwner(pool, tenantId, userId)
  );
  const ownerReview = ownerReviewAutomation(signalReader, signals);
  const automation =
    options.mountAutomation && resolver && lifecycle
      ? await options.mountAutomation(
          new NativeAutomationExecution({
            ...ownerReview,
            sessionEntry: () =>
              new BoundSessionEntry({
                sessions: nativeSessions,
                store: nativeSessionStore,
                admission: nativeSessionAdmission,
                ledger: runStore,
                questions: nativeDelegationStore
              }),
            records: new SqlAutomationExecutionRecords(postgresEngine(pool, { detached: true })),
            ledger: runStore,
            runs: service,
            graphRuns: workflowRunsHost?.runs ?? null,
            resolver,
            lifecycle,
            workspaceId: scope.workspaceId,
            ...(options.routeAutomationRun
              ? {
                  // R09.5: hand the callback this worker's binding authority
                  // for verified skill-instruction reads at routing time.
                  routeRun: (routedRun: { readonly id: string }) =>
                    options.routeAutomationRun!(routedRun, {
                      toolPreparation: connectorPreparation,
                      instructions: resolver,
                      historyContext
                    })
                }
              : {})
          }),
          pool,
          { signals: signals.plugin, allowNotification: ownerReview.allowNotification }
        )
      : null;
  if (automation) ownedReleases.push({ name: 'automation', close: () => automation.close() });
  let interval: ReturnType<typeof setInterval> | null = null;
  let pass: Promise<void> = Promise.resolve();
  let closed = false;
  let closing: Promise<void> | null = null;
  const tickMs = Math.max(5_000, Math.floor(config.runtime.leaseTtlMs / 2));
  let sessionPass: Promise<void> = Promise.resolve();
  let sessionRunning = false;
  let sessionAgain = false;
  const kickSession = (): void => {
    if (closed || !options.afterRunPass) return;
    if (sessionRunning) {
      sessionAgain = true;
      return;
    }
    sessionRunning = true;
    sessionPass = (async () => {
      try {
        do {
          sessionAgain = false;
          try {
            await nativeMeeting.recoverResearch();
          } catch {
            log('meeting research recovery failed; retained for retry');
          }
          // US11: the entry's unified-session convergence lanes (scheduler /
          // goal wake / delegation pump) over the shared ledger — same
          // durability rules as the lanes above; a failure never fails the pass.
          if (options.afterRunPass) {
            try {
              await options.afterRunPass({
                service,
                documents: documentHost.store,
                verifyDocumentReferences,
                documentReferenceTools: discoveredProductTools.documentReferenceTools,
                ...(lifecycle ? { resolveAgent: createSessionAgentResolver(lifecycle) } : {}),
                graphRuns: workflowRunsHost?.runs ?? null,
                nativeTools: [
                  ...nativeToolIds.filter((id) => !['research.fetch', 'report.html'].includes(id)),
                  ...discoveredProductTools.ids
                ],
                ...(officeMount ? { office: officeMount.host } : {}),
                sessionModelCall,
                // Bound to the live targets array (plugin-target replacement
                // included) — the session gate's capability predicate.
                canServeCapabilities: (capabilities: readonly string[]) =>
                  capabilities.every((capability) =>
                    targets.some((target) => target.canExecute(capability))
                  )
              });
              // The Session lane may have admitted a run after the parallel
              // dispatcher scanned. Wake only dispatch, never this lane again.
              if (interval !== null) kickDispatch();
            } catch (error) {
              log(
                `session convergence tick failed: ${error instanceof Error ? error.message : 'unknown'}`
              );
            }
          }
        } while (sessionAgain && !closed);
      } finally {
        sessionRunning = false;
      }
    })();
  };
  const enqueuePass = (drain = false): Promise<number> => {
    if (closed) return Promise.reject(new Error('Execution worker is closed'));
    const next = pass.then(async () => {
      let admitNewWork = true;
      try {
        await options.beforePass?.(pool);
      } catch {
        admitNewWork = false;
      }
      const automationFailures: unknown[] = [];
      const schedule = async () => {
        try {
          await automation?.runOnce();
        } catch (error) {
          automationFailures.push(error);
        }
      };
      if (admitNewWork && options.adoptRecoverableRuns) {
        try {
          await options.adoptRecoverableRuns({
            instructions: resolver,
            historyContext,
            toolPreparation: connectorPreparation
          });
        } catch (error) {
          log(
            `run adoption did not complete: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
      if (admitNewWork) await schedule();
      if (admitNewWork && installedMcp) {
        const resumed = await installedMcp.resumeRecoverable();
        for (const failure of resumed.failed)
          log(`installed MCP resume failed (${failure.id}): ${failure.code}`);
      }
      await service.recover();
      const dispatched = await (drain ? service.dispatchAll() : service.dispatchReady());
      // P14/F06 workflow drain: claim pending executions into the ledger,
      // advance graph runs, reconcile terminal receipts and cancel markers.
      // A failed pass is logged and left to the next tick — the same
      // convergence the API's runPass provides (claims are CAS-guarded and
      // idempotency keys are durable, so a retry can never double-submit).
      if (workflowRunsHost) {
        try {
          await workflowRunsHost.runtime.pump();
          await workflowRunsHost.runs.recover();
          await (drain
            ? workflowRunsHost.runs.dispatchAll()
            : workflowRunsHost.runs.dispatchReady());
        } catch (error) {
          log(`workflow tick failed: ${error instanceof Error ? error.message : 'unknown'}`);
        }
      }
      if (admitNewWork) await schedule();
      if (automationFailures.length)
        throw new AggregateError(
          automationFailures,
          'Automation remains recoverable; native dispatch completed'
        );
      return dispatched;
    });
    pass = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };
  // Single-flight ticks (same shape as the API pump): a slow pass never
  // stacks overlapping loops; one follow-up runs when a tick arrived
  // mid-pass. EVERY pass — interval or immediate — lands in `pass`, which is
  // what close() waits out before ending the pool.
  let ticking = false;
  let again = false;
  const kickDispatch = (): void => {
    if (closed) return;
    if (ticking) {
      again = true;
      return;
    }
    ticking = true;
    void (async () => {
      try {
        do {
          again = false;
          await enqueuePass();
        } while (again && !closed);
      } catch (error) {
        log(`worker tick failed: ${error instanceof Error ? error.message : 'unknown'}`);
      } finally {
        ticking = false;
      }
    })();
  };
  const kick = (): void => {
    if (closed) return;
    kickSession();
    kickDispatch();
  };
  const worker: ExecutionWorker = {
    service,
    pool,
    automation,
    get running() {
      return interval !== null;
    },
    async runOnce() {
      // Explicit one-shot callers retain drain semantics; periodic ticks only
      // claim free slots, while Session convergence runs independently.
      kickSession();
      await sessionPass;
      return enqueuePass(true);
    },
    start() {
      if (interval !== null || closed) return;
      interval = setInterval(kick, tickMs);
      // An immediate first pass: submitted work must not wait one full tick.
      kick();
    },
    close() {
      if (closing) return closing;
      closing = (async () => {
        closed = true;
        if (interval !== null) {
          clearInterval(interval);
          interval = null;
        }
        // Stop new claims and wait for both convergence lanes and their attempts.
        await Promise.all([
          pass,
          sessionPass,
          service.quiesce({ abort: false }),
          workflowRunsHost?.runs.quiesce({ abort: false })
        ]);
        // Withdraw exposed tools before their providers. Release the same owned
        // resources used for preparation rollback; the optional owned pool is last.
        await reportResourceCleanup(
          [toolRelease, ...ownedReleases.filter((entry) => entry !== toolRelease).reverse()],
          log
        );
      })();
      return closing;
    }
  };
  return worker;
}

/**
 * F4 resource-release accounting: every owned resource's close is awaited,
 * every failure is reported by resource NAME and the aggregate failure
 * propagates — a cleanup failure is a visible fact, never a swallowed one.
 */
export async function reportResourceCleanup(
  resources: { name: string; close: () => Promise<unknown> }[],
  log: (message: string) => void
): Promise<void> {
  const failed: { name: string; reason: unknown }[] = [];
  // Callers list borrowers before the resources they depend on. Preserve
  // that order even when one owner fails, while still attempting every close.
  for (const resource of resources) {
    try {
      await resource.close();
    } catch (reason) {
      failed.push({ name: resource.name, reason });
    }
  }
  if (failed.length === 0) return;
  for (const failure of failed)
    log(
      `resource cleanup failed (${failure.name}): ${
        failure.reason instanceof Error ? failure.reason.message : String(failure.reason)
      }`
    );
  throw new AggregateError(
    failed.map((failure) => failure.reason),
    `Resource cleanup failed: ${failed.map((failure) => failure.name).join(', ')}`
  );
}

/**
 * CLI entry: compose, start, and run until SIGINT/SIGTERM, then drain in the
 * O02 order (stop claiming → in-flight converges → infrastructure closes).
 * Returns the process exit code.
 */
export async function runExecutionWorker(options: ExecutionWorkerOptions): Promise<number> {
  const log = options.onLog ?? ((message: string) => console.error(message));
  const worker = await composeExecutionWorker({ ...options, onLog: log });
  worker.start();
  log(
    `execution worker started (workerId=${options.config.runtime.workerId}, tick=${Math.max(
      5_000,
      Math.floor(options.config.runtime.leaseTtlMs / 2)
    )}ms, concurrency=${options.config.runtime.maxConcurrentAttempts})`
  );
  return new Promise<number>((resolve) => {
    let stopping = false;
    const stop = (signal: string) => {
      if (stopping) return;
      stopping = true;
      log(`received ${signal}; draining in-flight attempts before exit`);
      void worker.close().then(
        () => {
          log('execution worker drained and stopped');
          resolve(0);
        },
        (error: unknown) => {
          log(`worker shutdown failed: ${error instanceof Error ? error.message : 'unknown'}`);
          resolve(1);
        }
      );
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));
  });
}
import { createKnowledgeService } from '@keeco/plugins/knowledge';
import { SqlProtocolRouteGraphReader } from '@keeco/model-gateway';
