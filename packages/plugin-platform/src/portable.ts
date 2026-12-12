/**
 * Portable subpath entry (`@keeco/plugin-platform/portable`, phase 5d
 * 2026-10-23).
 *
 * The Node barrel (`.`) is the Cordis plugin platform — pg-backed stores,
 * module resolvers, host services. The mobile trusted bundle's chat lane
 * reaches this package ONLY for the local `RunLedgerPort` the desktop
 * personal-local composition uses for the same owner file
 * (`LocalRunLedger`): the run-facts port and the session projection
 * read `loadCorrelations`/`loadRunInputs` from it, statement for statement
 * the same SQL as the desktop. The module is Node-free (its imports are the
 * portable agent-runtime barrel seam, `@keeco/contracts`, `@keeco/harness`
 * portable symbols and one type-only BridgeRunSettlement). The bundle build
 * aliases `@keeco/plugin-platform/portable` here; Node consumers keep the
 * hub barrel.
 */
export { runLedgerKey } from './run-ledger-store.js';
export { LocalRunLedger, type LocalRunLedgerOptions } from './run-ledger-local.js';
export { HumanDecisions } from './human-decisions.js';
export { humanDecisionRoutes, type HumanDecisionRouteContext } from './human-decision-routes.js';
export * from './standard-plugin-routes.js';
export { SqlRunToolApprovalPort } from './run-tool-approvals.js';

// One installation service and state store on desktop and native mobile hosts.
export { StandardPluginService } from './standard-service.js';
export { openSqliteStandardPluginStore } from './standard-sqlite.js';
export { SqlStandardPluginStore } from './standard-store.js';
export * from './standard-types.js';
