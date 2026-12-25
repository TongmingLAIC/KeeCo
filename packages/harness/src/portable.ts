/**
 * Portable subpath entry (`@keeco/harness/portable`, phase 5d 2026-10-23).
 *
 * The Node barrel (`.`) is the full harness runtime — Cordis hosts, profile
 * loaders, sealed packages, the agent loop — all closing over Node crypto/fs/
 * path/v8. The mobile trusted bundle's chat lane reaches the harness ONLY
 * through the durable run-ledger seam (`plugin-platform`'s
 * `LocalRunLedger` and the execution-plane run-facts port): the R04
 * ownership/fence/dispatch vocabulary in `sessions.ts`, the native model
 * input identity in `model-input.ts`, and the input-continuation proof in
 * `native-input-continuation.ts`. Those three modules are Node-free (their
 * former node:crypto digest/uuid sites were ported to the shared
 * `@keeco/contracts/sha256` and `@keeco/ids` seams — byte-identical outputs),
 * import only one another plus the `runtime/session.js` TYPES, and are
 * re-exported here wholesale so no symbol list can drift from the barrel's.
 * The bundle build aliases `@keeco/harness` here; Node consumers keep the
 * full barrel.
 */
export * from './sessions.js';
export * from './model-input.js';
export * from './native-input-continuation.js';
export {
  bundleToolContract,
  declaredTool,
  verifyPluginCapabilities
} from './runtime/plugin-capabilities.js';
export { decisionRequestDigest } from './runtime/decision-protocol.js';
export type { HumanDecisionProvider, DecisionPolicy } from './runtime/decision.js';
export {
  GOAL_COMPLETION_DECISION,
  TOOL_EXECUTION_DECISION,
  toolReviewEventSeq,
  toolReviewModelRequest
} from './runtime/tool-decision-protocol.js';

export * from './runtime/decision-questions.js';
export * from './runtime/jev.js';
export * from './runtime/jev-provider.js';
