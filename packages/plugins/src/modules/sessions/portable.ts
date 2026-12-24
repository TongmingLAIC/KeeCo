/** Session capabilities available to trusted mobile hosts. */
export * from '@keeco/session/portable';
export * from './goal-completion-evidence.js';
export {
  finishConditionSchema,
  finishWithoutCondition,
  mayFinishOnCondition,
  sessionFinishView,
  sessionProgressTools
} from './progress-tools.js';
export * from './failure-readback.js';
export * from './evidence-page.js';
export { capabilityDiscoveryTool, sessionCatalogOwnsTool } from './capability-discovery.js';
export {
  publicWebLookup,
  selectToolNames,
  toolDefinitionBytes,
  unloadedTools
} from './discovery.js';
export { sessionAttachmentReader } from './attachment-tool.js';
export { sessionHumanInputTool } from '../../libraries/catalog/human-input.js';

export { validateAgentResultIndex } from './result-index.js';

// The execution plane reads the evidence ledger through the sessions package;
// these receipt helpers must ride along or the trusted mobile bundle drops
// them and every downstream import fails to resolve.
export { memoryHistoryValue, sessionEvidenceMatchesReceipt } from './receipt.js';
export { assertSessionToolNamespace, sessionToolNamespaces } from './tool-namespace.js';
