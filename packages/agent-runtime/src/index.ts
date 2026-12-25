// Installs the Node facility defaults (hash + deep-equal) for the whole
// process — first, so every subsequent module shares one injection point.
import './platform-facilities-node.js';
export * from './platform-facilities.js';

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
export * from './store/pg.js';
export * from './store/session-ledger.js';
export * from './store/sql-publications.js';
export * from './execution/model.js';
export * from './execution/model-origin.js';
export * from './execution/tool-schema.js';
export * from './execution/tool-alias.js';
export * from './execution/binding.js';
export * from './execution/graph-binding.js';
export * from './execution/authority.js';
export * from './execution/resolver.js';
export * from './execution/history.js';
export * from './execution/target.js';
// E01 round-6: the plugin execution接点 lives in the execution domain so an
// independent worker imports the SAME trusted-context target; the API edge
// only assembles (registers) executors.
export * from './execution/plugin-target.js';
export * from './execution/publication.js';
export * from './execution/providers.js';
export * from './execution/isolated.js';
export * from './execution/opensandbox.js';
// P07-L (root export, per docs/verification/P07-L.md §3): long-lived OS-isolated
// stdio host and per-turn workspace file/terminal capabilities consumed by the
// ACP/MCP writers. sandbox-policy / process-lifecycle stay internal helpers.
export * from './execution/process-host.js';
export { runIsolatedNodeCommand } from './execution/isolated-node-command.js';
export * from './execution/protocol-process.js';
export * from './execution/native-desktop-profile.js';
export * from './execution/workspace-access.js';
export * from './execution/workspace-files.js';
export * from './execution/workspace-terminals.js';
export * from './context.js';
export * from './context-references.js';
export * from './task-working-state.js';
export * from './tool-evidence.js';
export * from './task-continuation.js';
export * from './working-checkpoint.js';
export * from './store/working-checkpoint-sql.js';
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
// A04 edge-cloud B batch: local SQLite run ledger (personal/edge profile).
// The session_questions/session_delegations tables are NOT created here —
// schema ownership ruling in .local/edge-cloud-agents/interfaces.md §10:
// sole owner is the sessions domain (packages/plugins sessions v2).
export { SqliteRunStore } from './store/sqlite.js';
// Structural owner-database seams (M2 mobile injection — any SqliteDriverPort
// implementation satisfies them; the nominal Node SqliteDatabase also does).
export type { SqliteStoreDatabase, SqliteStoreSchemaDatabase } from './store/sqlite.js';
export { RUN_STORE_SCHEMA_VERSION } from './store/sqlite-schema.js';
export { directExternalCapability } from './execution/direct-external.js';
export { requiresLedgerDriver, routeBeforeHarness } from './execution/driver-routing.js';

export * from './remote-continuation.js';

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

export type {
  BindRunConnectionInput,
  RunConnectionSelection,
  RunConnectionScope,
  RunConnectionPin
} from './run-connection-binding.js';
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
export { nativeToolDispatchQuery } from './native-tool-dispatch.js';
