/**
 * Portable subpath entry (`@keeco/agent-runtime/portable`, phase 5b
 * 2026-10-23; execution slice phase 5d 2026-10-23).
 *
 * The durable Run-ledger slice a non-Node trusted runtime (the mobile
 * trusted-engine bundle) may load: the SAME `SqliteRunStore` the desktop
 * composition uses, its schema migrations and its session-ledger queries —
 * no execution pump, no Cordis, no Node builtins in the closure. Installs NO
 * facility defaults: a portable host must install the hash and deep-equal
 * ports (`setDefaultAgentRuntimeHash` / `setDefaultAgentRuntimeDeepEqual`,
 * typically from the same native crypto facility identity uses) before first
 * use. The Node barrel (`.`) exports these same objects AND installs the
 * Node defaults, so existing consumers are unchanged.
 *
 * Phase 5d: the barrel now mirrors the Node barrel's ENTIRE export surface
 * except the Node-only island — `store/pg*` (Postgres run store), the
 * engine stores of publications and working checkpoints, the OS-isolated execution hosts
 * (`process-host`, `protocol-process`, `native-desktop-profile`,
 * `workspace-*`, `sandbox-policy`, `process-lifecycle`, `isolated`,
 * `opensandbox`) and the Node facility installer itself. Those modules import
 * each other but nothing in the portable closure below, so the mobile chat
 * bundle (AgentRunService + ExecutionBindingAuthority + LocalTrustedTarget +
 * the session-run-port lane) composes the SAME execution authority the
 * desktop personal-local host runs, with zero duplicated business logic.
 * `withModelInvocationOrigin` refuses loudly until a portable host installs a
 * real async-context facility (see `platform-facilities.ts`).
 */
export { SqliteRunStore } from './store/sqlite.js';
export { ATTACHMENT_TURN_BYTES, SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-protocol';
export { RUN_STORE_SCHEMA_VERSION, runStoreMigrateStatements } from './store/sqlite-schema.js';
export type { SqliteStoreDatabase, SqliteStoreSchemaDatabase } from './store/sqlite.js';
export {
  setDefaultAgentRuntimeHash,
  requireDefaultAgentRuntimeHash,
  setDefaultAgentRuntimeDeepEqual,
  requireDefaultAgentRuntimeDeepEqual,
  setDefaultAgentRuntimeInvocationOrigin,
  requireDefaultAgentRuntimeInvocationOrigin,
  currentAgentRuntimeInvocationOrigin,
  type AgentRuntimeHashPort,
  type AgentRuntimeDeepEqualPort,
  type AgentRuntimeInvocationOriginPort
} from './platform-facilities.js';

export * from './domain/state.js';
export * from './domain/approval.js';
export * from './domain/driver.js';
export * from './domain/plan-progress.js';
export * from './native-finalization.js';
export * from './native-discovery.js';
export * from './domain/toolInput.js';
export * from './store/port.js';
export { loadModelInputs, storeModelInput } from './store/model-input-parts.js';
export type { ModelInputTransition } from './model-input-recovery.js';
export * from './store/memory.js';
export * from './store/session-ledger.js';
export { authorizeMeetingResearch } from './store/meeting-research-authorization.js';
export { releasedRunSql, sentNowInputSql } from './store/queue-position.js';
export { blockingQuestionSql } from './store/blocking-question.js';
export {
  listPendingOperations,
  resolvePendingOperation,
  type BusinessDisposition,
  prepareBusinessOperation,
  claimBusinessOperation,
  settleBusinessOperation,
  type BusinessOperationInput
} from './store/business-operations.js';
export { recordCallResources, type ResourceUses } from './store/call-resources.js';
export * from './execution/model.js';
export * from './execution/model-origin.js';
export * from './execution/tool-schema.js';
export * from './execution/binding.js';
export * from './execution/graph-binding.js';
export * from './execution/authority.js';
export * from './execution/resolver.js';
export * from './execution/history.js';
export * from './execution/target.js';
export * from './execution/plugin-target.js';
export * from './execution/publication.js';
export * from './execution/providers.js';
export * from './context.js';
export * from './context-references.js';
export * from './task-working-state.js';
export * from './tool-evidence.js';
export * from './task-continuation.js';
export * from './working-checkpoint.js';
export * from './context-evidence.js';
export * from './context-history.js';
export * from './model-input-size.js';
export * from './service.js';
export * from './execution-capacity.js';
export * from './context-pack.js';
export * from './context-input.js';
export * from './context-budget.js';
export * from './model-call-budget.js';
export { validNativeReferenceRevision } from './native-reference-revision.js';
export { directExternalCapability } from './execution/direct-external.js';
export { requiresLedgerDriver, routeBeforeHarness } from './execution/driver-routing.js';

export type { BindRunConnectionInput, RunConnectionSelection } from './run-connection-binding.js';
export { RunConnectionOperationConflict } from './run-connection-binding.js';

export type { NativeToolDispatchSnapshot } from './native-tool-dispatch.js';

export type {
  RecordConnectionRequestInput,
  RunConnectionRequestRecord,
  RespondConnectionRequestInput,
  ConnectionRequestResponse
} from './connection-request.js';

export type {
  PreparedConnectionRequestObservation,
  NativeConnectionChoice
} from './connection-request.js';

export { ConnectionRequestDismissed, nativeToolPreparationQuery } from './connection-request.js';
