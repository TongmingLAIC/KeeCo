/**
 * `sessions` — the shared `agent.*` / `session.*` operations.
 *
 * The module owns the model-facing surface only: exact ids, descriptions,
 * schemas, side effects, ordering and error strings. The runtime owners
 * (`GenuiService`, `SessionDelegation`, `SessionResources`, the media and
 * evidence readers) are supplied by the host through the structural ports in
 * `tools.ts`; nothing here constructs or replaces them.
 */
export * from './discovery.js';
export * from './tools.js';
export { sessionHumanInputTool } from '../../libraries/catalog/human-input.js';

export * from '@keeco/session';
export * from './evidence-page.js';
export * from './failure-readback.js';
export * from './goal-completion-evidence.js';
export {
  finishConditionSchema,
  finishWithoutCondition,
  mayFinishOnCondition,
  sessionFinishView,
  sessionProgressTools
} from './progress-tools.js';
export * from './result-index.js';

export { capabilityDiscoveryTool, sessionCatalogOwnsTool } from './capability-discovery.js';

export * from './revision-tasks.js';

export * from './receipt.js';
export { assertSessionToolNamespace, sessionToolNamespaces } from './tool-namespace.js';
