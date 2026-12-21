/** Shared loop orchestration with host-provided facilities and preinstalled tools. */
export { AgentRunOrchestrator } from './harness/run-orchestrator.js';
export { createBridgedRunRouter } from './bridged-run-router.js';
export { GovernedLlmAdapter } from './harness/models.js';
export {
  catalogInvocationResolver,
  catalogRouteId,
  boundModelToAgentOptions
} from './harness/catalog-routes.js';
export { defineNativeToolDefinitions } from './harness/native-tool-bridge.js';
export { registerDiscoveryFilter, registerSessionInitialTools } from './harness/tool-visibility.js';
export { taskModeAllowsTool } from './harness/task-mode.js';
export { nativeSessionHistoryContext } from './harness/context.js';
export { nativeCurrentRunContext } from './harness/current-context.js';
export { callDecisionFrom, createRunToolApprovalPolicyCore } from './harness/approval-core.js';
export { recordSessionDecisions } from './session-decisions.js';

export { createSessionSteerDelivery } from './session-steer.js';
export {
  runApprovalRoutes,
  runPermissionDecision,
  type RunApprovalRouteContext
} from './run-approval-routes.js';
export {
  permissionActivityRoute,
  type PermissionActivityRouteContext
} from './permission-activity-route.js';

export {
  CapabilityPermissions,
  SYSTEM_PERMISSION_KEY,
  permissionActivity,
  permissionDigest,
  permissionSource
} from './capability-permissions-core.js';
export { SqliteCapabilityPermissionStorage } from './capability-permissions-sqlite.js';
export { SystemCapabilityCatalog } from './system-capability-catalog.js';
export { withCapabilityApprovalPolicy } from './capability-approval-policy.js';
export { nativeReferenceRequest, registerReferenceComposer } from './harness/context.js';
export { createLedgerNativeRunResolver } from './harness/native-tool-bridge.js';

export { SqliteApplicationPermissionDeclarations } from './application-permission-declarations-sqlite.js';
export type {
  ApplicationPermissionScope,
  ApplicationInstallationPredicates
} from './application-permission-declarations-core.js';

export {
  applicationDomain,
  applicationDomains,
  applicationPolicyCapability
} from './application-permission-port.js';

export { automaticCodingContextStrategy } from './coding-current-run-context.js';

export { coreFilesPermissionScope } from './core-files-permission-scope.js';
