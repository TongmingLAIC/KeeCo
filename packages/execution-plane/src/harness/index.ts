export * from './strategy-decisions.js';
export * from './read-source-decision.js';
export * from './jev-model.js';
/**
 * Harness bridges: the seam between KeeCo's execution plane and the unified
 * DSH host. Business semantics — authorization bindings,
 * governed model dispatch, plugin operations as native tools, context
 * contributions, and the single agent loop — live HERE, above the neutral
 * `@keeco/harness` package.
 */

export {
  GovernedLlmAdapter,
  UnsupportedContentError,
  type GovernedClientFactory,
  type GovernedInvocationInput,
  type GovernedInvocationResolver,
  type GovernedRouteInfo
} from './models.js';

export {
  defineOperationTool,
  toolResultToReceiptFacts,
  type OperationToolBinding,
  type ReceiptFacts,
  type SideEffect,
  type TrustedContextProvider
} from './tools.js';

export {
  bindTrustedInvocation,
  composeSignals,
  type BindInvocationInput,
  type TrustedInvocation
} from './invocation.js';

export {
  measureAssembly,
  nativeReferenceRequest,
  nativeSessionHistoryContext,
  contextInputCapacity,
  resolveNativeCapacity,
  type NativeCapacityResolver,
  type NativeSessionHistoryContext,
  type ReferenceRequestResolver,
  registerReferenceContributor,
  registerReferenceComposer,
  registerTrustedSection,
  registerVariable,
  type AssemblyBudgetFacts,
  type ContributorOptions,
  type PromptSourceTrust,
  type TrustedSectionInput
} from './context.js';

export {
  AgentRunBridge,
  BridgeApprovalService,
  dispatchCallId,
  MissingSessionPersistenceError,
  planSessionRecovery,
  QueuedRunClaimError,
  type AgentRunStartInput,
  type BridgedAgentRun,
  type BridgeApprovals,
  type BridgeToolPreparation,
  type DeliverStatus,
  type HoldState,
  type QueuedRunClaimErrorDetail,
  type SessionPreviewPort
} from './runs.js';
export {
  adoptBridgeRecoverableRuns,
  scanBridgeRecoverableRuns,
  type BridgeRecoverableRun,
  type BridgeRecoveryScanOptions
} from './recovery-scan.js';
export {
  assembleExecutionTargets,
  HarnessBootstrap,
  type ExecutionAssemblyInput,
  type GenerationSlotFact,
  type HarnessMountRequest,
  type HarnessRole,
  type GovernedRouteRegistration,
  type SlottedGenerationSnapshot
} from './bootstrap.js';
export {
  archivedWorkerCapabilitySources,
  buildWorkerCapabilityRegistrations,
  currentWorkerCapabilitySources,
  type NativeToolRefs,
  type WorkerCapabilityArchive,
  type WorkerCapabilityBuildDeps,
  type WorkerCapabilityRegistrations,
  type WorkerCapabilitySources
} from './capability-modules.js';
export {
  websearchTenantAuthorization,
  type TenantPermissionAuthority
} from './websearch-authorization.js';
export {
  createInstallationLifecycleSurface,
  type InstallationLifecycleSurface,
  type InstallationLifecycleSurfaceOptions
} from './lifecycle-surface.js';
export {
  buildCatalogRouteMapping,
  catalogInvocationResolver,
  catalogRouteId,
  catalogRouteRegistration,
  boundCatalogRouteRegistration,
  boundRunModelOptions,
  governedCatalogClientFactory,
  providerIdOfRoute,
  type RunBindingReader
} from './catalog-routes.js';
export {
  defineNativeToolDefinitions,
  defineNativeTargetToolDefinitions,
  createLedgerNativeRunResolver,
  registerNativeTools,
  type NativeToolBridgeInput,
  type NativeToolInvoker,
  type NativeToolSpec,
  type NativeCallLeaseProvider,
  type NativeRunResolver
} from './native-tool-bridge.js';
export { defineExecutorToolDefinitions } from './tools.js';
export {
  MCP_RESOURCES_PROMPTS_REASON,
  MCP_RESOURCES_PROMPTS_SUPPORT,
  mcpToolIdentity,
  startMcpDshToolSync,
  type McpDshSyncOptions,
  type McpReadyComponentsView
} from './mcp-sync.js';
export { registerGenerationContextEntries, type GenerationContextEntry } from './context.js';
export {
  AgentRunOrchestrator,
  type RunOrchestratorOptions,
  type RunPathSelection,
  type RunSettlementCallback,
  type SettlementContext,
  type SettlementFailureRecord
} from './run-orchestrator.js';
export { boundModelToAgentOptions } from './catalog-routes.js';
export {
  PgWorkflowRuntime,
  WorkflowAgentPinAuthority,
  WorkflowGraphExecutionPort,
  NativeGraphExecutionPort,
  StoredWorkflowGraphExecutionPort,
  WorkflowRuntime,
  type WorkflowRuntimeOptions,
  WorkflowRunHost,
  WORKFLOW_IDEMPOTENCY_PREFIX,
  createWorkflowRunsPlugin,
  graphRuntimeRequirements,
  assertExecutableGraphPlan,
  compileSealedPlan,
  subtaskDeliveryKey,
  workflowBindingAuthority,
  type SandboxLaneFacts,
  type SandboxLaneResolver,
  type WorkflowClaimedExecution,
  type WorkflowGraphPortOptions
} from './workflow-runtime.js';
export {
  WorkflowTaskTarget,
  type WorkflowSubtaskPort,
  type WorkflowSubtaskRow,
  type WorkflowTaskTargetOptions
} from './workflow-task-target.js';
export {
  SessionWorkflowProjection,
  workflowConversationSourceId,
  type WorkflowSessionProjection
} from './workflow-session.js';
export * from './current-context.js';
export type { GovernedHistoryProjection } from './models.js';
export {
  sessionPluginAdapters,
  sessionPluginComposition,
  GraphSessionCompositions,
  type GraphSessionCompositionPort
} from './session-plugins.js';
export { offeredInSession } from './session-kernel.js';

export {
  GraphWaitInteractions,
  type GraphWaitPersistence,
  type GraphWaitFacts,
  type GraphWaitState
} from './graph-waits.js';

export { nativeToolDispatchOf } from './tool-dispatch-reference.js';
