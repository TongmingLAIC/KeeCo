import './runtime/platform-node.js';
export * from './timings.js';
export * from './runtime/output-continuation.js';
/**
 * Public contract surface of `@keeco/harness` — the independently assemblable
 * DSH host. Nothing here depends on `apps/*` or on KeeCo
 * business packages; the execution plane bridges business concerns in.
 */

export * from './runtime/decision.js';
export * from './runtime/tool-decision.js';
export * from './runtime/strategy.js';
export * from './runtime/context-policy.js';
export * from './runtime/model-selection.js';
export * from './runtime/tool-failure-limit.js';

export {
  sealModelDispatchInput,
  validModelDispatchInput,
  sameModelDispatchInput,
  currentNativeModelRequest,
  nativeModelBoundary,
  validNativeModelEntry,
  validNativeInputContinuation,
  type NativeInputContinuation,
  type NativeModelBoundary,
  type NativeModelEntry,
  type ModelDispatchInput
} from './model-input.js';
export { validNativeInputSuccessor } from './native-input-continuation.js';

export {
  HarnessErrorCode,
  HarnessOperationError,
  HarnessPhase,
  sanitizeReason,
  type HarnessErrorFact,
  type ManagementOutcome,
  type ManagementResultKind
} from './errors.js';

export { generationTools, offerGenerationPorts } from './kernel-generation.js';
export { parseBundlePatch } from './bundle-patch.js';
export {
  PROFILE_COMPILER_VERSION,
  compileNativeProfile,
  configurationRevision,
  defaultDeploymentPolicy,
  digestAsset,
  composeProfileLayers,
  loadBundleLayer,
  loadPackageProfileLayers,
  parsePatchDocument,
  validateLayerPatches,
  type CompiledProfile,
  type ConfigurationRevisionRecord,
  type DeploymentPatchPolicy,
  type BundlePackageManifest,
  type ModuleResolutionProbe,
  type ProfileDiagnostic,
  type ProfileIdentity,
  type ProfileLayer,
  type ProfileLayerOrigin
} from './profile.js';

export {
  PackageStore,
  ModuleResolver,
  buildClosure,
  defaultInstallLimits,
  digestTree,
  harnessHostPeers,
  resolvePackageEntry,
  type ArchiveEntry,
  type ArchiveReader,
  type HostPeerRequirement,
  type InstallLimits,
  type InstalledContent,
  type ModuleResolverOptions,
  type PackageApproval,
  type PackageDescriptor,
  type PackageSourceKind,
  type ResolvedModule
} from './packages.js';

export {
  DrainController,
  ExecutionLease,
  GenerationAdmission,
  ScopeIdentityMap,
  mintScope,
  scopeParentOf,
  type DrainOptions,
  type DrainOutcome,
  type DrainReport,
  type ExecutionLeaseFacts,
  type ExecutionLeaseToken,
  type OwnedScope,
  type ScopeIdentity
} from './scopes.js';

export {
  HarnessGeneration,
  HarnessHost,
  harnessHostVersion,
  type GenerationEntryStatus,
  type GenerationReleaseReport,
  type GenerationSnapshot,
  type GenerationSpec,
  type GenerationState,
  type HarnessHostVersion,
  type HostDrainResult,
  type LeaseAcquireRequest
} from './host.js';

export {
  LifecycleCoordinator,
  assertRuntimeTransition,
  classifyConfigChange,
  managementIntentDigest,
  type ConfigChangeClassification,
  type ControlGate,
  type InstallationActivation,
  type LifecycleCoordinatorOptions,
  type ManagementOperationKind,
  type ManagementRequest,
  type OperationContext,
  type PersistedOperationRecord,
  type ReconciliationAction,
  type ResourceAcquisition,
  type ResourceAcquisitionRecord,
  type InstanceRuntimeState
} from './lifecycle.js';

export {
  CapabilityView,
  type CapabilityDescriptor,
  type CapabilitySideEffect,
  type CapabilityViewOptions,
  type PinnedTool,
  type SideEffectDeclarations
} from './capabilities.js';

export {
  AcceptRunInputRefusalError,
  LateWriteError,
  RunInputConflictError,
  isRunInputAccepted,
  isRunInputProcessed,
  foldInputProcessing,
  mintWriterFence,
  runInputNeedsDelivery,
  type AcceptRunInputInput,
  type AcceptRunInputRefusal,
  type AcceptRunInputResult,
  type BeginDispatchResult,
  type BridgedApprovalRecordOutcome,
  type BridgedToolApprovalRecord,
  type CallCorrelationRecord,
  cancelledFinishReceipt,
  cancelledStreamedReadReceipt,
  HOST_INTERRUPTED,
  isSessionPlanWaitIntent,
  type ToolDispatchIntent,
  type DispatchReceipt,
  type DispatchState,
  type QueuedRunClaim,
  type QueuedRunClaimRefusal,
  type ReceiptBlock,
  type RunInputConflict,
  type RunInputRecord,
  type RunInputResult,
  type RunLedgerPort,
  type RunToolApprovalPort,
  type SessionClaimInput,
  type SessionOwnershipRecord,
  type SessionRecoveryDisposition,
  type WriterClaim
} from './sessions.js';

export { sanitizeSnapshot } from './diagnostics.js';

// R06 passthrough: the Loader entry shape the plugin platform's port diffs.
// Re-exported here because @keeco/harness is the package both the profile
// compiler and the plugin-platform port already depend on.
export type { EntryOptions } from '@keeco/cordis-plugin-loader';
export * from './package-fetch.js';
export * from './package-supply.js';
export * from './package-runtime.js';

export * from './runtime/decision-questions.js';
export * from './runtime/jev.js';
export * from './runtime/jev-provider.js';
