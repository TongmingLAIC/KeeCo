/**
 * Portable subpath entry (`@keeco/execution-plane/portable`, phase 5d
 * 2026-10-23).
 *
 * The Node barrel (`.`) is the integration hub — worker, Cordis plugins, pg
 * adapters, OS sandboxes. The mobile trusted bundle's chat lane needs the
 * personal-local execution composition ONLY: the model target over the
 * dispatch client, the submission resolver (ExecutionBindingAuthority), the
 * session execution port (admission → AgentRunService.submit), the SQLite run
 * facts port, the single-flight pump, the SessionAdvance/SessionScheduler
 * loop and the transient preview port. Every module below is Node-free
 * (their createHash/isDeepStrictEqual/Buffer seams were ported to the shared
 * facility seams; modelAuthorityOf lives in `model-authority.ts` over the
 * portable gateway chain). The bundle build aliases
 * `@keeco/execution-plane/portable` here; Node consumers keep the hub barrel.
 */
export {
  createPersonalLocalModelClient,
  createPersonalLocalModelTarget,
  createPersonalLocalExecutionPump,
  createPersonalLocalSessionPreviewPort,
  type PersonalLocalModelTargetOptions,
  type PersonalLocalExecutionPump,
  type PersonalLocalExecutionPumpOptions,
  type PersonalLocalSessionPreviewOptions
} from './personal-local-execution.js';
export {
  createPersonalLocalSubmissionResolver,
  createPersonalLocalSessionLoop,
  type PersonalLocalSubmissionResolverOptions,
  type PersonalLocalSessionLoopOptions
} from './personal-local-session-execution.js';
export { createAgentRunSessionExecutionPort } from './session-run-port.js';
export { SessionTitleGeneration } from './session-title-generation.js';
export {
  sessionTitleSourceSnapshot,
  sessionTitleSourceSnapshotStatements,
  type SessionTitleDispatchInput
} from './session-title-source.js';
export { createGoalCompletionPreflight } from './goal-completion-preflight.js';
export { PortableSessionTools } from './portable-session-tools.js';
export { createRunPrincipalReader } from './run-principal.js';
export { SESSION_INTERNAL_TOOLS } from './session-internal-tools.js';
// The ONE US06 live-delta → preview-frame mapping (session-messages.ts is
// Node-free: its only non-type imports are the portable agent-runtime barrel
// and the authoring creator-receipt module).
export {
  createSessionModelReceiptProjector,
  sessionModelDeltaToPreviewFrame,
  sessionModelMessageItemId,
  SessionModelMessages,
  SqlSessionMessageEvidenceSource
} from './session-messages.js';
export { hydrateSessionItems, type HydrationSources } from './session-item-hydration.js';
export { createLedgerRunFactsPort, type LedgerRunFactsOptions } from './session-run-facts.js';
export { modelAuthorityOf } from './model-authority.js';
export {
  SessionAdvance,
  EMPTY_SKILL_METADATA,
  describeSessionSkills,
  type RunFacts,
  type RunFactsPort,
  type NativeApprovalFacts,
  type SkillMetadataPort
} from './session-advance.js';
// Phase 5d enterprise lane: the device-authorization flow core (identity's
// account-connection owners + the contracts pairing schema over the platform
// URL/AbortSignal.timeout/fetch surface). Node-free — the bundle provides the
// core-js WHATWG URL and the native-timer AbortSignal.timeout twin through
// the realm standard facilities; the desktop keeps its native platform ones.
export {
  createDeviceAuthorizationFlow,
  parseDeviceAuthorization,
  authorizationOrigin,
  deviceAuthorizationInputSchema,
  deviceAuthorizationPreviewSchema,
  deviceAuthorizationIdentitySchema,
  type DeviceAuthorizationFlow,
  type DeviceAuthorizationFlowDeps,
  type AuthorizationStartOutcome,
  type AuthorizationStateOutcome,
  type ConnectionListItem,
  type RevokeOutcome,
  verifyConnectionInstance
} from './device-authorization.js';
export * from './account-connection-routes.js';
// Phase 5d enterprise lane: the connected-models registrar and the bounded
// device-model wire reader, extracted verbatim from the desktop local host so
// the mobile trusted bundle federates enterprise models through the SAME
// availability/resolution/authority/client/default-owner logic. Node-free
// (Buffer.byteLength became the shared utf8ByteLength port); the speech relay
// rows stay in the apps/api wrapper subclass, which owns the only ws transport.
export {
  DEVICE_MODEL_STREAM_TYPE,
  deviceModelErrorCode,
  readDeviceModelResponse
} from './device-model-stream.js';
export {
  LocalConnectedModels,
  isConnectedModel,
  modelCatalogRouteFailure,
  connectedIdentifierOf,
  connectedResourceSchema,
  type ConnectedModel,
  type ConnectedPrincipal,
  type ConnectedResource
} from './local-connected-models.js';

export {
  LocalConnectedSpeechModels,
  type ConnectedSpeechModelView
} from './local-connected-speech.js';

export { createSessionAttachmentReader } from './session-attachment-reader.js';
export { PortableDocumentHostAttachments } from './document-attachment-owner.js';
