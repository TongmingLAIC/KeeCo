/**
 * Portable subpath entry (`@keeco/agent-platform/portable`, phase 5d
 * 2026-10-23).
 *
 * The full `@keeco/agent-platform` barrel is a Node/pg closure (Pg store,
 * lifecycle/workflow services, construction coordinators). The mobile trusted
 * bundle needs exactly the first-party orchestration mode registry and its
 * catalog projection (`runtime.modes` entry) — pure descriptor data +
 * digests, Node-free since runtime-modes.ts moved to the portable contracts
 * hash. The bundle build aliases `@keeco/plugins/agents` to THIS
 * file; every Node consumer keeps the real barrels unchanged.
 */
export {
  FIRST_PARTY_ORCHESTRATION_MODES,
  buildRuntimeModeCatalog,
  modeRevision,
  nativeRuntimeModeReadiness,
  runtimeModeSelectionId,
  runtimeModesRoute,
  type OrchestrationModeDescriptor,
  type RuntimeModeCatalog,
  type RuntimeModeReadiness,
  type RuntimeModeRouteContext
} from './runtime-modes.js';
