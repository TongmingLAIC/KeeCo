/**
 * @keeco/browser-use — the browser family's capability package:
 * provider registry, the service composing WP03 lifecycle + WP04 authority
 * with the Playwright driver, and the remote-provider seams. The fixed tool
 * whitelist and the plugin bundle/Cordis lifecycle live in the browser
 * builtin module (`@keeco/plugins/browser`), which composes this
 * package.
 */

export { ProviderRegistry } from './registry.js';
export {
  BrowserUseService,
  CAPACITY_OCCUPYING_STATUSES,
  type BrowserUseServiceDeps,
  type EnterpriseAttachEndpoint,
  type EnterpriseAttachResolver,
  type OpenResult,
  type RemoteNodeEntitlementResolver,
  type RunContext
} from './service.js';
export { BrowserHumanPort, type BrowserHumanPortDeps } from './human-port.js';
export {
  BrowserFrameSource,
  type BrowserFrameSourceDeps,
  type ScreencastCapableProvider
} from './frame-source.js';
export {
  preRunOpenError,
  verifyBrowserPreRun,
  type BrowserPreRunFacts,
  type PreRunCheckName,
  type PreRunCheckResult,
  type PreRunFailure,
  type PreRunVerdict
} from './pre-run.js';
export {
  TASK_PROFILE_BLOCK,
  browserTaskProfileSchema,
  flowMemoryLint,
  parseTaskProfile,
  serializeTaskProfile,
  taskFlowPreconditionKinds,
  taskFlowTakeoverTriggers,
  validateTaskFlowOffline,
  type BrowserTaskProfile,
  type FlowMemoryFinding,
  type OfflineValidationFinding,
  type OfflineValidationReport,
  type TaskProfileParseResult
} from './task-profile.js';
export {
  remoteCallSchema,
  remoteCallDigest,
  remoteCallEffect,
  remoteCallEnvelopeBinding,
  remoteCallProviderId,
  remoteOpResultSchema,
  type RemoteCall,
  type RemoteOpResult
} from './remote-codec.js';
export {
  NodeBrowserExecutor,
  RemoteBrowserProvider,
  type NodeBrowserExecutorOptions,
  type RemoteBrowserProviderOptions
} from './remote-provider.js';
export { ProviderRouter } from './router.js';

export { RemoteAttachmentBridge } from './remote-attachments.js';
