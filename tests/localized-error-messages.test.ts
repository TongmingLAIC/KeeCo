import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { stringify } from 'yaml';
import {
  AccountClosureError,
  IdentityAuthorizationService,
  InvalidRolesError,
  PersonalSpaceBusyError,
  ServiceAccountService,
  assertIdentityCryptoShape
} from '@keeco/identity';
import { openIdentityDirectory } from './helpers/identity-directory.js';
import {
  NATIVE_SKILL_PRODUCER,
  PublicSkillSource,
  SkillHubError,
  inspectHubPackage
} from '@keeco/skills';
import { SkillPublicationSource } from '../packages/plugins/src/modules/skills/publication.js';
import { ModelPublicationSource } from '../packages/plugins/src/modules/model-routing/publication.js';
import { checkModelContent } from '../packages/model-gateway/src/model-content-policy.js';
import {
  currentProviderOrFail,
  validateLogicalModelBinding
} from '../packages/model-gateway/src/resolver.js';
import { QuotaGuard, createInMemoryRateWindows } from '@keeco/quota';
import {
  assertExecutableGraphPlan,
  compileSealedPlan,
  QueuedRunClaimError,
  UnsupportedContentError,
  WorkflowAgentPinAuthority,
  WorkflowRuntime
} from '@keeco/execution-plane';
import { agentStorePublisher } from '../apps/api/src/agent-store-publication.js';
import { localModelStoreAuthority } from '../apps/api/src/model-store-authority.js';
import { Context } from '@keeco/cordis';
import { MonitorService } from '@keeco/monitor';
import { ChannelError, ChannelRateLimitError, ChannelRegistry } from '@keeco/channels';
import {
  McpBoundaryError,
  McpInputDecisionMailbox,
  mcpRuntimeCapabilityStatement
} from '@keeco/protocol-mcp';
import { DocumentError } from '@keeco/document';
import {
  SqlCompositionPublicationStore,
  cordisHost,
  executionCompositionScope,
  lockProfile,
  resolveProfile
} from '@keeco/plugins';
import {
  AuthorityHandoffCoordinator,
  InMemorySessionStore,
  SessionEventReader,
  SessionItemProjection,
  SessionPreviewHub,
  buildCloudExitPlan,
  createArtifactExportChannel,
  createMemorySessionCore,
  planAccountClaim,
  unknownDocumentBoundary
} from '@keeco/session';
import { allowedSessionApplication } from './helpers/session-application.js';
import { PluginUnavailableError } from '../apps/api/src/plugin-errors.js';
import { registerA2APeersRoutes } from '../apps/api/src/a2a-peers.js';
import { registerChannelRoutes } from '../apps/api/src/channels.js';
import { registerMcpAdminRoutes } from '../apps/api/src/mcp-admin.js';
import { registerImportRoutes } from '../apps/api/src/imports.js';
import { registerGatewayAdminRoutes } from '../apps/api/src/gateway-admin.js';
import { registerServiceAccountRoutes } from '../apps/api/src/service-accounts.js';
import {
  PluginHttpError,
  allowedQuery,
  assertTenantContext,
  idempotencyKey,
  pluginFail,
  pluginProblem,
  readJsonObjectBody
} from '../apps/api/src/plugin-http.js';
import { registerPluginPlatformRoutes } from '../apps/api/src/plugin-platform.js';
import { CordisNativeManagement } from '../apps/api/src/cordis-native-management.js';
import { registerPluginCompositionPublicationRoutes } from '../apps/api/src/plugin-composition-publications.js';
import { registerHarnessLifecycleStatusRoutes } from '../apps/api/src/plugin-harness-status.js';
import { registerRuntimeModeRoutes } from '../apps/api/src/runtime-modes.js';
import { registerUIPluginState } from '../apps/api/src/ui-plugin-state.js';
import { sessionMeetings } from '../apps/api/src/session-meetings.js';
import { registerSessionEventRoutes } from '../apps/api/src/session-events.js';
import {
  fetchConsoleGraph,
  memoryConsoleGraphEndpoint
} from '../apps/api/src/memory-library-console-graph.js';
import { mountInteractionServices } from '../apps/api/src/web/interaction-services.js';
import { registerGatewayRoutes } from '../apps/api/src/gateway.js';
import { registerSelfGatewayRoutes } from '../apps/api/src/self-gateway.js';
import {
  nativeGatewayInference,
  registerNativeMediaRoutes
} from '../apps/api/src/gateway-native.js';
import { registerNativeVideoRoutes } from '../apps/api/src/gateway-video.js';
import { registerModelCatalogRoutes } from '../apps/api/src/model-catalog.js';
import {
  invalidBody,
  invalidQuery,
  parseBody,
  requireQueryId,
  sendCatalogError
} from '../apps/api/src/model-catalog-http.js';
import {
  assertGatewayKeyAddress,
  assertGatewayKeyScope,
  gatewayKeyScopeAllows
} from '../apps/api/src/gateway-key-policy.js';
import { registerAgentPlatformRoutes } from '../apps/api/src/agent-platform.js';
import { registerAgentConstructionRoutes } from '../apps/api/src/agent-construction.js';
import { registerAgentCandidateEvidenceRoutes } from '../apps/api/src/agent-candidate-evidence.js';
import { registerRunRoutes } from '../apps/api/src/runs.js';
import { registerWorkflowRoutes } from '../apps/api/src/workflows.js';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';
import {
  InMemoryPluginPlatformStore,
  PluginPlatformError,
  PluginPlatformService,
  SqlPluginOwnerStore,
  StandardPluginError,
  StandardPluginRefusal,
  StandardPluginService,
  assertCompatiblePeers,
  assertValidDigest,
  assertValidVersion,
  controlPluginInstallationRoute,
  lockDependencies,
  pluginCordisInventoryRoute,
  standardPluginRefusal,
  PluginActivationCleanupError,
  validateArchiveEntries,
  type PluginInstallationRecord,
  type PluginOwnerStore,
  type PluginPackageRecord,
  type StandardPluginRouteContext
} from '@keeco/plugin-platform';
import {
  ArtifactService,
  InMemoryArtifactMetaStore,
  InMemoryBlobStore,
  MaterialTransfer
} from '@keeco/artifacts';
import {
  MCP_SCHEMA,
  PLUGIN_SCHEMA,
  InMemoryImportStore,
  agentPluginToManifest,
  assembleManifestPackage,
  exportAgentPluginPackage,
  importManifestPackage,
  inspectEcosystemBundle,
  inspectImport,
  bindManifestDependencies,
  manifestToAgentPlugin,
  matchManifestDependency,
  parseAgentPluginMcp,
  parseAgentPluginPackage,
  parseDshMarketIndex,
  parseDshRelease,
  dshInstallSource,
  parseMcpServer,
  parseSkillBundle,
  readAgentPluginDirectory,
  toBundlePackageSupply,
  toStandardPackageSupply
} from '@keeco/imports';
import { manifestPackageSupply } from '@keeco/imports/local-preview';
import { parseManifest } from '@keeco/imports/manifest';
import { ExternalContentScanner } from '@keeco/plugin-platform/resources';
import {
  ObjectStoreError,
  S3ObjectStore,
  StorageEngineError,
  assertStoreKey
} from '@keeco/storage';
import { parseAgentSkill, parseStandaloneSkillPackage } from '@keeco/imports';
import { SyncWatermarkWindow, decodeCursor, normalizeSyncSelection } from '@keeco/session';
import { AutomationDispatcher, nextOccurrence } from '@keeco/automation';
import { FakeKnowledgeEngine, RagflowKnowledgeEngine } from '@keeco/knowledge';
import {
  decodePluginFiles,
  decodeCodeArchive,
  stripCodeArchivePackage
} from '@keeco/plugin-platform/composition';
import { DeviceTrustError, directoryStorage } from '@keeco/identity';
import {
  PeerSessionScopeSchema,
  appStoreManifestSchema,
  appStoreStringListSchema,
  appStoreUsageInvestigationSchema,
  assetLocalization,
  authoringExecutionSchema,
  authorizationEvidenceSchema,
  createCapabilityIndex,
  createSessionCatalogRanker,
  declaredProviderSchema,
  managedConnectionSchema,
  outerRunSubmitSchema,
  parsePluginPackageMetadata,
  pluginCapabilityRequirementsSchema,
  pluginClientRequirementsSchema,
  pluginDeclarationSchema,
  pluginPackagePathSchema,
  pluginRuntimeMetadataSchema,
  profileBundleManifestPath,
  profileBundlePackageName,
  projectFileGlobSchema,
  readGatewayKeyTransferCode,
  researchSourceSchema,
  sessionConnectorSelectionSchema,
  sessionContentSnapshotSchema,
  sessionPlanCall,
  sessionProcessEventPayloadSchema,
  systemRecordActions
} from '@keeco/contracts';
import { mobileDevicePayloads } from '@keeco/contracts/mobile-device';
import {
  mergeBundleDeclaration,
  parseBundlePatch,
  readBundleDeclaration
} from '../packages/harness/src/bundle-patch.js';
import {
  compileNativeProfile,
  composeProfileLayers,
  validateLayerPatches
} from '../packages/harness/src/profile-core.js';
import {
  DocumentContentStore,
  HostTokenSigner,
  InMemoryDocumentStore,
  InvocationError,
  LegacyDocumentImportError,
  documentDigest,
  documentHandoffState,
  importLegacyDocumentHistory,
  zeroInvocationScope
} from '@keeco/document';
import { identityAliases } from '../packages/document/src/identity-aliases.js';
import { legacyDocumentHistory } from '../packages/document/src/legacy-index.js';
import {
  ImageValidationError,
  OfficeArgumentError,
  OfficeServiceError,
  conflict,
  idempotencyConflict,
  invalidRequest,
  notFound,
  parseInvocation,
  reviewScope,
  validateImage
} from '@keeco/office';
import { pptxInspectionWindow, wordInspectionWindow } from '@keeco/office/portable';
import { assertModelOperationSchema } from '../packages/contracts/src/model-operation-schema.js';
import { createUtf8StreamDecoder } from '../packages/contracts/src/utf8.js';
import { sha256BytesHex } from '@keeco/contracts/sha256';
import {
  ModelServiceCatalog,
  modelServiceDirectory
} from '../packages/contracts/src/omniroute/model-service-setup.js';
import {
  DeviceEventSequencer,
  DeviceHostServer,
  DeviceSession,
  assertDeviceCapabilities,
  attachGatewayLink,
  parseDeviceLine,
  type DeviceCapabilities
} from '../apps/device-host/src/index.js';
import {
  InMemorySyncOutboxStore,
  SyncOutbox,
  SyncReplica
} from '../packages/plugins/src/edge/index.js';
import { validateSessionTool } from '../packages/plugins/src/composition/session-policy.js';
import { resolvePluginStdioContributions } from '../packages/plugins/src/composition/stdio-contributions.js';
import { HostBundleOwner } from '../packages/plugins/src/composition/host-bundle-owner.js';
import { optionalProvider } from '../packages/plugins/src/libraries/provider.js';
import { linkFactory } from '../packages/plugins/src/modules/starmap/host.js';
import { capabilityDiscoveryTool } from '../packages/plugins/src/modules/sessions/capability-discovery.js';
import { interactionNativeTools } from '../packages/plugins/src/modules/interactions/tools.js';
import { createDesktopTencentMeetingPlugin } from '../packages/plugins/src/modules/tencent-meeting/host/device.js';
import { createMemoryServerHost } from '../packages/plugins/src/modules/memory/host/server.js';
import { RepositoryPushStore } from '../packages/plugins/src/libraries/repository/repository-push-store.js';
import { buildPluginTarget } from '../packages/plugins/src/compatibility/dsh/client-target.js';
import { identityProof } from '../packages/plugins/src/libraries/community/identity.js';
import {
  PortableDocumentHostAttachments,
  createSessionAttachmentReader
} from '../packages/execution-plane/src/portable.js';
import { rethrowNativeToolError } from '../packages/execution-plane/src/harness/tools.js';
import {
  ToolCallId,
  createToolResultMessage,
  createUserMessage
} from '@keeco/harness/runtime/types';
import type {
  StreamChunk,
  GenerateOptions,
  LlmResolvedModelInfo,
  LlmModelInfo
} from '@keeco/harness/runtime/types';
import type { AgentRegistry } from '@keeco/harness/runtime/agent';
import {
  CredentialError,
  InMemoryCredentialStore,
  createCredentialsPlugin,
  credentialKey
} from '@keeco/credentials';
import {
  ConnectionsService,
  SqlConnectionCoreStore,
  TEST_CONNECTOR_ID,
  createConnectionsPlugin,
  createHostFactsPlugin,
  createHttpRequestConnector,
  createInMemoryTestConnector,
  parseLegacyConnectionRecord,
  personalHostFacts,
  resolvePublicAddress
} from '@keeco/connections';
import { composeToolCatalog } from '../packages/plugins/src/modules/catalog.js';
import { runOfficeCompute } from '../packages/office/src/compute.js';
import { customMcpSupply } from '../apps/api/src/custom-mcp-connector.js';
import { registerArtifactRoutes } from '../apps/api/src/artifacts.js';
import { registerConnectionTransportRoutes } from '../apps/api/src/connection-transport.js';
import { registerDelegationViewRoutes } from '../apps/api/src/delegation-view.js';
import {
  createDelegationTargetResolver,
  createHttpDelegationTransport,
  registerDelegationTransportRoutes
} from '../apps/api/src/delegation-transport.js';
import { registerOutboundEnrollmentRoutes } from '../apps/api/src/outbound-enrollment.js';
import { DesktopAgentRpc } from '../packages/plugins/src/modules/external-agents/desktop-rpc.js';
import { transactionScope } from '../packages/storage/src/engine.js';
import { runtimeGraph } from '../packages/plugin-platform/src/runtime-capabilities.js';
import { assertRuntimeDependencies } from '../packages/plugin-platform/src/runtime-capabilities.js';
import {
  InMemoryNotificationStore,
  NotificationError,
  NotificationService,
  SqlNotificationStore,
  validateCreateNotification
} from '@keeco/notification-service';
import { registerNotificationRoutes } from '../packages/plugins/src/modules/notifications/host/routes.js';
import { createDataQueryTarget } from '../packages/plugins/src/modules/data/target.js';
import { createBrowserUseToolAccess } from '@keeco/plugins/browser';
import { BrowserHumanPort, BrowserUseService } from '@keeco/browser-use';
import { ComputerUseService } from '@keeco/computer-use';
import { AgentPublicationSource } from '../packages/plugins/src/modules/agents/publication.js';
import mobileRuntimeContribution from '../packages/plugins/src/modules/agents/contributions/mobile.runtime.js';
import { assembleMobileProfiles } from '../apps/mobile/host/trusted-plugin-registry.js';
import { assembleMobileRuntime } from '../apps/mobile/host/trusted-runtime.js';
import {
  InMemoryInteractionStore,
  InteractionAuthority,
  LeaseManager
} from '@keeco/interaction-runtime';
import { FAKE_AUTHORITY_ACCOUNT, FakeAuthoritySource } from './interaction/helpers/browser-site.js';
import { activateAction, makeSpec, testScope } from './interaction/helpers/fixtures.js';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, SecretsError, generateMasterKey } from '@keeco/secrets';
import { MAX_LOGO_BYTES, normalizeAndValidateProfile, validateAsset } from '@keeco/branding';
import { admitMedia, defaultMediaLimits } from '@keeco/interaction-runtime';
import {
  validateMobileNativeOperationPayload,
  validateMobileNativePayload,
  validateMobileNativeRequestEnvelope
} from '@keeco/contracts/mobile-native-bridge';
import { finishRefusal } from '../packages/execution-plane/src/harness/conditional-finish.js';
import { createMobileShellHost } from '../apps/mobile/host/shell-host.js';
import { createMobileHttpPendingWriter } from '../apps/mobile/src/index.js';
import {
  ExecutionPublicationService,
  LiveExecutorRegistry,
  RunCompositionAdmissionError,
  MachinePrincipalError,
  ModelAuthorityError,
  PluginExecutionTarget,
  accountProofForPrincipal,
  assertBoundApplicationSources,
  assertBoundGraph,
  buildExecutionBinding,
  createPluginTarget,
  createRunHistoryReader,
  driverTranscriptDigest,
  modelForBoundCall,
  modelSemanticDigest,
  principalOfAcpHostGrant,
  principalOfMachineCredential,
  IsolatedProcessTarget,
  probePlatformIsolation,
  referenceOfRun,
  type BoundGraph,
  type BoundModel,
  type DriverState,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type ExecutionPublication,
  type ExecutionPublicationStore,
  type RunRecord
} from '@keeco/agent-runtime';
import {
  compileGraphPlan,
  compileGraphSource,
  graphNodeRequestKey,
  graphSequenceCallKey,
  graphStructureDiagnostics,
  verifyGraphPlan
} from '@keeco/agent-runtime/graph';
import {
  AcceptRunInputRefusalError,
  LateWriteError,
  RunInputConflictError,
  type CallCorrelationRecord
} from '@keeco/harness';
import { assertNever } from '../packages/harness/src/runtime/values.js';
import {
  ConnectorToolTarget,
  HarnessBootstrap,
  MissingSessionPersistenceError,
  WorkflowTaskTarget,
  agentPinAuthorityOf,
  archivedWorkerCapabilitySources,
  assembleExecutionTargets,
  createBridgedRunRouter,
  createPersonalLocalModelClient,
  registerTrustedSection,
  decideRunApprovalRoute,
  getRunApprovalModeRoute,
  listRunApprovalsRoute,
  modelAuthorityOf,
  modelPublicationResolver,
  resolveSessionConnectors,
  runApprovalRoutes,
  setRunApprovalModeRoute,
  skillPublicationResolver,
  toolResultToReceiptFacts,
  type RunApprovalRouteContext
} from '@keeco/execution-plane';
import {
  AgentPlatformError,
  compileRuntimePackage,
  decodeCandidateConfigurationSnapshot,
  decodePackageManifest,
  decodeValidationEvidenceSnapshot,
  normalizeInstallationConfiguration,
  releaseDigest
} from '@keeco/agent-platform';
import {
  CatalogError,
  GatewayAccess,
  GatewayAuthError,
  GatewayKeyError,
  GatewayKeyService,
  GovernedGatewayKeyService,
  InMemoryGatewayApiKeyStore,
  InMemoryGatewayKeyAuditLog,
  InMemoryGatewayKeyTransactor,
  InMemoryGovernedKeyStore,
  InMemoryModelCatalogStore,
  MODEL_DESCRIPTOR_PRODUCER,
  ModelCatalogService,
  ModelDescriptorRevisionService,
  ModelPublicationRevisionService,
  NativeRouteScheduler,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  VideoJobError,
  createMeteredModelClient,
  createModelProviderFetch,
  createNativeModelCall,
  createOwnProviderRoute,
  createTracedModelClient,
  gatewaySecurityPolicySchema,
  invalidModelCatalogRequest,
  listOwnProvidersRoute,
  modelCheckRoute,
  nativeRouteCandidates,
  readProtocolRouteGraph,
  readProviderMedia,
  readModelContentPolicy,
  readPublicProviderOutput,
  resolveAuthorizedModel,
  resolveAuthorizedModelById,
  resolveNativeBinding,
  updateOwnModelRoute,
  updateOwnProviderRoute,
  validateAuthorizedModelBinding,
  validateDescriptorCapabilities,
  validateNativeBinding,
  type GatewayActor,
  type GatewayServiceAccountGrant,
  type ModelCatalogRouteContext,
  type ModelCheckRouteContext,
  type ProviderInput
} from '@keeco/model-gateway';
import { SkillError, SkillHubClient, SkillService, InMemorySkillStore } from '@keeco/skills';
import {
  AsrProviderError,
  parseDashScopeMessage,
  parseOpenAICompatibleMessage,
  parseXfyunRTASRMessage
} from '@keeco/asr';
import { RedisNamespace, connectRedis, createRateLimiter } from '@keeco/redis';
import { parseZip, zipFromParts } from '@keeco/zip/node';
import {
  LEGACY_IMPORT_CLI_USAGE,
  asRequiredTimestamptz,
  asTextArray,
  parseLegacyImportCliArgs
} from '@keeco/model-gateway';
import { traceArchiveKey } from '@keeco/traces';
import { runsCommand } from '../apps/cli/src/runs.js';
import { parseLegacyArchiveCliArgs } from '@keeco/traces';
import { parseLegacyUsageImportCliArgs } from '@keeco/usage';
import { ConversationGroupStore } from '@keeco/dsh-conversation-core';
import { JsonDomainError, jsonDomainDeepEqual } from '@keeco/contracts/json-domain';
import { validateDelegationResult } from '@keeco/session';
import {
  createMobileDrafts,
  createMobilePrivateFileStore,
  createMobileReadSurface,
  resolveMobileEntry,
  resolveMobileTier
} from '../apps/mobile/src/index.js';
import Schema from '@keeco/schemastery';
import { agendaTools } from '@keeco/plugins/agenda';

import { RouteError } from '@keeco/contracts/host-route';
import {
  AGENT_IDS,
  PLATFORM_REQUIREMENTS,
  PLUGIN,
  PRINCIPAL,
  SCOPE,
  VIEW_A,
  bindingOf,
  claimRun,
  digest,
  harnessPluginExecutor,
  makeAuthority,
  refusalOf,
  releaseView,
  skillView,
  submit,
  wireProbeCommand,
  SKILL_IDS
} from './execution-binding/fixtures.js';
import {
  LifecycleCoordinator,
  assertRuntimeTransition,
  classifyConfigChange,
  PackageStore,
  ModuleResolver,
  buildClosure,
  digestTree,
  resolvePackageEntry,
  acquirePluginPackage,
  readPackageTar,
  fetchPackageBytes,
  readInstalledPackage,
  sealPortablePackage,
  portablePackageFiles,
  preparePackageRuntime,
  type ControlGate,
  type ManagementRequest,
  type ManagementOutcome,
  type PackageApproval
} from '@keeco/harness';
import {
  resolveRetryPolicy,
  BlockAssembler,
  AssistantStreamAccumulator,
  expandAssistantStream,
  LlmError,
  LlmRuntime,
  LlmAdapter
} from '@keeco/harness/runtime/models';
import {
  SystemPrompt,
  renderPrompt,
  renderContextSections,
  TOOL_ORDER_REST,
  type PromptAssembly
} from '@keeco/harness/runtime/context';
import {
  ToolRuntime,
  ToolExecutionError,
  JsonSchemaError,
  ToolNotFoundError,
  ToolOutputError,
  assertSupportedJsonSchema,
  assertObjectJsonSchema,
  validateArgs,
  defineTool,
  type ToolDefinition
} from '@keeco/harness/runtime/tools';
import { createScope } from '@keeco/harness/runtime/scope';
import {
  turnBoundaryProjectionDefinition,
  inboxProjectionDefinition,
  AgentLoop
} from '@keeco/harness/runtime/agent-loop';
import { SessionId } from '@keeco/harness/runtime/session';
import { configSchema, selectApplicationStorage, PlatformPluginConfiguration } from '@keeco/config';
import {
  resolveOutputAllowance,
  validateEmbeddingResponse,
  createEmbeddingClient,
  translateProtocolRequest,
  translateProtocolResult,
  validateVideoInput,
  videoTaskPath,
  parseVideoObservation
} from '@keeco/model-adapters';
import { prepareMultimodalEmbeddingRequest } from '../packages/model-adapters/src/providers/multimodal-embeddings.js';
import { parseDesktopArgs, DesktopBootstrapError } from '../apps/desktop/src/config-bootstrap.js';
import { OsKeyVault, type SafeStorageLike } from '../apps/desktop/src/vault.js';
import { runPackageProcess } from '../packages/harness/src/package-process.js';
import { mountAccountProvider, readDisabledConnectionModules } from '@keeco/connections';
import { GraphWaitInteractions } from '@keeco/execution-plane';
import { create as createTar } from 'tar';
import { mkdir, symlink } from 'node:fs/promises';
import { preparedGeneration, stubResolver } from './fixtures/dsh-run-path/helpers.js';
import { baseNode, definition, edge, end, start } from './helpers/graph-driver-fixtures.js';
import { verifyDriverInstallation } from '../packages/plugins/src/modules/computer/cua/src/verify.js';
import { desktopProtocol } from '../packages/plugins/src/modules/external-agents/desktop-protocols.js';
import { nativeFinalizationRefusal } from '../packages/execution-plane/src/harness/plan-progress.js';
import { runtimeReminders } from '../packages/execution-plane/src/harness/runtime-notices.js';
import { lookupReminder } from '../packages/execution-plane/src/harness/lookup.js';
import { agentMessageOfRun } from '../packages/protocol-a2a/src/mapping.js';
import { WebSearchError } from '@keeco/websearch';
import {
  A2AOutboundClosedError,
  A2AOutboundConflictError,
  A2AOutboundNotOwnedError,
  A2APeerCredentialConflictError,
  A2AUnknownPeerError
} from '@keeco/protocol-a2a';
import { NodeBrokerClient, NodeCapabilitiesCache } from '@keeco/interaction-node';
import { modelRouteParameterProfilesSchema } from '@keeco/contracts/omniroute/model-parameters';

const apps: FastifyInstance[] = [];
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const close of closers.splice(0).reverse()) await close();
});

const CHINESE = /[\u3400-\u9fff]/u;
const DIGEST = `sha256:${'a'.repeat(64)}`;

function makeApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  apps.push(app);
  return app;
}

function assertChineseError(
  body: { error?: { code?: string; message?: string } | string },
  code: string
): void {
  expect(typeof body.error).toBe('object');
  const error = body.error as { code?: string; message?: string };
  expect(error.code).toBe(code);
  expect(error.message).toMatch(CHINESE);
}

function assertChineseProblem(
  body: { code?: string; title?: string; detail?: string },
  code: string
): void {
  expect(body.code).toBe(code);
  expect(body.title).toMatch(CHINESE);
  expect(body.detail).toMatch(CHINESE);
}

function packageRecord(overrides: Partial<PluginPackageRecord> = {}): PluginPackageRecord {
  return {
    id: 'pkg-1',
    tenantId: 't1',
    sourceNamespace: 'community',
    packageKey: 'weather',
    version: '1.0.0',
    digest: DIGEST,
    kind: 'tool',
    trust: 'untrusted',
    manifest: {},
    dependencies: [],
    status: 'available',
    createdAt: new Date(0).toISOString(),
    ...overrides
  };
}

describe('plugin-platform localized messages', () => {
  it('localizes digest, version and archive validation', async () => {
    expect(() => assertValidDigest('not-a-digest')).toThrow(/sha256/);
    expect(() => assertValidDigest('not-a-digest')).toThrow(CHINESE);
    expect(() => assertValidVersion('latest')).toThrow('version 必须是显式的 semver');

    const cases: string[][] = [
      Array.from({ length: 10_001 }, (_, index) => `file-${index}.txt`),
      ['a'.repeat(513)],
      ['/absolute.txt'],
      ['a\\b.txt'],
      ['C:/drive.txt'],
      ['../escape.txt'],
      ['a//b.txt'],
      ['Readme.txt', 'readme.txt']
    ];
    for (const names of cases) {
      expect(() => validateArchiveEntries(names)).toThrow(PluginPlatformError);
      expect(() => validateArchiveEntries(names)).toThrow(CHINESE);
    }
  });

  it('localizes peer, dependency and runtime-capability failures', async () => {
    const peers: Array<Record<string, unknown>> = [
      { peerDependencies: 'invalid' },
      { peerDependencies: {}, peerDependenciesMeta: 'invalid' },
      { peerDependencies: { cordis: 'not a range' } },
      { peerDependencies: { cordis: '^4.0.0' } }
    ];
    for (const manifest of peers) {
      expect(() => assertCompatiblePeers(packageRecord({ manifest }), { cordis: '3.0.0' })).toThrow(
        CHINESE
      );
    }

    const missing = await lockDependencies(
      {
        findPackageVersion: async () => undefined,
        listPackages: async () => []
      },
      't1',
      packageRecord({
        dependencies: [{ sourceNamespace: 'community', packageKey: 'missing' }]
      })
    ).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(PluginPlatformError);
    expect(String((missing as Error).message)).toMatch(CHINESE);

    const cycleError = await lockDependencies(
      {
        findPackageVersion: async (_tenant, ns, key) =>
          packageRecord({
            id: `pkg-${key}`,
            sourceNamespace: ns,
            packageKey: key,
            version: '1.0.0',
            dependencies: [
              { sourceNamespace: ns, packageKey: key === 'a' ? 'b' : 'a', version: '1.0.0' }
            ]
          }),
        listPackages: async () => []
      },
      't1',
      packageRecord({
        sourceNamespace: 'community',
        packageKey: 'a',
        dependencies: [{ sourceNamespace: 'community', packageKey: 'b', version: '1.0.0' }]
      })
    ).catch((error: unknown) => error);
    expect(cycleError).toBeInstanceOf(PluginPlatformError);
    expect((cycleError as PluginPlatformError).code).toBe('plugin_dependency_cycle');
    expect(String((cycleError as Error).message)).toMatch(CHINESE);

    const conflictError = await lockDependencies(
      {
        findPackageVersion: async (_tenant, ns, key, version) =>
          packageRecord({
            id: `pkg-${key}-${version}`,
            sourceNamespace: ns,
            packageKey: key,
            version,
            dependencies: []
          }),
        listPackages: async () => []
      },
      't1',
      packageRecord({
        dependencies: [
          { sourceNamespace: 'community', packageKey: 'shared', version: '1.0.0' },
          { sourceNamespace: 'community', packageKey: 'shared', version: '2.0.0' }
        ]
      })
    ).catch((error: unknown) => error);
    expect(conflictError).toBeInstanceOf(PluginPlatformError);
    expect((conflictError as PluginPlatformError).code).toBe('plugin_dependency_conflict');
    expect(String((conflictError as Error).message)).toMatch(CHINESE);

    const graph = runtimeGraph([]);
    expect(() => assertRuntimeDependencies(graph, 'missing')).not.toThrow();
    expect(() =>
      assertRuntimeDependencies(
        {
          providers: [],
          dependencies: [
            {
              installationId: 'ins-1',
              requires: { kind: 'application', id: 'projects.list', version: '^1.0.0' },
              provider: null,
              issue: 'missing'
            }
          ],
          blocked: new Set(),
          live: new Set()
        } as never,
        'ins-1'
      )
    ).toThrow(CHINESE);
  });

  it('localizes base64 upload and notification validation', async () => {
    expect(() => decodePluginFiles([{ path: 'a.txt', contentBase64: 'not base64!' }])).toThrow(
      CHINESE
    );

    const valid = {
      tenantId: 'tenant-a',
      userId: 'user-a',
      title: 'Title',
      body: '',
      level: 'info',
      actionLabel: '',
      actionRoute: ''
    };
    const invalid: Array<Record<string, unknown>> = [
      { sourceKey: '   ' },
      { title: '   ' },
      { level: 'fatal' },
      { body: 'x'.repeat(2001) },
      { actionLabel: 'x'.repeat(41) },
      { actionRoute: 'x'.repeat(513) }
    ];
    for (const overrides of invalid) {
      expect(() => validateCreateNotification({ ...valid, ...overrides })).toThrow(CHINESE);
    }

    const store = new InMemoryNotificationStore();
    const service = new NotificationService(store);
    await expect(service.markRead('tenant-a', 'user-a', '   ')).rejects.toMatchObject({
      code: 'notification_invalid',
      message: expect.stringMatching(CHINESE)
    });
    await expect(service.list('', 'user-a', 10)).rejects.toMatchObject({
      code: 'notification_invalid',
      message: expect.stringMatching(CHINESE)
    });
    await expect(service.markRead('tenant-a', 'user-a', 'missing-id')).rejects.toMatchObject({
      code: 'notification_not_found',
      message: expect.stringMatching(CHINESE)
    });
  });

  it('localizes plugin platform service lifecycle failures', async () => {
    const store = new InMemoryPluginPlatformStore();
    const service = new PluginPlatformService(store);
    const pkg = await service.registerPackage({
      tenantId: 't1',
      sourceNamespace: 'community',
      packageKey: 'weather',
      version: '1.0.0',
      digest: DIGEST,
      kind: 'tool'
    });
    await expect(
      service.registerPackage({
        tenantId: 't1',
        sourceNamespace: 'community',
        packageKey: 'weather',
        version: '1.0.0',
        digest: DIGEST,
        kind: 'tool'
      })
    ).rejects.toMatchObject({ code: 'plugin_conflict', message: expect.stringMatching(CHINESE) });

    await expect(
      service.install({
        tenantId: 't1',
        packageId: pkg.id,
        scopeKind: 'user',
        idempotencyKey: 'install-1'
      })
    ).rejects.toMatchObject({
      code: 'plugin_invalid_state',
      message: expect.stringMatching(CHINESE)
    });

    const first = await service.install({
      tenantId: 't1',
      packageId: pkg.id,
      scopeKind: 'tenant',
      idempotencyKey: 'install-2'
    });
    await expect(
      service.install({
        tenantId: 't1',
        packageId: pkg.id,
        scopeKind: 'tenant',
        idempotencyKey: 'install-3'
      })
    ).rejects.toMatchObject({ code: 'plugin_conflict', message: expect.stringMatching(CHINESE) });

    await expect(
      service.enable('t1', first.installation.id, first.installation.controlVersion + 99)
    ).rejects.toMatchObject({ message: expect.stringMatching(CHINESE) });

    await expect(service.enable('t1', 'missing-id', 1)).rejects.toMatchObject({
      code: 'plugin_not_found',
      message: expect.stringMatching(CHINESE)
    });

    const fresh = await service.registerPackage({
      tenantId: 't1',
      sourceNamespace: 'community',
      packageKey: 'fresh',
      version: '1.0.0',
      digest: `sha256:${'b'.repeat(64)}`,
      kind: 'tool'
    });
    const freshInstall = await service.install({
      tenantId: 't1',
      packageId: fresh.id,
      scopeKind: 'tenant',
      idempotencyKey: 'install-fresh'
    });
    await expect(
      service.enable('t1', freshInstall.installation.id, freshInstall.installation.controlVersion)
    ).rejects.toMatchObject({
      code: 'plugin_untrusted_activation',
      message: expect.stringMatching(CHINESE)
    });
  });
});

const MODEL_FACTS = {
  identifier: 'org/model.v1',
  modelCatalogId: 'mdc_catalog0001',
  routeId: 'rte_route000001',
  providerId: 'prv_provider0001',
  routeProtocol: 'openai.chat',
  upstreamModelId: 'upstream',
  providerBaseUrl: 'https://provider.example/v1'
};

const validModel = (overrides: Partial<Omit<BoundModel, 'semanticDigest'>> = {}): BoundModel => {
  const facts = { ...MODEL_FACTS, ...overrides };
  return { ...facts, semanticDigest: modelSemanticDigest(facts) };
};

const validAgent = {
  agentId: AGENT_IDS.agentId,
  installationId: AGENT_IDS.installationId,
  installationVersion: 2,
  releaseId: AGENT_IDS.releaseId,
  revisionId: AGENT_IDS.revisionId,
  revisionDigest: digest(1),
  candidateId: AGENT_IDS.candidateId,
  candidateDigest: digest(2),
  behaviorDigest: digest(3),
  decisionId: AGENT_IDS.decisionId,
  compilerVersion: 'harness-compiler/1'
};

function minimalBindingInput() {
  return {
    principal: PRINCIPAL,
    agent: null,
    model: null,
    tools: [],
    skills: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  };
}

function boundGraph(overrides: Partial<BoundGraph> = {}): BoundGraph {
  return {
    version: 'execution-graph/v1',
    planDigest: digest(1),
    definitionDigest: digest(2),
    artifactRevisionDigest: digest(3),
    models: [{ dependencyId: 'dep_model001', revisionDigest: digest(4), model: validModel() }],
    nodes: [{ nodeId: 'node_model01', dependencyId: 'dep_model001' }],
    ...overrides
  };
}

describe('localized execution binding validation', () => {
  it('localizes account proof and machine principal minting', () => {
    expect(() => accountProofForPrincipal(undefined, 'user', 'http-device')).toThrow(CHINESE);
    for (const value of [null, 'x', { kind: 'account-session', accountId: 'acct_1' }]) {
      expect(() => accountProofForPrincipal(value, 'user', 'http-session')).toThrow(CHINESE);
    }
    expect(() => accountProofForPrincipal('x', 'service', 'http-session')).toThrow(CHINESE);
    expect(() =>
      accountProofForPrincipal(
        { kind: 'account-session', accountId: 'acct_1', sessionId: '' },
        'user',
        'http-session'
      )
    ).toThrow(CHINESE);
    expect(() =>
      accountProofForPrincipal(
        { kind: 'account-session', accountId: '', sessionId: 'sess_1' },
        'user',
        'http-session'
      )
    ).toThrow(CHINESE);
    expect(() =>
      accountProofForPrincipal(
        { kind: 'device-resource', accountId: 'acct_1', deviceId: 'dev_1', generation: 0 },
        'user',
        'http-device'
      )
    ).toThrow(CHINESE);
    expect(
      accountProofForPrincipal(
        { kind: 'account-session', accountId: 'acct_1', sessionId: 'sess_1' },
        'user',
        'http-session'
      )
    ).toEqual({ kind: 'account-session', accountId: 'acct_1', sessionId: 'sess_1' });

    const ceiling = {
      scopes: [] as string[],
      endpointScope: [] as string[],
      modelScope: [] as string[],
      workspaceScope: [] as string[],
      ipAllowlist: [] as string[]
    };
    const credential = (overrides: Record<string, unknown> = {}) => ({
      subjectKind: 'service' as const,
      subjectId: 'svc_account001',
      tenantId: SCOPE.tenantId,
      credentialId: 'cred_0000001',
      authenticationMethod: 'http-api-key' as const,
      credentialScopes: {},
      account: { id: 'svc_account001', status: 'active', ...ceiling },
      ...overrides
    });
    const minted = principalOfMachineCredential(credential() as never, SCOPE);
    expect(minted.subject).toEqual({ kind: 'service', id: 'svc_account001' });
    expect(minted.source).toBe('http-api-key');
    expect(minted.machine?.credentialRef).toBe('cred_0000001');
    const mintCases = [
      credential({ subjectKind: 'user' }),
      credential({ account: { id: 'other', status: 'active', ...ceiling } }),
      credential({ account: { id: 'svc_account001', status: 'disabled', ...ceiling } }),
      credential({ tenantId: 'other-tenant' }),
      credential({ credentialId: '' }),
      credential({
        account: {
          id: 'svc_account001',
          status: 'active',
          ...ceiling,
          workspaceScope: ['other-workspace']
        }
      }),
      credential({
        account: { id: 'svc_account001', status: 'active', ...ceiling, scopes: [''] }
      })
    ];
    for (const input of mintCases) {
      expect(() => principalOfMachineCredential(input as never, SCOPE)).toThrow(CHINESE);
      expect(() => principalOfMachineCredential(input as never, SCOPE)).toThrow(
        MachinePrincipalError
      );
    }

    const grant = (overrides: Record<string, unknown> = {}) => ({
      subject: { kind: 'service' as const, id: 'svc_account001' },
      tenantId: SCOPE.tenantId,
      grantRef: 'grant_0000001',
      scopeCeiling: null,
      ...overrides
    });
    expect(principalOfAcpHostGrant(grant() as never, SCOPE).source).toBe('acp-host-grant');
    const grantCases = [
      grant({ tenantId: 'other-tenant' }),
      grant({ grantRef: '' }),
      grant({ subject: { kind: 'user', id: 'usr_1' }, scopeCeiling: ceiling }),
      grant({ scopeCeiling: { ...ceiling, workspaceScope: ['other-workspace'] } }),
      grant({ scopeCeiling: { ...ceiling, scopes: [''] } })
    ];
    for (const input of grantCases) {
      expect(() => principalOfAcpHostGrant(input as never, SCOPE)).toThrow(CHINESE);
      expect(() => principalOfAcpHostGrant(input as never, SCOPE)).toThrow(MachinePrincipalError);
    }
  });

  it('localizes bound application source validation', () => {
    expect(() => assertBoundApplicationSources('bad' as never)).toThrow(CHINESE);
    expect(() =>
      assertBoundApplicationSources(Array.from({ length: 129 }, () => ({})) as never)
    ).toThrow(CHINESE);
    expect(() => assertBoundApplicationSources([{} as never])).toThrow(CHINESE);
    const validSource = {
      installationId: newEntityId(),
      itemId: newEntityId(),
      revisionId: newEntityId(),
      versionId: newEntityId(),
      artifactDigest: digest(1)
    };
    expect(() => assertBoundApplicationSources([validSource])).not.toThrow();
    expect(() =>
      assertBoundApplicationSources([{ ...validSource, installationId: 'not-uuid' } as never])
    ).toThrow(CHINESE);
    expect(() =>
      assertBoundApplicationSources([{ ...validSource, artifactDigest: 'bad' } as never])
    ).toThrow(CHINESE);
    expect(() => assertBoundApplicationSources([validSource, { ...validSource }])).toThrow(CHINESE);
  });

  it('localizes execution binding validation failures', () => {
    const bad = (mut: Record<string, unknown>) =>
      buildExecutionBinding({ ...minimalBindingInput(), ...mut } as never);
    const cases: Record<string, unknown>[] = [
      { principal: { ...PRINCIPAL, source: 'bogus' } },
      { principal: { ...PRINCIPAL, source: 'peer-device' } },
      {
        principal: {
          ...PRINCIPAL,
          delegatedBy: {
            tenantId: SCOPE.tenantId,
            workspaceId: SCOPE.workspaceId,
            subject: { kind: 'user', id: 'usr_delegate1' },
            source: 'bogus'
          }
        }
      },
      {
        principal: {
          ...PRINCIPAL,
          localOwnerAuthentication: {
            kind: 'local-owner',
            ownerId: 'bad',
            deviceId: newEntityId(),
            proof: { kind: 'loopback', channel: 'loopback', verifiedAt: '2026-01-01T00:00:00Z' }
          }
        }
      },
      {
        principal: {
          ...PRINCIPAL,
          delegatedBy: {
            tenantId: SCOPE.tenantId,
            workspaceId: SCOPE.workspaceId,
            subject: { kind: 'user', id: 'usr_delegate1' },
            source: 'automation'
          },
          accountAuthentication: {
            kind: 'account-session',
            accountId: 'acct_1',
            sessionId: 'sess_1'
          }
        }
      },
      {
        principal: {
          ...PRINCIPAL,
          source: 'http-session',
          machine: {
            credentialRef: 'cred_1',
            method: 'http-api-key',
            scopeCeiling: null
          }
        }
      },
      {
        principal: {
          ...PRINCIPAL,
          source: 'http-api-key',
          machine: {
            credentialRef: 'cred_1',
            method: 'http-api-key',
            scopeCeiling: null
          }
        }
      },
      {
        principal: {
          ...PRINCIPAL,
          source: 'http-api-key',
          subject: { kind: 'service', id: 'svc_account001' },
          machine: {
            credentialRef: 'cred_1',
            method: 'acp-host-grant',
            scopeCeiling: null
          }
        }
      },
      { principal: { ...PRINCIPAL, source: 'http-api-key' } },
      { agent: { ...validAgent, installationVersion: 0 } },
      { agent: { ...validAgent, capabilityPolicy: 'bogus' } },
      {
        agent: {
          ...validAgent,
          storeInstallation: {
            installationRevisionId: newEntityId(),
            itemId: newEntityId(),
            versionId: newEntityId(),
            artifactDigest: digest(1)
          }
        }
      },
      {
        agent: {
          ...validAgent,
          installationId: newEntityId(),
          storeInstallation: {
            installationRevisionId: 'bad',
            itemId: newEntityId(),
            versionId: newEntityId(),
            artifactDigest: digest(1)
          }
        }
      },
      {
        model: {
          ...MODEL_FACTS,
          modelCatalogId: null,
          routeId: null,
          identifier: 'no-slash',
          semanticDigest: digest(9)
        }
      },
      {
        model: { ...MODEL_FACTS, routeId: null, semanticDigest: digest(9) }
      },
      {
        model: {
          ...MODEL_FACTS,
          routing: { version: 1, protocol: '' },
          semanticDigest: digest(9)
        }
      },
      {
        model: {
          ...validModel(),
          parameters: { 'reasoning.effort': 'low' }
        }
      },
      { model: { ...MODEL_FACTS, semanticDigest: digest(9) } },
      {
        agentDebug: {
          agentId: AGENT_IDS.agentId,
          snapshotId: 'snap_0000001',
          behaviorDigest: digest(3)
        }
      },
      { graph: boundGraph(), model: validModel() },
      {
        tools: [{ capability: '', capabilityVersion: '1.0.0', plugin: null, operations: [] }]
      },
      {
        tools: [
          { capability: 'test.echo', capabilityVersion: '1.0.0', plugin: null, operations: [] },
          { capability: 'test.echo', capabilityVersion: '1.0.0', plugin: null, operations: [] }
        ]
      },
      {
        tools: [
          {
            capability: 'test.echo',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            applicationDisplay: {}
          }
        ]
      },
      {
        tools: [
          {
            capability: 'test.echo',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            applicationAgent: {}
          }
        ]
      },
      {
        tools: [
          {
            capability: 'test.echo',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            applicationSources: [{}]
          }
        ]
      },
      {
        tools: [
          {
            capability: 'test.echo',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            activity: 'bogus'
          }
        ]
      },
      {
        tools: [
          {
            capability: 'test.echo',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            sessionRole: 'bogus'
          }
        ]
      },
      {
        tools: [
          {
            capability: 'test.echo',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            operationActivities: { run: 'bogus' }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'test.echo',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            executorEpoch: 0
          }
        ]
      },
      {
        tools: [
          {
            capability: 'workflow.task',
            capabilityVersion: '1.0.0',
            plugin: {},
            operations: [],
            workflow: {
              workflowId: 'wfl_workflow01',
              runtimeRevisionId: 'wre_revision01',
              runtimeRevisionDigest: digest(1),
              workflowPlanDigest: digest(2)
            }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'connector.bad.run',
            capabilityVersion: '1.0.0',
            plugin: {},
            operations: [],
            connector: {
              connectorId: 'Bad',
              connectionId: null,
              ownerAccountId: null,
              visibility: 'personal',
              accountLabel: null,
              grantedOperations: ['run'],
              unbound: true
            }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'connector.conn.run',
            capabilityVersion: '1.0.0',
            plugin: {},
            operations: [],
            connector: {
              connectorId: 'conn',
              connectionId: 'conn-1',
              ownerAccountId: null,
              visibility: 'personal',
              accountLabel: null,
              grantedOperations: ['run'],
              unbound: true
            }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'connector.conn.run',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            connector: {
              connectorId: 'conn',
              connectionId: null,
              ownerAccountId: null,
              visibility: 'shared',
              accountLabel: null,
              grantedOperations: ['run'],
              unbound: true
            }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'connector.conn.run',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            connector: {
              connectorId: 'conn',
              connectionId: null,
              ownerAccountId: null,
              visibility: 'personal',
              accountLabel: null,
              grantedOperations: [],
              unbound: true
            }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'connector.conn.run',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            connector: {
              connectorId: 'conn',
              connectionId: null,
              ownerAccountId: null,
              visibility: 'personal',
              accountLabel: null,
              grantedOperations: ['Bad'],
              unbound: true
            }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'tool.other',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            connector: {
              connectorId: 'conn',
              connectionId: null,
              ownerAccountId: null,
              visibility: 'personal',
              accountLabel: null,
              grantedOperations: ['run'],
              unbound: true
            }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'connector.conn.run',
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: [],
            connector: {
              connectorId: 'conn',
              connectionId: null,
              ownerAccountId: null,
              visibility: 'personal',
              accountLabel: null,
              grantedOperations: ['read'],
              unbound: true
            }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'connector.conn.run',
            capabilityVersion: '1.0.0',
            plugin: {},
            operations: [],
            connector: {
              connectorId: 'conn',
              connectionId: null,
              ownerAccountId: null,
              visibility: 'personal',
              accountLabel: null,
              grantedOperations: ['run'],
              unbound: true
            }
          }
        ]
      },
      {
        tools: [
          {
            capability: 'plugin.acme/tools',
            capabilityVersion: '1.0.0',
            plugin: {
              installationId: 'pi_harness0001',
              installationControlVersion: 0,
              packageKey: 'acme/tools',
              packageVersion: '1.0.0',
              packageDigest: digest(1)
            },
            operations: []
          }
        ]
      },
      {
        tools: [
          {
            capability: 'plugin.acme/tools',
            capabilityVersion: '1.0.0',
            plugin: {
              installationId: 'pi_harness0001',
              installationControlVersion: 1,
              packageKey: 'acme/tools',
              packageVersion: 'latest',
              packageDigest: digest(1)
            },
            operations: []
          }
        ]
      },
      {
        tools: [
          {
            capability: 'plugin.acme/tools',
            capabilityVersion: '1.0.0',
            plugin: {
              installationId: 'pi_harness0001',
              installationControlVersion: 1,
              packageKey: 'acme/tools',
              packageVersion: '1.0.0',
              packageDigest: digest(1),
              provider: {
                definitionRevisionDigest: digest(2),
                providerRevisionId: 'prv_revision01',
                providerRevisionDigest: digest(3),
                kind: 'bogus',
                protocol: 'builtin',
                sourceId: 'src_1',
                sourceRevisionId: 'srv_1',
                sourceRevisionDigest: digest(4),
                interfaceSchemaDigest: digest(5),
                policyDigest: digest(6)
              }
            },
            operations: []
          }
        ]
      },
      {
        tools: [
          {
            capability: 'plugin.acme/tools',
            capabilityVersion: '1.0.0',
            plugin: {
              installationId: 'pi_harness0001',
              installationControlVersion: 1,
              packageKey: 'acme/tools',
              packageVersion: '1.0.0',
              packageDigest: digest(1),
              provider: {
                definitionRevisionDigest: digest(2),
                providerRevisionId: 'prv_revision01',
                providerRevisionDigest: digest(3),
                kind: 'package',
                protocol: 'bogus',
                sourceId: 'src_1',
                sourceRevisionId: 'srv_1',
                sourceRevisionDigest: digest(4),
                interfaceSchemaDigest: digest(5),
                policyDigest: digest(6)
              }
            },
            operations: []
          }
        ]
      },
      {
        skills: [
          {
            skillId: 'skl_harness001',
            revisionId: 'srev_harness001',
            revisionSourceDigest: digest(11),
            manifestDigest: digest(12),
            entryContentDigest: digest(13),
            storeInstallation: {
              installationId: 'bad',
              installationRevisionId: newEntityId(),
              itemId: newEntityId(),
              versionId: newEntityId(),
              artifactDigest: digest(1),
              publicationDigest: digest(2)
            }
          }
        ]
      },
      {
        skills: [
          {
            skillId: 'bad id!',
            revisionId: 'srev_harness001',
            revisionSourceDigest: digest(11),
            manifestDigest: digest(12),
            entryContentDigest: digest(13)
          }
        ]
      },
      {
        skills: [
          {
            skillId: 'skl_harness001',
            revisionId: 'srev_harness001',
            revisionSourceDigest: digest(11),
            manifestDigest: 'nope',
            entryContentDigest: digest(13)
          }
        ]
      }
    ];
    for (const mutation of cases) {
      expect(() => bad(mutation)).toThrow(CHINESE);
    }
    expect(buildExecutionBinding(minimalBindingInput())).toMatchObject({
      schemaVersion: 'execution-binding/v1'
    });
  });

  it('localizes bound graph and graph model call validation', () => {
    expect(() => assertBoundGraph(boundGraph({ version: 'bogus' as never }), () => {})).toThrow(
      CHINESE
    );
    expect(() =>
      assertBoundGraph(
        boundGraph({
          models: [
            {
              dependencyId: '',
              revisionDigest: digest(4),
              model: validModel()
            }
          ]
        }),
        () => {}
      )
    ).toThrow(CHINESE);
    expect(() =>
      assertBoundGraph(
        boundGraph({ nodes: [{ nodeId: 'node_model01', dependencyId: 'missing' }] }),
        () => {}
      )
    ).toThrow(CHINESE);
    expect(() =>
      assertBoundGraph(
        boundGraph({
          nodes: [
            {
              nodeId: 'node_model01',
              dependencyId: 'dep_model001',
              parameters: { topK: 20 }
            }
          ]
        }),
        () => {}
      )
    ).toThrow(CHINESE);
    expect(() => assertBoundGraph(boundGraph(), () => {})).not.toThrow();

    const graph = boundGraph();
    const binding = { graph } as unknown as ExecutionBinding;
    expect(modelForBoundCall(null, {}, 'model.generate')).toBeNull();
    expect(modelForBoundCall(binding, { input: {} }, 'test.echo')).toBeNull();
    const call = (request: unknown, extra: Record<string, unknown> = {}) =>
      ({ input: { graphRequest: request }, generation: 1, ...extra }) as {
        input?: Record<string, unknown>;
        idempotencyKey?: string;
        generation?: number;
      };
    const cases: Array<[unknown, Record<string, unknown>]> = [
      [{}, {}],
      [{ version: 'other', planDigest: graph.planDigest }, { runId: 'run_1' }],
      [
        {
          version: 'keeco-graph-driver/v1',
          planDigest: graph.planDigest,
          nodeId: 'node_model01',
          path: [],
          attempt: 1
        },
        {}
      ],
      [
        {
          version: 'keeco-graph-driver/v1',
          planDigest: graph.planDigest,
          nodeId: 'node_model01',
          path: [{ nodeId: 'node_model01', kind: 'bogus', key: 'k' }],
          attempt: 1
        },
        { runId: 'run_1' }
      ]
    ];
    for (const [request, extra] of cases) {
      expect(() =>
        modelForBoundCall(binding, call(request, extra), 'model.generate', 'run_1')
      ).toThrow(CHINESE);
    }
    const key = graphNodeRequestKey({
      runId: 'run_1',
      generation: 1,
      planDigest: graph.planDigest,
      path: [],
      nodeId: 'node_model01',
      attempt: 1
    });
    const validRequest = {
      version: 'keeco-graph-driver/v1',
      planDigest: graph.planDigest,
      nodeId: 'node_model01',
      path: [],
      attempt: 1,
      key
    };
    expect(() =>
      modelForBoundCall(
        binding,
        call({ ...validRequest, sequence: '1' }, { idempotencyKey: key }),
        'model.generate',
        'run_1'
      )
    ).toThrow(CHINESE);
    expect(() =>
      modelForBoundCall(
        binding,
        call({ ...validRequest, nodeId: 'missing' }, { idempotencyKey: key }),
        'model.generate',
        'run_1'
      )
    ).toThrow(CHINESE);
    const sequenceKey = graphSequenceCallKey(key, 2);
    expect(
      modelForBoundCall(
        binding,
        call({ ...validRequest, sequence: 2 }, { idempotencyKey: sequenceKey }),
        'model.generate',
        'run_1'
      )
    ).toMatchObject({ identifier: MODEL_FACTS.identifier });
    expect(
      modelForBoundCall(
        binding,
        call(validRequest, { idempotencyKey: key }),
        'model.generate',
        'run_1'
      )
    ).toMatchObject({ identifier: MODEL_FACTS.identifier });
  });
});

function driverState(overrides: Partial<DriverState> = {}): DriverState {
  return {
    iteration: 1,
    transcript: [{ role: 'user', content: 'hello' }],
    pendingTools: [],
    phase: 'done',
    finalOutput: null,
    ...overrides
  };
}

function historyRun(overrides: Record<string, unknown> = {}): RunRecord {
  const state = driverState();
  return {
    id: 'run_history00001',
    tenantId: SCOPE.tenantId,
    workspaceId: SCOPE.workspaceId,
    status: 'succeeded',
    leaseGeneration: 1,
    driverVersion: 0,
    driverState: state,
    input: { prompt: 'hello', tools: [], principal: PRINCIPAL },
    ...overrides
  } as unknown as RunRecord;
}

describe('localized execution history and publication', () => {
  it('localizes run history validation refusals', async () => {
    const runs = new Map<string, RunRecord>();
    const reader = createRunHistoryReader({
      getRun: async (id: string) => runs.get(id) ?? null
    } as never);
    const context = { principal: PRINCIPAL, scope: SCOPE };
    const messageOf = async (
      result: Awaited<ReturnType<typeof reader.validate>>
    ): Promise<string> => {
      expect(result.ok).toBe(false);
      return result.ok ? '' : result.message;
    };
    expect(
      await messageOf(await reader.validate({ ...context, references: 'bad' as never }))
    ).toMatch(CHINESE);
    expect(await messageOf(await reader.validate({ ...context, references: [{}] }))).toMatch(
      CHINESE
    );
    const validRef = {
      runId: 'run_history00001',
      leaseGeneration: 1,
      driverVersion: 0,
      transcriptDigest: driverTranscriptDigest(driverState())
    };
    expect(
      await messageOf(await reader.validate({ ...context, references: [validRef, validRef] }))
    ).toMatch(CHINESE);
    expect(await messageOf(await reader.validate({ ...context, references: [validRef] }))).toMatch(
      CHINESE
    );

    runs.set(validRef.runId, historyRun());
    expect(
      await messageOf(
        await reader.validate({
          principal: { ...PRINCIPAL, tenantId: 'other-tenant' },
          scope: { tenantId: 'other-tenant', workspaceId: SCOPE.workspaceId },
          references: [validRef]
        })
      )
    ).toMatch(CHINESE);
    expect(
      await messageOf(
        await reader.validate({
          ...context,
          principal: { ...PRINCIPAL, subject: { kind: 'user', id: 'usr_other00001' } },
          references: [validRef]
        })
      )
    ).toMatch(CHINESE);
    expect(
      await messageOf(
        await reader.validate({ principal: null, scope: SCOPE, references: [validRef] })
      )
    ).toMatch(CHINESE);

    const replace = (overrides: Record<string, unknown>) =>
      runs.set(validRef.runId, historyRun(overrides));
    replace({ status: 'running' });
    expect(await messageOf(await reader.validate({ ...context, references: [validRef] }))).toMatch(
      CHINESE
    );
    replace({ leaseGeneration: 2 });
    expect(await messageOf(await reader.validate({ ...context, references: [validRef] }))).toMatch(
      CHINESE
    );
    replace({ driverVersion: 1 });
    expect(await messageOf(await reader.validate({ ...context, references: [validRef] }))).toMatch(
      CHINESE
    );
    replace({ driverState: { bad: true } });
    expect(await messageOf(await reader.validate({ ...context, references: [validRef] }))).toMatch(
      CHINESE
    );
    replace({ driverState: driverState({ transcript: [{ role: 'user', content: 'changed' }] }) });
    expect(await messageOf(await reader.validate({ ...context, references: [validRef] }))).toMatch(
      CHINESE
    );

    replace({});
    const accepted = await reader.validate({ ...context, references: [validRef] });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.policyVersion).toBe(2);
    expect(accepted.value.digest).toMatch(/^sha256:/);
    expect(referenceOfRun(runs.get(validRef.runId)!)).toEqual(validRef);

    const loaded = await reader.loadTranscript({ ...context, history: accepted.value });
    expect(loaded.ok).toBe(true);
    for (const history of [
      { ...accepted.value, digest: 'bad' },
      { ...accepted.value, policyVersion: 1 },
      { ...accepted.value, references: 'bad' as never }
    ]) {
      const refused = await reader.loadTranscript({ ...context, history: history as never });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.message).toMatch(CHINESE);
    }
    const projection = await reader.readRunProjection({ ...context, reference: validRef });
    expect(projection.ok).toBe(true);
  });

  it('localizes execution publication derivation and trigger selection', async () => {
    const publications = new Map<string, ExecutionPublication>();
    let latest: ExecutionPublication | null = null;
    const store: ExecutionPublicationStore = {
      createApproved: async (publication) => {
        publications.set(publication.publicationId, publication);
      },
      get: async (tenantId, publicationId) => {
        const row = publications.get(publicationId);
        return row && row.tenantId === tenantId ? row : null;
      },
      latestApproved: async () => latest
    };
    const baseBinding = buildExecutionBinding({
      ...minimalBindingInput(),
      agent: validAgent,
      model: validModel()
    });
    const run = {
      id: 'run_publish00001',
      tenantId: SCOPE.tenantId,
      workspaceId: SCOPE.workspaceId,
      input: { prompt: 'hello', tools: [], principal: PRINCIPAL }
    } as unknown as RunRecord;
    let resolution: unknown = { ok: false, reason: 'missing_service', message: '解析失败' };
    let resolverThrows = false;
    const service = new ExecutionPublicationService({
      store,
      resolver: {
        resolveForSubmission: async () => {
          if (resolverThrows) throw new Error('boom');
          return resolution as never;
        }
      }
    });
    const actor = { tenantId: SCOPE.tenantId, userId: PRINCIPAL.subject.id };
    const derive = (overrides: Partial<{ run: RunRecord; actor: typeof actor }> = {}) =>
      service.deriveFromExecution({
        run: overrides.run ?? run,
        baseExecutionId: 'exec_base00000001',
        actor: overrides.actor ?? actor
      });

    for (const invalidRun of [
      { ...run, binding: null },
      { ...run, binding: { ...baseBinding, agent: null } },
      { ...run, binding: { ...baseBinding, closureDigest: digest(99) } }
    ]) {
      const refused = await derive({ run: invalidRun as RunRecord });
      expect(refused).toMatchObject({ ok: false, reason: 'execution_configuration_immutable' });
      if (!refused.ok) expect(refused.message).toMatch(CHINESE);
    }
    const sealedRun = { ...run, binding: baseBinding } as RunRecord;
    for (const foreign of [
      { tenantId: SCOPE.tenantId, userId: 'usr_other00001' },
      { tenantId: 'other-tenant', userId: PRINCIPAL.subject.id }
    ]) {
      const refused = await derive({ run: sealedRun, actor: foreign });
      expect(refused).toMatchObject({ ok: false, reason: 'forbidden' });
      if (!refused.ok) expect(refused.message).toMatch(CHINESE);
    }
    resolverThrows = true;
    const failed = await derive({ run: sealedRun });
    expect(failed).toMatchObject({ ok: false, reason: 'missing_service' });
    if (!failed.ok) expect(failed.message).toMatch(CHINESE);
    resolverThrows = false;
    const passthrough = await derive({ run: sealedRun });
    expect(passthrough).toMatchObject({ ok: false, reason: 'missing_service' });
    if (!passthrough.ok) expect(passthrough.message).toBe('解析失败');

    resolution = { ok: true, binding: { ...baseBinding, closureDigest: digest(99) } };
    const drifted = await derive({ run: sealedRun });
    expect(drifted).toMatchObject({ ok: false, reason: 'binding_digest_drift' });
    if (!drifted.ok) expect(drifted.message).toMatch(CHINESE);

    resolution = { ok: true, binding: baseBinding };
    const derived = await derive({ run: sealedRun });
    expect(derived).toMatchObject({ ok: true });
    if (!derived.ok) return;
    expect(derived.publication.generation).toBe(1);
    expect(derived.changes.empty).toBe(true);
    expect(publications.get(derived.publication.publicationId)).toBeDefined();
    latest = derived.publication;

    const trigger = (publicationId?: string) =>
      service.resolveForTrigger({
        tenantId: SCOPE.tenantId,
        agentId: AGENT_IDS.agentId,
        installationId: AGENT_IDS.installationId,
        ...(publicationId ? { publicationId } : {})
      });
    const missing = await trigger('missing-publication');
    expect(missing).toMatchObject({ ok: false, status: 404, code: 'publication_not_found' });
    if (!missing.ok) expect(missing.message).toMatch(CHINESE);
    publications.set('draft-publication', {
      ...derived.publication,
      publicationId: 'draft-publication',
      status: 'draft'
    });
    const draft = await trigger('draft-publication');
    expect(draft).toMatchObject({ ok: false, status: 409, code: 'publication_not_approved' });
    if (!draft.ok) expect(draft.message).toMatch(CHINESE);
    expect(await trigger(derived.publication.publicationId)).toEqual({
      ok: true,
      publication: derived.publication
    });
    expect(await trigger()).toEqual({ ok: true, publication: latest });
  });
});

describe('localized plugin execution target', () => {
  const capabilityId = `plugin.${PLUGIN.packageKey}`;
  const sealedTool = (overrides: Record<string, unknown> = {}) => ({
    capability: capabilityId,
    capabilityVersion: '0.0.1',
    operations: ['search.query', 'extra.op', 'fs.write'],
    plugin: {
      installationId: 'inst_plugin00001',
      installationControlVersion: 1,
      packageKey: PLUGIN.packageKey,
      packageVersion: '1.0.0',
      packageDigest: `sha256:${'a'.repeat(64)}`
    },
    ...overrides
  });
  const sealedInvocation = (overrides: Record<string, unknown> = {}) => ({
    attemptId: 'att_plugin000001',
    generation: 1,
    runId: 'run_plugin0000001',
    callId: 'call_probe0000001',
    bindingDigest: digest(7),
    principal: {
      tenantId: SCOPE.tenantId,
      workspaceId: SCOPE.workspaceId,
      subjectId: 'usr_probe00000001',
      subjectKind: 'user',
      source: 'http-session'
    },
    tool: sealedTool(),
    ...overrides
  });
  const probe = (
    input: Record<string, unknown>,
    overrides: { capabilityId?: string; attemptId?: string } = {}
  ) =>
    wireProbeCommand({
      attemptId: overrides.attemptId ?? 'att_plugin000001',
      capabilityId: overrides.capabilityId ?? capabilityId,
      input
    });
  const expectRefusal = async (
    target: PluginExecutionTarget,
    command: ReturnType<typeof probe>,
    code: string,
    runtime?: Record<string, unknown>
  ) => {
    const receipt = await target.execute(command, runtime as never);
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe(code);
    expect(receipt.error?.message).toMatch(CHINESE);
    return receipt;
  };

  it('localizes executor registration refusals', () => {
    const runs: { operation: string; input: Record<string, unknown> }[] = [];
    const registry = new LiveExecutorRegistry();
    const first = harnessPluginExecutor(runs, '1.0.0');
    const withdraw = registry.register(first);
    expect(() => registry.register(harnessPluginExecutor(runs, '2.0.0'))).toThrow(CHINESE);
    expect(registry.snapshotEpoch).toBe(1);
    const target = createPluginTarget([harnessPluginExecutor(runs, '1.0.0')]);
    expect(() => target.register(harnessPluginExecutor(runs, '2.0.0'))).toThrow(CHINESE);
    withdraw();
    expect(registry.resolve(PLUGIN.packageKey)).toBeNull();
    const replacement = harnessPluginExecutor(runs, '3.0.0');
    registry.register(replacement);
    expect(registry.resolve(PLUGIN.packageKey)).toBe(replacement);
  });

  it('localizes describeCapability run() metadata guard refusals', async () => {
    const runs: { operation: string; input: Record<string, unknown> }[] = [];
    const target = createPluginTarget([harnessPluginExecutor(runs)]);
    const capability = target.describeCapability(capabilityId);
    if (!capability) throw new Error('capability not declared');
    await expect(capability.run({ operation: 'unknown.op' })).rejects.toThrow(CHINESE);
    await expect(capability.run({ operation: 'search.query' })).rejects.toThrow(CHINESE);
    expect(runs).toEqual([]);
  });

  it('localizes execute() refusals for capability, invocation and sealed facts', async () => {
    const runs: { operation: string; input: Record<string, unknown> }[] = [];
    const target = createPluginTarget([harnessPluginExecutor(runs)]);
    let notDispatched = 0;
    const runtime = { notDispatched: () => (notDispatched += 1) };

    await expectRefusal(
      target,
      probe({ operation: 'search.query' }, { capabilityId: 'test.echo' }),
      'capability_not_executable',
      runtime
    );
    expect(notDispatched).toBe(1);
    await expectRefusal(
      target,
      probe({ operation: 'search.query' }, { capabilityId: 'plugin.unknown/key' }),
      'capability_not_executable'
    );
    await expectRefusal(target, probe({ operation: 'search.query' }), 'invocation_missing');
    await expectRefusal(
      target,
      probe({ operation: 'search.query', invocation: 'bad' }),
      'invocation_missing'
    );
    await expectRefusal(
      target,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({ attemptId: 'att_other0000001' })
      }),
      'invocation_mismatch'
    );
    await expectRefusal(
      target,
      probe({ operation: 'search.query', invocation: sealedInvocation({ generation: 2 }) }),
      'invocation_mismatch'
    );
    await expectRefusal(
      target,
      probe({ operation: 'search.query', invocation: sealedInvocation({ runId: null }) }),
      'invocation_mismatch'
    );
    await expectRefusal(
      target,
      probe({ operation: 'search.query', invocation: sealedInvocation({ executorEpoch: 1 }) }),
      'invocation_mismatch'
    );
    const registry = new LiveExecutorRegistry();
    const registered = harnessPluginExecutor(runs);
    registry.register(registered);
    const withRegistry = createPluginTarget([], 'plugin-platform', [], registry);
    await expectRefusal(
      withRegistry,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({ executorEpoch: 1.5 })
      }),
      'invocation_mismatch'
    );
    await expectRefusal(
      withRegistry,
      probe({ operation: 'search.query', invocation: sealedInvocation({ executorEpoch: 0 }) }),
      'binding_version_revoked'
    );
    await expectRefusal(
      target,
      probe({ operation: 'search.query', invocation: sealedInvocation({ tool: null }) }),
      'invocation_mismatch'
    );
    await expectRefusal(
      target,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({ tool: sealedTool({ capability: 'plugin.other' }) })
      }),
      'invocation_mismatch'
    );
    await expectRefusal(
      target,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({ tool: sealedTool({ operations: 'bad' }) })
      }),
      'invocation_mismatch'
    );
    await expectRefusal(
      target,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({
          tool: sealedTool({ plugin: { ...sealedTool().plugin, packageKey: 'other' } })
        })
      }),
      'invocation_mismatch'
    );
    await expectRefusal(
      target,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({
          tool: sealedTool({
            plugin: {
              ...sealedTool().plugin,
              provider: {
                definitionRevisionDigest: digest(1),
                providerRevisionId: 'pvr_1',
                providerRevisionDigest: digest(2),
                kind: 'invalid',
                protocol: 'builtin',
                sourceId: 'src',
                sourceRevisionId: 'src-rev',
                sourceRevisionDigest: digest(3),
                interfaceSchemaDigest: digest(4),
                policyDigest: digest(5)
              }
            }
          })
        })
      }),
      'invocation_mismatch'
    );
    expect(runs).toEqual([]);
  });

  it('localizes execute() operation, trusted argument and cancellation refusals', async () => {
    const runs: { operation: string; input: Record<string, unknown> }[] = [];
    const target = createPluginTarget([harnessPluginExecutor(runs)]);
    const invocation = sealedInvocation();
    await expectRefusal(
      target,
      probe({ operation: 'search.query', invocation, tenantId: 't' }),
      'reserved_tool_argument'
    );
    await expectRefusal(target, probe({ invocation }), 'plugin_operation_revoked');
    await expectRefusal(
      target,
      probe({ operation: 'not.an.operation', invocation }),
      'plugin_operation_revoked'
    );
    await expectRefusal(
      target,
      probe({
        operation: 'extra.op',
        invocation: sealedInvocation({
          tool: sealedTool({ operations: ['search.query'] })
        })
      }),
      'plugin_operation_revoked'
    );
    const controller = new AbortController();
    controller.abort();
    const canceled = await target.execute(probe({ operation: 'search.query', invocation }), {
      signal: controller.signal
    } as never);
    expect(canceled.outcome).toBe('canceled');
    expect(canceled.effectReport).toEqual({ sideEffect: 'none', completed: false });
    await expectRefusal(
      target,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({
          principal: { tenantId: SCOPE.tenantId }
        })
      }),
      'invocation_missing'
    );
    await expectRefusal(
      target,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({
          principal: {
            ...sealedInvocation().principal,
            source: 'unknown-source'
          }
        })
      }),
      'invocation_missing'
    );
    await expectRefusal(
      target,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({ callId: null })
      }),
      'invocation_missing'
    );
    await expectRefusal(
      target,
      probe({
        operation: 'search.query',
        invocation: sealedInvocation({
          principal: {
            ...sealedInvocation().principal,
            source: 'http-device',
            accountAuthentication: { kind: 'account-session', accountId: 'acct_1', sessionId: 's' }
          }
        })
      }),
      'invocation_mismatch'
    );
    expect(runs).toEqual([]);
  });

  it('localizes execute() handler failure and cancellation outcomes', async () => {
    const target = createPluginTarget([
      {
        pluginKey: 'failing',
        version: '0.0.1',
        operations: [
          {
            name: 'boom',
            sideEffect: 'none',
            async handler() {
              throw new Error('处理器失败');
            }
          },
          {
            name: 'wait',
            sideEffect: 'none',
            async handler(context) {
              const signal = context.signal;
              if (!signal) throw new Error('missing signal');
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                else signal.addEventListener('abort', () => resolve(), { once: true });
              });
              throw new Error('已取消');
            }
          }
        ]
      }
    ]);
    const invocation = sealedInvocation({
      tool: sealedTool({
        capability: 'plugin.failing',
        operations: ['boom', 'wait'],
        plugin: {
          ...sealedTool().plugin,
          packageKey: 'failing'
        }
      })
    });
    const failed = await target.execute(
      probe({ operation: 'boom', invocation }, { capabilityId: 'plugin.failing' })
    );
    expect(failed.outcome).toBe('failed');
    expect(failed.error?.message).toBe('处理器失败');
    expect(failed.effectReport).toEqual({ sideEffect: 'none', completed: false });
    const controller = new AbortController();
    const pending = target.execute(
      probe({ operation: 'wait', invocation }, { capabilityId: 'plugin.failing' }),
      { signal: controller.signal } as never
    );
    controller.abort();
    const canceled = await pending;
    expect(canceled.outcome).toBe('canceled');
    expect(canceled.error?.code).toBe('plugin_operation_canceled');
    expect(canceled.error?.message).toMatch(CHINESE);
  });
});

describe('localized execution authority refusals', () => {
  const AGENT = { agentId: AGENT_IDS.agentId, installationId: AGENT_IDS.installationId };
  const expectRefusal = async (
    outcome: Awaited<ReturnType<typeof submit>>,
    reason: string,
    pattern?: RegExp
  ) => {
    const refusal = refusalOf(outcome);
    expect(refusal.reason).toBe(reason);
    expect(refusal.message).toMatch(CHINESE);
    if (pattern) expect(refusal.message).toMatch(pattern);
    return refusal;
  };
  const skillSpec = {
    instructions: { system: '' },
    executionRequirements: PLATFORM_REQUIREMENTS,
    pluginBindings: [],
    dependencyRequirements: [
      { id: SKILL_IDS.dependencyId, kind: 'skill', revisionDigest: digest(41) }
    ]
  };
  const skillConfiguration = {
    models: [],
    skills: [
      {
        dependencyId: SKILL_IDS.dependencyId,
        revisionId: SKILL_IDS.revisionId,
        revisionDigest: digest(41)
      }
    ],
    plugins: []
  };

  it('localizes submission principal, scope and inheritance refusals', async () => {
    const fixture = makeAuthority({ release: releaseView() });
    await expectRefusal(await submit(fixture, { principal: null }), 'principal_missing');
    await expectRefusal(
      await submit(fixture, { principal: { ...PRINCIPAL, tenantId: 'other' } }),
      'principal_missing'
    );
    await expectRefusal(
      await submit(fixture, { principal: { ...PRINCIPAL, workspaceId: 'other' } }),
      'principal_missing'
    );
    await expectRefusal(
      await fixture.authority.resolveForSubmission({
        submission: {
          idempotencyKey: 'bad-prefs',
          prompt: 'hello',
          modelPreference: 'org/model-a.v1',
          thinkingEffort: 'invalid' as never
        },
        principal: PRINCIPAL,
        scope: SCOPE,
        agent: null,
        existing: null
      }),
      'model_parameters_invalid'
    );
    await expectRefusal(
      await fixture.authority.resolveForSubmission({
        submission: {
          idempotencyKey: 'pref-drift',
          prompt: 'hello',
          modelPreference: 'org/model-b.v1'
        },
        principal: PRINCIPAL,
        scope: SCOPE,
        agent: null,
        existing: null,
        model: { identifier: 'org/model-a.v1' }
      }),
      'model_route_drift'
    );

    const sealed = bindingOf(await submit(fixture));
    await expectRefusal(
      await fixture.authority.resolveForSubmission({
        submission: { idempotencyKey: 'debug-drift', prompt: 'hello' },
        principal: PRINCIPAL,
        scope: SCOPE,
        agent: null,
        existing: sealed,
        agentDebug: {
          agentId: AGENT_IDS.agentId,
          snapshotId: 'dbg_snapshot001',
          behaviorDigest: digest(1)
        }
      }),
      'agent_pin_drift'
    );
    await expectRefusal(
      await submit(fixture, {
        existing: sealed,
        principal: { ...PRINCIPAL, subject: { kind: 'user', id: 'usr_other0001' } }
      }),
      'principal_missing'
    );
    await expectRefusal(
      await fixture.authority.resolveForSubmission({
        submission: { idempotencyKey: 'scope-drift', prompt: 'hello' },
        principal: PRINCIPAL,
        scope: { tenantId: SCOPE.tenantId, workspaceId: 'other' },
        agent: null,
        existing: sealed
      }),
      'principal_missing'
    );
    await expectRefusal(
      await submit(fixture, { existing: sealed, agent: AGENT }),
      'agent_pin_drift'
    );
    const agentSealed = bindingOf(await submit(fixture, { agent: AGENT }));
    await expectRefusal(
      await submit(fixture, { existing: agentSealed, agent: null }),
      'agent_pin_drift'
    );
    await expectRefusal(
      await submit(fixture, {
        existing: agentSealed,
        agent: { ...AGENT, agentId: 'agt_other001' }
      }),
      'agent_pin_drift'
    );
    await expectRefusal(
      await submit(fixture, {
        existing: agentSealed,
        agent: {
          ...AGENT,
          expected: {
            installationVersion: 999,
            releaseId: AGENT_IDS.releaseId,
            revisionId: AGENT_IDS.revisionId,
            revisionDigest: digest(1)
          }
        }
      }),
      'agent_pin_drift'
    );
    await expectRefusal(
      await fixture.authority.resolveForSubmission({
        submission: {
          idempotencyKey: 'model-drift',
          prompt: 'hello',
          modelPreference: 'org/model-b.v1'
        },
        principal: PRINCIPAL,
        scope: SCOPE,
        agent: null,
        existing: sealed
      }),
      'model_route_drift'
    );
    await expectRefusal(
      await fixture.authority.resolveForSubmission({
        submission: {
          idempotencyKey: 'params-drift',
          prompt: 'hello',
          modelParameters: { 'reasoning.effort': 'high' }
        },
        principal: PRINCIPAL,
        scope: SCOPE,
        agent: null,
        existing: sealed
      }),
      'model_parameters_invalid'
    );
    await expectRefusal(
      await fixture.authority.resolveForSubmission({
        submission: { idempotencyKey: 'auth-drift', prompt: 'hello' },
        principal: { ...PRINCIPAL, source: 'http-api-key' },
        scope: SCOPE,
        agent: null,
        existing: sealed
      }),
      'principal_missing'
    );
    const connectorSelection = {
      connectorId: 'github',
      connectionId: 'conn_1',
      operations: ['read']
    };
    await expectRefusal(
      await fixture.authority.resolveForSubmission({
        submission: { idempotencyKey: 'connector-drift', prompt: 'hello' },
        principal: PRINCIPAL,
        scope: SCOPE,
        agent: null,
        existing: sealed,
        connectors: [connectorSelection as never]
      }),
      'connector_unauthorized'
    );
    const skillFixture = makeAuthority({
      release: releaseView({ spec: skillSpec, configuration: skillConfiguration })
    });
    skillFixture.state.skills.set(SKILL_IDS.revisionId, skillView());
    const skillSealed = bindingOf(await submit(skillFixture, { agent: AGENT }));
    await expectRefusal(
      await submit(skillFixture, {
        existing: skillSealed,
        agent: AGENT,
        skills: [{ skillId: 'skl_other001', revisionId: 'srev_other001' }]
      }),
      'skill_selection_unauthorized'
    );
  });

  it('localizes account, service and device principal refusals', async () => {
    const disabled = makeAuthority();
    disabled.state.accounts.set(PRINCIPAL.subject.id, 'disabled');
    await expectRefusal(await submit(disabled), 'account_disabled');
    disabled.state.accounts.delete(PRINCIPAL.subject.id);
    await expectRefusal(await submit(disabled), 'account_disabled');
    const failing = makeAuthority();
    failing.state.accountFailure = true;
    await expectRefusal(await submit(failing), 'missing_service');
    const noAccount = makeAuthority({ deps: () => ({ account: null }) });
    await expectRefusal(await submit(noAccount), 'missing_service');

    const device: ExecutionPrincipal = {
      ...PRINCIPAL,
      source: 'http-device',
      accountAuthentication: {
        kind: 'device-resource',
        accountId: 'account',
        deviceId: 'device',
        generation: 1
      }
    };
    let active = true;
    const deviceFixture = makeAuthority({
      deps: () => ({
        account: {
          userById: async () => ({ status: 'active' }),
          resourceProofActive: async () => active
        }
      })
    });
    const claim = await claimRun(deviceFixture, { principal: device });
    active = false;
    const revoked = await deviceFixture.authority.revalidateForDispatch(claim);
    expect(revoked).toMatchObject({ ok: false, reason: 'credential_revoked' });
    if (!revoked.ok) expect(revoked.message).toMatch(CHINESE);
    const { accountAuthentication: _proof, ...withoutProof } = device;
    await expectRefusal(
      await submit(deviceFixture, { principal: withoutProof }),
      'credential_revoked'
    );
    const wrongProof = makeAuthority({
      deps: () => ({
        account: {
          userById: async () => ({ status: 'active' }),
          resourceProofActive: async () => true
        }
      })
    });
    await expectRefusal(
      await submit(wrongProof, {
        principal: {
          ...PRINCIPAL,
          source: 'http-device',
          accountAuthentication: { kind: 'account-session', accountId: 'a', sessionId: 's' }
        }
      }),
      'credential_revoked'
    );
    const throwingProof = makeAuthority({
      deps: () => ({
        account: {
          userById: async () => ({ status: 'active' }),
          resourceProofActive: async () => {
            throw new Error('proof store down');
          }
        }
      })
    });
    await expectRefusal(await submit(throwingProof, { principal: device }), 'missing_service');

    const service: ExecutionPrincipal = {
      ...PRINCIPAL,
      subject: { kind: 'service', id: 'svc_bootstrap01' }
    };
    await expectRefusal(await submit(makeAuthority(), { principal: service }), 'missing_service');
    const serviceDisabled = makeAuthority({ withServices: true });
    serviceDisabled.state.serviceSubjects.set('svc_bootstrap01', 'disabled');
    await expectRefusal(await submit(serviceDisabled, { principal: service }), 'account_disabled');
    serviceDisabled.state.serviceSubjects.set('svc_bootstrap01', 'active');
    serviceDisabled.state.servicesFailure = true;
    await expectRefusal(await submit(serviceDisabled, { principal: service }), 'missing_service');

    const machine: ExecutionPrincipal = {
      tenantId: SCOPE.tenantId,
      workspaceId: SCOPE.workspaceId,
      subject: { kind: 'service', id: 'svc_bootstrap01' },
      source: 'http-api-key',
      delegatedBy: null,
      machine: {
        credentialRef: 'cred_1',
        method: 'http-api-key',
        scopeCeiling: {
          scopes: ['run'],
          endpointScope: [],
          modelScope: [],
          workspaceScope: [],
          ipAllowlist: []
        }
      }
    };
    const machineActive = makeAuthority({ withServices: true });
    machineActive.state.serviceSubjects.set('svc_bootstrap01', 'active');
    expect((await submit(machineActive, { principal: machine })).ok).toBe(true);
    const machineRevoked = makeAuthority({
      withServices: true,
      deps: () => ({
        services: {
          async read() {
            return {
              status: 'active',
              scopes: ['run'],
              endpointScope: [],
              modelScope: [],
              workspaceScope: [],
              ipAllowlist: []
            };
          },
          async isCredentialActive() {
            return false;
          }
        }
      })
    });
    await expectRefusal(await submit(machineRevoked, { principal: machine }), 'credential_revoked');
    const machineNoProbe = makeAuthority({
      withServices: true,
      deps: () => ({
        services: {
          async read() {
            return {
              status: 'active',
              scopes: ['run'],
              endpointScope: [],
              modelScope: [],
              workspaceScope: [],
              ipAllowlist: []
            };
          }
        } as never
      })
    });
    await expectRefusal(await submit(machineNoProbe, { principal: machine }), 'missing_service');
    const machineProbeThrows = makeAuthority({
      withServices: true,
      deps: () => ({
        services: {
          async read() {
            return {
              status: 'active',
              scopes: ['run'],
              endpointScope: [],
              modelScope: [],
              workspaceScope: [],
              ipAllowlist: []
            };
          },
          async isCredentialActive() {
            throw new Error('probe down');
          }
        }
      })
    });
    await expectRefusal(
      await submit(machineProbeThrows, { principal: machine }),
      'missing_service'
    );
    const machineNarrowed = makeAuthority({
      withServices: true,
      deps: () => ({
        services: {
          async read() {
            return {
              status: 'active',
              scopes: ['other'],
              endpointScope: [],
              modelScope: [],
              workspaceScope: [],
              ipAllowlist: []
            };
          },
          async isCredentialActive() {
            return true;
          }
        }
      })
    });
    await expectRefusal(
      await submit(machineNarrowed, { principal: machine }),
      'account_scope_narrowed'
    );
  });

  it('localizes model authority refusals', async () => {
    await expectRefusal(
      await submit(makeAuthority({ deps: () => ({ model: null }) })),
      'missing_service'
    );
    const noDefault = makeAuthority();
    noDefault.state.defaultIdentifier = null;
    await expectRefusal(await submit(noDefault), 'model_unavailable');
    const unauthorized = makeAuthority();
    unauthorized.state.resolveFailure = new ModelAuthorityError('model_not_authorized', 'denied');
    await expectRefusal(await submit(unauthorized), 'model_not_authorized');
    const unavailable = makeAuthority();
    unavailable.state.resolveFailure = new ModelAuthorityError('model_unavailable', 'gone');
    await expectRefusal(await submit(unavailable), 'model_unavailable');
    const failed = makeAuthority();
    failed.state.resolveFailure = new ModelAuthorityError('authority_failed', 'broken');
    await expectRefusal(await submit(failed), 'missing_service');
    const defaultThrows = makeAuthority({
      deps: () => ({
        model: {
          async defaultIdentifier() {
            throw new Error('db down');
          },
          async resolveAuthorized() {
            throw new Error('unused');
          }
        }
      })
    });
    await expectRefusal(await submit(defaultThrows), 'missing_service');
    const invalidParams = makeAuthority({
      deps: () => ({
        model: {
          async defaultIdentifier() {
            return 'org/model-a.v1';
          },
          async resolveAuthorized() {
            return {
              ...VIEW_A,
              protocolCapabilities: { parameterProfile: { revision: 5 } }
            } as never;
          }
        }
      })
    });
    const invalidResult = await submit(invalidParams);
    expect(invalidResult).toMatchObject({ ok: false, reason: 'model_parameters_invalid' });
    if (!invalidResult.ok) expect(invalidResult.message).toMatch(CHINESE);
    const profileDrift = makeAuthority();
    const profileRefusal = refusalOf(
      await profileDrift.authority.resolveForSubmission({
        submission: {
          idempotencyKey: 'profile-drift',
          prompt: 'hello',
          modelParameterProfileRevision: 'rev-wrong'
        },
        principal: PRINCIPAL,
        scope: SCOPE,
        agent: null,
        existing: null
      })
    );
    expect(profileRefusal.reason).toBe('model_parameter_profile_drift');
    expect(profileRefusal.message).toMatch(CHINESE);
    const expectedDrift = makeAuthority();
    const expectedRefusal = refusalOf(
      await expectedDrift.authority.resolveForSubmission({
        submission: { idempotencyKey: 'expected-drift', prompt: 'hello' },
        principal: PRINCIPAL,
        scope: SCOPE,
        agent: null,
        existing: null,
        model: {
          identifier: 'org/model-a.v1',
          expected: { modelCatalogId: VIEW_A.modelCatalogId, semanticDigest: digest(3) }
        }
      })
    );
    expect(expectedRefusal.reason).toBe('model_route_drift');
    expect(expectedRefusal.message).toMatch(CHINESE);
    const drift = makeAuthority();
    const claim = await claimRun(drift);
    drift.state.resolvedViews.set('org/model-a.v1', {
      ...VIEW_A,
      modelCatalogId: 'mca_drifted0001'
    });
    const driftRefusal = await drift.authority.revalidateForDispatch(claim);
    expect(driftRefusal).toMatchObject({ ok: false, reason: 'model_route_drift' });
    if (!driftRefusal.ok) expect(driftRefusal.message).toMatch(CHINESE);
    const gone = makeAuthority();
    const goneClaim = await claimRun(gone);
    gone.state.resolveFailure = new ModelAuthorityError('model_unavailable', 'route died');
    const goneRefusal = await gone.authority.revalidateForDispatch(goneClaim);
    expect(goneRefusal).toMatchObject({ ok: false, reason: 'model_unavailable' });
    if (!goneRefusal.ok) expect(goneRefusal.message).toMatch(CHINESE);
    const noAuthority = makeAuthority();
    const noAuthorityClaim = await claimRun(noAuthority);
    const stripped = makeAuthority({ deps: () => ({ model: null }) });
    const noModelRefusal = await stripped.authority.revalidateForDispatch(noAuthorityClaim);
    expect(noModelRefusal).toMatchObject({ ok: false, reason: 'missing_service' });
    if (!noModelRefusal.ok) expect(noModelRefusal.message).toMatch(CHINESE);
    const releaseModelFixture = makeAuthority({
      release: releaseView({
        spec: {
          instructions: { system: '' },
          executionRequirements: PLATFORM_REQUIREMENTS,
          pluginBindings: [],
          dependencyRequirements: [
            { id: 'dep_model0001', kind: 'model', revisionDigest: digest(4) }
          ]
        },
        configuration: {
          models: [
            {
              ...VIEW_A,
              dependencyId: 'dep_model0001',
              modelId: 'org/model-a.v1',
              revisionDigest: digest(4)
            }
          ],
          skills: [],
          plugins: []
        }
      })
    });
    releaseModelFixture.state.resolvedViews.set('org/model-a.v1', {
      ...VIEW_A,
      routeProtocol: 'anthropic.messages'
    });
    await expectRefusal(await submit(releaseModelFixture, { agent: AGENT }), 'model_route_drift');
  });
});

describe('localized execution plane adapters and routes', () => {
  it('localizes model authority adapter refusals', async () => {
    const store = new InMemoryModelCatalogStore();
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const policy = new TenantScopeModelAccessPolicy(store);
    const service = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({ store, credentials }),
      policy
    );
    const actor = {
      tenantId: newEntityId(),
      userId: newEntityId(),
      admin: true,
      managementScope: 'own' as const
    };
    const provider = await service.createProvider(actor, {
      providerKey: 'isolated',
      name: 'Provider',
      baseUrl: 'http://127.0.0.1:1234/v1',
      apiKey: 'not-a-real-key'
    });
    const model = await service.createModel(actor, {
      providerId: provider.id,
      modelId: 'same-model',
      upstreamModelId: 'same-upstream',
      name: 'Same model',
      protocol: 'openai.chat'
    });
    const principal = { tenantId: actor.tenantId, userId: actor.userId };
    const noCredentials = modelAuthorityOf(store, policy, null);
    await expect(noCredentials.resolveAuthorized(principal, model.id)).rejects.toMatchObject({
      code: 'model_unavailable',
      message: expect.stringMatching(CHINESE)
    });
    const authority = modelAuthorityOf(store, policy, credentials);
    await expect(
      authority.resolveAuthorized({ tenantId: actor.tenantId, userId: 'other-user' }, model.id)
    ).rejects.toMatchObject({
      code: 'model_not_authorized',
      message: expect.stringMatching(CHINESE)
    });
    await expect(authority.resolveAuthorized(principal, 'missing-model')).rejects.toMatchObject({
      code: 'model_unavailable',
      message: expect.stringMatching(CHINESE)
    });
    const failingPolicy = {
      ...policy,
      async canUse() {
        throw new Error('policy down');
      }
    };
    await expect(
      modelAuthorityOf(store, failingPolicy, credentials).resolveAuthorized(principal, model.id)
    ).rejects.toMatchObject({
      code: 'authority_failed',
      message: expect.stringMatching(CHINESE)
    });
    const resolved = await authority.resolveAuthorized(principal, model.id);
    expect(resolved).toMatchObject({
      modelCatalogId: model.id,
      providerId: provider.id,
      upstreamModelId: 'same-upstream'
    });
  });

  it('localizes model and skill publication resolvers', async () => {
    const catalogError = new CatalogError('modelhub_not_found', 404, 'not found');
    const failingModel = modelPublicationResolver({
      async resolve() {
        throw catalogError;
      }
    } as never);
    await expect(
      failingModel.resolveModelRevision(
        { tenantId: 't1', userId: 'u1' },
        { id: 'chat', kind: 'model', revisionDigest: digest(1) }
      )
    ).rejects.toMatchObject({
      code: 'deployment_dependency_unresolved',
      message: expect.stringMatching(CHINESE)
    });
    const brokenModel = modelPublicationResolver({
      async resolve() {
        throw new Error('store down');
      }
    } as never);
    await expect(
      brokenModel.resolveModelRevision(
        { tenantId: 't1', userId: 'u1' },
        { id: 'chat', kind: 'model', revisionDigest: digest(1) }
      )
    ).rejects.toMatchObject({
      code: 'candidate_configuration_resolvers_unavailable',
      message: expect.stringMatching(CHINESE)
    });
    const okModel = modelPublicationResolver({
      async resolve() {
        return {
          dependencyId: 'chat',
          modelId: 'same-model',
          modelCatalogId: 'mca_1',
          routeId: 'rte_1',
          providerId: 'prv_1',
          routeProtocol: 'openai.chat',
          upstreamModelId: 'up',
          providerBaseUrl: 'http://127.0.0.1:1234/v1',
          revisionDigest: digest(1)
        };
      }
    } as never);
    await expect(
      okModel.resolveModelRevision(
        { tenantId: 't1', userId: 'u1' },
        { id: 'chat', kind: 'model', revisionDigest: digest(1) }
      )
    ).resolves.toMatchObject({ dependencyId: 'chat' });

    const nonSkill = skillPublicationResolver(
      { resolve: async () => ({}) } as never,
      async () => true
    );
    await expect(
      nonSkill.resolveDependencyRevision(
        { tenantId: 't1', userId: 'u1' },
        { id: 'dep', kind: 'agent', revisionDigest: digest(1) }
      )
    ).rejects.toMatchObject({
      code: 'candidate_configuration_resolvers_unavailable',
      message: expect.stringMatching(CHINESE)
    });
    const denied = skillPublicationResolver(
      { resolve: async () => ({}) } as never,
      async () => false
    );
    await expect(
      denied.resolveDependencyRevision(
        { tenantId: 't1', userId: 'u1' },
        { id: 'dep', kind: 'skill', revisionDigest: digest(1) }
      )
    ).rejects.toMatchObject({
      code: 'deployment_dependency_unresolved',
      message: expect.stringMatching(CHINESE)
    });
    const skillOutage = skillPublicationResolver(
      { resolve: async () => ({}) } as never,
      async () => {
        throw new Error('directory down');
      }
    );
    await expect(
      skillOutage.resolveDependencyRevision(
        { tenantId: 't1', userId: 'u1' },
        { id: 'dep', kind: 'skill', revisionDigest: digest(1) }
      )
    ).rejects.toMatchObject({
      code: 'candidate_configuration_resolvers_unavailable',
      message: expect.stringMatching(CHINESE)
    });
    const revoked = skillPublicationResolver(
      {
        async resolve() {
          throw new SkillError('skill_revoked', 'revoked');
        }
      } as never,
      async () => true
    );
    await expect(
      revoked.resolveDependencyRevision(
        { tenantId: 't1', userId: 'u1' },
        { id: 'dep', kind: 'skill', revisionDigest: digest(1) }
      )
    ).rejects.toMatchObject({
      code: 'deployment_dependency_unresolved',
      message: expect.stringMatching(CHINESE)
    });
    const okSkill = skillPublicationResolver(
      {
        async resolve() {
          return { revisionId: 'srev_1', revisionDigest: digest(1) };
        }
      } as never,
      async () => true
    );
    await expect(
      okSkill.resolveDependencyRevision(
        { tenantId: 't1', userId: 'u1' },
        { id: 'dep', kind: 'skill', revisionDigest: digest(1) }
      )
    ).resolves.toEqual({
      id: 'dep',
      kind: 'skill',
      revisionId: 'srev_1',
      revisionDigest: digest(1)
    });
  });

  it('localizes run approval route refusals', async () => {
    const principal = { ...PRINCIPAL };
    const run = {
      id: 'run_route0000001',
      tenantId: SCOPE.tenantId,
      workspaceId: SCOPE.workspaceId,
      status: 'running',
      leaseGeneration: 1,
      input: { prompt: 'hello', tools: [], principal },
      approvalPolicy: { mode: 'on_demand', revision: 2 },
      barrier: { active: false, reason: null }
    } as never;
    const calls: never[] = [];
    const runId: string = (run as { id: string }).id;
    const ctx = (overrides: Partial<RunApprovalRouteContext> = {}): RunApprovalRouteContext => ({
      store: {
        getRun: async (id: string) => (id === runId ? run : null),
        listCalls: async () => calls,
        changeApprovalMode: async () => ({ outcome: 'changed', mode: 'full_access', revision: 3 })
      },
      owner: async () => principal,
      decide: async () => ({ ok: true, result: { outcome: 'decided' } }),
      changed: async () => {},
      ...overrides
    });
    const expectRouteError = async (promise: Promise<unknown>, status: number, code: string) => {
      const error = await promise.then(
        () => {
          throw new Error('expected a RouteError');
        },
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(RouteError);
      expect(error).toMatchObject({ status, code });
      expect((error as RouteError).message).toMatch(CHINESE);
    };
    expect(runApprovalRoutes).toHaveLength(5);
    await expectRouteError(
      getRunApprovalModeRoute.handler(ctx(), {
        params: { runId: 'missing-run' },
        query: undefined,
        body: undefined
      }),
      404,
      'RUN_NOT_FOUND'
    );
    expect(
      await getRunApprovalModeRoute.handler(ctx(), {
        params: { runId },
        query: undefined,
        body: undefined
      })
    ).toEqual({ mode: 'on_demand', revision: 2 });
    await expectRouteError(
      setRunApprovalModeRoute.handler(ctx(), {
        params: { runId },
        query: undefined,
        body: { invalid: true }
      }),
      400,
      'INVALID_APPROVAL_MODE'
    );
    await expectRouteError(
      setRunApprovalModeRoute.handler(
        ctx({
          store: {
            getRun: async (id: string) => (id === runId ? run : null),
            listCalls: async () => calls
          } as never
        }),
        {
          params: { runId },
          query: undefined,
          body: { mode: 'full_access', expectedRevision: 2 }
        }
      ),
      503,
      'UNAVAILABLE'
    );
    await expectRouteError(
      setRunApprovalModeRoute.handler(
        ctx({
          store: {
            getRun: async (id: string) => (id === runId ? run : null),
            listCalls: async () => calls,
            changeApprovalMode: async () => ({ outcome: 'rejected', reason: 'stale' })
          } as never
        }),
        {
          params: { runId },
          query: undefined,
          body: { mode: 'full_access', expectedRevision: 2 }
        }
      ),
      409,
      'APPROVAL_MODE_CONFLICT'
    );
    await expectRouteError(
      listRunApprovalsRoute.handler(ctx(), {
        params: { runId: 'missing-run' },
        query: undefined,
        body: undefined
      }),
      404,
      'RUN_NOT_FOUND'
    );
    expect(
      await listRunApprovalsRoute.handler(ctx(), {
        params: { runId },
        query: undefined,
        body: undefined
      })
    ).toEqual({ approvals: [] });
    await expectRouteError(
      decideRunApprovalRoute.handler(ctx(), {
        params: { runId, callId: 'call_1' },
        query: undefined,
        body: { invalid: true }
      }),
      400,
      'INVALID_APPROVAL'
    );
    const refused = await decideRunApprovalRoute
      .handler(ctx({ decide: async () => ({ ok: false, missing: true, reason: 'not-found' }) }), {
        params: { runId, callId: 'call_1' },
        query: undefined,
        body: { requestDigest: 'a'.repeat(64), decision: 'approved' }
      })
      .then(
        () => null,
        (caught: unknown) => caught
      );
    expect(refused).toBeInstanceOf(RouteError);
    expect(refused).toMatchObject({ status: 404, code: 'APPROVAL_REFUSED' });
    expect(
      await decideRunApprovalRoute.handler(ctx(), {
        params: { runId, callId: 'call_1' },
        query: undefined,
        body: { requestDigest: 'a'.repeat(64), decision: 'approved' }
      })
    ).toEqual({ outcome: 'decided' });
  });

  it('localizes harness bootstrap and scheduler refusals', async () => {
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'owner-1' });
    bootstrap.useInstallationServices(async () => []);
    expect(() => bootstrap.useInstallationServices(async () => [])).toThrow(CHINESE);
    await bootstrap.close();

    const scheduler = {
      enqueue: async () => false,
      claim: async () => false,
      release: async () => {}
    };
    const targets = assembleExecutionTargets({
      scheduler: scheduler as never,
      modelClient: {
        id: 'model-client',
        async generate() {
          return { content: 'ok', toolCalls: [] };
        }
      }
    });
    const local = targets[0]!;
    const receipt = await local.execute({
      callId: 'call_sched00001',
      attemptId: 'att_sched000001',
      leaseGeneration: 1,
      capabilityId: 'test.echo',
      capabilityVersion: '1.0.0',
      input: {},
      idempotencyKey: 'idem-sched-0001',
      deadlineMs: 60_000,
      authorization: {
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        subject: 'usr_sched000001',
        grants: []
      },
      target: { id: local.id, kind: local.kind }
    });
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('resource_dispatch_capacity_exceeded');
    expect(receipt.error?.message).toMatch(CHINESE);
  });
});

describe('localized standard plugin routes and owners', () => {
  function agentPluginSupply(version = '1.0.0', body = 'Hello') {
    const files = [
      {
        path: 'plugin.json',
        content: Buffer.from(JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'sample', version }))
      },
      {
        path: 'skills/hello/SKILL.md',
        content: Buffer.from(`---\nname: hello\ndescription: Say hello\n---\n${body}`)
      },
      {
        path: 'mcp.json',
        content: Buffer.from(
          JSON.stringify({
            $schema: MCP_SCHEMA,
            mcpServers: { remote: { type: 'streamable-http', url: 'https://example.invalid/mcp' } }
          })
        )
      }
    ];
    const parsed = parseAgentPluginPackage({ market: 'agent-plugins', files });
    if (!parsed.ok) throw new Error(parsed.error);
    return toStandardPackageSupply(parsed.pkg);
  }

  const standardActor = {
    tenantId: 'tenant-one',
    subjectId: 'reviewer',
    subjectKind: 'user' as const
  };

  function standardSetup() {
    const meta = new InMemoryArtifactMetaStore();
    const artifacts = new ArtifactService(meta, new InMemoryBlobStore());
    const permission = { allowed: true };
    const authority = { authorize: async () => permission.allowed };
    const store = new InMemoryPluginPlatformStore();
    const service = new StandardPluginService(store, { artifacts, authority });
    return { meta, artifacts, permission, authority, store, service };
  }

  function standardRouteContext(
    overrides: Partial<StandardPluginRouteContext> = {}
  ): StandardPluginRouteContext {
    return {
      actor: standardActor,
      service: { assertAction: async () => {} } as unknown as StandardPluginRouteContext['service'],
      packages: async () => ({ items: [] }),
      installations: async () => ({ items: [] }),
      cordis: null,
      ...overrides
    };
  }

  it('localizes StandardPluginRefusal mapping and refusal messages', async () => {
    const zod = standardPluginRefusal(z.string().safeParse(1).error!);
    expect(zod).toBeInstanceOf(StandardPluginRefusal);
    expect(zod).toMatchObject({ status: 400, code: 'invalid_request' });
    expect(zod.message).toMatch(CHINESE);

    const unknown = standardPluginRefusal(new Error('boom'));
    expect(unknown).toMatchObject({ status: 500, code: 'standard_operation_failed' });
    expect(unknown.message).toMatch(CHINESE);

    const statuses: Array<[ConstructorParameters<typeof StandardPluginError>[0], number]> = [
      ['unauthorized', 403],
      ['not_found', 404],
      ['owner_unavailable', 503],
      ['activation_failed', 502],
      ['release_failed', 502],
      ['invalid_package', 400],
      ['conflict', 409],
      ['cas_conflict', 409],
      ['operation_pending', 409],
      ['asset_unavailable', 409]
    ];
    for (const [code, status] of statuses) {
      const refusal = standardPluginRefusal(new StandardPluginError(code, 'x'));
      expect(refusal).toMatchObject({ status, code });
      expect(refusal.message).toMatch(CHINESE);
    }

    const dependency = standardPluginRefusal(
      new StandardPluginError('conflict', '缺少所需能力', 'manifest_dependency_unresolved')
    );
    expect(dependency).toMatchObject({ status: 409, code: 'conflict' });
    expect(dependency.detail).toBe('缺少所需能力');
    expect(dependency.message).toBe('缺少所需能力');
    expect(dependency.message).toMatch(CHINESE);

    const conflict = standardPluginRefusal(new StandardPluginError('conflict', '解析失败'));
    expect(conflict.detail).toBeUndefined();
    expect(conflict.message).toMatch(CHINESE);

    const fallback = new StandardPluginRefusal(500, 'unknown_code');
    expect(fallback.message).toMatch(CHINESE);

    const codes: Array<[string, number]> = [
      ['invalid_request', 400],
      ['unauthenticated', 401],
      ['not_found', 404],
      ['cordis_catalog_unavailable', 503],
      ['persistent_platform_required', 503],
      ['standard_operation_failed', 500]
    ];
    for (const [code, status] of codes) {
      const refusal = new StandardPluginRefusal(status, code);
      expect(refusal).toMatchObject({ status, code });
      expect(refusal.message).toMatch(CHINESE);
    }

    await expect(pluginCordisInventoryRoute.handler(standardRouteContext())).rejects.toMatchObject({
      status: 503,
      code: 'cordis_catalog_unavailable',
      message: expect.stringMatching(CHINESE)
    });

    await expect(
      controlPluginInstallationRoute.handler(standardRouteContext(), {
        params: { id: 'ins-1', action: 'bogus' },
        query: undefined,
        body: {}
      })
    ).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
      message: expect.stringMatching(CHINESE)
    });

    const upgradeWithoutTarget = await controlPluginInstallationRoute
      .handler(standardRouteContext(), {
        params: { id: 'ins-1', action: 'upgrade' },
        query: undefined,
        body: { expectedControlVersion: 1 }
      })
      .then(
        () => null,
        (caught: unknown) => caught
      );
    expect(upgradeWithoutTarget).toBeInstanceOf(StandardPluginError);
    expect(upgradeWithoutTarget).toMatchObject({ code: 'invalid_package' });
    expect((upgradeWithoutTarget as Error).message).toMatch(CHINESE);
  });

  it('localizes plugin owner store and in-memory standard store refusals', async () => {
    const stubEngine = {
      transact: async () => {
        throw new Error('unused');
      },
      query: async () => {
        throw new Error('unused');
      }
    };
    const owners = new SqlPluginOwnerStore(stubEngine as never);
    const now = new Date();
    for (const ttl of [999, 300_001]) {
      await expect(owners.claim('t1', 'ins-1', 'owner-1', now, ttl)).rejects.toThrow(CHINESE);
    }
    await expect(owners.claim('t1', 'ins-1', '   ', now, 60_000)).rejects.toThrow(CHINESE);
    await expect(owners.finalizeReady(0, now)).rejects.toThrow(CHINESE);
    await expect(owners.finalizeReady(501, now)).rejects.toThrow(CHINESE);

    const guarded = new SqlPluginOwnerStore({
      transact: async (work: (tx: never) => Promise<unknown>) =>
        work({
          guard: async () => {
            throw new StorageEngineError('engine_expectation_failed', 'refused');
          },
          query: async () => ({ rows: [], changes: 0 })
        } as never)
    } as never);
    await expect(guarded.claim('t1', 'ins-1', 'owner-1', now, 60_000)).rejects.toThrow(CHINESE);

    const memory = new InMemoryPluginPlatformStore();
    await expect(memory.sealContentDigest('t1', 'missing-pkg', DIGEST)).rejects.toMatchObject({
      code: 'plugin_not_found',
      message: expect.stringMatching(CHINESE)
    });

    const installation = (id: string, key: string): PluginInstallationRecord => ({
      id,
      tenantId: 't1',
      packageId: 'pkg-1',
      scopeKind: 'tenant',
      scopeId: null,
      desiredState: 'disabled',
      observedState: 'installed_disabled',
      controlVersion: 1,
      idempotencyKey: key,
      activatedAt: null,
      revokedAt: null,
      revokeReason: null,
      lastError: null,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString()
    });
    await memory.insertPackage(packageRecord());
    await memory.insertInstallation(installation('ins-a', 'key-shared'));
    await expect(
      memory.transactStandard('t1', (state) => {
        state.installations.push(installation('ins-b', 'key-shared'));
      })
    ).rejects.toThrow(CHINESE);

    const locked = memory.withStandardTransitionLock('t1', 'ins-lock', async () => {
      await expect(
        memory.withStandardTransitionLock('t1', 'ins-lock', async () => 'nested')
      ).rejects.toMatchObject({
        code: 'operation_pending',
        message: expect.stringMatching(CHINESE)
      });
      return 'held';
    });
    await expect(locked).resolves.toBe('held');

    const dependencyPkg = packageRecord({
      id: 'pkg-dep',
      packageKey: 'dep',
      version: '1.0.0'
    });
    const otherPkg = packageRecord({
      id: 'pkg-other',
      packageKey: 'other',
      version: '1.0.0'
    });
    await memory.insertPackage(otherPkg);
    const dependentPkg = packageRecord({
      id: 'pkg-root',
      packageKey: 'root',
      version: '1.0.0',
      dependencies: [{ sourceNamespace: 'community', packageKey: 'dep', version: '1.0.0' }]
    });
    await memory.insertPackage(dependencyPkg);
    await memory.insertPackage(dependentPkg);
    await memory.insertInstallation({
      ...installation('ins-dep', 'key-dep'),
      packageId: 'pkg-dep',
      dependencyLock: [
        {
          packageId: 'pkg-other',
          sourceNamespace: 'community',
          packageKey: 'other',
          version: '1.0.0',
          digest: DIGEST,
          installOrder: 0
        }
      ]
    });
    await expect(memory.reserveEnable('t1', 'ins-dep', 1, now.toISOString())).rejects.toMatchObject(
      { code: 'plugin_dependency_missing', message: expect.stringMatching(CHINESE) }
    );
    await memory.insertInstallation({
      ...installation('ins-root', 'key-root'),
      packageId: 'pkg-root',
      desiredState: 'enabled',
      observedState: 'active',
      dependencyLock: [
        {
          packageId: 'pkg-dep',
          sourceNamespace: 'community',
          packageKey: 'dep',
          version: '1.0.0',
          digest: DIGEST,
          installOrder: 0
        },
        {
          packageId: 'pkg-root',
          sourceNamespace: 'community',
          packageKey: 'root',
          version: '1.0.0',
          digest: DIGEST,
          installOrder: 1
        }
      ]
    });
    await expect(
      memory.reserveRelease('t1', 'ins-dep', 1, now.toISOString(), 'disabled')
    ).rejects.toMatchObject({
      code: 'plugin_dependency_conflict',
      message: expect.stringMatching(CHINESE)
    });
  });

  it('localizes plugin platform service owner and lifecycle refusals', async () => {
    const store = new InMemoryPluginPlatformStore();
    expect(
      () =>
        new PluginPlatformService(store, {
          ownerStore: {} as PluginOwnerStore
        })
    ).toThrow(CHINESE);

    const service = new PluginPlatformService(store);
    await expect(
      service.registerPackage({
        tenantId: 't1',
        sourceNamespace: 'agent-plugins',
        packageKey: 'sample',
        version: '1.0.0',
        digest: DIGEST,
        kind: 'tool'
      })
    ).rejects.toMatchObject({
      code: 'plugin_invalid_state',
      message: expect.stringMatching(CHINESE)
    });
    await expect(
      service.install({
        tenantId: 't1',
        packageId: 'missing-pkg',
        scopeKind: 'tenant',
        idempotencyKey: 'missing'
      })
    ).rejects.toMatchObject({
      code: 'plugin_not_found',
      message: expect.stringMatching(CHINESE)
    });

    const withdrawn = await service.registerPackage({
      tenantId: 't1',
      sourceNamespace: 'community',
      packageKey: 'retired',
      version: '1.0.0',
      digest: DIGEST,
      kind: 'tool'
    });
    await store.insertPackage({ ...withdrawn, status: 'withdrawn' });
    await expect(
      service.install({
        tenantId: 't1',
        packageId: withdrawn.id,
        scopeKind: 'tenant',
        idempotencyKey: 'withdrawn'
      })
    ).rejects.toMatchObject({
      code: 'plugin_withdrawn',
      message: expect.stringMatching(CHINESE)
    });

    const trusted = await service.registerPackage({
      tenantId: 't1',
      sourceNamespace: 'community',
      packageKey: 'trusted-one',
      version: '1.0.0',
      digest: DIGEST,
      kind: 'tool'
    });
    await store.insertPackage({ ...trusted, trust: 'trusted' });
    const trustedInstall = await service.install({
      tenantId: 't1',
      packageId: trusted.id,
      scopeKind: 'tenant',
      idempotencyKey: 'trusted-install'
    });
    await expect(
      service.enable(
        't1',
        trustedInstall.installation.id,
        trustedInstall.installation.controlVersion
      )
    ).rejects.toMatchObject({
      code: 'plugin_activation_failed',
      message: expect.stringMatching(CHINESE)
    });

    const activeStore = new InMemoryPluginPlatformStore();
    const activeService = new PluginPlatformService(activeStore);
    const activePkg = await activeService.registerPackage({
      tenantId: 't1',
      sourceNamespace: 'community',
      packageKey: 'active-one',
      version: '1.0.0',
      digest: DIGEST,
      kind: 'tool'
    });
    await activeStore.insertPackage({ ...activePkg, trust: 'trusted' });
    const activeInstall = await activeService.install({
      tenantId: 't1',
      packageId: activePkg.id,
      scopeKind: 'tenant',
      idempotencyKey: 'active-install'
    });
    await activeStore.updateInstallation(
      't1',
      activeInstall.installation.id,
      activeInstall.installation.controlVersion,
      {
        desiredState: 'enabled',
        observedState: 'active',
        updatedAt: new Date().toISOString()
      }
    );
    await expect(
      activeService.enable(
        't1',
        activeInstall.installation.id,
        activeInstall.installation.controlVersion + 1
      )
    ).rejects.toMatchObject({
      code: 'plugin_activation_failed',
      message: expect.stringMatching(CHINESE)
    });
    await expect(
      activeService.resumeActive('t1', activeInstall.installation.id)
    ).rejects.toMatchObject({
      code: 'plugin_activation_failed',
      message: expect.stringMatching(CHINESE)
    });

    await activeService.close();
    await expect(
      activeService.enable(
        't1',
        activeInstall.installation.id,
        activeInstall.installation.controlVersion + 1
      )
    ).rejects.toMatchObject({
      code: 'plugin_invalid_state',
      message: expect.stringMatching(CHINESE)
    });
  });

  it('localizes StandardPluginService import, approval and lifecycle refusals', async () => {
    const h = standardSetup();
    const source = agentPluginSupply();
    await expect(h.service.importPackage(standardActor, source, '')).rejects.toMatchObject({
      code: 'invalid_package',
      message: expect.stringMatching(CHINESE)
    });

    h.permission.allowed = false;
    await expect(h.service.importPackage(standardActor, source, 'denied')).rejects.toMatchObject({
      code: 'unauthorized',
      message: expect.stringMatching(CHINESE)
    });
    h.permission.allowed = true;

    const revision = await h.service.importPackage(standardActor, source, 'delivery');
    await expect(
      h.service.importPackage(standardActor, agentPluginSupply('1.0.0', 'Changed'), 'delivery')
    ).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(CHINESE) });

    await expect(h.service.inspect(standardActor, 'missing-id')).rejects.toMatchObject({
      code: 'not_found',
      message: expect.stringMatching(CHINESE)
    });

    const row = await h.service.install(standardActor, {
      packageId: revision.packageId,
      idempotencyKey: 'install-1'
    });
    await expect(
      h.service.enable(standardActor, row.id, row.controlVersion + 5)
    ).rejects.toMatchObject({
      code: 'cas_conflict',
      message: expect.stringMatching(CHINESE)
    });
    await expect(
      h.service.setCodeApproval(standardActor, revision.packageId, DIGEST, true)
    ).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(CHINESE) });

    const tampered = structuredClone(source);
    tampered.digest = `sha256:${'c'.repeat(64)}`;
    await expect(
      h.service.importPackage(standardActor, tampered, 'tampered')
    ).rejects.toMatchObject({ code: 'invalid_package', message: expect.stringMatching(CHINESE) });

    await expect(
      h.service.install(standardActor, {
        packageId: revision.packageId,
        scopeKind: 'user',
        scopeId: null,
        idempotencyKey: ''
      })
    ).rejects.toMatchObject({ code: 'invalid_package', message: expect.stringMatching(CHINESE) });

    await expect(h.service.enable(standardActor, row.id, row.controlVersion)).rejects.toMatchObject(
      { message: expect.stringMatching(CHINESE) }
    );
  });
});

describe('localized model gateway key, catalog routes and native binding', () => {
  const TENANT = 't1';
  const ACCOUNT = 'svc123456789';
  const OWNER = 'owner-1';
  const ACTOR: GatewayActor = { tenantId: TENANT, userId: 'admin-1' };

  function governedStack(options: { status?: string; deny?: boolean } = {}) {
    const grants = new Map<string, GatewayServiceAccountGrant>();
    grants.set(`${TENANT}/${ACCOUNT}`, {
      ownerUserId: OWNER,
      scopes: ['models.read'],
      endpointScope: ['/v1/chat'],
      modelScope: ['gpt-x'],
      workspaceScope: [],
      ipAllowlist: [],
      ...(options.status ? { status: options.status } : {})
    });
    const keysStore = new InMemoryGatewayApiKeyStore();
    const audit = new InMemoryGatewayKeyAuditLog();
    const transactor = new InMemoryGatewayKeyTransactor(keysStore, audit);
    const governed = new GovernedGatewayKeyService({
      store: new InMemoryGovernedKeyStore(keysStore),
      accounts: {
        read: async ({ tenantId, subjectId }) => grants.get(`${tenantId}/${subjectId}`) ?? null
      },
      permissions: {
        authorize: async () => (options.deny ? 'deny' : 'allow')
      },
      transactor,
      audit,
      now: () => new Date('2026-09-19T00:00:00.000Z')
    });
    return { governed, grants };
  }

  it('localizes governed gateway key refusals', async () => {
    const { governed, grants } = governedStack();
    const invalidCommands = [
      { serviceAccountId: '', name: 'key' },
      { serviceAccountId: ACCOUNT, name: '  ' }
    ];
    for (const command of invalidCommands) {
      await expect(governed.create(ACTOR, command)).rejects.toMatchObject({
        code: 'gateway_key_invalid',
        message: expect.stringMatching(CHINESE)
      });
    }
    await expect(
      governed.create(ACTOR, { serviceAccountId: 'missing', name: 'key' })
    ).rejects.toMatchObject({
      code: 'gateway_key_not_found',
      message: expect.stringMatching(CHINESE)
    });
    await expect(governed.locate(TENANT, 'missing-key')).rejects.toMatchObject({
      code: 'gateway_key_not_found',
      message: expect.stringMatching(CHINESE)
    });

    const created = await governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'key' });
    await expect(
      governed.rotate(ACTOR, created.key.id, { overlapHours: Number.NaN })
    ).rejects.toMatchObject({
      code: 'gateway_key_invalid',
      message: expect.stringMatching(CHINESE)
    });
    await expect(
      governed.rotate(ACTOR, created.key.id, { overlapHours: 721 })
    ).rejects.toMatchObject({
      code: 'gateway_key_invalid',
      message: expect.stringMatching(CHINESE)
    });
    await expect(governed.rotate(ACTOR, 'missing-key', {})).rejects.toMatchObject({
      code: 'gateway_key_not_found',
      message: expect.stringMatching(CHINESE)
    });
    await expect(governed.revoke(ACTOR, 'missing-key')).rejects.toMatchObject({
      code: 'gateway_key_not_found',
      message: expect.stringMatching(CHINESE)
    });

    const disabled = governedStack({ status: 'disabled' });
    await expect(
      disabled.governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'key' })
    ).rejects.toMatchObject({
      code: 'gateway_key_not_found',
      message: expect.stringMatching(CHINESE)
    });

    const denied = governedStack({ deny: true });
    await expect(
      denied.governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'key' })
    ).rejects.toBeInstanceOf(GatewayKeyError);

    expect(grants.size).toBe(1);
  });

  it('localizes model catalog route validation and model check refusals', async () => {
    const invalid = invalidModelCatalogRequest();
    expect(invalid).toBeInstanceOf(RouteError);
    expect(invalid).toMatchObject({ status: 400, code: 'modelhub_invalid_request' });
    expect(invalid.message).toMatch(CHINESE);

    const ownActor = {
      tenantId: TENANT,
      userId: 'user-1',
      admin: false,
      managementScope: 'own' as const
    };
    const stubService = {
      listProviders: async () => [],
      updateProvider: async () => ({}),
      updateModel: async () => ({})
    };
    const ctx = (
      actor: ModelCatalogRouteContext['actor'],
      service: Partial<ModelCatalogRouteContext['service']> = {}
    ): ModelCatalogRouteContext => ({
      actor,
      service: { ...stubService, ...service } as ModelCatalogRouteContext['service']
    });

    const missingId = await updateOwnProviderRoute
      .handler(ctx(ownActor), { params: undefined, query: {}, body: { name: 'x' } })
      .then(
        () => null,
        (caught: unknown) => caught
      );
    expect(missingId).toBeInstanceOf(RouteError);
    expect(missingId).toMatchObject({ status: 400, code: 'modelhub_invalid_request' });
    expect((missingId as Error).message).toMatch(CHINESE);

    const invalidBody = await updateOwnModelRoute
      .handler(ctx(ownActor), {
        params: undefined,
        query: { id: 'model-1' },
        body: { providerId: 123 }
      })
      .then(
        () => null,
        (caught: unknown) => caught
      );
    expect(invalidBody).toBeInstanceOf(RouteError);
    expect(invalidBody).toMatchObject({ status: 400, code: 'modelhub_invalid_request' });
    expect((invalidBody as Error).message).toMatch(CHINESE);

    const unauthorized = await listOwnProvidersRoute
      .handler(
        ctx({
          tenantId: TENANT,
          userId: 'user-1',
          admin: false,
          managementScope: 'platform'
        }),
        { params: undefined, query: undefined, body: undefined }
      )
      .then(
        () => null,
        (caught: unknown) => caught
      );
    expect(unauthorized).toBeInstanceOf(RouteError);
    expect(unauthorized).toMatchObject({ status: 403, code: 'modelhub_unauthorized' });
    expect((unauthorized as Error).message).toMatch(CHINESE);

    const created = await createOwnProviderRoute
      .handler(ctx(ownActor, { createProvider: async () => ({ id: 'p1' }) as never }), {
        params: undefined,
        query: undefined,
        body: {
          providerKey: 'zai',
          name: 'Z.ai',
          baseUrl: 'https://provider.invalid/v1'
        }
      })
      .catch(() => null);
    expect(created).not.toBeNull();

    const checkCtx = (overrides: Partial<ModelCheckRouteContext> = {}): ModelCheckRouteContext => ({
      caller: ['user-1'],
      defaults: async () => ({ defaultModelId: 'auto', effectiveModelId: null }),
      checker: () => null,
      ...overrides
    });

    await expect(
      modelCheckRoute.handler(checkCtx(), {
        params: undefined,
        query: undefined,
        body: { modelId: '  ' }
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'modelhub_invalid_request',
      message: expect.stringMatching(CHINESE)
    });

    await expect(
      modelCheckRoute.handler(
        checkCtx({
          defaults: async () => ({ defaultModelId: 'm1', effectiveModelId: 'm1' })
        }),
        { params: undefined, query: undefined, body: {} }
      )
    ).rejects.toMatchObject({
      status: 503,
      code: 'model_check_unavailable',
      message: expect.stringMatching(CHINESE)
    });

    await expect(
      modelCheckRoute.handler(checkCtx(), { params: undefined, query: undefined, body: {} })
    ).resolves.toMatchObject({ status: 'empty' });

    await expect(
      modelCheckRoute.handler(
        checkCtx({ defaults: async () => ({ defaultModelId: 'm1', effectiveModelId: null }) }),
        { params: undefined, query: undefined, body: {} }
      )
    ).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('localizes personal provider native binding refusals', async () => {
    const principal = { tenantId: TENANT, userId: 'user-1' };
    const secondPrincipal = { tenantId: TENANT, userId: 'user-2' };
    let subjects = [principal];
    const store = new InMemoryModelCatalogStore();
    const policy = new TenantScopeModelAccessPolicy(store, async () => subjects);
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const service = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({ store, credentials }),
      policy
    );
    const actor = { tenantId: TENANT, userId: principal.userId, admin: false };

    const makeProvider = async (overrides: Partial<ProviderInput> = {}) =>
      service.createProvider(actor, {
        providerKey: 'zai',
        name: 'Z.ai',
        baseUrl: 'https://provider.invalid/api/anthropic',
        apiKey: 'synthetic-secret',
        ...overrides
      });

    const provider = await makeProvider();
    const resolved = await resolveNativeBinding(
      store,
      policy,
      principal,
      `personal/${provider.id}/vendor/glm-5.3`
    );
    expect(resolved).toMatchObject({
      kind: 'personal-provider',
      route: { id: null, upstreamModelId: 'vendor/glm-5.3' }
    });

    await expect(
      resolveNativeBinding(store, policy, principal, 'personal/missing-provider/x')
    ).rejects.toMatchObject({
      code: 'model_not_authorized',
      message: expect.stringMatching(CHINESE)
    });

    for (const address of ['zai/', 'zai/a b', `zai/${'a'.repeat(257)}`]) {
      await expect(resolveNativeBinding(store, policy, principal, address)).rejects.toMatchObject({
        code: 'modelhub_invalid_request',
        message: expect.stringMatching(CHINESE)
      });
    }

    await expect(
      resolveNativeBinding(store, policy, principal, 'zai/vendor/model')
    ).resolves.toMatchObject({ kind: 'personal-provider' });

    await service.createProvider(
      { tenantId: TENANT, userId: secondPrincipal.userId, admin: false },
      {
        providerKey: 'zai',
        name: 'Z.ai second owner',
        baseUrl: 'https://provider.invalid/api/anthropic',
        apiKey: 'synthetic-secret'
      }
    );
    subjects = [principal, secondPrincipal];
    await expect(
      resolveNativeBinding(store, policy, principal, 'zai/vendor/model')
    ).rejects.toMatchObject({
      code: 'modelhub_invalid_request',
      message: expect.stringMatching(CHINESE)
    });
    subjects = [principal];

    await store.updateProvider(TENANT, provider.id, { status: 'disabled' }, principal.userId);
    await expect(
      resolveNativeBinding(store, policy, principal, 'personal/' + provider.id + '/vendor/model')
    ).rejects.toMatchObject({
      code: 'model_route_unavailable',
      message: expect.stringMatching(CHINESE)
    });

    const noCredential = await makeProvider({
      providerKey: 'nocred',
      name: 'No credential',
      baseUrl: 'https://nocred.invalid/v1',
      apiKey: null
    });
    await expect(
      resolveNativeBinding(store, policy, principal, `personal/${noCredential.id}/vendor/model`)
    ).rejects.toMatchObject({
      code: 'modelhub_credential_unavailable',
      message: expect.stringMatching(CHINESE)
    });

    const serviceBound = await makeProvider({
      providerKey: 'svc-bound',
      name: 'Service bound',
      baseUrl: 'https://svc-bound.invalid/v1'
    });
    await store.updateProvider(
      TENANT,
      serviceBound.id,
      {
        modelService: {
          id: 'unknown-service',
          endpoint: 'chat',
          version: '1.0.0',
          digest: DIGEST
        }
      },
      principal.userId
    );
    await expect(
      resolveNativeBinding(store, policy, principal, `personal/${serviceBound.id}/vendor/model`)
    ).rejects.toMatchObject({
      code: 'model_route_unavailable',
      message: expect.stringMatching(CHINESE)
    });
  });
});

describe('localized API route messages', () => {
  it('localizes A2A peer management route refusals', async () => {
    const record = {
      tenantId: 'local',
      workspaceId: 'default',
      peerId: 'peer-1',
      baseUrl: 'https://peer.example',
      cardJson: {},
      cardVersion: 'v1',
      credentialRef: null,
      revision: 1,
      enabled: true,
      revokedAt: null,
      approvedBy: 'user-1',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z')
    };
    const peerApprovals = {
      listPeerApprovals: vi.fn(async () => [record]),
      approvePeer: vi.fn(async () => record),
      updatePeer: vi.fn(async () => record as typeof record | null),
      revokePeer: vi.fn(async () => true)
    };
    const credentials = {
      configure: vi.fn(async () => ({
        peerId: 'peer-1',
        credentialRef: 'cred-1',
        origin: 'https://peer.example',
        revision: 1,
        updatedAt: new Date()
      })),
      revoke: vi.fn(async () => true)
    };
    const build = (
      options: { actor?: { tenantId: string; userId: string } | null; authorize?: boolean } = {}
    ) => {
      const app = makeApp();
      registerA2APeersRoutes(app, {
        peerApprovals: peerApprovals as never,
        credentials: credentials as never,
        scope: { tenantId: 'local', workspaceId: 'default' },
        authorize: async () => options.authorize ?? true,
        resolveActor: () =>
          options.actor === undefined ? { tenantId: 'local', userId: 'user-1' } : options.actor
      });
      return app;
    };

    const anonymous = await build({ actor: null }).inject({
      method: 'GET',
      url: '/api/v1/a2a-peers'
    });
    expect(anonymous.statusCode).toBe(401);
    assertChineseProblem(anonymous.json(), 'authentication_required');

    const foreign = await build({ actor: { tenantId: 'other', userId: 'user-1' } }).inject({
      method: 'GET',
      url: '/api/v1/a2a-peers'
    });
    expect(foreign.statusCode).toBe(403);
    assertChineseProblem(foreign.json(), 'a2a_scope_tenant_mismatch');

    const denied = await build({ authorize: false }).inject({
      method: 'GET',
      url: '/api/v1/a2a-peers'
    });
    expect(denied.statusCode).toBe(403);
    assertChineseProblem(denied.json(), 'a2a_manage_required');

    const app = build();
    const invalidApprove = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/approve',
      payload: {}
    });
    expect(invalidApprove.statusCode).toBe(400);
    assertChineseProblem(invalidApprove.json(), 'invalid_a2a_peer_request');

    peerApprovals.approvePeer.mockRejectedValueOnce(new Error('bad'));
    const failedApprove = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/approve',
      payload: {
        peerId: 'peer-1',
        baseUrl: 'https://peer.example',
        cardJson: {},
        cardVersion: 'v1'
      }
    });
    expect(failedApprove.statusCode).toBe(400);
    assertChineseProblem(failedApprove.json(), 'invalid_a2a_peer_request');

    const missingId = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/update',
      payload: {}
    });
    expect(missingId.statusCode).toBe(400);
    assertChineseProblem(missingId.json(), 'invalid_a2a_peer_request');

    const invalidUpdate = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/update?id=peer-1',
      payload: { enabled: 'yes' }
    });
    expect(invalidUpdate.statusCode).toBe(400);
    assertChineseProblem(invalidUpdate.json(), 'invalid_a2a_peer_request');

    peerApprovals.updatePeer.mockResolvedValueOnce(null);
    const notFoundUpdate = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/update?id=peer-1',
      payload: { enabled: true }
    });
    expect(notFoundUpdate.statusCode).toBe(404);
    assertChineseProblem(notFoundUpdate.json(), 'a2a_peer_not_found');

    peerApprovals.updatePeer.mockRejectedValueOnce(new Error('bad'));
    const failedUpdate = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/update?id=peer-1',
      payload: { enabled: true }
    });
    expect(failedUpdate.statusCode).toBe(400);
    assertChineseProblem(failedUpdate.json(), 'invalid_a2a_peer_request');

    const revokeMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/revoke'
    });
    expect(revokeMissing.statusCode).toBe(400);
    assertChineseProblem(revokeMissing.json(), 'invalid_a2a_peer_request');

    peerApprovals.revokePeer.mockResolvedValueOnce(false);
    const revokeNotFound = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/revoke?id=peer-1'
    });
    expect(revokeNotFound.statusCode).toBe(404);
    assertChineseProblem(revokeNotFound.json(), 'a2a_peer_not_found');

    const credMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/credentials',
      payload: { headers: {} }
    });
    expect(credMissing.statusCode).toBe(400);
    assertChineseProblem(credMissing.json(), 'invalid_a2a_peer_request');

    const credInvalid = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/credentials?id=peer-1',
      payload: { headers: { a: '' } }
    });
    expect(credInvalid.statusCode).toBe(400);
    assertChineseProblem(credInvalid.json(), 'invalid_a2a_peer_request');

    const credEmpty = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/credentials?id=peer-1',
      payload: { headers: {} }
    });
    expect(credEmpty.statusCode).toBe(400);
    assertChineseProblem(credEmpty.json(), 'invalid_a2a_peer_request');

    credentials.configure.mockRejectedValueOnce(new Error('bad'));
    const credFailed = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/credentials?id=peer-1',
      payload: { headers: { Authorization: 'Bearer x' } }
    });
    expect(credFailed.statusCode).toBe(400);
    assertChineseProblem(credFailed.json(), 'invalid_a2a_peer_request');

    const deleteMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/credentials/delete'
    });
    expect(deleteMissing.statusCode).toBe(400);
    assertChineseProblem(deleteMissing.json(), 'invalid_a2a_peer_request');

    credentials.revoke.mockRejectedValueOnce(new Error('bad'));
    const deleteFailed = await app.inject({
      method: 'POST',
      url: '/api/v1/a2a-peers/credentials/delete?id=peer-1'
    });
    expect(deleteFailed.statusCode).toBe(400);
    assertChineseProblem(deleteFailed.json(), 'invalid_a2a_peer_request');
  });

  it('localizes channel webhook and bot-link refusals', async () => {
    let decodeImpl: (
      host: string,
      headers: unknown,
      body: Buffer
    ) => Promise<Record<string, unknown>> = async () => ({ ignored: 'noop' });
    let verifyImpl: (
      host: string,
      query: unknown
    ) => Promise<{ echo: string; ok: boolean }> = async () => ({ echo: 'ok', ok: true });
    const registry = new ChannelRegistry([
      {
        provider: 'feishu',
        decoder: {
          decode: (host: string, headers: unknown, body: Buffer) => decodeImpl(host, headers, body),
          verify: (host: string, query: unknown) => verifyImpl(host, query)
        }
      } as never
    ]);
    let actor: { tenantId: string; userId: string } | null = { tenantId: 't1', userId: 'u1' };
    let admin = true;
    let botLink: {
      botLink: (
        provider: string,
        host: string
      ) => Promise<{ appId: string; botOpenId: string; link: string }>;
    } | null = { botLink: async () => ({ appId: 'a', botOpenId: 'b', link: 'https://l' }) };
    const app = makeApp();
    app.decorateRequest('sessionPrincipal', null);
    app.addHook('onRequest', async (request) => {
      (request as unknown as { sessionPrincipal: unknown }).sessionPrincipal = actor
        ? { user: { id: actor.userId, tenantId: actor.tenantId } }
        : null;
    });
    registerChannelRoutes(app, {
      registry,
      inbound: {
        admitChannel: async () => ({
          provider: 'feishu',
          providerEventId: 'e1',
          sessionId: 's1',
          conversationId: 'c1',
          created: true
        })
      } as never,
      botLink: {
        botLink: (provider: string, host: string) => botLink!.botLink(provider, host)
      } as never,
      requireAdmin: async () => admin
    });

    const post = (url: string, payload = '{}') =>
      app.inject({
        method: 'POST',
        url,
        payload,
        headers: { 'content-type': 'application/json' }
      });

    const unknown = await post('/integrations/unknown/events');
    expect(unknown.statusCode).toBe(404);
    assertChineseError(unknown.json(), 'channel_not_registered');

    decodeImpl = async () => {
      throw new ChannelError('channel_event_unauthorized', 'unauthorized');
    };
    const unauthorized = await post('/integrations/feishu/events');
    expect(unauthorized.statusCode).toBe(401);
    assertChineseError(unauthorized.json(), 'channel_event_unauthorized');

    decodeImpl = async () => {
      throw new PluginUnavailableError('飞书插件');
    };
    const unavailable = await post('/integrations/feishu/events');
    expect(unavailable.statusCode).toBe(503);
    assertChineseError(unavailable.json(), 'channel_event_unavailable');

    decodeImpl = async () => {
      throw new ChannelError('channel_event_credentials', 'missing credentials');
    };
    const noCredentials = await post('/integrations/feishu/events');
    expect(noCredentials.statusCode).toBe(503);
    assertChineseError(noCredentials.json(), 'channel_event_unavailable');

    decodeImpl = async () => {
      throw new Error('decode failed');
    };
    const invalid = await post('/integrations/feishu/events');
    expect(invalid.statusCode).toBe(400);
    assertChineseError(invalid.json(), 'invalid_channel_event');

    decodeImpl = async () => ({ binding: { providerUserId: 'p1', code: 'c' } });
    const noBinder = await post('/integrations/feishu/events');
    expect(noBinder.statusCode).toBe(503);
    assertChineseError(noBinder.json(), 'channel_binding_unavailable');

    decodeImpl = async () => ({});
    const empty = await post('/integrations/feishu/events');
    expect(empty.statusCode).toBe(400);
    assertChineseError(empty.json(), 'invalid_channel_event');

    const message = {
      provider: 'feishu',
      providerEventId: 'e1',
      providerConversation: 'c1',
      providerUserId: 'p1',
      kind: 'text',
      text: 'hi'
    };
    decodeImpl = async () => ({ message, interaction: { providerUserId: 'p1' } });
    const missingInteraction = await post('/integrations/feishu/events');
    expect(missingInteraction.statusCode).toBe(503);
    assertChineseError(missingInteraction.json(), 'channel_admission_unavailable');

    decodeImpl = async () => ({ message });
    const inboundApp = makeApp();
    registerChannelRoutes(inboundApp, {
      registry,
      inbound: null,
      botLink: null,
      requireAdmin: async () => true
    });
    const noInbound = await inboundApp.inject({
      method: 'POST',
      url: '/integrations/feishu/events',
      payload: '{}',
      headers: { 'content-type': 'application/json' }
    });
    expect(noInbound.statusCode).toBe(503);
    assertChineseError(noInbound.json(), 'channel_admission_unavailable');

    const decodeInvalid = makeApp();
    registerChannelRoutes(decodeInvalid, {
      registry,
      inbound: {
        admitChannel: async () => {
          throw new ChannelError('channel_invalid', 'invalid');
        }
      } as never,
      botLink: null,
      requireAdmin: async () => true
    });
    decodeImpl = async () => ({ message });
    const invalidMessage = await decodeInvalid.inject({
      method: 'POST',
      url: '/integrations/feishu/events',
      payload: '{}',
      headers: { 'content-type': 'application/json' }
    });
    expect(invalidMessage.statusCode).toBe(400);
    assertChineseError(invalidMessage.json(), 'invalid_channel_event');

    const decodeUnbound = makeApp();
    registerChannelRoutes(decodeUnbound, {
      registry,
      inbound: {
        admitChannel: async () => {
          throw new ChannelError('channel_identity_unbound', 'unbound');
        }
      } as never,
      botLink: null,
      requireAdmin: async () => true
    });
    decodeImpl = async () => ({ message });
    const unbound = await decodeUnbound.inject({
      method: 'POST',
      url: '/integrations/feishu/events',
      payload: '{}',
      headers: { 'content-type': 'application/json' }
    });
    expect(unbound.statusCode).toBe(200);
    expect(unbound.json()).toMatchObject({ status: 'ignored', reason: 'identity_unbound' });

    const decodeBindFail = makeApp();
    registerChannelRoutes(decodeBindFail, {
      registry,
      inbound: null,
      botLink: null,
      requireAdmin: async () => true,
      binder: {
        bindChannelIdentity: async () => {
          throw new Error('rejected');
        }
      } as never
    });
    decodeImpl = async () => ({ binding: { providerUserId: 'p1', code: 'c' } });
    const bindRejected = await decodeBindFail.inject({
      method: 'POST',
      url: '/integrations/feishu/events',
      payload: '{}',
      headers: { 'content-type': 'application/json' }
    });
    expect(bindRejected.statusCode).toBe(400);
    assertChineseError(bindRejected.json(), 'channel_binding_rejected');

    const unknownProvider = await app.inject({
      method: 'GET',
      url: '/integrations/events?provider=unknown'
    });
    expect(unknownProvider.statusCode).toBe(404);
    assertChineseError(unknownProvider.json(), 'channel_not_registered');

    verifyImpl = async () => {
      throw new Error('verify failed');
    };
    const verifyFailed = await app.inject({
      method: 'GET',
      url: '/integrations/events?provider=feishu'
    });
    expect(verifyFailed.statusCode).toBe(503);
    assertChineseError(verifyFailed.json(), 'channel_event_unavailable');

    verifyImpl = async () => ({ echo: '', ok: false });
    const verifyDenied = await app.inject({
      method: 'GET',
      url: '/integrations/events?provider=feishu'
    });
    expect(verifyDenied.statusCode).toBe(401);
    assertChineseError(verifyDenied.json(), 'channel_event_unauthorized');

    actor = null;
    const anonymous = await app.inject({
      method: 'GET',
      url: '/api/center/v1/integrations/feishu/bot-link'
    });
    expect(anonymous.statusCode).toBe(401);
    assertChineseError(anonymous.json(), 'unauthorized');

    actor = { tenantId: 't1', userId: 'u1' };
    admin = false;
    const notAdmin = await app.inject({
      method: 'GET',
      url: '/api/center/v1/integrations/feishu/bot-link'
    });
    expect(notAdmin.statusCode).toBe(403);
    assertChineseError(notAdmin.json(), 'channel_unauthorized');

    admin = true;
    const nullLinkApp = makeApp();
    nullLinkApp.decorateRequest('sessionPrincipal', null);
    nullLinkApp.addHook('onRequest', async (request) => {
      (request as unknown as { sessionPrincipal: unknown }).sessionPrincipal = {
        user: { id: 'u1', tenantId: 't1' }
      };
    });
    registerChannelRoutes(nullLinkApp, {
      registry,
      inbound: null,
      botLink: null,
      requireAdmin: async () => true
    });
    const noLink = await nullLinkApp.inject({
      method: 'GET',
      url: '/api/center/v1/integrations/feishu/bot-link'
    });
    expect(noLink.statusCode).toBe(503);
    assertChineseError(noLink.json(), 'channel_bot_link_unavailable');

    botLink = {
      botLink: async () => {
        throw new Error('link failed');
      }
    };
    const linkFailed = await app.inject({
      method: 'GET',
      url: '/api/center/v1/integrations/feishu/bot-link'
    });
    expect(linkFailed.statusCode).toBe(503);
    assertChineseError(linkFailed.json(), 'channel_bot_link_unavailable');
  });

  it('localizes MCP admin route refusals', async () => {
    const app = makeApp();
    const decisions = new McpInputDecisionMailbox();
    const owner = {
      approve: vi.fn(async () => ({})),
      revokeApproval: vi.fn(async () => ({}))
    };
    let actor: { tenantId: string; userId: string } | null = { tenantId: 't1', userId: 'u1' };
    let permitted = true;
    registerMcpAdminRoutes(app, {
      owner: owner as never,
      store: {
        transact: async (_tenant: string, fn: (state: never) => Promise<unknown>) =>
          fn({ approvals: [], bindings: [] } as never)
      } as never,
      decisions,
      workspaceId: 'ws',
      resolveActor: () => actor,
      hasPermission: async () => permitted,
      capabilities: () => ({}) as never
    });

    actor = null;
    const anonymous = await app.inject({ method: 'GET', url: '/api/v1/mcp/approvals' });
    expect(anonymous.statusCode).toBe(401);
    assertChineseError(anonymous.json(), 'authentication_required');

    actor = { tenantId: 't1', userId: 'u1' };
    permitted = false;
    const unauthorized = await app.inject({ method: 'GET', url: '/api/v1/mcp/approvals' });
    expect(unauthorized.statusCode).toBe(403);
    assertChineseError(unauthorized.json(), 'mcp_unauthorized');

    permitted = true;
    const invalidAddress = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/endpoint-addresses',
      payload: {}
    });
    expect(invalidAddress.statusCode).toBe(400);
    assertChineseError(invalidAddress.json(), 'mcp_invalid_request');

    const unresolved = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/endpoint-addresses',
      payload: { url: 'ftp://example.invalid/mcp' }
    });
    expect(unresolved.statusCode).toBe(422);
    assertChineseError(unresolved.json(), 'mcp_endpoint_unresolved');

    const invalidApprove = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/approvals',
      payload: {}
    });
    expect(invalidApprove.statusCode).toBe(400);
    assertChineseError(invalidApprove.json(), 'mcp_invalid_request');

    const approveBody = {
      installationId: 'ins-1',
      componentId: 'comp-1',
      packageDigest: DIGEST,
      expectedRevision: null,
      url: 'https://example.invalid/mcp',
      addresses: ['203.0.113.1'],
      allowPrivateNetwork: false,
      headers: {}
    };
    owner.approve.mockRejectedValueOnce(new McpBoundaryError('approval_conflict'));
    const boundary = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/approvals',
      payload: approveBody
    });
    expect(boundary.statusCode).toBe(409);
    assertChineseError(boundary.json(), 'approval_conflict');

    owner.approve.mockRejectedValueOnce(new StandardPluginError('not_found', 'missing'));
    const missingInstallation = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/approvals',
      payload: approveBody
    });
    expect(missingInstallation.statusCode).toBe(404);
    assertChineseError(missingInstallation.json(), 'mcp_installation_missing');

    owner.approve.mockRejectedValueOnce(new StandardPluginError('unauthorized', 'denied'));
    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/approvals',
      payload: approveBody
    });
    expect(denied.statusCode).toBe(403);
    assertChineseError(denied.json(), 'not_authorized');

    owner.approve.mockRejectedValueOnce(new StandardPluginError('conflict', 'conflict'));
    const platformError = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/approvals',
      payload: approveBody
    });
    expect(platformError.statusCode).toBe(400);
    assertChineseError(platformError.json(), 'mcp_platform_error');

    const invalidRevoke = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/approvals/revoke',
      payload: {}
    });
    expect(invalidRevoke.statusCode).toBe(400);
    assertChineseError(invalidRevoke.json(), 'mcp_invalid_request');

    const invalidDecide = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/input-requests/decide',
      payload: {}
    });
    expect(invalidDecide.statusCode).toBe(400);
    assertChineseError(invalidDecide.json(), 'mcp_invalid_request');

    const missingRequest = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/input-requests/decide',
      payload: { requestId: 'missing', action: 'accept' }
    });
    expect(missingRequest.statusCode).toBe(404);
    assertChineseError(missingRequest.json(), 'input_request_missing');
  });

  it('localizes import route refusals', async () => {
    const store = new InMemoryImportStore();
    const monitor = new MonitorService(new Context(), { capacity: 16 });
    const fixture = (path: string) =>
      readFileSync(resolve(__dirname, 'fixtures/ecosystem', path)).toString('base64');
    const app = makeApp();
    registerImportRoutes(app, { store, monitor });

    const oversized = await app.inject({
      method: 'POST',
      url: '/api/v1/imports/ecosystem',
      payload: {
        market: 'dsh',
        files: [{ path: 'big.txt', contentBase64: 'A'.repeat(700000) }]
      }
    });
    expect(oversized.statusCode).toBe(400);
    assertChineseError(oversized.json(), 'INVALID_ECOSYSTEM_BUNDLE');
    expect((oversized.json() as { error: { message: string } }).error.message).toMatch(CHINESE);

    const rejected = await app.inject({
      method: 'POST',
      url: '/api/v1/imports/ecosystem',
      payload: {
        market: 'clawhub',
        owner: 'fastops',
        slug: 'quick-deploy',
        files: [{ path: 'SKILL.md', contentBase64: fixture('clawhub/SKILL.md') }],
        mode: 'import',
        registerPackage: true
      }
    });
    expect(rejected.statusCode).toBe(422);
    assertChineseError(rejected.json(), 'ECOSYSTEM_PACKAGE_REJECTED');

    const disabled = await app.inject({
      method: 'POST',
      url: '/api/v1/imports/ecosystem',
      payload: {
        market: 'dsh',
        files: [
          {
            path: 'release.json',
            contentBase64: fixture('dsh/dsh-memory-1.0.0.release.json')
          }
        ],
        mode: 'import',
        registerPackage: true
      }
    });
    expect(disabled.statusCode).toBe(503);
    assertChineseError(disabled.json(), 'PLUGIN_PLATFORM_DISABLED');

    const nonAdmin = makeApp();
    registerImportRoutes(nonAdmin, {
      store,
      monitor,
      pluginPlatform: { registerPackage: vi.fn(async () => ({ id: 'pkg-1' })) } as never,
      resolveActor: () => ({ tenantId: 't1', userId: 'u1', admin: false })
    });
    const member = await nonAdmin.inject({
      method: 'POST',
      url: '/api/v1/imports/ecosystem',
      payload: {
        market: 'dsh',
        files: [
          {
            path: 'release.json',
            contentBase64: fixture('dsh/dsh-memory-1.0.0.release.json')
          }
        ],
        mode: 'import',
        registerPackage: true
      }
    });
    expect(member.statusCode).toBe(403);
    assertChineseError(member.json(), 'PLUGIN_UNAUTHORIZED');

    const conflict = makeApp();
    registerImportRoutes(conflict, {
      store,
      monitor,
      pluginPlatform: {
        registerPackage: vi.fn(async () => {
          throw Object.assign(new Error('插件包已存在'), { code: 'plugin_conflict' });
        })
      } as never,
      resolveActor: () => ({ tenantId: 't1', userId: 'u1', admin: true })
    });
    const conflicted = await conflict.inject({
      method: 'POST',
      url: '/api/v1/imports/ecosystem',
      payload: {
        market: 'dsh',
        files: [
          {
            path: 'release.json',
            contentBase64: fixture('dsh/dsh-memory-1.0.0.release.json')
          }
        ],
        mode: 'import',
        registerPackage: true
      }
    });
    expect(conflicted.statusCode).toBe(409);
    assertChineseError(conflicted.json(), 'PLUGIN_CONFLICT');

    const invalidManifest = await app.inject({
      method: 'POST',
      url: '/api/v1/imports',
      payload: {}
    });
    expect(invalidManifest.statusCode).toBe(400);
    assertChineseError(invalidManifest.json(), 'INVALID_MANIFEST');

    const missing = await app.inject({ method: 'GET', url: '/api/v1/imports/missing' });
    expect(missing.statusCode).toBe(404);
    assertChineseError(missing.json(), 'IMPORT_NOT_FOUND');
  });

  it('localizes gateway usage admin refusals', async () => {
    const usage = { list: async () => [], totals: async () => ({}) };
    const build = (admin: boolean) => {
      const app = makeApp();
      registerGatewayAdminRoutes(app, {
        usage: usage as never,
        resolveActor: () => ({ tenantId: 't1', userId: 'u1', admin })
      });
      return app;
    };
    const member = build(false);
    const forbidden = await member.inject({ method: 'GET', url: '/api/v1/usage/events' });
    expect(forbidden.statusCode).toBe(403);
    assertChineseError(forbidden.json(), 'gateway_unauthorized');
    const totalsForbidden = await member.inject({ method: 'GET', url: '/api/v1/usage/totals' });
    expect(totalsForbidden.statusCode).toBe(403);
    assertChineseError(totalsForbidden.json(), 'gateway_unauthorized');

    const admin = build(true);
    const badFrom = await admin.inject({
      method: 'GET',
      url: '/api/v1/usage/events?from=not-a-date'
    });
    expect(badFrom.statusCode).toBe(400);
    assertChineseError(badFrom.json(), 'gateway_invalid_request');
    expect((badFrom.json() as { error: { message: string } }).error.message).toContain('from');

    const badTo = await admin.inject({ method: 'GET', url: '/api/v1/usage/totals?to=not-a-date' });
    expect(badTo.statusCode).toBe(400);
    assertChineseError(badTo.json(), 'gateway_invalid_request');
    expect((badTo.json() as { error: { message: string } }).error.message).toContain('to');
  });

  it('localizes service account governance refusals', async () => {
    const actor = { tenantId: 't1', userId: 'u1' };
    let resolveActor: typeof actor | null = actor;
    let allowed = true;
    let authorizeError: Error | null = null;
    const accounts = {
      list: vi.fn(async () => []),
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
      authority: { read: vi.fn(async () => null) }
    };
    const governed = {
      create: vi.fn(async () => ({ key: {} })),
      rotate: vi.fn(async () => ({ key: {} })),
      revoke: vi.fn(async () => ({}))
    };
    const keys = { list: async () => [], copy: async () => 'token', canSeal: true };
    const app = makeApp();
    registerServiceAccountRoutes(app, {
      accounts: accounts as never,
      governed: governed as never,
      keys: keys as never,
      catalog: async () => [
        {
          id: '018f4a50-0000-7000-8000-000000000010',
          modelId: 'model-a',
          name: 'Model A',
          provider: 'p'
        }
      ],
      auditCopy: async () => {},
      authorization: {
        authorize: async () => {
          if (authorizeError) throw authorizeError;
          return { allowed };
        }
      } as never,
      resolveActor: () => resolveActor
    });

    resolveActor = null;
    const anonymous = await app.inject({
      method: 'GET',
      url: '/api/v1/service-accounts/governance'
    });
    expect(anonymous.statusCode).toBe(401);
    assertChineseProblem(anonymous.json(), 'authentication_required');

    resolveActor = actor;
    allowed = false;
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/v1/service-accounts/governance'
    });
    expect(forbidden.statusCode).toBe(403);
    assertChineseProblem(forbidden.json(), 'api_manage_required');

    allowed = true;
    authorizeError = new (await import('@keeco/identity')).AuthorizationUnavailableError(
      '身份授权服务暂不可用。'
    );
    const unavailable = await app.inject({
      method: 'GET',
      url: '/api/v1/service-accounts/governance'
    });
    expect(unavailable.statusCode).toBe(503);
    assertChineseProblem(unavailable.json(), 'identity_unavailable');
    authorizeError = null;

    const invalidScope = await app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts',
      payload: { modelScope: ['missing'] }
    });
    expect(invalidScope.statusCode).toBe(400);
    assertChineseProblem(invalidScope.json(), 'invalid_model_scope');

    const invalidKeyBody = await app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts/api-keys',
      payload: {}
    });
    expect(invalidKeyBody.statusCode).toBe(400);
    assertChineseProblem(invalidKeyBody.json(), 'invalid_gateway_api_key_request');

    keys.canSeal = false;
    const keyBody = { name: 'key', expiresAt: null, modelScope: [newEntityId()] };
    const noSeal = await app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts/api-keys?id=svc',
      payload: keyBody
    });
    expect(noSeal.statusCode).toBe(503);
    assertChineseProblem(noSeal.json(), 'gateway_unavailable');

    keys.canSeal = true;
    const scopeDenied = await app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts/api-keys?id=svc',
      payload: keyBody
    });
    expect(scopeDenied.statusCode).toBe(403);
    assertChineseProblem(scopeDenied.json(), 'invalid_model_scope');

    const invalidCopy = await app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts/api-keys/copy',
      payload: {}
    });
    expect(invalidCopy.statusCode).toBe(400);
    assertChineseProblem(invalidCopy.json(), 'invalid_gateway_api_key_request');

    const disabledAccount = await app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts/api-keys/copy',
      payload: { id: newEntityId(), serviceAccountId: newEntityId() }
    });
    expect(disabledAccount.statusCode).toBe(403);
    assertChineseProblem(disabledAccount.json(), 'gateway_key_forbidden');

    const overlap = await app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts/api-keys/rotate?id=key-1',
      payload: { overlapHours: 721 }
    });
    expect(overlap.statusCode).toBe(400);
    assertChineseProblem(overlap.json(), 'invalid_gateway_api_key_request');

    keys.canSeal = false;
    const rotateNoSeal = await app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts/api-keys/rotate?id=key-1',
      payload: {}
    });
    expect(rotateNoSeal.statusCode).toBe(503);
    assertChineseProblem(rotateNoSeal.json(), 'gateway_unavailable');

    accounts.create.mockRejectedValueOnce(
      new (await import('@keeco/identity')).ServiceAccountError(
        'forbidden',
        'forbidden',
        '需要服务账号管理权限。'
      )
    );
    const failedCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/service-accounts',
      payload: { status: 'disabled', modelScope: ['018f4a50-0000-7000-8000-000000000010'] }
    });
    expect(failedCreate.statusCode).toBe(403);
    assertChineseProblem(failedCreate.json(), 'api_manage_required');
  });

  it('localizes plugin-http helpers and problem envelopes', async () => {
    const thrown = (fn: () => unknown) => {
      try {
        fn();
        return null;
      } catch (error) {
        return error as PluginHttpError;
      }
    };
    expect(pluginFail.notConfigured()).toMatchObject({
      status: 503,
      code: 'plugin_management_not_configured'
    });
    expect(pluginFail.notFound()).toMatchObject({
      status: 404,
      code: 'plugin_management_not_found'
    });
    expect(pluginFail.denied()).toMatchObject({
      status: 403,
      code: 'plugin_management_permission_denied'
    });
    expect(pluginFail.idempotency()).toMatchObject({
      status: 400,
      code: 'idempotency_key_required'
    });
    for (const error of [
      pluginFail.notConfigured(),
      pluginFail.notFound(),
      pluginFail.denied(),
      pluginFail.idempotency(),
      pluginFail.invalid('请求内容无效。'),
      pluginFail.conflict('插件状态冲突。')
    ]) {
      expect(error.message).toMatch(CHINESE);
    }

    const request = { id: 'req-1' } as never;
    const reply = {
      status: 0,
      body: undefined as unknown,
      code(status: number) {
        this.status = status;
        return this;
      },
      send(body: unknown) {
        this.body = body;
        return this;
      }
    };
    pluginProblem(reply as never, request, pluginFail.denied());
    expect(reply.status).toBe(403);
    assertChineseProblem(
      reply.body as Record<string, string>,
      'plugin_management_permission_denied'
    );

    pluginProblem(reply as never, request, new Error('boom'));
    expect(reply.status).toBe(500);
    assertChineseProblem(reply.body as Record<string, string>, 'plugin_management_invalid_request');

    expect(thrown(() => allowedQuery({ query: { extra: '1' } } as never, ['id']))).toMatchObject({
      code: 'plugin_management_invalid_request'
    });
    expect(
      thrown(() => allowedQuery({ query: { id: ['a', 'b'] } } as never, ['id']))
    ).toMatchObject({ code: 'plugin_management_invalid_request' });
    expect(allowedQuery({ query: { id: 'a', tenantId: 't' } } as never, ['id'])).toEqual({
      id: 'a',
      tenantId: 't'
    });

    expect(
      thrown(() => assertTenantContext({ query: { tenantId: 'other' } } as never, 't1'))
    ).toMatchObject({ status: 403, code: 'plugin_management_permission_denied' });
    expect(() => assertTenantContext({ query: { tenantId: 't1' } } as never, 't1')).not.toThrow();

    expect(thrown(() => readJsonObjectBody({ body: [] } as never))).toMatchObject({
      code: 'plugin_management_invalid_request'
    });
    expect(thrown(() => readJsonObjectBody({ body: null } as never))).toMatchObject({
      code: 'plugin_management_invalid_request'
    });
    expect(readJsonObjectBody({ body: { a: 1 } } as never)).toEqual({ a: 1 });

    expect(thrown(() => idempotencyKey({ headers: {} } as never))).toMatchObject({
      code: 'idempotency_key_required'
    });
    expect(
      thrown(() => idempotencyKey({ headers: { 'idempotency-key': '   ' } } as never))
    ).toMatchObject({ code: 'idempotency_key_required' });
    expect(
      thrown(() => idempotencyKey({ headers: { 'idempotency-key': 'a'.repeat(257) } } as never))
    ).toMatchObject({ code: 'idempotency_key_required' });
    expect(idempotencyKey({ headers: { 'idempotency-key': ' key ' } } as never)).toBe('key');
  });
});

describe('localized plugin platform and native management route messages', () => {
  const admin = { tenantId: 't1', userId: 'u1', admin: true };
  const member = { tenantId: 't1', userId: 'u2', admin: false };

  it('localizes plugin platform route refusals', async () => {
    const service = {
      listPackages: vi.fn(async () => []),
      listInstallations: vi.fn(async () => []),
      registerPackage: vi.fn(async () => packageRecord()),
      install: vi.fn(async () => ({ installation: packageRecord(), replayed: false })),
      uninstall: vi.fn(async () => packageRecord())
    };
    let actor = member;
    const app = makeApp();
    registerPluginPlatformRoutes(app, {
      service: service as never,
      resolveActor: () => actor
    });
    const unauthorized = await app.inject({ url: '/api/v1/plugin-packages' });
    expect(unauthorized.statusCode).toBe(403);
    assertChineseError(unauthorized.json(), 'plugin_unauthorized');

    actor = admin;
    const noContentStore = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-packages/pkg-1/content',
      payload: { files: [] }
    });
    expect(noContentStore.statusCode).toBe(503);
    assertChineseError(noContentStore.json(), 'plugin_content_store_unavailable');

    const invalidPackage = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-packages',
      payload: {}
    });
    expect(invalidPackage.statusCode).toBe(400);
    assertChineseError(invalidPackage.json(), 'plugin_invalid_request');

    const missingKey = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations',
      payload: { packageId: 'pkg-1', scopeKind: 'tenant' }
    });
    expect(missingKey.statusCode).toBe(400);
    assertChineseError(missingKey.json(), 'plugin_invalid_request');

    const invalidInstall = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations',
      headers: { 'idempotency-key': 'key-1' },
      payload: {}
    });
    expect(invalidInstall.statusCode).toBe(400);
    assertChineseError(invalidInstall.json(), 'plugin_invalid_request');

    const noNativeVersions = await app.inject({
      url: '/api/v1/plugin-installations/inst-1/versions'
    });
    expect(noNativeVersions.statusCode).toBe(400);
    assertChineseError(noNativeVersions.json(), 'plugin_invalid_state');

    const noNativeVersion = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations/inst-1/version',
      headers: { 'idempotency-key': 'key-1' },
      payload: { action: 'upgrade', expectedControlVersion: 1 }
    });
    expect(noNativeVersion.statusCode).toBe(400);
    assertChineseError(noNativeVersion.json(), 'plugin_invalid_state');

    const invalidLifecycle = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations/enable',
      payload: {}
    });
    expect(invalidLifecycle.statusCode).toBe(400);
    assertChineseError(invalidLifecycle.json(), 'plugin_invalid_request');

    const noHarness = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations/enable',
      payload: { id: 'inst-1', expectedControlVersion: 1 }
    });
    expect(noHarness.statusCode).toBe(400);
    assertChineseError(noHarness.json(), 'plugin_invalid_state');

    service.listInstallations.mockResolvedValueOnce([
      { id: 'inst-1', desiredState: 'enabled', observedState: 'active' }
    ] as never);
    const enabledUninstall = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations/uninstall',
      payload: { id: 'inst-1', expectedControlVersion: 1 }
    });
    expect(enabledUninstall.statusCode).toBe(400);
    assertChineseError(enabledUninstall.json(), 'plugin_invalid_state');
  });

  it('localizes plugin content upload refusals', async () => {
    const app = makeApp();
    registerPluginPlatformRoutes(app, {
      service: {} as never,
      resolveActor: () => admin,
      installContent: async () => ({ contentDigest: DIGEST })
    });
    const missingFiles = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-packages/pkg-1/content',
      payload: {}
    });
    expect(missingFiles.statusCode).toBe(400);
    assertChineseError(missingFiles.json(), 'plugin_invalid_request');

    const badEntry = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-packages/pkg-1/content',
      payload: { files: [{ path: 'a.txt' }] }
    });
    expect(badEntry.statusCode).toBe(400);
    assertChineseError(badEntry.json(), 'plugin_invalid_request');

    const badBase64 = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-packages/pkg-1/content',
      payload: { files: [{ path: 'a.txt', contentBase64: 'a' }] }
    });
    expect(badBase64.statusCode).toBe(400);
    assertChineseError(badBase64.json(), 'plugin_invalid_request');
  });

  it('localizes native lifecycle routes requiring an idempotency key', async () => {
    const store = {
      findInstallation: vi.fn(async () => ({
        id: 'inst-1',
        tenantId: 't1',
        packageId: 'pkg-1',
        scopeKind: 'tenant',
        scopeId: null,
        desiredState: 'enabled',
        observedState: 'active',
        controlVersion: 1,
        idempotencyKey: 'k',
        activatedAt: null,
        revokedAt: null,
        revokeReason: null,
        lastError: null,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString()
      })),
      findPackage: vi.fn(async () => packageRecord({ manifest: { entries: [{ id: 'a' }] } })),
      listPackages: vi.fn(async () => [])
    };
    const change = vi.fn(async () => ({ applyOutcome: 'applied' }));
    const uninstall = vi.fn(async () => ({ id: 'inst-1' }));
    const app = makeApp();
    registerPluginPlatformRoutes(app, {
      service: { listInstallations: vi.fn(async () => []) } as never,
      resolveActor: () => admin,
      nativeManagement: {
        options: {
          lifecycle: { store, service: {} },
          bootstrap: { installationGeneration: () => null },
          pool: { query: vi.fn() }
        },
        change,
        uninstall
      } as never
    });
    const missingKey = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations/enable',
      payload: { id: 'inst-1', expectedControlVersion: 1 }
    });
    expect(missingKey.statusCode).toBe(400);
    assertChineseError(missingKey.json(), 'plugin_invalid_request');
    expect(change).not.toHaveBeenCalled();

    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations/enable',
      headers: { 'idempotency-key': 'key-1' },
      payload: { id: 'inst-1', expectedControlVersion: 1 }
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(change).toHaveBeenCalledWith(admin, 'inst-1', 'enable', 1, 'key-1');

    const uninstallMissingKey = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations/uninstall',
      payload: { id: 'inst-1', expectedControlVersion: 1 }
    });
    expect(uninstallMissingKey.statusCode).toBe(400);
    assertChineseError(uninstallMissingKey.json(), 'plugin_invalid_request');
    const uninstallOk = await app.inject({
      method: 'POST',
      url: '/api/v1/plugin-installations/uninstall',
      headers: { 'idempotency-key': 'key-2' },
      payload: { id: 'inst-1', expectedControlVersion: 1 }
    });
    expect(uninstallOk.statusCode, uninstallOk.body).toBe(200);
    expect(uninstall).toHaveBeenCalledWith(admin, 'inst-1', 1);
  });

  it('localizes Cordis native management refusals', async () => {
    const installation = {
      id: 'inst-1',
      tenantId: 't1',
      packageId: 'pkg-1',
      scopeKind: 'tenant',
      scopeId: null,
      desiredState: 'disabled',
      observedState: 'installed_disabled',
      controlVersion: 3,
      idempotencyKey: 'k',
      activatedAt: null,
      revokedAt: null,
      revokeReason: null,
      lastError: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString()
    };
    const pkg = packageRecord({
      id: 'pkg-1',
      trust: 'trusted',
      contentDigest: DIGEST,
      manifest: { entries: [{ id: 'entry-1' }] }
    });
    let found: unknown = null;
    let pkgFound: unknown = null;
    const service = {
      readConfigurationAsset: vi.fn(async () => '[]'),
      validateConfiguration: vi.fn(async () => undefined),
      configure: vi.fn(async () => ({ kind: 'applied' })),
      enable: vi.fn(async () => ({ kind: 'applied' })),
      disable: vi.fn(async () => ({ kind: 'failed', fact: { code: 'c', phase: 'p' } })),
      changeVersion: vi.fn(async () => ({ kind: 'rejected', fact: { code: 'c', phase: 'p' } }))
    };
    const bootstrap = {
      ownerId: 'o',
      installationGeneration: vi.fn(() => null as unknown)
    };
    const pool = {
      query: vi.fn(async (): Promise<{ rows: unknown[]; rowCount: number }> => ({
        rows: [],
        rowCount: 0
      }))
    };
    const platform = {
      install: vi.fn(async () => ({
        installation: { ...installation, id: 'inst-1', packageId: 'pkg-1' },
        replayed: false
      })),
      uninstall: vi.fn(async () => installation)
    };
    const options = {
      lifecycle: {
        store: {
          findInstallation: vi.fn(async () => found),
          findPackage: vi.fn(async () => pkgFound),
          listPackages: vi.fn(async () => [pkg])
        },
        service
      },
      bootstrap,
      pool
    };
    const native = new CordisNativeManagement(options as never, platform as never);
    const actor = { tenantId: 't1', userId: 'u1' };
    const expectFail = async (run: () => Promise<unknown>, status: number, code: string) => {
      await expect(run()).rejects.toMatchObject({
        status,
        code,
        message: expect.stringMatching(CHINESE)
      });
    };

    await expectFail(
      () => native.installation(actor, 'missing'),
      404,
      'plugin_management_not_found'
    );
    found = installation;
    await expectFail(
      () => native.installation(actor, 'inst-1'),
      404,
      'plugin_management_not_found'
    );
    pkgFound = pkg;
    await expect(native.installation(actor, 'inst-1')).resolves.toMatchObject({
      installation,
      pkg
    });

    await expectFail(
      () => native.asset(actor, 'inst-1', []),
      400,
      'plugin_management_invalid_request'
    );
    await expectFail(
      () => native.asset(actor, 'inst-1', { unknown: 1 }),
      400,
      'plugin_management_invalid_request'
    );
    await expectFail(
      () => native.asset(actor, 'inst-1', { configurationAsset: 'x'.repeat(1_000_001) }),
      400,
      'plugin_management_invalid_request'
    );
    await expect(native.asset(actor, 'inst-1', { configurationAsset: '[]' })).resolves.toBe('[]');

    await expectFail(
      () => native.change(actor, 'inst-1', 'enable', 0, 'key'),
      400,
      'plugin_management_invalid_request'
    );
    await expectFail(
      () => native.change(actor, 'inst-1', 'disable', 1, 'key'),
      409,
      'plugin_management_conflict'
    );
    await expect(native.change(actor, 'inst-1', 'enable', 1, 'key')).resolves.toMatchObject({
      applyOutcome: 'applied'
    });

    await expectFail(
      () => native.changeVersion(actor, 'inst-1', { expectedControlVersion: 1 }, 'key'),
      400,
      'plugin_management_invalid_request'
    );
    await expectFail(
      () =>
        native.changeVersion(
          actor,
          'inst-1',
          { expectedControlVersion: 1, action: 'upgrade', targetPackageId: 'pkg-2' },
          'key'
        ),
      409,
      'plugin_management_conflict'
    );
    await expect(
      native.changeVersion(
        actor,
        'inst-1',
        { expectedControlVersion: 1, action: 'upgrade', targetPackageId: 'pkg-2' },
        'key'
      )
    ).rejects.toMatchObject({ message: expect.stringMatching(/版本切换被拒绝/) });

    await expectFail(
      () => native.uninstall(actor, 'inst-1', 0),
      400,
      'plugin_management_invalid_request'
    );
    service.configure.mockResolvedValueOnce({ kind: 'applied' });
    bootstrap.installationGeneration.mockReturnValueOnce({ id: 'gen' });
    await expectFail(() => native.uninstall(actor, 'inst-1', 1), 409, 'plugin_management_conflict');
    bootstrap.installationGeneration.mockReturnValue(null);
    pool.query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 });
    await expectFail(() => native.uninstall(actor, 'inst-1', 1), 409, 'plugin_management_conflict');
    pool.query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await expect(native.uninstall(actor, 'inst-1', 1)).resolves.toEqual(installation);
    expect(platform.uninstall).toHaveBeenCalledWith('t1', 'inst-1', 1, expect.any(String));

    found = { ...installation, desiredState: 'uninstalled', revokedAt: new Date().toISOString() };
    await expect(native.uninstall(actor, 'inst-1', 1)).resolves.toMatchObject({
      desiredState: 'uninstalled'
    });
    found = installation;
    const listed = await native.installable(actor);
    expect(listed).toEqual([
      expect.objectContaining({
        releaseHandle: 'native:pkg-1',
        description: '安装后需配置并启用。'
      })
    ]);
    await expectFail(
      () => native.install(actor, 'native:missing', 'key'),
      404,
      'plugin_management_not_found'
    );
    platform.install.mockResolvedValueOnce({
      installation: { ...installation, packageId: 'other' },
      replayed: false
    });
    await expectFail(
      () => native.install(actor, 'native:pkg-1', 'key'),
      409,
      'plugin_management_conflict'
    );
    await expect(native.versions(actor, 'inst-1')).resolves.toEqual({
      available: [expect.objectContaining({ packageId: 'pkg-1', current: true })],
      history: []
    });
  });
});

describe('localized plugin composition, harness and host route messages', () => {
  const makePublicationApp = (
    options: Partial<Parameters<typeof registerPluginCompositionPublicationRoutes>[1]> = {}
  ) => {
    const app = makeApp();
    registerPluginCompositionPublicationRoutes(app, {
      pool: {
        query: async () => ({ rows: [], fields: [], rowCount: 0 }),
        connect: async () => {
          throw new Error('unexpected transaction');
        }
      } as never,
      artifacts: null,
      authorize: async () => true,
      resolveActor: (request) =>
        request.headers['x-test-user']
          ? { tenantId: 'tenant-one', userId: String(request.headers['x-test-user']) }
          : null,
      ...options
    });
    return app;
  };

  it('localizes composition publication route problem envelopes', async () => {
    const headers = { 'x-test-user': 'operator' };
    const app = makePublicationApp({
      artifacts: {
        open: vi.fn(async () => ({
          record: { digest: DIGEST, sizeBytes: 0 },
          stream: (async function* () {})()
        }))
      } as never
    });
    await app.ready();
    const anonymous = await app.inject({
      url: '/api/v1/runtime-compositions/publications/head?workspaceId=ws'
    });
    expect(anonymous.statusCode).toBe(401);
    assertChineseProblem(anonymous.json(), 'plugin_management_permission_denied');

    const wrongTenant = await app.inject({
      url: '/api/v1/runtime-compositions/publications/head?workspaceId=ws&tenantId=other',
      headers
    });
    expect(wrongTenant.statusCode).toBe(403);
    assertChineseProblem(wrongTenant.json(), 'plugin_management_permission_denied');

    const extraQuery = await app.inject({
      url: '/api/v1/runtime-compositions/publications/head?workspaceId=ws&other=1',
      headers
    });
    expect(extraQuery.statusCode).toBe(400);
    assertChineseProblem(extraQuery.json(), 'plugin_management_invalid_request');

    const missingWorkspace = await app.inject({
      url: '/api/v1/runtime-compositions/publications/head',
      headers
    });
    expect(missingWorkspace.statusCode).toBe(400);
    assertChineseProblem(missingWorkspace.json(), 'plugin_management_invalid_request');

    const head = await app.inject({
      url: '/api/v1/runtime-compositions/publications/head?workspaceId=ws',
      headers
    });
    expect(head.statusCode, head.body).toBe(200);

    const invalidSave = await app.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications',
      headers,
      payload: {}
    });
    expect(invalidSave.statusCode).toBe(400);
    assertChineseProblem(invalidSave.json(), 'plugin_management_invalid_request');

    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications',
      headers,
      payload: {
        entries: [{ id: 'a', name: 'pkg-a' }],
        deployment: { apiEntryIds: ['a'], workerEntryIds: ['a'] },
        artifacts: [{ name: 'other', version: '1.0.0', digest: DIGEST, artifactId: 'art-1' }]
      }
    });
    expect(mismatch.statusCode).toBe(400);
    assertChineseProblem(mismatch.json(), 'plugin_management_invalid_request');

    const invalidPublish = await app.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: {}
    });
    expect(invalidPublish.statusCode).toBe(400);
    assertChineseProblem(invalidPublish.json(), 'plugin_management_invalid_request');

    const saveSpy = vi
      .spyOn(SqlCompositionPublicationStore.prototype, 'save')
      .mockRejectedValueOnce(new Error('可执行产物 pkg-a 已发生变化。'));
    closers.push(async () => saveSpy.mockRestore());
    const drifted = await app.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications',
      headers,
      payload: {
        entries: [{ id: 'a', name: 'pkg-a' }],
        deployment: { apiEntryIds: ['a'], workerEntryIds: ['a'] },
        artifacts: [{ name: 'pkg-a', version: '1.0.0', digest: DIGEST, artifactId: 'art-1' }]
      }
    });
    expect(drifted.statusCode).toBe(409);
    assertChineseProblem(drifted.json(), 'plugin_management_conflict');
  });

  it('localizes composition publication service-unavailable and publish refusals', async () => {
    const headers = { 'x-test-user': 'operator' };
    const noArtifacts = makePublicationApp();
    await noArtifacts.ready();
    const notConfigured = await noArtifacts.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications',
      headers,
      payload: {}
    });
    expect(notConfigured.statusCode).toBe(503);
    assertChineseProblem(notConfigured.json(), 'plugin_management_not_configured');

    const publishNotConfigured = await noArtifacts.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: {}
    });
    expect(publishNotConfigured.statusCode).toBe(503);
    assertChineseProblem(publishNotConfigured.json(), 'plugin_management_not_configured');

    const profile = lockProfile(
      {
        ...resolveProfile(
          [
            {
              id: '@keeco/execution-publication',
              version: '1.0.0',
              entries: [{ id: 'a', name: 'pkg-a' }],
              peers: cordisHost
            }
          ],
          cordisHost
        ),
        deployment: { apiEntryIds: ['a'], workerEntryIds: ['a'] }
      },
      [
        {
          name: 'pkg-a',
          version: '1.0.0',
          digest: DIGEST,
          artifactId: 'art-1',
          tenantId: 'tenant-one'
        }
      ]
    );
    const getSpy = vi
      .spyOn(SqlCompositionPublicationStore.prototype, 'get')
      .mockResolvedValue(null);
    closers.push(async () => getSpy.mockRestore());
    const missing = makePublicationApp({
      artifacts: {
        open: vi.fn(async () => ({
          record: { digest: DIGEST, sizeBytes: 0 },
          stream: (async function* () {})()
        }))
      } as never
    });
    await missing.ready();
    const publishPayload = {
      workspaceId: 'ws',
      publicationId: profile.publicationId,
      expectedGeneration: 0
    };
    const notFound = await missing.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: publishPayload
    });
    expect(notFound.statusCode).toBe(404);
    assertChineseProblem(notFound.json(), 'plugin_management_not_found');

    getSpy.mockResolvedValue(profile);
    const noOwner = await missing.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: publishPayload
    });
    expect(noOwner.statusCode).toBe(409);
    assertChineseProblem(noOwner.json(), 'plugin_management_conflict');

    const scope = executionCompositionScope('tenant-one', 'ws');
    const claim = {
      scope,
      publicationId: profile.publicationId,
      ownerId: 'owner-1',
      role: 'api' as const,
      fence: 1,
      leaseExpiresAt: new Date(Date.now() + 60_000)
    };
    const readySpy = vi
      .spyOn(SqlCompositionPublicationStore.prototype, 'isReady')
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const publishSpy = vi
      .spyOn(SqlCompositionPublicationStore.prototype, 'publish')
      .mockRejectedValueOnce(new Error('已发布的组合没有就绪的执行所有者。'))
      .mockRejectedValueOnce(new Error('已发布的组合没有就绪的 API 准入所有者。'))
      .mockRejectedValueOnce(new Error('可执行产物 pkg-a 的字节内容已变化。'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        scope,
        generation: 1,
        publicationId: profile.publicationId
      });
    closers.push(async () => {
      readySpy.mockRestore();
      publishSpy.mockRestore();
    });
    const owned = makePublicationApp({
      artifacts: {
        open: vi.fn(async () => ({
          record: { digest: DIGEST, sizeBytes: 0 },
          stream: (async function* () {})()
        }))
      } as never,
      admissionOwnerFor: async () => claim
    });
    await owned.ready();
    const notReady = await owned.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: publishPayload
    });
    expect(notReady.statusCode).toBe(409);
    assertChineseProblem(notReady.json(), 'plugin_management_conflict');
    const noWorker = await owned.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: publishPayload
    });
    expect(noWorker.statusCode).toBe(409);
    assertChineseProblem(noWorker.json(), 'plugin_management_conflict');
    const noApi = await owned.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: publishPayload
    });
    expect(noApi.statusCode).toBe(409);
    assertChineseProblem(noApi.json(), 'plugin_management_conflict');
    const artifactChanged = await owned.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: publishPayload
    });
    expect(artifactChanged.statusCode).toBe(409);
    assertChineseProblem(artifactChanged.json(), 'plugin_management_conflict');
    const headChanged = await owned.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: publishPayload
    });
    expect(headChanged.statusCode).toBe(409);
    assertChineseProblem(headChanged.json(), 'plugin_management_conflict');
    const published = await owned.inject({
      method: 'POST',
      url: '/api/v1/runtime-compositions/publications/publish',
      headers,
      payload: publishPayload
    });
    expect(published.statusCode, published.body).toBe(200);
  });

  it('localizes plugin harness status and platform visibility refusals', async () => {
    const pool = { query: vi.fn(async () => ({ rows: [] })) };
    const app = makeApp();
    registerHarnessLifecycleStatusRoutes(app, {
      pool: pool as never,
      tenantIdOf: () => null,
      diagnostics: () => ({ ok: true }),
      platformVisibility: () => false
    });
    const deniedStatus = await app.inject({ url: '/api/v1/plugin-harness/lifecycle-status' });
    expect(deniedStatus.statusCode).toBe(403);
    assertChineseError(deniedStatus.json(), 'plugin_read_denied');

    for (const path of [
      '/api/v1/plugin-harness/diagnostics',
      '/api/v1/plugin-harness/platform-cleanup-tasks',
      '/api/v1/plugin-harness/composition-owners'
    ]) {
      const response = await app.inject({ url: path });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        code: 'harness_diagnostics_forbidden',
        message: expect.stringMatching(CHINESE)
      });
    }

    const allowed = makeApp();
    registerHarnessLifecycleStatusRoutes(allowed, {
      pool: pool as never,
      tenantIdOf: () => 'tenant-one'
    });
    const status = await allowed.inject({ url: '/api/v1/plugin-harness/lifecycle-status' });
    expect(status.statusCode, status.body).toBe(200);
  });

  it('localizes runtime mode and UI plugin state authentication refusals', async () => {
    const app = makeApp();
    registerRuntimeModeRoutes(app, {
      resolveReadiness: () => ({ satisfiedContracts: new Set() })
    });
    for (const url of ['/api/v1/runtime-modes', '/api/runtime/v1/runtime-modes']) {
      const anonymous = await app.inject({ url });
      expect(anonymous.statusCode).toBe(401);
      assertChineseError(anonymous.json(), 'E100002');
    }
    const authed = makeApp();
    authed.decorateRequest('localActor', null);
    authed.addHook('onRequest', async (request) => {
      request.localActor = {
        tenantId: 'tenant-one',
        userId: 'user-1',
        ownerId: 'owner-1'
      } as never;
    });
    registerRuntimeModeRoutes(authed, {
      resolveReadiness: () => ({ satisfiedContracts: new Set() })
    });
    const modes = await authed.inject({ url: '/api/v1/runtime-modes' });
    expect(modes.statusCode, modes.body).toBe(200);

    const ui = makeApp();
    registerUIPluginState(ui, {
      authenticated: () => false,
      snapshot: () => [] as never
    });
    const anonymousUi = await ui.inject({ url: '/api/v1/ui-plugins' });
    expect(anonymousUi.statusCode).toBe(401);
    assertChineseError(anonymousUi.json(), 'authentication_required');

    const allowedUi = makeApp();
    registerUIPluginState(allowedUi, {
      authenticated: () => true,
      snapshot: () => [] as never
    });
    const listed = await allowedUi.inject({ url: '/api/v1/ui-plugins' });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toEqual({ bindings: [] });
  });

  it('localizes session meeting host route refusals', async () => {
    let actor: { tenantId: string; userId: string } | null = null;
    let service:
      | {
          overview: () => Promise<unknown>;
          catalog: () => Promise<unknown>;
          get: () => Promise<unknown>;
          command: () => Promise<unknown>;
          withAction: () => Promise<unknown>;
          notices: () => Promise<unknown>;
          context: () => Promise<unknown>;
        }
      | undefined;
    const meetings = sessionMeetings({ principal: () => actor as never }, () => service as never);
    const app = makeApp();
    meetings.mount(app);

    const anonymousResearch = await app.inject({ url: '/api/v1/meeting-research' });
    expect(anonymousResearch.statusCode).toBe(401);
    expect(anonymousResearch.json().message).toMatch(CHINESE);

    const anonymousMeetings = await app.inject({ url: '/api/v1/meetings' });
    expect(anonymousMeetings.statusCode).toBe(401);
    expect(anonymousMeetings.json().message).toMatch(CHINESE);

    actor = { tenantId: 'tenant-one', userId: 'user-1' };
    const unavailableResearch = await app.inject({ url: '/api/v1/meeting-research' });
    expect(unavailableResearch.statusCode).toBe(503);
    expect(unavailableResearch.json().message).toMatch(CHINESE);
    expect(unavailableResearch.json().message).toContain('会议插件');

    const unavailableMeetings = await app.inject({ url: '/api/v1/meetings' });
    expect(unavailableMeetings.statusCode).toBe(503);
    expect(unavailableMeetings.json().message).toMatch(CHINESE);

    const invalidCursor = await app.inject({
      url: '/api/v1/sessions/s-1/meeting?afterSource=abc'
    });
    expect(invalidCursor.statusCode).toBe(400);
    expect(invalidCursor.json().message).toMatch(CHINESE);

    const crossOrigin = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/s-1/meeting',
      payload: {}
    });
    expect(crossOrigin.statusCode).toBe(403);
    expect(crossOrigin.json().error.message).toMatch(CHINESE);

    service = {
      overview: async () => ({}),
      catalog: async () => ({}),
      get: async () => ({ meeting: null }),
      command: async () => {
        throw new DocumentError('document_not_found', 'missing document');
      },
      withAction: async () => ({}),
      notices: async () => [],
      context: async () => {
        throw Object.assign(new Error('unavailable'), { statusCode: 503 });
      }
    };
    const documentMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/s-1/meeting',
      headers: { host: 'localhost', origin: 'http://localhost' },
      payload: {}
    });
    expect(documentMissing.statusCode).toBe(404);
    expect(documentMissing.json().message).toMatch(CHINESE);

    actor = null;
    await expect(
      meetings.withAction({} as never, 's', {} as never, async () => undefined)
    ).rejects.toMatchObject({ statusCode: 401, message: expect.stringMatching(CHINESE) });

    service = undefined;
    await expect(meetings.notices(actor as never, 's-1')).resolves.toEqual([]);
    await expect(meetings.context(actor as never, 's-1')).resolves.toEqual([]);
  });

  it('localizes session event route refusals', async () => {
    const store = new InMemorySessionStore(createMemorySessionCore());
    const scope = { tenantId: 'tenant-stream' };
    await store.createSession({
      ...scope,
      sessionId: 'stream-session',
      workspaceId: 'ws',
      ownerType: 'human',
      ownerId: 'owner',
      title: 'stream',
      now: new Date()
    });
    await store.addMembership({
      ...scope,
      sessionId: 'stream-session',
      principalType: 'human',
      principalId: 'viewer',
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    const reader = new SessionEventReader({ store });
    const projection = new SessionItemProjection({ store });
    const hub = new SessionPreviewHub();
    let actor: { tenantId: string; userId: string } | null = null;
    const app = makeApp();
    registerSessionEventRoutes(app, {
      application: allowedSessionApplication,
      store,
      reader,
      projection,
      hub,
      resolveActor: () => actor,
      pollIntervalMs: 10,
      maxStreams: 0
    });

    const memoryAnonymous = await app.inject({
      url: '/api/v1/sessions/stream-session/memory-calls/item-1'
    });
    expect(memoryAnonymous.statusCode).toBe(401);
    assertChineseError(memoryAnonymous.json(), 'authentication_required');

    const statsAnonymous = await app.inject({
      url: '/api/v1/sessions/stream-session/context-statistics'
    });
    expect(statsAnonymous.statusCode).toBe(401);
    assertChineseError(statsAnonymous.json(), 'authentication_required');

    const attentionAnonymous = await app.inject({ url: '/api/v1/session-attention' });
    expect(attentionAnonymous.statusCode).toBe(401);
    assertChineseError(attentionAnonymous.json(), 'AUTHENTICATION_REQUIRED');

    const eventsAnonymous = await app.inject({
      url: '/api/v1/sessions/stream-session/events'
    });
    expect(eventsAnonymous.statusCode).toBe(401);
    assertChineseError(eventsAnonymous.json(), 'AUTHENTICATION_REQUIRED');

    const itemsAnonymous = await app.inject({
      url: '/api/v1/sessions/stream-session/items'
    });
    expect(itemsAnonymous.statusCode).toBe(401);
    assertChineseError(itemsAnonymous.json(), 'AUTHENTICATION_REQUIRED');

    actor = { tenantId: 'tenant-stream', userId: 'viewer' };
    const memoryUnavailable = await app.inject({
      url: '/api/v1/sessions/stream-session/memory-calls/item-1'
    });
    expect(memoryUnavailable.statusCode).toBe(503);
    assertChineseError(memoryUnavailable.json(), 'memory_call_unavailable');

    const missingSession = await app.inject({
      url: '/api/v1/sessions/missing/context-statistics'
    });
    expect(missingSession.statusCode).toBe(404);
    assertChineseError(missingSession.json(), 'session_not_found');

    const duplicateQuery = await app.inject({
      url: '/api/v1/session-attention?cursor=1&cursor=2'
    });
    expect(duplicateQuery.statusCode).toBe(400);
    assertChineseError(duplicateQuery.json(), 'invalid_query');

    const tooMany = await app.inject({
      url: `/api/v1/session-attention?sessionIds=${Array.from({ length: 201 }, (_, i) => `s${i}`).join(',')}`
    });
    expect(tooMany.statusCode).toBe(400);
    assertChineseError(tooMany.json(), 'invalid_session_filter');

    const badCursor = await app.inject({
      url: '/api/v1/sessions/stream-session/events?previewSeq=abc'
    });
    expect(badCursor.statusCode).toBe(400);
    assertChineseError(badCursor.json(), 'invalid_preview_cursor');

    const streamLimit = await app.inject({
      url: '/api/v1/sessions/stream-session/events?stream=1'
    });
    expect(streamLimit.statusCode).toBe(503);
    assertChineseError(streamLimit.json(), 'STREAM_LIMIT');

    const badItems = await app.inject({
      url: '/api/v1/sessions/stream-session/items?limit=abc'
    });
    expect(badItems.statusCode).toBe(400);
    assertChineseError(badItems.json(), 'invalid_query');

    actor = { tenantId: 'tenant-stream', userId: 'stranger' };
    const foreign = await app.inject({
      url: '/api/v1/sessions/stream-session/context-statistics'
    });
    expect(foreign.statusCode).toBe(403);
    assertChineseError(foreign.json(), 'permission_denied');
  });

  it('localizes console graph refusals', async () => {
    expect(() => memoryConsoleGraphEndpoint('ftp://keeco.tlaic.ac.cn/mcp/linkeemem', 'ws')).toThrow(
      CHINESE
    );
    expect(() =>
      memoryConsoleGraphEndpoint('https://user:pass@keeco.tlaic.ac.cn/mcp/linkeemem', 'ws')
    ).toThrow(CHINESE);
    expect(() =>
      memoryConsoleGraphEndpoint('https://keeco.tlaic.ac.cn/mcp/linkeemem', '../bad')
    ).toThrow(CHINESE);
    expect(() => memoryConsoleGraphEndpoint('https://keeco.tlaic.ac.cn/other', 'ws')).toThrow(
      CHINESE
    );
    expect(
      memoryConsoleGraphEndpoint('https://keeco.tlaic.ac.cn/mcp/linkeemem-enterprise', 'ws')
    ).toBe('https://keeco.tlaic.ac.cn/linkeemem-admin/api/workspaces/ws/view/graph?full=1');
    expect(memoryConsoleGraphEndpoint('https://keeco.tlaic.ac.cn/mcp/linkeemem', 'ws')).toBe(
      'https://keeco.tlaic.ac.cn/linkeemem/admin/graph?full=1&workspace=ws'
    );
    expect(memoryConsoleGraphEndpoint('https://keeco.tlaic.ac.cn/mcp', 'ws')).toBe(
      'https://keeco.tlaic.ac.cn/admin/graph?full=1&workspace=ws'
    );

    await expect(
      fetchConsoleGraph(
        {
          endpoint: 'https://keeco.tlaic.ac.cn/admin/graph?full=1&workspace=other',
          profile: 'ws',
          addresses: [],
          allowPrivateNetwork: false
        },
        async () => 'token'
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'console_graph_unavailable',
      message: expect.stringMatching(CHINESE)
    });
  });

  it('localizes interaction resource use guard refusals', async () => {
    const app = makeApp();
    const services = await mountInteractionServices({
      accountParticipation: null,
      app,
      applicationPolicy: undefined,
      artifacts: null,
      composition: { mount: vi.fn() } as never,
      computerUseComposable: null,
      computerUseDriverFailure: null,
      config: {
        artifacts: {},
        browserUse: null,
        computerUse: null,
        runtime: { workspaceId: 'ws' }
      },
      documentStore: null,
      fileReadPolicy: null,
      hasTenantPermission: () => false,
      installedMcp: null,
      installedMcpStore: null,
      interactionPermissionBoundary: null,
      mcpInputDecisions: null,
      monitor: { record: vi.fn() } as never,
      notifications: null,
      pool: null,
      product: {
        mcpAdmin: vi.fn(),
        files: vi.fn(),
        documentCollaboration: vi.fn()
      },
      runStore: null,
      runtime: { harness: { capabilityCatalog: { list: vi.fn() } } }
    } as never);
    await expect(
      services.resourceUseGuard({ subjectId: 'user-1', resourceId: 'missing-resource' })
    ).resolves.toEqual({
      refused: {
        code: 'authorization_revoked',
        message: expect.stringMatching(CHINESE),
        recovery: 'stop'
      }
    });
  });
});

describe('localized gateway and model catalog API messages', () => {
  const gatewayKeys = (overrides: Record<string, unknown> = {}) => ({
    verify: vi.fn(async (token: string) => {
      if (token !== 'gk_valid') throw new Error('gateway_key_invalid');
      return {
        id: 'key_1',
        tenantId: 'tenant-a',
        name: 'test key',
        tokenPreview: 'gk_test…',
        status: 'active',
        userId: 'user-1',
        serviceAccountId: null,
        scopes: {},
        recoverable: true,
        ...overrides
      };
    })
  });
  const authz = { authorization: 'Bearer gk_valid' };

  it('localizes gateway key policy helpers', () => {
    const thrown = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return error as { code?: string; httpStatus?: number; message?: string };
      }
      return undefined;
    };
    expect(() => assertGatewayKeyAddress({}, null)).not.toThrow();
    const deniedAddress = thrown(() =>
      assertGatewayKeyAddress({ ipAllowlist: ['10.0.0.0/8'] }, '192.0.2.1')
    );
    expect(deniedAddress).toMatchObject({ code: 'gateway_scope_denied', httpStatus: 403 });
    expect(deniedAddress?.message).toMatch(CHINESE);
    expect(() => assertGatewayKeyAddress({ ipAllowlist: 'bad' }, '10.0.0.1')).toThrow(CHINESE);

    expect(gatewayKeyScopeAllows({}, 'models', ['m'])).toBe(true);
    expect(gatewayKeyScopeAllows({ models: ['*'] }, 'models', ['m'])).toBe(true);
    expect(gatewayKeyScopeAllows({ models: ['other'] }, 'models', ['m'])).toBe(false);
    const deniedScope = thrown(() =>
      assertGatewayKeyScope({ models: ['other'] }, 'openai.chat', 'm')
    );
    expect(deniedScope).toMatchObject({ code: 'gateway_scope_denied', httpStatus: 403 });
    expect(deniedScope?.message).toMatch(CHINESE);
    expect(() =>
      assertGatewayKeyScope({ models: ['m'], endpoints: ['chat'] }, 'openai.chat', 'm')
    ).not.toThrow();
    expect(() =>
      assertGatewayKeyScope({ models: ['m'], endpoints: ['messages'] }, 'openai.chat', 'm')
    ).toThrow(CHINESE);
  });

  it('localizes API key admission refusals', async () => {
    const noKey = makeApp();
    registerGatewayRoutes(noKey, {
      keys: null,
      modelCall: null,
      listAuthorizedModels: async () => []
    });
    const missing = await noKey.inject({ url: '/api/llm/v1/models' });
    expect(missing.statusCode).toBe(401);
    assertChineseError(missing.json(), 'invalid_api_key');

    const app = makeApp();
    const keys = gatewayKeys();
    let access:
      | ((
          key: { tenantId: string },
          peer: string | null,
          protocol?: string,
          model?: string
        ) => Promise<Array<{ id: string; modelId: string; name: string; provider: string }>>)
      | undefined;
    registerGatewayRoutes(app, {
      keys: keys as never,
      keyAccess: async (key, peer, protocol, model) =>
        access ? access(key, peer, protocol, model) : [],
      modelCall: vi.fn(async () => ({ content: 'ok' })),
      listAuthorizedModels: async () => [{ id: 'keeco/test', name: 'Test Model' }]
    });
    const badKey = await app.inject({
      url: '/api/llm/v1/models',
      headers: { authorization: 'Bearer gk_wrong' }
    });
    expect(badKey.statusCode).toBe(401);
    assertChineseError(badKey.json(), 'invalid_api_key');

    keys.verify.mockResolvedValueOnce({
      id: 'key_1',
      tenantId: 'tenant-a',
      name: 'test key',
      tokenPreview: 'gk_test…',
      status: 'active',
      userId: 'user-1',
      serviceAccountId: null,
      scopes: { ipAllowlist: ['10.0.0.0/8'] },
      recoverable: true
    } as never);
    const addressDenied = await app.inject({
      url: '/api/llm/v1/models',
      headers: authz
    });
    expect(addressDenied.statusCode).toBe(403);
    assertChineseError(addressDenied.json(), 'gateway_scope_denied');

    keys.verify.mockResolvedValueOnce({
      id: 'key_1',
      tenantId: 'tenant-a',
      name: 'test key',
      tokenPreview: 'gk_test…',
      status: 'active',
      userId: '',
      serviceAccountId: null,
      scopes: {},
      recoverable: true
    } as never);
    const noSubject = await app.inject({ url: '/api/llm/v1/models', headers: authz });
    expect(noSubject.statusCode).toBe(401);
    assertChineseError(noSubject.json(), 'invalid_api_key');

    access = async () => [
      { id: 'uuid-model-1', modelId: 'keeco/test', name: 'Test Model', provider: 'keeco' }
    ];
    const scoped = await app.inject({ url: '/api/llm/v1/models', headers: authz });
    expect(scoped.statusCode, scoped.body).toBe(200);
    expect(scoped.json().data).toEqual([
      { id: 'keeco/test', object: 'model', owned_by: 'keeco', created: 0 }
    ]);

    access = async () => [];
    const notGranted = await app.inject({ url: '/api/llm/v1/models', headers: authz });
    expect(notGranted.statusCode).toBe(200);
    expect(notGranted.json().data).toEqual([]);
    access = async () => [
      { id: 'uuid-model-1', modelId: 'keeco/test', name: 'Test Model', provider: 'keeco' }
    ];

    keys.verify.mockRejectedValueOnce(new Error('revoked'));
    const chat = await app.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(chat.statusCode).toBe(401);
    assertChineseError(chat.json(), 'invalid_api_key');

    keys.verify.mockResolvedValueOnce({
      id: 'key_other',
      tenantId: 'tenant-a',
      name: 'test key',
      tokenPreview: 'gk_test…',
      status: 'active',
      userId: 'user-1',
      serviceAccountId: null,
      scopes: {},
      recoverable: true
    } as never);
    const changedOwner = await app.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(changedOwner.statusCode).toBe(401);
    assertChineseError(changedOwner.json(), 'invalid_api_key');

    const scopedKey = {
      id: 'key_1',
      tenantId: 'tenant-a',
      name: 'test key',
      tokenPreview: 'gk_test…',
      status: 'active',
      userId: 'user-1',
      serviceAccountId: null,
      scopes: { models: ['other'] },
      recoverable: true
    };
    keys.verify.mockResolvedValueOnce(scopedKey as never);
    keys.verify.mockResolvedValueOnce(scopedKey as never);
    const scopeDenied = await app.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(scopeDenied.statusCode).toBe(403);
    assertChineseError(scopeDenied.json(), 'gateway_scope_denied');

    keys.verify.mockResolvedValueOnce({
      id: 'key_1',
      tenantId: 'tenant-a',
      name: 'test key',
      tokenPreview: 'gk_test…',
      status: 'active',
      userId: 'user-1',
      serviceAccountId: null,
      scopes: {},
      recoverable: true
    } as never);
    access = async () => [];
    const accessRevoked = await app.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(accessRevoked.statusCode).toBe(403);
    assertChineseError(accessRevoked.json(), 'gateway_scope_denied');
  });

  it('localizes API-key gateway inference route refusals', async () => {
    const keys = gatewayKeys();
    const app = makeApp();
    registerGatewayRoutes(app, {
      keys: keys as never,
      modelCall: null,
      listAuthorizedModels: async () => [{ id: 'keeco/test', name: 'Test Model' }]
    });
    const unavailable = await app.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(unavailable.statusCode).toBe(503);
    assertChineseError(unavailable.json(), 'model_dispatch_unavailable');

    const methodNotAllowed = await app.inject({
      url: '/api/llm/v1/chat/completions',
      headers: authz
    });
    expect(methodNotAllowed.statusCode).toBe(405);
    assertChineseError(methodNotAllowed.json(), 'method_not_allowed');

    const geminiGet = await app.inject({
      url: '/api/llm/v1/models/gemini-pro',
      headers: authz
    });
    expect(geminiGet.statusCode).toBe(405);
    assertChineseError(geminiGet.json(), 'method_not_allowed');

    const badGemini = await app.inject({
      method: 'POST',
      url: '/api/llm/v1/models/gemini-pro',
      headers: authz,
      payload: {}
    });
    expect(badGemini.statusCode).toBe(400);
    assertChineseError(badGemini.json(), 'invalid_request');

    for (const url of ['/api/llm/anthropic', '/api/llm/anthropic/v1']) {
      const missing = await app.inject({ url, headers: authz });
      expect(missing.statusCode).toBe(404);
      assertChineseError(missing.json(), 'not_found');
    }
    const mediaUnavailable = await app.inject({
      method: 'POST',
      url: '/api/llm/v1/images/generations',
      headers: authz,
      payload: {}
    });
    expect(mediaUnavailable.statusCode).toBe(503);
    assertChineseError(mediaUnavailable.json(), 'gateway_protocol_unavailable');
    const responses = await app.inject({
      method: 'POST',
      url: '/api/llm/v1/responses',
      headers: authz,
      payload: { model: 'keeco/test' }
    });
    expect(responses.statusCode).toBe(503);
    assertChineseError(responses.json(), 'gateway_protocol_unavailable');

    const modelCall = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue({ content: 'secret reply' });
    const policy = gatewaySecurityPolicySchema.parse({ systemPrompt: '' });
    const strictPolicy = gatewaySecurityPolicySchema.parse({
      systemPrompt: '',
      dlpEnabled: true,
      dlpRules: [{ name: 'r', pattern: 'secret', kind: 'contains' }]
    });
    let activePolicy: unknown = null;
    const callable = makeApp();
    registerGatewayRoutes(callable, {
      keys: keys as never,
      modelCall,
      securityPolicies: {
        get: async () => activePolicy
      } as never,
      listAuthorizedModels: async () => [{ id: 'keeco/test', name: 'Test Model' }]
    });
    const missingModel = await callable.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(missingModel.statusCode).toBe(400);
    assertChineseError(missingModel.json(), 'invalid_request');

    const missingMessages = await callable.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [] }
    });
    expect(missingMessages.statusCode).toBe(400);
    assertChineseError(missingMessages.json(), 'invalid_request');

    activePolicy = { tenantId: 'tenant-a', ...strictPolicy };
    const policyDenied = await callable.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'secret' }] }
    });
    expect(policyDenied.statusCode).toBe(403);
    assertChineseError(policyDenied.json(), 'security_rule_denied');
    activePolicy = null;

    const stream = await callable.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }], stream: true }
    });
    expect(stream.statusCode).toBe(503);
    assertChineseError(stream.json(), 'gateway_protocol_unavailable');

    const failed = await callable.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(failed.statusCode).toBe(502);
    assertChineseError(failed.json(), 'model_dispatch_failed');

    activePolicy = { tenantId: 'tenant-a', ...strictPolicy };
    const outputDenied = await callable.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(outputDenied.statusCode).toBe(403);
    assertChineseError(outputDenied.json(), 'security_rule_denied');
    activePolicy = { tenantId: 'tenant-a', ...policy };

    const refusedByKey = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('scope'), { httpStatus: 403, code: 'gateway_scope_denied' })
      );
    const refusedApp = makeApp();
    registerGatewayRoutes(refusedApp, {
      keys: keys as never,
      modelCall: refusedByKey,
      listAuthorizedModels: async () => [{ id: 'keeco/test', name: 'Test Model' }]
    });
    const keyRefusal = await refusedApp.inject({
      method: 'POST',
      url: '/api/llm/v1/chat/completions',
      headers: authz,
      payload: { model: 'keeco/test', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(keyRefusal.statusCode).toBe(403);
    assertChineseError(keyRefusal.json(), 'gateway_scope_denied');
  });

  it('localizes native gateway inference and media refusals', async () => {
    const app = makeApp();
    const actor = {
      tenantId: 'tenant-a',
      userId: 'user-1',
      authorizeModel: async () => undefined
    };
    app.post('/test/native', async (request, reply) => {
      const target = (request.query as { protocol?: string }).protocol ?? 'openai.chat';
      return nativeGatewayInference(request, reply, actor, { nativeCall: null }, target);
    });
    const unavailable = await app.inject({
      method: 'POST',
      url: '/test/native',
      payload: { model: 'm' }
    });
    expect(unavailable.statusCode).toBe(503);
    assertChineseError(unavailable.json(), 'gateway_protocol_unavailable');

    const media = makeApp();
    registerNativeMediaRoutes(media, '/api/test', async () => actor, { nativeCall: null });
    const mediaUnavailable = await media.inject({
      method: 'POST',
      url: '/api/test/images/generations',
      payload: { model: 'm' }
    });
    expect(mediaUnavailable.statusCode).toBe(503);
    assertChineseError(mediaUnavailable.json(), 'gateway_protocol_unavailable');

    const nativeCall = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('quota'), { code: 'monthly_quota_exceeded', httpStatus: 429 })
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('bad'), { httpStatus: 400, code: 'bad_request' })
      )
      .mockRejectedValueOnce(Object.assign(new Error('plain'), { httpStatus: 500 }))
      .mockImplementation(async () => ({
        status: 200,
        headers: {},
        body: new Response('secret output').body!
      }));
    const policy = gatewaySecurityPolicySchema.parse({ systemPrompt: '' });
    const dlp = gatewaySecurityPolicySchema.parse({
      systemPrompt: '',
      dlpEnabled: true,
      dlpRules: [{ name: 'r', pattern: 'secret', kind: 'contains' }]
    });
    let activePolicy: unknown = null;
    const callable = makeApp();
    callable.post('/test/native', async (request, reply) =>
      nativeGatewayInference(
        request,
        reply,
        actor,
        { nativeCall, securityPolicies: { get: async () => activePolicy } as never },
        'openai.chat'
      )
    );
    const missingModel = await callable.inject({
      method: 'POST',
      url: '/test/native',
      payload: {}
    });
    expect(missingModel.statusCode).toBe(400);
    assertChineseError(missingModel.json(), 'invalid_request');

    const invalidBody = await callable.inject({
      method: 'POST',
      url: '/test/native',
      headers: { 'content-type': 'text/plain' },
      payload: 'not-json'
    });
    expect(invalidBody.statusCode).toBe(400);
    assertChineseError(invalidBody.json(), 'invalid_request');

    const quota = await callable.inject({
      method: 'POST',
      url: '/test/native',
      payload: { model: 'm' }
    });
    expect(quota.statusCode).toBe(429);
    assertChineseError(quota.json(), 'monthly_quota_exceeded');
    expect(quota.headers['retry-after']).toBeUndefined();

    const bad = await callable.inject({
      method: 'POST',
      url: '/test/native',
      payload: { model: 'm' }
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('bad_request');
    expect(bad.json().error.message).toMatch(CHINESE);

    const plain = await callable.inject({
      method: 'POST',
      url: '/test/native',
      payload: { model: 'm' }
    });
    expect(plain.statusCode).toBe(500);
    assertChineseError(plain.json(), 'model_dispatch_failed');

    activePolicy = { tenantId: 'tenant-a', ...dlp };
    const outputDenied = await callable.inject({
      method: 'POST',
      url: '/test/native',
      payload: { model: 'm' }
    });
    expect(outputDenied.statusCode).toBe(403);
    assertChineseError(outputDenied.json(), 'security_rule_denied');

    activePolicy = { tenantId: 'tenant-a', ...policy };
    const policyDenied = await callable.inject({
      method: 'POST',
      url: '/test/native',
      payload: { model: 'm', messages: [{ role: 'user', content: 'secret' }] }
    });
    expect(policyDenied.statusCode).toBe(200);
  });

  it('localizes native video route refusals', async () => {
    const actor = { tenantId: 'tenant-a', userId: 'user-1' };
    const unavailable = makeApp();
    registerNativeVideoRoutes(unavailable, '/api/test', async () => actor, {});
    const missing = await unavailable.inject({
      method: 'POST',
      url: '/api/test/videos',
      payload: { model: 'm' }
    });
    expect(missing.statusCode).toBe(503);
    assertChineseError(missing.json(), 'video_gateway_unavailable');

    const create = vi
      .fn()
      .mockRejectedValueOnce(new VideoJobError('invalid_video_request', 400))
      .mockRejectedValueOnce(new VideoJobError('video_not_found', 404));
    const app = makeApp();
    registerNativeVideoRoutes(app, '/api/test', async () => actor, {
      videoGateway: {
        create,
        list: async () => [],
        get: async () => {
          throw new VideoJobError('video_not_found', 404);
        },
        cancel: async () => {
          throw new VideoJobError('video_not_found', 404);
        },
        content: async () => {
          throw new VideoJobError('video_not_found', 404);
        }
      } as never
    });
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/test/videos',
      payload: { model: 'm' }
    });
    expect(invalid.statusCode).toBe(400);
    assertChineseError(invalid.json(), 'invalid_video_request');

    const missingJob = await app.inject({
      method: 'POST',
      url: '/api/test/videos',
      payload: { model: 'm' }
    });
    expect(missingJob.statusCode).toBe(404);
    expect(missingJob.json().error.code).toBe('video_not_found');
    expect(missingJob.json().error.message).toMatch(CHINESE);

    const notFound = await app.inject({ url: '/api/test/videos/job-1' });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json().error.code).toBe('video_not_found');
    expect(notFound.json().error.message).toMatch(CHINESE);
  });

  it('localizes self-service gateway session refusals', async () => {
    const app = makeApp();
    let actor: { tenantId: string; userId: string } | null = null;
    registerSelfGatewayRoutes(app, {
      pool: null as never,
      keys: null,
      modelCall: null,
      listAuthorizedModels: async () => [],
      resolveActor: () => actor
    });
    const anonymous = await app.inject({ url: '/api/self/v1/gateway/models' });
    expect(anonymous.statusCode).toBe(401);
    assertChineseError(anonymous.json(), 'authentication_required');

    const history = await app.inject({ url: '/api/self/v1/gateway/chat/completions' });
    expect(history.statusCode).toBe(503);
    assertChineseError(history.json(), 'gateway_history_unavailable');

    actor = { tenantId: 'tenant-a', userId: 'user-1' };
    const unavailable = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/chat/completions',
      payload: { model: 'm', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(unavailable.statusCode).toBe(503);
    assertChineseError(unavailable.json(), 'model_dispatch_unavailable');

    for (const url of [
      '/api/self/v1/gateway',
      '/api/self/v1/gateway/anthropic/messages',
      '/api/self/v1/gateway/responses'
    ]) {
      const response = await app.inject({ url });
      expect(response.statusCode).toBe(405);
      assertChineseError(response.json(), 'method_not_allowed');
    }
    const modelGet = await app.inject({ url: '/api/self/v1/gateway/models/m1' });
    expect(modelGet.statusCode).toBe(405);
    assertChineseError(modelGet.json(), 'method_not_allowed');
    const badGemini = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/models/m1',
      payload: {}
    });
    expect(badGemini.statusCode).toBe(400);
    assertChineseError(badGemini.json(), 'invalid_request');
    const nativeUnavailable = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/responses',
      payload: { model: 'm' }
    });
    expect(nativeUnavailable.statusCode).toBe(503);
    assertChineseError(nativeUnavailable.json(), 'gateway_protocol_unavailable');

    const keyless = makeApp();
    registerSelfGatewayRoutes(keyless, {
      pool: { query: async () => ({ rows: [] }) } as never,
      keys: null,
      modelCall: null,
      listAuthorizedModels: async () => [],
      resolveActor: () => ({ tenantId: 'tenant-a', userId: 'user-1' })
    });
    const ownerUnavailable = await keyless.inject({ url: '/api/self/v1/gateway/api-keys' });
    expect(ownerUnavailable.statusCode).toBe(403);
    assertChineseError(ownerUnavailable.json(), 'gateway_unavailable');

    const redeem = await keyless.inject({
      method: 'POST',
      url: '/api/llm/v1/key-transfer/redeem',
      payload: {}
    });
    expect(redeem.statusCode).toBe(410);
    assertChineseError(redeem.json(), 'gateway_key_transfer_unavailable');
  });

  it('localizes self-service gateway chat and key management refusals', async () => {
    const keys = {
      verify: vi.fn(async () => {
        throw new Error('unused');
      }),
      canSeal: true,
      list: vi.fn(async () => []),
      create: vi.fn(async () => ({ key: { id: 'k', name: 'n', status: 'active' } })),
      issueTransfer: vi.fn(async () => ({ ticket: 't' })),
      cancelTransfer: vi.fn(async () => true),
      copy: vi.fn(async () => 'token'),
      revoke: vi.fn(async () => ({ id: 'k', name: 'n', status: 'revoked' })),
      rotate: vi.fn(async () => ({ key: { id: 'k', name: 'n', status: 'active' } })),
      redeemTransfer: vi.fn(async () => {
        throw new GatewayKeyError('gateway_key_not_found', 'missing');
      })
    };
    const pool = {
      query: async (sql: string) => ({
        rows: sql.includes('AS account_id')
          ? [{ account_id: 'account-a', owner_user_id: 'user-1', authentication_mode: 'account' }]
          : []
      })
    };
    const modelCall = vi.fn(async () => ({ content: 'ok' }));
    const app = makeApp();
    registerSelfGatewayRoutes(app, {
      pool: pool as never,
      keys: keys as never,
      keyCatalog: async () => [{ id: 'm-id', modelId: 'model-a', name: 'Model A', provider: 'p' }],
      modelCall,
      listAuthorizedModels: async () => [{ id: 'model-a', name: 'Model A' }],
      resolveActor: () => ({ tenantId: 'tenant-a', userId: 'user-1' }),
      auditCopy: async () => undefined
    });
    const invalidKeyBody = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/api-keys',
      payload: {}
    });
    expect(invalidKeyBody.statusCode).toBe(400);
    assertChineseError(invalidKeyBody.json(), 'invalid_key_scopes');

    const missingModel = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/chat/completions',
      payload: { messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(missingModel.statusCode).toBe(400);
    assertChineseError(missingModel.json(), 'invalid_request');
    const missingMessages = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/chat/completions',
      payload: { model: 'model-a', messages: [] }
    });
    expect(missingMessages.statusCode).toBe(400);
    assertChineseError(missingMessages.json(), 'invalid_request');

    const stream = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/chat/completions',
      payload: { model: 'model-a', messages: [{ role: 'user', content: 'hi' }], stream: true }
    });
    expect(stream.statusCode).toBe(503);
    assertChineseError(stream.json(), 'gateway_protocol_unavailable');

    const dlp = gatewaySecurityPolicySchema.parse({
      systemPrompt: '',
      dlpEnabled: true,
      dlpRules: [{ name: 'r', pattern: 'secret', kind: 'contains' }]
    });
    const dlpApp = makeApp();
    registerSelfGatewayRoutes(dlpApp, {
      pool: pool as never,
      keys: keys as never,
      keyCatalog: async () => [],
      securityPolicies: { get: async () => ({ tenantId: 'tenant-a', ...dlp }) } as never,
      modelCall: async () => ({ content: 'secret reply' }),
      listAuthorizedModels: async () => [],
      resolveActor: () => ({ tenantId: 'tenant-a', userId: 'user-1' })
    });
    const outputDenied = await dlpApp.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/chat/completions',
      payload: { model: 'model-a', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(outputDenied.statusCode).toBe(403);
    assertChineseError(outputDenied.json(), 'security_rule_denied');
    const requestDenied = await dlpApp.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/chat/completions',
      payload: { model: 'model-a', messages: [{ role: 'user', content: 'secret' }] }
    });
    expect(requestDenied.statusCode).toBe(403);
    assertChineseError(requestDenied.json(), 'security_rule_denied');

    const failingApp = makeApp();
    registerSelfGatewayRoutes(failingApp, {
      pool: pool as never,
      keys: keys as never,
      keyCatalog: async () => [],
      modelCall: async () => {
        throw new Error('boom');
      },
      listAuthorizedModels: async () => [],
      resolveActor: () => ({ tenantId: 'tenant-a', userId: 'user-1' })
    });
    const dispatchFailed = await failingApp.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/chat/completions',
      payload: { model: 'model-a', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(dispatchFailed.statusCode).toBe(502);
    assertChineseError(dispatchFailed.json(), 'model_dispatch_failed');

    const badId = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/api-keys/delete?id=not-a-uuid',
      payload: {}
    });
    expect(badId.statusCode).toBe(400);
    assertChineseError(badId.json(), 'invalid_request');

    const badOrigin = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/api-keys/transfer?id=018f4a50-0000-7000-8000-000000000001',
      headers: { host: 'keeco.example', origin: 'http://evil.example' },
      payload: {}
    });
    expect(badOrigin.statusCode).toBe(403);
    assertChineseError(badOrigin.json(), 'origin_mismatch');

    const badTransferBody = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/api-keys/transfer?id=018f4a50-0000-7000-8000-000000000001',
      headers: { host: 'keeco.example', origin: 'https://keeco.example' },
      payload: { unexpected: 1 }
    });
    expect(badTransferBody.statusCode).toBe(400);
    assertChineseError(badTransferBody.json(), 'invalid_request');

    const badTicket = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/api-keys/transfer/cancel?id=018f4a50-0000-7000-8000-000000000001',
      headers: { host: 'keeco.example', origin: 'https://keeco.example' },
      payload: {}
    });
    expect(badTicket.statusCode).toBe(400);
    assertChineseError(badTicket.json(), 'invalid_request');

    const keyNotFound = await app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/api-keys/delete?id=018f4a50-0000-7000-8000-000000000001',
      payload: {}
    });
    expect(keyNotFound.statusCode).toBe(404);
    assertChineseError(keyNotFound.json(), 'gateway_key_not_found');

    const rotatedWithoutSeal = makeApp();
    keys.canSeal = false;
    registerSelfGatewayRoutes(rotatedWithoutSeal, {
      pool: pool as never,
      keys: keys as never,
      keyCatalog: async () => [
        {
          id: '018f4a50-0000-7000-8000-000000000001',
          modelId: 'model-a',
          name: 'Model A',
          provider: 'p'
        }
      ],
      modelCall,
      listAuthorizedModels: async () => [],
      resolveActor: () => ({ tenantId: 'tenant-a', userId: 'user-1' }),
      auditCopy: async () => undefined
    });
    const createUnavailable = await rotatedWithoutSeal.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/api-keys',
      payload: {
        name: 'Key',
        modelScope: ['018f4a50-0000-7000-8000-000000000001'],
        expiresAt: null
      }
    });
    expect(createUnavailable.statusCode).toBe(503);
    assertChineseError(createUnavailable.json(), 'gateway_unavailable');
    keys.canSeal = true;

    const scopeDenied = makeApp();
    registerSelfGatewayRoutes(scopeDenied, {
      pool: pool as never,
      keys: keys as never,
      keyCatalog: async () => [],
      modelCall,
      listAuthorizedModels: async () => [],
      resolveActor: () => ({ tenantId: 'tenant-a', userId: 'user-1' })
    });
    const scopeRefused = await scopeDenied.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/api-keys',
      payload: {
        name: 'Key',
        modelScope: ['018f4a50-0000-7000-8000-000000000001'],
        expiresAt: null
      }
    });
    expect(scopeRefused.statusCode).toBe(403);
    assertChineseError(scopeRefused.json(), 'gateway_scope_denied');

    const redeemApp = makeApp();
    registerSelfGatewayRoutes(redeemApp, {
      pool: pool as never,
      keys: keys as never,
      keyCatalog: async () => [],
      modelCall,
      listAuthorizedModels: async () => [],
      resolveActor: () => ({ tenantId: 'tenant-a', userId: 'user-1' }),
      auditCopy: async () => undefined
    });
    const redeemInvalid = await redeemApp.inject({
      method: 'POST',
      url: '/api/llm/v1/key-transfer/redeem',
      payload: { ticket: 'not-a-ticket' }
    });
    expect(redeemInvalid.statusCode).toBe(410);
    assertChineseError(redeemInvalid.json(), 'gateway_key_transfer_unavailable');
  });

  it('localizes model catalog route refusals', async () => {
    const store = new InMemoryModelCatalogStore();
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' })
    );
    const probe = new ProviderProbe({ store, credentials });
    const service = new ModelCatalogService(
      store,
      credentials,
      probe,
      new TenantScopeModelAccessPolicy(store)
    );
    const graphs = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => false)
    };
    const app = makeApp();
    registerModelCatalogRoutes(app, {
      service,
      graphs: graphs as never,
      canEnableProviderModels: async () => false,
      validateGrantSubject: async () => false,
      resolveActor: (request) => {
        const userId = request.headers['x-test-user'] as string | undefined;
        return {
          tenantId: 't1',
          userId: userId ?? 'admin-1',
          admin: (userId ?? 'admin-1') === 'admin-1'
        };
      }
    });
    const admin = { 'x-test-user': 'admin-1' };
    const member = { 'x-test-user': 'user-a' };

    const invalidScope = await app.inject({
      url: '/api/v1/models/detail?modelId=m&scope=other',
      headers: admin
    });
    expect(invalidScope.statusCode).toBe(400);
    assertChineseError(invalidScope.json(), 'modelhub_invalid_request');

    const forbiddenAdmin = await app.inject({
      url: '/api/v1/models/catalog-default',
      headers: member
    });
    expect(forbiddenAdmin.statusCode).toBe(403);
    assertChineseError(forbiddenAdmin.json(), 'modelhub_unauthorized');

    const providerExtraQuery = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers/usage?id=p&query=q&extra=1',
      headers: admin,
      payload: {}
    });
    expect(providerExtraQuery.statusCode).toBe(400);
    assertChineseError(providerExtraQuery.json(), 'modelhub_invalid_request');

    const providerMemberDenied = await app.inject({
      url: '/api/v1/model-providers/interfaces',
      headers: member
    });
    expect(providerMemberDenied.statusCode).toBe(403);
    assertChineseError(providerMemberDenied.json(), 'modelhub_unauthorized');

    const providerMissingId = await app.inject({
      url: '/api/v1/model-providers/interfaces',
      headers: admin
    });
    expect(providerMissingId.statusCode).toBe(400);
    expect(providerMissingId.json().error.message).toContain('id');

    const providerMissingQuery = await app.inject({
      url: '/api/v1/model-providers/models?id=p',
      headers: admin
    });
    expect(providerMissingQuery.statusCode).toBe(400);
    expect(providerMissingQuery.json().error.message).toContain('query');

    const enableInvalid = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers/enable?enterpriseId=t1',
      headers: admin,
      payload: {}
    });
    expect(enableInvalid.statusCode).toBe(400);
    assertChineseError(enableInvalid.json(), 'modelhub_invalid_request');

    const enableDenied = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers/enable?enterpriseId=t1',
      headers: admin,
      payload: { providerId: 'p', protocol: 'openai.chat', upstreamModelIds: ['m'] }
    });
    expect(enableDenied.statusCode).toBe(403);
    assertChineseError(enableDenied.json(), 'modelhub_unauthorized');

    const enableTeamInvalid = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers/enable-for-team?enterpriseId=t1',
      headers: admin,
      payload: { providerId: 'p', protocol: 'openai.chat', upstreamModelIds: ['m'] }
    });
    expect(enableTeamInvalid.statusCode).toBe(400);
    assertChineseError(enableTeamInvalid.json(), 'modelhub_invalid_request');

    const deleteMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers/delete',
      headers: admin,
      payload: {}
    });
    expect(deleteMissing.statusCode).toBe(400);
    expect(deleteMissing.json().error.message).toContain('id');

    const protocolCheckMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers/protocols/check?id=p',
      headers: admin,
      payload: {}
    });
    expect(protocolCheckMissing.statusCode).toBe(400);
    expect(protocolCheckMissing.json().error.message).toContain('protocol');

    const testConnectionInvalid = await app.inject({
      method: 'POST',
      url: '/api/self/v1/maas/providers/test-connection',
      headers: member,
      payload: {}
    });
    expect(testConnectionInvalid.statusCode).toBe(400);
    assertChineseError(testConnectionInvalid.json(), 'modelhub_invalid_request');

    const catalogDefaultBody = await app.inject({
      method: 'POST',
      url: '/api/v1/models/catalog-default',
      headers: admin,
      payload: {}
    });
    expect(catalogDefaultBody.statusCode).toBe(400);
    expect(catalogDefaultBody.json().error.code).toBe('modelhub_invalid_request');

    const graphMissing = await app.inject({
      url: '/api/v1/models/protocol-route-graph',
      headers: admin
    });
    expect(graphMissing.statusCode).toBe(400);
    expect(graphMissing.json().error.message).toContain('id');

    const selfGraphMissing = await app.inject({
      url: '/api/self/v1/models/protocol-route-graph',
      headers: member
    });
    expect(selfGraphMissing.statusCode).toBe(400);
    expect(selfGraphMissing.json().error.message).toContain('modelId');

    const verifyInvalid = await app.inject({
      method: 'POST',
      url: '/api/v1/models/protocol-route-graph/verify',
      headers: admin,
      payload: {}
    });
    expect(verifyInvalid.statusCode).toBe(400);
    assertChineseError(verifyInvalid.json(), 'modelhub_invalid_request');

    const upsertMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/models/protocol-route-graph/upsert',
      headers: admin,
      payload: {}
    });
    expect(upsertMissing.statusCode).toBe(400);
    expect(upsertMissing.json().error.message).toContain('id');

    const graphBody = {
      modelId: 'm1',
      protocols: ['openai.chat'],
      edges: [
        { ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat', strategy: 'native' }
      ]
    };
    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/v1/models/protocol-route-graph/upsert?id=other',
      headers: admin,
      payload: graphBody
    });
    expect(mismatch.statusCode).toBe(400);
    assertChineseError(mismatch.json(), 'modelhub_invalid_request');

    const modelDeleteMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/models/delete',
      headers: admin,
      payload: {}
    });
    expect(modelDeleteMissing.statusCode).toBe(400);
    expect(modelDeleteMissing.json().error.message).toContain('id');

    const routesMissing = await app.inject({
      url: '/api/v1/models/routes',
      headers: admin
    });
    expect(routesMissing.statusCode).toBe(400);
    expect(routesMissing.json().error.message).toContain('id');

    const routeUpdateMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/model-routes/update',
      headers: admin,
      payload: {}
    });
    expect(routeUpdateMissing.statusCode).toBe(400);
    expect(routeUpdateMissing.json().error.message).toContain('routeId');

    const routeUpdateInvalid = await app.inject({
      method: 'POST',
      url: '/api/v1/model-routes/update?routeId=r1',
      headers: admin,
      payload: { priority: 'bad' }
    });
    expect(routeUpdateInvalid.statusCode).toBe(400);
    assertChineseError(routeUpdateInvalid.json(), 'modelhub_invalid_request');

    const grantsDenied = await app.inject({
      url: '/api/v1/model-grants',
      headers: member
    });
    expect(grantsDenied.statusCode).toBe(403);
    assertChineseError(grantsDenied.json(), 'modelhub_unauthorized');

    const grantInvalid = await app.inject({
      method: 'POST',
      url: '/api/v1/model-grants',
      headers: admin,
      payload: {}
    });
    expect(grantInvalid.statusCode).toBe(400);
    assertChineseError(grantInvalid.json(), 'modelhub_invalid_request');

    const grantSubjectInvalid = await app.inject({
      method: 'POST',
      url: '/api/v1/model-grants',
      headers: admin,
      payload: { modelCatalogId: 'm1', scope: 'user', subjectId: 'u1' }
    });
    expect(grantSubjectInvalid.statusCode).toBe(400);
    assertChineseError(grantSubjectInvalid.json(), 'modelhub_invalid_request');

    const grantDeleteMissing = await app.inject({
      method: 'POST',
      url: '/api/v1/model-grants/delete',
      headers: admin,
      payload: {}
    });
    expect(grantDeleteMissing.statusCode).toBe(400);
    expect(grantDeleteMissing.json().error.message).toContain('id');

    const detailMissing = await app.inject({
      url: '/api/v1/models/detail',
      headers: admin
    });
    expect(detailMissing.statusCode).toBe(400);
    expect(detailMissing.json().error.message).toContain('modelId');

    const noRevisions = await app.inject({
      method: 'POST',
      url: '/api/v1/models/m1/publication-revisions',
      headers: admin,
      payload: {}
    });
    expect(noRevisions.statusCode).toBe(503);
    assertChineseError(noRevisions.json(), 'modelhub_unavailable');
  });

  it('localizes model catalog protocol graph and validation messages', async () => {
    const store = new InMemoryModelCatalogStore();
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' })
    );
    const probe = new ProviderProbe({ store, credentials });
    const service = new ModelCatalogService(
      store,
      credentials,
      probe,
      new TenantScopeModelAccessPolicy(store)
    );
    const provider = await service.createProvider(
      { tenantId: 't1', userId: 'admin-1', admin: true, managementScope: 'platform' },
      {
        providerKey: 'test-provider',
        name: 'Test Provider',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-test'
      }
    );
    const model = await service.createModel(
      { tenantId: 't1', userId: 'admin-1', admin: true, managementScope: 'platform' },
      {
        providerId: provider.id,
        modelId: 'test-model',
        upstreamModelId: 'upstream',
        name: 'Test Model',
        modelTypes: ['chat']
      }
    );
    const graphs = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => false)
    };
    const app = makeApp();
    registerModelCatalogRoutes(app, {
      service,
      graphs: graphs as never,
      resolveActor: (request) => ({
        tenantId: 't1',
        userId: (request.headers['x-test-user'] as string | undefined) ?? 'admin-1',
        admin: ((request.headers['x-test-user'] as string | undefined) ?? 'admin-1') === 'admin-1'
      })
    });
    const admin = { 'x-test-user': 'admin-1' };
    const graphBody = {
      modelId: model.id,
      protocols: ['openai.chat'],
      edges: [
        { ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat', strategy: 'native' }
      ]
    };
    const verified = await app.inject({
      method: 'POST',
      url: '/api/v1/models/protocol-route-graph/verify',
      headers: admin,
      payload: graphBody
    });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json().edges[0].message).toBe('配置有效；尚未进行供应商实调用验证');
    expect(verified.json().edges[0].status).toBe('ok');
    expect(verified.json().edges[0].message).toMatch(CHINESE);

    const graphMissing = await app.inject({
      url: `/api/v1/models/protocol-route-graph?id=${model.id}`,
      headers: admin
    });
    expect(graphMissing.statusCode).toBe(404);
    assertChineseError(graphMissing.json(), 'modelhub_not_found');

    const upsertNotStored = await app.inject({
      method: 'POST',
      url: `/api/v1/models/protocol-route-graph/upsert?id=${model.id}`,
      headers: admin,
      payload: graphBody
    });
    expect(upsertNotStored.statusCode).toBe(404);
    assertChineseError(upsertNotStored.json(), 'modelhub_not_found');

    const noUser = makeApp();
    registerModelCatalogRoutes(noUser, {
      service,
      graphs: graphs as never,
      resolveActor: () => ({ tenantId: 't1', userId: '', admin: true })
    });
    const upsertNoUser = await noUser.inject({
      method: 'POST',
      url: `/api/v1/models/protocol-route-graph/upsert?id=${model.id}`,
      headers: admin,
      payload: graphBody
    });
    expect(upsertNoUser.statusCode).toBe(403);
    assertChineseError(upsertNoUser.json(), 'model_not_authorized');

    const revisionsApp = makeApp();
    registerModelCatalogRoutes(revisionsApp, {
      service,
      revisions: {
        capture: async () => ({
          modelId: 'm',
          catalogId: 'c',
          ingressProtocol: 'openai.chat',
          revisionDigest: 'r',
          routeRevisionDigest: 'rr',
          policyDigest: 'p'
        })
      } as never,
      resolveActor: (request) => ({
        tenantId: 't1',
        userId: (request.headers['x-test-user'] as string | undefined) ?? 'admin-1',
        admin: true
      })
    });
    const badRevisionBody = await revisionsApp.inject({
      method: 'POST',
      url: '/api/v1/models/m1/publication-revisions',
      payload: { extra: true }
    });
    expect(badRevisionBody.statusCode).toBe(400);
    assertChineseError(badRevisionBody.json(), 'modelhub_invalid_request');
    const noUserRevision = await revisionsApp.inject({
      method: 'POST',
      url: '/api/v1/models/m1/publication-revisions',
      payload: {},
      headers: { 'x-test-user': '' }
    });
    expect(noUserRevision.statusCode).toBe(401);
    assertChineseError(noUserRevision.json(), 'modelhub_unauthorized');
  });

  it('localizes model-catalog-http helpers directly', () => {
    const makeReply = () => {
      const reply = {
        statusCode: 0,
        body: undefined as unknown,
        code(status: number) {
          this.statusCode = status;
          return this;
        },
        send(body: unknown) {
          this.body = body;
          return this;
        }
      };
      return reply;
    };
    const request = { id: 'req-1', query: {}, body: {} };
    const reply = makeReply();
    invalidBody(request as never, reply as never);
    expect(reply.statusCode).toBe(400);
    expect((reply.body as { error: { message: string } }).error.message).toMatch(CHINESE);

    const queryReply = makeReply();
    invalidQuery(request as never, queryReply as never, 'modelId');
    expect(queryReply.statusCode).toBe(400);
    expect((queryReply.body as { error: { message: string } }).error.message).toContain('modelId');
    expect((queryReply.body as { error: { message: string } }).error.message).toMatch(CHINESE);

    const requireReply = makeReply();
    expect(requireQueryId(request as never, requireReply as never, 'id')).toBeNull();
    expect(requireReply.statusCode).toBe(400);
    expect(
      requireQueryId({ ...request, query: { id: 'x' } } as never, makeReply() as never, 'id')
    ).toBe('x');

    const parsed = parseBody(
      z.object({ a: z.string() }),
      { ...request, body: {} } as never,
      makeReply() as never
    );
    expect(parsed).toBeNull();
    expect(
      parseBody(
        z.object({ a: z.string() }),
        { ...request, body: { a: 'x' } } as never,
        makeReply() as never
      )
    ).toEqual({ a: 'x' });

    const errorReply = makeReply();
    expect(
      sendCatalogError(
        new CatalogError('modelhub_not_found', 404, '未找到该模型。'),
        request as never,
        errorReply as never
      )
    ).toBe(true);
    expect(errorReply.statusCode).toBe(404);
    expect((errorReply.body as { error: { message: string } }).error.message).toMatch(CHINESE);
    expect(sendCatalogError(new Error('x'), request as never, makeReply() as never)).toBe(false);
  });
});

describe('localized agent, workflow and standard plugin API messages', () => {
  const actor = { tenantId: 'tenant-one', userId: 'user-1', admin: false };
  const adminActor = { tenantId: 'tenant-one', userId: 'admin-1', admin: true };

  it('localizes agent authoring route refusals', async () => {
    const app = makeApp();
    registerAgentPlatformRoutes(app, {
      service: {
        listAgents: vi.fn(async () => []),
        getDraft: vi.fn(async () => null),
        previewDeletion: vi.fn(async () => ({ releases: 0, installations: 0 })),
        getAgent: vi.fn(async () => null),
        getEditorDocument: vi.fn(async () => null),
        validateDraft: vi.fn(async () => []),
        listRevisions: vi.fn(async () => []),
        getRevision: vi.fn(async () => null)
      } as never,
      resolveActor: () => actor
    });
    const invalidCursor = await app.inject({ url: '/api/v1/agents?beforeId=x' });
    expect(invalidCursor.statusCode).toBe(400);
    assertChineseError(invalidCursor.json(), 'agent_invalid');

    const missingAgent = await app.inject({ url: '/api/v1/agents/deletion-preview' });
    expect(missingAgent.statusCode).toBe(400);
    assertChineseError(missingAgent.json(), 'agent_invalid');

    const missingDelete = await app.inject({ method: 'DELETE', url: '/api/v1/agents' });
    expect(missingDelete.statusCode).toBe(400);
    assertChineseError(missingDelete.json(), 'agent_invalid');

    const missingDetail = await app.inject({ url: '/api/v1/agents/detail' });
    expect(missingDetail.statusCode).toBe(400);
    assertChineseError(missingDetail.json(), 'agent_invalid');

    const missingDraft = await app.inject({ url: '/api/v1/agents/draft' });
    expect(missingDraft.statusCode).toBe(400);
    assertChineseError(missingDraft.json(), 'agent_invalid');

    const missingVersion = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/draft/update?agentId=a1',
      payload: {}
    });
    expect(missingVersion.statusCode).toBe(400);
    assertChineseError(missingVersion.json(), 'agent_invalid');

    const missingEditor = await app.inject({ url: '/api/v1/agents/draft/editor-document' });
    expect(missingEditor.statusCode).toBe(400);
    assertChineseError(missingEditor.json(), 'agent_invalid');

    const missingEditorUpdate = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/draft/editor-document/update?agentId=a1',
      payload: {}
    });
    expect(missingEditorUpdate.statusCode).toBe(400);
    assertChineseError(missingEditorUpdate.json(), 'agent_invalid');

    const missingValidation = await app.inject({ url: '/api/v1/agents/draft/validation' });
    expect(missingValidation.statusCode).toBe(400);
    assertChineseError(missingValidation.json(), 'agent_invalid');

    const missingRevisions = await app.inject({ url: '/api/v1/agents/revisions' });
    expect(missingRevisions.statusCode).toBe(400);
    assertChineseError(missingRevisions.json(), 'agent_invalid');

    const missingRevision = await app.inject({ url: '/api/v1/agents/revisions/detail' });
    expect(missingRevision.statusCode).toBe(400);
    assertChineseError(missingRevision.json(), 'agent_invalid');

    const missingPin = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/revisions/pin',
      payload: {}
    });
    expect(missingPin.statusCode).toBe(400);
    assertChineseError(missingPin.json(), 'agent_invalid');

    const noIdentity = makeApp();
    registerAgentPlatformRoutes(noIdentity, {
      service: {} as never,
      resolveActor: () => actor,
      creationPrincipalOf: () => null
    });
    const noPrincipal = await noIdentity.inject({
      method: 'POST',
      url: '/api/v1/agents',
      payload: { name: 'A' }
    });
    expect(noPrincipal.statusCode).toBe(503);
    assertChineseError(noPrincipal.json(), 'agent_creation_identity_unavailable');

    const localMissing = makeApp();
    registerAgentPlatformRoutes(localMissing, {
      service: { getDraft: vi.fn(async () => null) } as never,
      resolveActor: () => actor,
      localFiles: () => new Map([['a1', { state: 'missing', path: '/tmp/a1' }]]) as never
    });
    const draftMissing = await localMissing.inject({ url: '/api/v1/agents/draft?agentId=a1' });
    expect(draftMissing.statusCode).toBe(404);
    assertChineseError(draftMissing.json(), 'agent_draft_not_found');
  });

  it('localizes agent construction route refusals', async () => {
    const app = makeApp();
    registerAgentConstructionRoutes(app, {
      construction: {
        listConstructions: vi.fn(async () => []),
        getConstruction: vi.fn(async () => ({ id: 'run-1' })),
        listResolutionItems: vi.fn(async () => []),
        getArtifactInspection: vi.fn(async () => null),
        getConstructionSource: vi.fn(async () => null),
        startConstruction: vi.fn(async () => ({ run: { id: 'run-1' }, replayed: false }))
      } as never,
      nativeBuild: {
        construct: vi.fn(async () => ({ run: { id: 'run-1' }, replayed: false }))
      } as never,
      resolveActor: () => actor
    });
    const missingSource = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/construction-runs?agentId=a1',
      payload: {}
    });
    expect(missingSource.statusCode).toBe(400);
    assertChineseError(missingSource.json(), 'construction_invalid');

    const unknownSource = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/construction-runs?agentId=a1',
      payload: { expectedDraftVersion: 1, source: { kind: 'bogus' } }
    });
    expect(unknownSource.statusCode).toBe(422);
    assertChineseError(unknownSource.json(), 'construction_source_invalid');

    const badNative = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/construction-runs?agentId=a1',
      payload: {
        expectedDraftVersion: 1,
        source: { kind: 'native', version: 'native/v1', native: { extra: true } }
      }
    });
    expect(badNative.statusCode).toBe(422);
    assertChineseError(badNative.json(), 'construction_source_invalid');

    const externalForbidden = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/construction-runs?agentId=a1',
      payload: { expectedDraftVersion: 1, source: { kind: 'git', version: 'git/v1' } }
    });
    expect(externalForbidden.statusCode).toBe(403);
    assertChineseError(externalForbidden.json(), 'construction_unauthorized');

    const badLimit = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/construction-runs/list?agentId=a1&limit=abc'
    });
    expect(badLimit.statusCode).toBe(400);
    assertChineseError(badLimit.json(), 'construction_invalid');

    const missingAgent = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/construction-runs/list'
    });
    expect(missingAgent.statusCode).toBe(400);
    expect(missingAgent.json().error.message).toContain('agentId');

    const missingRun = await app.inject({
      url: '/api/v1/agents/construction-runs/detail?agentId=a1'
    });
    expect(missingRun.statusCode).toBe(400);
    expect(missingRun.json().error.message).toContain('runId');

    const outputUnavailable = await app.inject({
      url: '/api/v1/agents/construction-runs/output?agentId=a1&runId=r1'
    });
    expect(outputUnavailable.statusCode).toBe(503);
    assertChineseError(outputUnavailable.json(), 'construction_output_unavailable');

    const diagnostics = await app.inject({
      method: 'POST',
      url: '/api/v1/build-environment/diagnostics',
      payload: {}
    });
    expect(diagnostics.statusCode).toBe(503);
    assertChineseError(diagnostics.json(), 'build_environment_diagnostics_unavailable');
  });

  it('localizes agent candidate evidence route refusals', async () => {
    const app = makeApp();
    registerAgentCandidateEvidenceRoutes(app, {
      evidence: { listEvidence: vi.fn(async () => []) } as never,
      resolveActor: () => actor
    });
    const listed = await app.inject({
      url: '/api/v1/agents/candidates/evidence?agentId=a1&candidateId=c1'
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toEqual([]);

    const missingAgent = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/candidates/validations?candidateId=c1',
      payload: {}
    });
    expect(missingAgent.statusCode).toBe(400);
    assertChineseError(missingAgent.json(), 'agent_invalid');

    const missingCandidate = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/candidates/validations?agentId=a1',
      payload: {}
    });
    expect(missingCandidate.statusCode).toBe(400);
    assertChineseError(missingCandidate.json(), 'agent_invalid');

    const unavailable = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/candidates/validations?agentId=a1&candidateId=c1',
      payload: {}
    });
    expect(unavailable.statusCode).toBe(503);
    assertChineseError(unavailable.json(), 'agent_validation_unavailable');
  });

  it('localizes run route refusals', async () => {
    const monitor = new MonitorService(new Context(), { capacity: 16 });
    const principal = {
      tenantId: 'local',
      workspaceId: 'default',
      subject: { kind: 'user' as const, id: 'usr_harnessuser01' },
      source: 'http-session' as const,
      delegatedBy: null
    };
    const run = {
      id: '018f4a50-0000-7000-8000-000000000001',
      tenantId: 'local',
      workspaceId: 'default',
      idempotencyKey: 'key-12345678',
      idempotencyDigest: 'd',
      binding: null,
      authority: 'user',
      status: 'running',
      input: { prompt: 'hi', tools: [], principal },
      output: null,
      failure: null,
      budget: { maxCalls: null, maxAttemptsPerCall: null, runDeadlineMs: null },
      usage: { callsCreated: 0, attemptsCreated: 0 },
      leaseGeneration: 1,
      barrier: { active: false, reason: null, targetCheckpointId: null },
      sessionId: '018f4a50-0000-7000-8000-0000000000aa',
      runRole: 'root',
      createdAt: new Date(0),
      updatedAt: new Date(0)
    };
    const store = {
      getRun: vi.fn(async (id: string) => (id === run.id ? run : null)),
      listCalls: vi.fn(async () => []),
      listEvents: vi.fn(async () => ({
        events: [],
        cursor: 0,
        gap: false,
        snapshotRequired: false
      })),
      listCheckpoints: vi.fn(async () => []),
      listRuns: vi.fn(async () => [])
    };
    const service = {
      submit: vi.fn(async () => ({
        outcome: 'refused',
        reason: 'unknown_capability',
        message: 'x'
      })),
      cancel: vi.fn(async () => ({ outcome: 'rejected', reason: 'run-missing' })),
      rewind: vi.fn(async () => ({ outcome: 'rejected', reason: 'checkpoint-missing' }))
    };
    const app = makeApp();
    registerRunRoutes(app, {
      service: service as never,
      store: store as never,
      scope: { tenantId: 'local', workspaceId: 'default' },
      monitor,
      kickExecution: vi.fn(),
      principalOf: () => principal,
      bindInteractions: false
    });
    const badSubmit = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: {}
    });
    expect(badSubmit.statusCode).toBe(400);
    assertChineseError(badSubmit.json(), 'INVALID_SUBMISSION');

    const refused = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'key-12345678', prompt: 'hi' }
    });
    expect(refused.statusCode).toBe(400);
    assertChineseError(refused.json(), 'RUN_REFUSED');

    service.submit.mockResolvedValueOnce({ outcome: 'conflict' } as never);
    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { idempotencyKey: 'key-12345678', prompt: 'hi' }
    });
    expect(conflict.statusCode).toBe(409);
    assertChineseError(conflict.json(), 'IDEMPOTENCY_CONFLICT');

    for (const url of [
      `/api/v1/runs/missing`,
      `/api/v1/runs/missing/events`,
      `/api/v1/runs/missing/checkpoints`,
      `/api/v1/runs/missing/calls/c1/progress`
    ]) {
      const response = await app.inject({ url });
      expect(response.statusCode).toBe(404);
      assertChineseError(response.json(), 'RUN_NOT_FOUND');
    }

    const sessionRequestsNoInteraction = await app.inject({
      url: '/api/v1/sessions/s-1/connection-requests'
    });
    expect(sessionRequestsNoInteraction.statusCode).toBe(503);
    assertChineseError(sessionRequestsNoInteraction.json(), 'CONNECTION_INTERACTIONS_UNAVAILABLE');

    const runRequestsNoInteraction = await app.inject({
      url: `/api/v1/runs/${run.id}/connection-requests`
    });
    expect(runRequestsNoInteraction.statusCode).toBe(503);
    assertChineseError(runRequestsNoInteraction.json(), 'CONNECTION_INTERACTIONS_UNAVAILABLE');

    const invalidConnection = await app.inject({
      method: 'POST',
      url: `/api/v1/genui/runs/${run.id}/connection-requests/r1`,
      payload: {}
    });
    expect(invalidConnection.statusCode).toBe(400);
    assertChineseError(invalidConnection.json(), 'INVALID_CONNECTION_RESPONSE');

    const approvalMissing = await app.inject({
      url: `/api/v1/runs/${run.id}/approvals/c1/task-authorization`
    });
    expect(approvalMissing.statusCode).toBe(404);
    expect(approvalMissing.json().error.code).toBe('NOT_FOUND');

    const retired = await app.inject({
      url: `/api/v1/runs/${run.id}/approvals/c1/persistent-offer`
    });
    expect(retired.statusCode).toBe(410);

    const badRetry = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/retry-model`,
      payload: {}
    });
    expect(badRetry.statusCode).toBe(400);
    assertChineseError(badRetry.json(), 'INVALID_MODEL_RETRY');

    const retryNotFound = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/retry-model`,
      payload: {
        sessionId: '018f4a50-0000-7000-8000-0000000000aa',
        attemptId: 'att_12345678',
        modelId: 'm1'
      }
    });
    expect(retryNotFound.statusCode).toBe(404);
    assertChineseError(retryNotFound.json(), 'RUN_NOT_FOUND');

    const cancelMissing = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/cancel`
    });
    expect(cancelMissing.statusCode).toBe(404);
    assertChineseError(cancelMissing.json(), 'RUN_NOT_FOUND');

    service.cancel.mockResolvedValueOnce({ outcome: 'rejected', reason: 'terminal' } as never);
    const cancelTerminal = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/cancel`
    });
    expect(cancelTerminal.statusCode).toBe(409);
    assertChineseError(cancelTerminal.json(), 'RUN_TERMINAL');

    const badRewind = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/rewind`,
      payload: {}
    });
    expect(badRewind.statusCode).toBe(400);
    assertChineseError(badRewind.json(), 'INVALID_REWIND');

    const missingRewind = await app.inject({
      method: 'POST',
      url: '/api/v1/runs/missing/rewind',
      payload: { checkpointId: 'cp-1' }
    });
    expect(missingRewind.statusCode).toBe(404);
    assertChineseError(missingRewind.json(), 'RUN_NOT_FOUND');

    const approvalMode = await app.inject({
      url: `/api/v1/runs/${run.id}/approval-mode`
    });
    expect(approvalMode.statusCode, approvalMode.body).toBe(200);
    const badApprovalMode = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/approval-mode`,
      payload: {}
    });
    expect(badApprovalMode.statusCode).toBe(400);
    assertChineseError(badApprovalMode.json(), 'INVALID_APPROVAL_MODE');

    const badApproval = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/approvals/c1`,
      payload: {}
    });
    expect(badApproval.statusCode).toBe(400);
    assertChineseError(badApproval.json(), 'INVALID_APPROVAL');
  });

  it('localizes run approval activity refresh failure recording', async () => {
    const monitor = new MonitorService(new Context(), { capacity: 16 });
    const recordSpy = vi.spyOn(monitor, 'record');
    closers.push(async () => recordSpy.mockRestore());
    const principal = {
      tenantId: 'local',
      workspaceId: 'default',
      subject: { kind: 'user' as const, id: 'usr_harnessuser01' },
      source: 'http-session' as const,
      delegatedBy: null
    };
    const run = {
      id: '018f4a50-0000-7000-8000-000000000002',
      tenantId: 'local',
      workspaceId: 'default',
      idempotencyKey: 'key-12345678',
      idempotencyDigest: 'd',
      binding: null,
      authority: 'user',
      status: 'running',
      input: { prompt: 'hi', tools: [], principal },
      output: null,
      failure: null,
      budget: { maxCalls: null, maxAttemptsPerCall: null, runDeadlineMs: null },
      usage: { callsCreated: 0, attemptsCreated: 0 },
      leaseGeneration: 1,
      barrier: { active: false, reason: null, targetCheckpointId: null },
      createdAt: new Date(0),
      updatedAt: new Date(0)
    };
    const app = makeApp();
    registerRunRoutes(app, {
      service: { submit: vi.fn(), cancel: vi.fn(), rewind: vi.fn() } as never,
      store: {
        getRun: vi.fn(async () => run),
        listCalls: vi.fn(async () => [])
      } as never,
      capabilityPermissions: {
        approveTask: vi.fn(async () => ({ ok: true }))
      } as never,
      onApprovalDecided: vi.fn(async () => {
        throw 'not-an-error';
      }),
      scope: { tenantId: 'local', workspaceId: 'default' },
      monitor,
      kickExecution: vi.fn(),
      principalOf: () => principal,
      bindInteractions: false
    });
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/approvals/call_12345678/task-authorization`,
      payload: { requestDigest: 'a'.repeat(64), offerDigest: 'b'.repeat(64) }
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(recordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'run.approval_activity_refresh_failed',
        message: expect.stringMatching(CHINESE)
      })
    );
  });

  it('localizes workflow authoring and production route refusals', async () => {
    const debugRevision = {
      id: 'rev-1',
      tenantId: 'tenant-one',
      workflowId: 'wf-1',
      snapshotId: 's',
      behaviorDigest: 'd',
      revisionDigest: 'd',
      planDigest: 'd',
      triggers: [{ triggerId: 'tr-1', kind: 'manual' }],
      environmentId: 'env',
      createdBy: 'u',
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000)
    };
    const debug = {
      createDebugSnapshot: vi.fn(async () => ({ snapshot: {}, created: true })),
      compileDebugRuntimeRevision: vi.fn(async () => ({ revision: debugRevision, created: true })),
      getDebugRuntimeRevision: vi.fn(async () => debugRevision)
    };
    const app = makeApp();
    registerWorkflowRoutes(app, {
      service: {
        listWorkflows: vi.fn(async () => []),
        createWorkflow: vi.fn(async () => ({ workflow: {}, replayed: false })),
        importWorkflow: vi.fn(async () => ({ status: 'imported' })),
        getWorkflow: vi.fn(async () => ({ id: 'wf-1' })),
        renameWorkflow: vi.fn(async () => ({ id: 'wf-1' })),
        getDraft: vi.fn(async () => null),
        saveDraft: vi.fn(async () => ({})),
        getEditorDocument: vi.fn(async () => ({})),
        saveEditorDocument: vi.fn(async () => ({})),
        validateDraft: vi.fn(async () => []),
        listRevisions: vi.fn(async () => []),
        getRevision: vi.fn(async () => ({})),
        pinRevision: vi.fn(async () => ({})),
        bindWorkflow: vi.fn(async () => ({})),
        unbindWorkflow: vi.fn(async () => ({}))
      } as never,
      lifecycle: {} as never,
      debug: debug as never,
      authorizationMode: {
        current: () => 'observe',
        set: vi.fn()
      } as never,
      authorize: async () => true,
      resolveActor: () => actor
    });

    const approvers = await app.inject({ url: '/api/v1/workflows/approvers' });
    expect(approvers.statusCode).toBe(501);
    assertChineseError(approvers.json(), 'host_capability_unavailable');

    const mode = await app.inject({ url: '/api/v1/workflows/authorization-mode' });
    expect(mode.statusCode).toBe(200);

    const forbiddenMode = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/authorization-mode',
      payload: { mode: 'observe' }
    });
    expect(forbiddenMode.statusCode).toBe(403);
    assertChineseError(forbiddenMode.json(), 'workflow_unauthorized');

    const adminApp = makeApp();
    registerWorkflowRoutes(adminApp, {
      service: {} as never,
      lifecycle: {} as never,
      debug: debug as never,
      authorizationMode: { current: () => 'observe', set: vi.fn() } as never,
      authorize: async () => true,
      resolveActor: () => adminActor
    });
    const invalidMode = await adminApp.inject({
      method: 'POST',
      url: '/api/v1/workflows/authorization-mode',
      payload: { mode: 1 }
    });
    expect(invalidMode.statusCode).toBe(400);
    assertChineseError(invalidMode.json(), 'workflow_authorization_mode_invalid');

    const invalidImport = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/imports',
      payload: {}
    });
    expect(invalidImport.statusCode).toBe(400);
    assertChineseError(invalidImport.json(), 'agent_invalid');

    const invalidRename = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/rename?workflowId=wf-1',
      payload: {}
    });
    expect(invalidRename.statusCode).toBe(400);
    assertChineseError(invalidRename.json(), 'agent_invalid');

    const missingWorkflow = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/releases',
      payload: { revisionId: 'r', channel: 'stable', environmentId: 'env' }
    });
    expect(missingWorkflow.statusCode).toBe(400);
    expect(missingWorkflow.json().error.message).toContain('workflowId');

    const missingBindWorkflow = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/bound-workflow/upsert?agentId=a1',
      payload: {}
    });
    expect(missingBindWorkflow.statusCode).toBe(400);
    assertChineseError(missingBindWorkflow.json(), 'agent_invalid');

    const missingBindAgent = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/bound-workflow/upsert',
      payload: { workflowId: 'wf-1' }
    });
    expect(missingBindAgent.statusCode).toBe(400);
    expect(missingBindAgent.json().error.message).toContain('agentId');

    const missingUnbind = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/bound-workflow/delete',
      payload: {}
    });
    expect(missingUnbind.statusCode).toBe(400);
    expect(missingUnbind.json().error.message).toContain('agentId');

    const missingCandidate = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/candidates/validations?workflowId=wf-1',
      payload: {}
    });
    expect(missingCandidate.statusCode).toBe(400);
    assertChineseError(missingCandidate.json(), 'agent_invalid');

    const missingDecision = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/candidates/admission-decisions?workflowId=wf-1',
      payload: {}
    });
    expect(missingDecision.statusCode).toBe(400);
    assertChineseError(missingDecision.json(), 'agent_invalid');

    const missingRevoke = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/candidates/admission-decisions/revocations?workflowId=wf-1',
      payload: {}
    });
    expect(missingRevoke.statusCode).toBe(400);
    assertChineseError(missingRevoke.json(), 'agent_invalid');

    const missingRelease = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/releases?workflowId=wf-1',
      payload: {}
    });
    expect(missingRelease.statusCode).toBe(400);
    assertChineseError(missingRelease.json(), 'agent_invalid');

    const missingReleaseRevoke = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/releases/revocations?workflowId=wf-1',
      payload: {}
    });
    expect(missingReleaseRevoke.statusCode).toBe(400);
    assertChineseError(missingReleaseRevoke.json(), 'agent_invalid');

    const missingRuntimeRevision = await app.inject({
      url: '/api/v1/workflows/runtime-revisions/detail'
    });
    expect(missingRuntimeRevision.statusCode).toBe(400);
    assertChineseError(missingRuntimeRevision.json(), 'agent_invalid');

    const missingSnapshot = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-snapshots',
      payload: {}
    });
    expect(missingSnapshot.statusCode).toBe(400);
    expect(missingSnapshot.json().error.message).toContain('workflowId');

    const missingCompileSnapshot = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-snapshots/runtime-revisions?workflowId=wf-1',
      payload: {}
    });
    expect(missingCompileSnapshot.statusCode).toBe(400);
    assertChineseError(missingCompileSnapshot.json(), 'agent_invalid');

    const missingPayload = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=wf-1&workflowDebugRuntimeRevisionId=rev-1',
      payload: {}
    });
    expect(missingPayload.statusCode).toBe(400);
    assertChineseError(missingPayload.json(), 'agent_invalid');

    const badDeliveryKey = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=wf-1&workflowDebugRuntimeRevisionId=rev-1',
      payload: { payload: {}, deliveryKey: 5 }
    });
    expect(badDeliveryKey.statusCode).toBe(400);
    assertChineseError(badDeliveryKey.json(), 'agent_invalid');

    const wrongWorkflow = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=other&workflowDebugRuntimeRevisionId=rev-1',
      payload: { payload: {} }
    });
    expect(wrongWorkflow.statusCode).toBe(404);
    assertChineseError(wrongWorkflow.json(), 'workflow_debug_revision_not_found');

    debug.getDebugRuntimeRevision.mockResolvedValueOnce({
      ...debugRevision,
      expiresAt: new Date(Date.now() - 60_000)
    } as never);
    const expired = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=wf-1&workflowDebugRuntimeRevisionId=rev-1',
      payload: { payload: {} }
    });
    expect(expired.statusCode).toBe(422);
    assertChineseError(expired.json(), 'workflow_debug_revision_expired');

    const badTrigger = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=wf-1&workflowDebugRuntimeRevisionId=rev-1',
      payload: { payload: {}, triggerId: 'missing' }
    });
    expect(badTrigger.statusCode).toBe(422);
    assertChineseError(badTrigger.json(), 'workflow_debug_trigger_not_admissible');

    const mismatchedTrigger = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=wf-1&workflowDebugRuntimeRevisionId=rev-1',
      payload: { payload: {}, kind: 'http' }
    });
    expect(mismatchedTrigger.statusCode).toBe(422);
    assertChineseError(mismatchedTrigger.json(), 'workflow_debug_trigger_not_admissible');

    const noExecutor = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=wf-1&workflowDebugRuntimeRevisionId=rev-1',
      payload: { payload: {} }
    });
    expect(noExecutor.statusCode).toBe(501);
    assertChineseError(noExecutor.json(), 'host_capability_unavailable');

    const executionApp = makeApp();
    registerWorkflowRoutes(executionApp, {
      service: {} as never,
      lifecycle: {} as never,
      debug: debug as never,
      authorizationMode: { current: () => 'observe', set: vi.fn() } as never,
      executions: {
        create: vi.fn(async () => {
          throw Object.assign(new Error('工作流执行器暂不可用。'), {
            code: 'workflow_runtime_unavailable'
          });
        })
      },
      authorize: async () => true,
      resolveActor: () => actor
    });
    const refused = await executionApp.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=wf-1&workflowDebugRuntimeRevisionId=rev-1',
      payload: { payload: {} }
    });
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error.code).toBe('workflow_runtime_unavailable');
    expect(refused.json().error.message).toBe('工作流执行器暂不可用。');

    const executionAppNonError = makeApp();
    registerWorkflowRoutes(executionAppNonError, {
      service: {} as never,
      lifecycle: {} as never,
      debug: debug as never,
      authorizationMode: { current: () => 'observe', set: vi.fn() } as never,
      executions: {
        create: vi.fn(async () => {
          throw { code: 'workflow_admission_failed' };
        })
      },
      authorize: async () => true,
      resolveActor: () => actor
    });
    const admissionFailed = await executionAppNonError.inject({
      method: 'POST',
      url: '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=wf-1&workflowDebugRuntimeRevisionId=rev-1',
      payload: { payload: {} }
    });
    expect(admissionFailed.statusCode).toBe(500);
    assertChineseError(admissionFailed.json(), 'workflow_admission_failed');
  });

  it('localizes workflow authorization denial and approver listing', async () => {
    const denied = makeApp();
    registerWorkflowRoutes(denied, {
      service: {} as never,
      lifecycle: {} as never,
      debug: {} as never,
      authorizationMode: { current: () => 'observe', set: vi.fn() } as never,
      authorize: async () => false,
      resolveActor: () => adminActor
    });
    const refused = await denied.inject({ url: '/api/v1/workflows/approvers' });
    expect(refused.statusCode).toBe(403);
    assertChineseError(refused.json(), 'workflow_unauthorized');

    const listed = makeApp();
    registerWorkflowRoutes(listed, {
      service: {} as never,
      lifecycle: {} as never,
      debug: {} as never,
      authorizationMode: { current: () => 'observe', set: vi.fn() } as never,
      listApprovers: async () => [{ id: 'u1', email: 'a@example.com', displayName: 'A' }],
      authorize: async () => true,
      resolveActor: () => adminActor
    });
    const ok = await listed.inject({ url: '/api/v1/workflows/approvers' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().members).toEqual([
      { id: 'u1', email: 'a@example.com', displayName: 'A', status: 'active' }
    ]);
  });

  it('localizes standard plugin import route refusals', async () => {
    const service = {
      durability: 'postgres',
      assertAction: vi.fn(async () => undefined),
      listRevisions: vi.fn(async () => []),
      listInstallations: vi.fn(async () => []),
      isCatalogOwner: vi.fn(async () => false),
      importPackage: vi.fn(async () => {
        throw new StandardPluginError('conflict', '缺少所需能力', 'manifest_dependency_unresolved');
      })
    };
    const app = makeApp();
    registerStandardPluginRoutes(app, {
      service: service as never,
      resolveActor: () => ({ tenantId: 'tenant-one', subjectId: 'reviewer', subjectKind: 'user' })
    });
    const skill = {
      format: 'skill',
      idempotencyKey: 'k1',
      files: [
        {
          path: 'SKILL.md',
          contentBase64: Buffer.from(
            '---\nname: test-skill\ndescription: d\n---\n\n# Test\n'
          ).toString('base64')
        }
      ]
    };
    const dependencyRefused = await app.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/imports',
      payload: skill
    });
    expect(dependencyRefused.statusCode).toBe(409);
    expect(dependencyRefused.json()).toMatchObject({
      error: {
        code: 'conflict',
        reason: 'manifest_dependency_unresolved',
        message: expect.stringMatching(CHINESE)
      }
    });

    const invalidBody = await app.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/imports',
      payload: {}
    });
    expect(invalidBody.statusCode).toBe(400);
    expect(invalidBody.json().error.code).toBe('invalid_request');

    const memoryApp = makeApp();
    registerStandardPluginRoutes(memoryApp, {
      service: { durability: 'memory' } as never,
      resolveActor: () => ({ tenantId: 'tenant-one', subjectId: 'reviewer', subjectKind: 'user' })
    });
    const memory = await memoryApp.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/imports',
      payload: skill
    });
    expect(memory.statusCode).toBe(503);
    expect(memory.json().error.code).toBe('persistent_platform_required');

    const anonymousApp = makeApp();
    registerStandardPluginRoutes(anonymousApp, {
      service: service as never,
      resolveActor: () => null
    });
    const anonymous = await anonymousApp.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/imports',
      payload: skill
    });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('unauthenticated');

    const duplicateApp = makeApp();
    expect(() =>
      registerStandardPluginRoutes(duplicateApp, {
        service: service as never,
        resolveActor: () => null,
        mcpRegistry: {
          contributions: [
            { registrations: { integration: 'dup', list: async () => ({ connections: [] }) } },
            { registrations: { integration: 'dup', list: async () => ({ connections: [] }) } }
          ]
        } as never
      })
    ).toThrow(CHINESE);
  });
});

describe('localized notification, interaction and mobile module messages', () => {
  it('localizes notification store, service and validation failures', async () => {
    const sqlStore = new SqlNotificationStore({
      query: async () => ({ rows: [], changes: 0 })
    } as never);
    await expect(sqlStore.markRead('t', 'u', 'x')).rejects.toThrow(NotificationError);
    await expect(sqlStore.markRead('t', 'u', 'x')).rejects.toThrow('通知不存在或无权访问。');
    await expect(
      sqlStore.create({
        tenantId: 't',
        userId: 'u',
        title: 'T',
        body: 'B',
        level: 'info',
        actionLabel: '',
        actionRoute: ''
      })
    ).rejects.toThrow('通知归属账号不可用。');

    const memory = new InMemoryNotificationStore();
    await expect(memory.markRead('t', 'u', 'missing')).rejects.toThrow('通知不存在或无权访问。');

    const service = new NotificationService(memory);
    for (const call of [
      () => service.list('', 'u', 10),
      () => service.list('t', '', 10),
      () =>
        service.create({
          tenantId: '',
          userId: 'u',
          title: 'T',
          body: 'B',
          level: 'info',
          actionLabel: '',
          actionRoute: ''
        }),
      () => service.list('t ', 'u', 10)
    ]) {
      await expect(call()).rejects.toThrow('缺少通知归属账号。');
    }
    await expect(service.markRead('t', 'u', '')).rejects.toThrow('缺少通知标识。');
    await expect(service.markRead('t', 'u', '   ')).rejects.toThrow('缺少通知标识。');

    const base = {
      tenantId: 't',
      userId: 'u',
      title: '标题',
      body: '正文',
      level: 'info',
      actionLabel: '查看',
      actionRoute: '/x'
    };
    expect(() => validateCreateNotification({ ...base, sourceKey: '   ' })).toThrow(
      '通知来源标识无效。'
    );
    expect(() => validateCreateNotification({ ...base, sourceKey: 's'.repeat(257) })).toThrow(
      '通知来源标识无效。'
    );
    expect(() => validateCreateNotification({ ...base, title: '   ' })).toThrow('请填写通知标题。');
    expect(() => validateCreateNotification({ ...base, title: '标'.repeat(161) })).toThrow(
      '请填写通知标题。'
    );
    expect(() => validateCreateNotification({ ...base, level: 'bogus' })).toThrow('通知级别无效。');
    expect(() => validateCreateNotification({ ...base, body: '文'.repeat(2001) })).toThrow(
      '通知内容过长。'
    );
    expect(() => validateCreateNotification({ ...base, actionLabel: '看'.repeat(41) })).toThrow(
      '通知操作配置无效。'
    );
    expect(() =>
      validateCreateNotification({ ...base, actionRoute: '/' + 'a'.repeat(512) })
    ).toThrow('通知操作配置无效。');
  });

  it('localizes notification route refusals', async () => {
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const app = makeApp();
    registerNotificationRoutes(app, {
      service: new NotificationService(new InMemoryNotificationStore()),
      resolveActor: (request) => (request.headers['x-test-account'] ? actor : null),
      hasPushAccountSession: (request) => Boolean(request.headers['x-test-account'])
    });

    expect((await app.inject({ url: '/api/self/v1/notifications/push' })).statusCode).toBe(401);
    for (const action of ['subscribe', 'unsubscribe']) {
      const post = {
        method: 'POST' as const,
        url: `/api/self/v1/notifications/push/${action}`,
        payload: {}
      };
      expect(
        (await app.inject({ ...post, headers: { origin: 'https://other.test' } })).statusCode
      ).toBe(403);
      expect(
        (await app.inject({ ...post, headers: { origin: 'http://localhost' } })).statusCode
      ).toBe(401);
      const unavailable = await app.inject({
        ...post,
        headers: { origin: 'http://localhost', 'x-test-account': actor.userId }
      });
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.json().error).toEqual({
        code: 'push_unavailable',
        message: '推送服务暂不可用。'
      });
    }

    const anonymous = await app.inject({ url: '/api/self/v1/notifications' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error).toMatchObject({
      code: 'authentication_required',
      message: '请先验证账号身份。'
    });

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/self/v1/notifications/read/update?id=a&id=b',
      headers: { 'x-test-account': actor.userId }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toMatchObject({
      code: 'notification_invalid',
      message: '通知请求无效，请刷新后重试。'
    });

    const missing = await app.inject({
      method: 'POST',
      url: '/api/self/v1/notifications/read/update?id=missing',
      headers: { 'x-test-account': actor.userId }
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toMatchObject({
      code: 'notification_not_found',
      message: '通知不存在或无权访问。'
    });

    const brokenApp = makeApp();
    registerNotificationRoutes(brokenApp, {
      service: {
        list: async () => {
          throw new Error('store down');
        },
        markRead: async () => {
          throw new Error('store down');
        }
      } as never,
      resolveActor: () => actor
    });
    const failure = await brokenApp.inject({ url: '/api/self/v1/notifications' });
    expect(failure.statusCode).toBe(503);
    expect(failure.json().error).toMatchObject({
      code: 'notification_unavailable',
      message: '通知服务暂不可用，请稍后重试。'
    });
  });

  it('localizes mobile runtime mode entries', async () => {
    const payload = {
      safeParse: (raw: unknown) =>
        raw === null || raw === undefined
          ? { success: true as const, data: {} }
          : { success: false as const }
    };
    const makeEntry = (options: { owner?: unknown; modelAvailable?: boolean } = {}) =>
      mobileRuntimeContribution.value
        .modelEntries({
          payload,
          failure: () => ({ ok: false as const, status: 500, code: 'failed', message: 'failed' }),
          resolveOwner: async () => options.owner as never,
          modelAvailable: async () => options.modelAvailable ?? true
        })
        .get('runtime.modes')!;

    expect(await makeEntry()(1)).toEqual({
      ok: false,
      status: 400,
      code: 'invalid_request',
      message: '请求内容无效，请检查后重试。'
    });
    expect(await makeEntry()(null)).toEqual({
      ok: false,
      status: 401,
      code: 'E100002',
      message: '请先登录。'
    });

    const owner = { ownerId: 'o', scope: { tenantId: 't', userId: 'u' } };
    const unavailable = (await makeEntry({ owner, modelAvailable: false })(null)) as {
      defaultId: string;
      items: { available: boolean; reasonCode: string; reason: string }[];
    };
    expect(unavailable.defaultId).toBe('');
    const missingContracts = unavailable.items.filter(
      (item) => item.reasonCode === 'mode_contract_unsatisfied'
    );
    expect(missingContracts.length).toBeGreaterThan(0);
    expect(missingContracts.every((item) => CHINESE.test(item.reason))).toBe(true);
    expect(missingContracts.some((item) => item.reason.includes('harness.model.v1'))).toBe(true);
    expect(missingContracts.some((item) => item.reason.includes('harness.planner.v1'))).toBe(true);
    expect(missingContracts.some((item) => item.reason.includes('harness.workflow.v1'))).toBe(true);

    const available = (await makeEntry({ owner, modelAvailable: true })(null)) as {
      defaultId: string;
      items: { available: boolean; reasonCode: string; reason: string }[];
    };
    expect(available.defaultId).not.toBe('');
    expect(available.items.some((item) => item.available)).toBe(true);
    const noExecutor = available.items.filter(
      (item) => item.reasonCode === 'mode_executor_unavailable'
    );
    expect(noExecutor.length).toBeGreaterThan(0);
    for (const item of noExecutor) expect(item.reason).toMatch(CHINESE);
  });

  it('localizes mobile profile and runtime assembly conflicts', () => {
    expect(assembleMobileProfiles({}, []).profiles.size).toBe(0);
    expect(() => assembleMobileProfiles({}, [{ domain: 'missing' } as never])).toThrow(
      '无效的移动端宿主域：missing'
    );
    expect(() =>
      assembleMobileProfiles({ a: {} }, [{ domain: 'a' } as never, { domain: 'a' } as never])
    ).toThrow('无效的移动端宿主域：a');
    expect(() =>
      assembleMobileProfiles({ a: {}, b: {} }, [
        { domain: 'a', fileReads: ['x'] } as never,
        { domain: 'b', connection: { capabilities: ['x'] } } as never
      ])
    ).toThrow('重复的移动端能力标识：x');
    expect(() =>
      assembleMobileProfiles({ a: {}, b: {} }, [
        { domain: 'a', sessionStorage: {} } as never,
        { domain: 'b', sessionStorage: {} } as never
      ])
    ).toThrow('重复的移动端提供方：sessionStorage');
    expect(() =>
      assembleMobileProfiles({ a: {}, b: {} }, [
        { domain: 'a', projectStorage: true } as never,
        { domain: 'b', projectStorage: true } as never
      ])
    ).toThrow('重复的移动端提供方：projectStorage');

    const runtime = assembleMobileRuntime([
      { modelEntries: () => new Map([['x', async () => 1]]) as never },
      { modelEntries: () => new Map([['x', async () => 2]]) as never }
    ]);
    expect(() => runtime.runtimeEntries((entry) => entry.modelEntries?.({} as never))).toThrow(
      '移动端入口重复：x'
    );
  });

  it('localizes data query target failures', async () => {
    const target = createDataQueryTarget({ owner: () => ({}) as never, runs: {} as never });
    const receipt = await target.execute({
      callId: 'call_aaaaaaaa',
      attemptId: 'att_aaaaaaaa',
      leaseGeneration: 1,
      capabilityId: 'data.query',
      capabilityVersion: '1.0.0',
      input: {},
      idempotencyKey: 'key',
      deadlineMs: 1000,
      authorization: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        subject: 'user:subject',
        grants: []
      },
      target: { id: 'keeco-unified-data', kind: 'local-trusted' }
    });
    expect(receipt).toMatchObject({
      attemptId: 'att_aaaaaaaa',
      leaseGeneration: 1,
      outcome: 'failed',
      error: { code: 'data_query_failed', message: expect.stringMatching(CHINESE) },
      effectReport: { sideEffect: 'none', completed: false }
    });
    expect(receipt.error?.message).toContain('数据查询未完成');
    expect(receipt.error?.message).toContain('data_capability_mismatch');
  });

  it('localizes browser tool access refusals', async () => {
    const invoke = createBrowserUseToolAccess({} as never);
    const context = { scope: testScope(), run: {} as never };
    expect(
      await invoke('browser.open', { url: 'http://127.0.0.1/', temporary: true }, context)
    ).toEqual({
      opened: false,
      dispatchRefused: true,
      error: {
        code: 'invalid_request',
        message: '临时页面需要使用不含凭据的公开 HTTP(S) 网址。',
        recovery: 'reconfigure'
      }
    });
    await expect(invoke('browser.observe', {}, context)).rejects.toThrow(
      'browser_resource_required: 请先打开浏览器资源。'
    );
  });

  it('localizes browser use service refusals', async () => {
    const capabilities = {
      protocolVersion: { major: 1, minor: 0 },
      providerId: 'deterministic',
      providerVersion: '0.1.0',
      surfaceKinds: ['web'],
      observationModes: ['dom'],
      actions: ['activate', 'set_text'],
      executionModes: ['foreground'],
      backgroundActions: [],
      viewTransports: [],
      fileTransfer: { download: false, upload: false },
      inputModalities: ['mouse', 'keyboard'],
      platform: { os: 'other', arch: 'other' },
      permissionStates: [],
      available: true
    };
    const observationOf = (resourceId: string) => ({
      observationId: newEntityId(),
      resourceId,
      activationId: newEntityId(),
      generation: 1,
      capturedAt: new Date().toISOString(),
      revision: 1,
      targetRef: 'frame:stub',
      parts: [
        {
          mode: 'dom',
          frameRef: 'frame:stub',
          url: 'https://site.test/',
          nodes: [
            {
              ref: 'b1',
              role: 'link',
              name: 'Story',
              href: 'https://site.test/story',
              actionable: true
            }
          ],
          truncated: false
        }
      ],
      truncated: false
    });
    const makeProvider = (overrides: Record<string, unknown> = {}) => {
      const opened = new Set<string>();
      return {
        opened,
        describe: async () => capabilities,
        open: async (spec: {
          resourceId: string;
          nodeId: string;
          providerId: string;
          providerVersion: string;
        }) => {
          opened.add(spec.resourceId);
          return {
            binding: {
              resourceId: spec.resourceId,
              activationId: '00000000-0000-7000-8000-000000000000',
              generation: 1,
              nodeId: spec.nodeId,
              providerId: spec.providerId,
              providerVersion: spec.providerVersion
            },
            handleRef: `handle:${spec.resourceId}`
          };
        },
        close: async (binding: { resourceId: string; activationId: string }, reason: string) => {
          opened.delete(binding.resourceId);
          return {
            resourceId: binding.resourceId,
            activationId: binding.activationId,
            reason,
            cleanedUp: true,
            leftovers: []
          };
        },
        observe: async (binding: { resourceId: string }) => observationOf(binding.resourceId),
        navigate: async (_binding: unknown, url: string) => ({ url, revision: 1 }),
        noteBinding: () => undefined,
        registeredAttachRefs: () => [],
        sessionCount: () => opened.size,
        act: async (_validated: unknown, envelope: { operationId: string }) => ({
          operationId: envelope.operationId,
          execution: 'completed',
          effect: 'none',
          verification: 'not_checked',
          attachmentIds: []
        }),
        ...overrides
      };
    };
    const nodeId = newEntityId();
    const makeService = (deps: Partial<ConstructorParameters<typeof BrowserUseService>[0]> = {}) =>
      new BrowserUseService({
        store: new InMemoryInteractionStore(),
        provider: makeProvider() as never,
        authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
        node: { nodeId, authorityDomain: 'localized-browser-test' },
        ...deps
      });
    const runContext = () => ({
      runId: newEntityId(),
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      policyRevision: 'policy',
      grantRef: 'grant'
    });
    const openScope = () => ({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext()
    });

    const service = makeService();
    expect(
      await service.open({ ...openScope(), temporary: true, attachRef: 'host' })
    ).toMatchObject({
      opened: false,
      error: {
        code: 'invalid_request',
        message: '临时页面需要使用公开网址和隔离的本地浏览器。'
      }
    });
    expect(await service.open({ ...openScope(), providerId: 'remote' })).toMatchObject({
      opened: false,
      error: {
        code: 'capability_unavailable',
        message: '当前设备未注册该浏览器提供方：remote'
      }
    });
    expect(
      await makeService({
        provider: makeProvider({
          describe: async () => ({ ...capabilities, available: false })
        }) as never
      }).open(openScope())
    ).toMatchObject({
      opened: false,
      error: { code: 'capability_unavailable', message: '浏览器提供方暂不可用。' }
    });
    expect(
      await service.open({
        scope: testScope(),
        context: { ...runContext(), subjectId: newEntityId() }
      })
    ).toMatchObject({
      opened: false,
      error: {
        code: 'authorization_revoked',
        message: '运行所属账号与当前调用身份不一致。'
      }
    });
    const remoteNode = 'node-remote';
    expect(
      await makeService({
        remoteNodeOf: () => remoteNode,
        remoteNodeEntitlement: { entitledNodeIds: async () => [] }
      }).open(openScope())
    ).toMatchObject({
      opened: false,
      error: {
        code: 'authorization_revoked',
        message: `远程节点 ${remoteNode} 已不再属于当前账号（企业成员、设备登记或节点凭据已变化）。`
      }
    });
    expect(
      await makeService({
        provider: makeProvider({
          close: async (binding: { resourceId: string; activationId: string }, reason: string) => ({
            resourceId: binding.resourceId,
            activationId: binding.activationId,
            reason,
            cleanedUp: false,
            leftovers: [{ kind: 'other', ref: 'x' }]
          })
        }) as never
      }).open({ ...openScope(), url: 'https://site.test/', temporary: true })
    ).toMatchObject({
      opened: false,
      error: {
        code: 'resource_busy',
        message: '无法确认临时浏览器已清理完成。',
        recovery: 'stop'
      }
    });

    const guardService = makeService();
    expect(
      await guardService.resourceUseGuard({
        subjectId: newEntityId(),
        resourceId: newEntityId()
      })
    ).toMatchObject({
      refused: {
        code: 'authorization_revoked',
        message: '无法确认资源归属，请重新打开资源后继续。'
      }
    });

    const guardStore = new InMemoryInteractionStore();
    const opened = await makeService({ store: guardStore }).open(openScope());
    if (!opened.opened) throw new Error(opened.error.message);
    const mismatchService = new BrowserUseService({
      store: guardStore,
      provider: makeProvider() as never,
      authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
      node: { nodeId, authorityDomain: 'localized-browser-test' },
      remoteNodeOf: () => 'node-x'
    });
    expect(
      await mismatchService.resourceUseGuard({
        subjectId: FAKE_AUTHORITY_ACCOUNT,
        resourceId: opened.resourceId
      })
    ).toMatchObject({
      refused: {
        code: 'authorization_revoked',
        message: '执行节点已与资源绑定不一致，请重新授权后打开资源。'
      }
    });

    // observe: the same run's lease with a different caller subject.
    const observeStore = new InMemoryInteractionStore();
    const observeService = makeService({ store: observeStore });
    const scope = openScope();
    const page = await observeService.open(scope);
    if (!page.opened) throw new Error(page.error.message);
    expect(
      await observeService.observe({
        context: { ...scope.context, subjectId: newEntityId() },
        resourceId: page.resourceId,
        request: { modes: ['dom'] }
      })
    ).toMatchObject({
      error: {
        code: 'authorization_revoked',
        message: '无法确认资源归属，请重新打开资源后继续。'
      }
    });

    // requireLease: missing resource, lost lease, human controller, missing activation.
    expect(
      await observeService.observe({
        context: scope.context,
        resourceId: newEntityId(),
        request: { modes: ['dom'] }
      })
    ).toMatchObject({ error: { code: 'target_changed', message: '未找到该资源。' } });
    const leaseStore = new InMemoryInteractionStore();
    const leaseService = makeService({ store: leaseStore });
    const leasePage = await leaseService.open(scope);
    if (!leasePage.opened) throw new Error(leasePage.error.message);
    const lostLease = vi.spyOn(leaseStore, 'listActiveLeases').mockResolvedValueOnce([]);
    vi.spyOn(leaseStore, 'listResourceLeases').mockResolvedValueOnce([]);
    expect(
      await leaseService.observe({
        context: scope.context,
        resourceId: leasePage.resourceId,
        request: { modes: ['dom'] }
      })
    ).toMatchObject({
      error: {
        code: 'resource_busy',
        message:
          '此浏览器连接没有有效的租约。请将连接恢复到当前标签页，或在任务可使用其他标签页时打开新资源；在连接变化前不要重复相同调用。',
        recovery: 'restore_browser_connection'
      }
    });
    lostLease.mockRestore();

    const humanStore = new InMemoryInteractionStore();
    const humanService = makeService({ store: humanStore });
    const humanPage = await humanService.open(scope);
    if (!humanPage.opened) throw new Error(humanPage.error.message);
    const taken = await new LeaseManager({ store: humanStore }).takeover({
      resourceId: humanPage.resourceId,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      ttlMs: 60_000
    });
    expect(taken.status).toBe('granted');
    expect(
      await humanService.act({
        context: scope.context,
        resourceId: humanPage.resourceId,
        invocationId: newEntityId(),
        action: activateAction()
      })
    ).toMatchObject({
      error: {
        code: 'resource_busy',
        message: '人工正在控制此浏览器，请其交还后再继续页面输入；只读观察仍可使用。',
        recovery: 'wait_for_browser_handback'
      }
    });
    expect(
      await humanService.stop({ resourceId: humanPage.resourceId, reason: 'model_stop' })
    ).toMatchObject({
      error: {
        code: 'resource_busy',
        message: '人工正在控制此浏览器，请其交还后再关闭该资源。',
        recovery: 'wait_for_browser_handback'
      }
    });

    const activationStore = new InMemoryInteractionStore();
    const activationService = makeService({ store: activationStore });
    const activationPage = await activationService.open(scope);
    if (!activationPage.opened) throw new Error(activationPage.error.message);
    vi.spyOn(activationStore, 'currentActivation').mockResolvedValueOnce(null);
    expect(
      await activationService.observe({
        context: scope.context,
        resourceId: activationPage.resourceId,
        request: { modes: ['dom'] }
      })
    ).toMatchObject({
      error: { code: 'target_changed', message: '当前没有可用的激活。' }
    });
  });
});

describe('localized interaction service, human port and publication messages', () => {
  it('localizes browser act ledger refusals', async () => {
    const capabilities = {
      protocolVersion: { major: 1, minor: 0 },
      providerId: 'deterministic',
      providerVersion: '0.1.0',
      surfaceKinds: ['web'],
      observationModes: ['dom'],
      actions: ['activate', 'set_text'],
      executionModes: ['foreground'],
      backgroundActions: [],
      viewTransports: [],
      fileTransfer: { download: false, upload: false },
      inputModalities: ['mouse', 'keyboard'],
      platform: { os: 'other', arch: 'other' },
      permissionStates: [],
      available: true
    };
    const observationOf = (resourceId: string) => ({
      observationId: newEntityId(),
      resourceId,
      activationId: newEntityId(),
      generation: 1,
      capturedAt: new Date().toISOString(),
      revision: 1,
      targetRef: 'frame:stub',
      parts: [
        {
          mode: 'dom',
          frameRef: 'frame:stub',
          url: 'https://site.test/',
          nodes: [
            {
              ref: 'b1',
              role: 'link',
              name: 'Story',
              href: 'https://site.test/story',
              actionable: true
            }
          ],
          truncated: false
        }
      ],
      truncated: false
    });
    const provider = {
      describe: async () => capabilities,
      open: async (spec: {
        resourceId: string;
        nodeId: string;
        providerId: string;
        providerVersion: string;
      }) => ({
        binding: {
          resourceId: spec.resourceId,
          activationId: '00000000-0000-7000-8000-000000000000',
          generation: 1,
          nodeId: spec.nodeId,
          providerId: spec.providerId,
          providerVersion: spec.providerVersion
        },
        handleRef: `handle:${spec.resourceId}`
      }),
      close: async (binding: { resourceId: string; activationId: string }, reason: string) => ({
        resourceId: binding.resourceId,
        activationId: binding.activationId,
        reason,
        cleanedUp: true,
        leftovers: []
      }),
      observe: async (binding: { resourceId: string }) => observationOf(binding.resourceId),
      navigate: async (_binding: unknown, url: string) => ({ url, revision: 1 }),
      noteBinding: () => undefined,
      registeredAttachRefs: () => [],
      sessionCount: () => 0,
      act: async (_validated: unknown, envelope: { operationId: string }) => ({
        operationId: envelope.operationId,
        execution: 'completed',
        effect: 'none',
        verification: 'not_checked',
        attachmentIds: []
      })
    };
    const make = () => {
      const store = new InMemoryInteractionStore();
      const service = new BrowserUseService({
        store,
        provider: provider as never,
        authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
        node: { nodeId: newEntityId(), authorityDomain: 'localized-browser-act-test' }
      });
      const context = {
        runId: newEntityId(),
        subjectId: FAKE_AUTHORITY_ACCOUNT,
        policyRevision: 'policy',
        grantRef: 'grant'
      };
      const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
      return { store, service, context, scope };
    };
    const openPage = async (setup: ReturnType<typeof make>) => {
      const page = await setup.service.open({ scope: setup.scope, context: setup.context });
      if (!page.opened) throw new Error(page.error.message);
      return page;
    };

    // Same invocation key bound to different arguments.
    {
      const setup = make();
      const page = await openPage(setup);
      const invocationId = newEntityId();
      await setup.service.act({
        context: setup.context,
        resourceId: page.resourceId,
        invocationId,
        action: activateAction()
      });
      expect(
        await setup.service.act({
          context: setup.context,
          resourceId: page.resourceId,
          invocationId,
          action: {
            kind: 'set_text',
            target: { observationId: newEntityId(), targetRef: 'b1', revision: 1 },
            text: 'hi',
            mode: 'replace'
          }
        })
      ).toMatchObject({
        error: {
          code: 'operation_unknown',
          message: '该调用标识已绑定到不同的参数。',
          recovery: 'reobserve'
        }
      });
    }

    // Duplicate accepted key whose earlier attempt is not settled.
    {
      const setup = make();
      const page = await openPage(setup);
      vi.spyOn(setup.store, 'enqueueOperation').mockResolvedValueOnce({
        outcome: 'duplicate',
        operation: { state: 'unknown', receipt: null }
      } as never);
      expect(
        await setup.service.act({
          context: setup.context,
          resourceId: page.resourceId,
          invocationId: newEntityId(),
          action: activateAction()
        })
      ).toMatchObject({
        error: {
          code: 'operation_unknown',
          message: '之前的调用可能已执行，不会重复执行。',
          recovery: 'reobserve'
        }
      });
    }

    // Dequeue digest mismatch.
    {
      const setup = make();
      const page = await openPage(setup);
      const realClaim = setup.store.claimNextOperation.bind(setup.store);
      vi.spyOn(setup.store, 'claimNextOperation').mockImplementationOnce(
        async (resourceId, input) => {
          const claim = await realClaim(resourceId, input);
          if (claim === null || 'stalled' in claim) return claim;
          return { ...claim, operation: { ...claim.operation, argsDigest: 'f'.repeat(64) } };
        }
      );
      expect(
        await setup.service.act({
          context: setup.context,
          resourceId: page.resourceId,
          invocationId: newEntityId(),
          action: activateAction()
        })
      ).toMatchObject({
        error: {
          code: 'result_too_large',
          message: '请求摘要不匹配：相同幂等键对应了不同的参数。',
          recovery: 'reconfigure'
        }
      });
    }

    // Empty queue.
    {
      const setup = make();
      const page = await openPage(setup);
      vi.spyOn(setup.store, 'claimNextOperation').mockResolvedValueOnce(null);
      expect(
        await setup.service.act({
          context: setup.context,
          resourceId: page.resourceId,
          invocationId: newEntityId(),
          action: activateAction()
        })
      ).toMatchObject({
        error: {
          code: 'resource_busy',
          message: '队列未能处理该操作。',
          recovery: 'retry'
        }
      });
    }

    // Settled receipt that cannot be parsed back.
    {
      const setup = make();
      const page = await openPage(setup);
      const act = provider.act;
      provider.act = async () => ({}) as never;
      try {
        expect(
          await setup.service.act({
            context: setup.context,
            resourceId: page.resourceId,
            invocationId: newEntityId(),
            action: activateAction()
          })
        ).toMatchObject({
          error: {
            code: 'operation_unknown',
            message: '已结算的操作回执在写入账本后无法还原。',
            recovery: 'reobserve'
          }
        });
      } finally {
        provider.act = act;
      }
    }
  });

  it('localizes computer use service refusals', async () => {
    const capabilities = {
      protocolVersion: { major: 1, minor: 0 },
      providerId: 'cua-stub',
      providerVersion: '0.34.1',
      surfaceKinds: ['native-window'],
      observationModes: ['ax', 'image'],
      actions: ['activate', 'set_text', 'select', 'scroll', 'key', 'pointer', 'drag'],
      executionModes: ['foreground'],
      backgroundActions: [],
      viewTransports: [],
      fileTransfer: { download: false, upload: false },
      inputModalities: ['mouse', 'keyboard'],
      platform: { os: 'macos', arch: 'arm64' },
      permissionStates: [],
      available: true
    };
    const observationOf = (resourceId: string) => ({
      observationId: newEntityId(),
      resourceId,
      activationId: newEntityId(),
      generation: 1,
      capturedAt: new Date().toISOString(),
      revision: 1,
      targetRef: 'win:1:1',
      parts: [
        {
          mode: 'ax',
          windowRef: 'win:1:1',
          nodes: [{ ref: 'el:1', axRole: 'button', label: 'Go' }],
          truncated: false
        }
      ],
      truncated: false
    });
    const provider = {
      describe: async () => capabilities,
      open: async (spec: {
        resourceId: string;
        nodeId: string;
        providerId: string;
        providerVersion: string;
      }) => ({
        binding: {
          resourceId: spec.resourceId,
          activationId: newEntityId(),
          generation: 1,
          nodeId: spec.nodeId,
          providerId: spec.providerId,
          providerVersion: spec.providerVersion
        },
        handleRef: `handle:${spec.resourceId}`
      }),
      observe: async (binding: { resourceId: string }) => observationOf(binding.resourceId),
      act: async (_validated: unknown, envelope: { operationId: string }) => ({
        operationId: envelope.operationId,
        execution: 'completed',
        effect: 'possible',
        verification: 'not_checked',
        attachmentIds: []
      }),
      close: async (binding: { resourceId: string; activationId: string }, reason: string) => ({
        resourceId: binding.resourceId,
        activationId: binding.activationId,
        reason,
        cleanedUp: true,
        leftovers: []
      })
    };
    const make = () => {
      const store = new InMemoryInteractionStore();
      const service = new ComputerUseService({
        store,
        provider: provider as never,
        authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
        node: { nodeId: 'node-cu', authorityDomain: 'localized-computer-test' }
      });
      return {
        store,
        service,
        leases: new LeaseManager({ store }),
        context: {
          runId: newEntityId(),
          subjectId: FAKE_AUTHORITY_ACCOUNT,
          policyRevision: 'policy',
          grantRef: 'grant'
        }
      };
    };
    const openApp = async (setup: ReturnType<typeof make>) => {
      const page = await setup.service.open({
        scope: testScope(),
        context: setup.context,
        appRef: 'com.apple.calculator'
      });
      if (!page.opened) throw new Error(page.error.message);
      return page;
    };

    const setup = make();
    expect(
      await setup.service.resourceUseGuard({
        subjectId: newEntityId(),
        resourceId: newEntityId()
      })
    ).toMatchObject({
      refused: {
        code: 'authorization_revoked',
        message: '该原生资源的所有权或可用性已失效。',
        recovery: 'stop'
      }
    });
    expect(
      await setup.service.observe({
        context: setup.context,
        resourceId: newEntityId(),
        request: { modes: ['ax'] }
      })
    ).toMatchObject({ error: { code: 'target_changed', message: '未找到该资源。' } });

    // Missing active lease.
    {
      const leaseSetup = make();
      const page = await openApp(leaseSetup);
      vi.spyOn(leaseSetup.store, 'listActiveLeases').mockResolvedValueOnce([]);
      expect(
        await leaseSetup.service.observe({
          context: leaseSetup.context,
          resourceId: page.resourceId,
          request: { modes: ['ax'] }
        })
      ).toMatchObject({
        error: { code: 'resource_busy', message: '该资源当前没有有效的租约。', recovery: 'retry' }
      });
    }

    // Human controller blocks input and stop.
    {
      const humanSetup = make();
      const page = await openApp(humanSetup);
      const taken = await humanSetup.leases.takeover({
        resourceId: page.resourceId,
        subjectId: FAKE_AUTHORITY_ACCOUNT,
        ttlMs: 60_000
      });
      expect(taken.status).toBe('granted');
      expect(
        await humanSetup.service.act({
          context: humanSetup.context,
          resourceId: page.resourceId,
          invocationId: newEntityId(),
          action: activateAction()
        })
      ).toMatchObject({
        error: {
          code: 'resource_busy',
          message: '人工 controller 正持有该资源，交还后智能体输入会自动恢复。',
          recovery: 'retry'
        }
      });
      expect(
        await humanSetup.service.stop({ resourceId: page.resourceId, reason: 'user_stop' })
      ).toMatchObject({
        error: {
          code: 'resource_busy',
          message: '人工 controller 正持有该资源，交还后才会执行关闭。',
          recovery: 'retry'
        }
      });
    }

    // Missing current activation.
    {
      const activationSetup = make();
      const page = await openApp(activationSetup);
      vi.spyOn(activationSetup.store, 'currentActivation').mockResolvedValueOnce(null);
      expect(
        await activationSetup.service.observe({
          context: activationSetup.context,
          resourceId: page.resourceId,
          request: { modes: ['ax'] }
        })
      ).toMatchObject({ error: { code: 'target_changed', message: '当前没有可用的激活。' } });
    }

    // act ledger refusals.
    {
      const actSetup = make();
      const page = await openApp(actSetup);
      const invocationId = newEntityId();
      await actSetup.service.act({
        context: actSetup.context,
        resourceId: page.resourceId,
        invocationId,
        action: activateAction()
      });
      expect(
        await actSetup.service.act({
          context: actSetup.context,
          resourceId: page.resourceId,
          invocationId,
          action: {
            kind: 'set_text',
            target: { observationId: newEntityId(), targetRef: 'el:1', revision: 1 },
            text: 'hi',
            mode: 'replace'
          }
        })
      ).toMatchObject({
        error: {
          code: 'operation_unknown',
          message: '该调用标识已绑定到不同的参数。',
          recovery: 'reobserve'
        }
      });
    }
    {
      const duplicateSetup = make();
      const page = await openApp(duplicateSetup);
      vi.spyOn(duplicateSetup.store, 'enqueueOperation').mockResolvedValueOnce({
        outcome: 'duplicate',
        operation: { state: 'unknown', receipt: null }
      } as never);
      expect(
        await duplicateSetup.service.act({
          context: duplicateSetup.context,
          resourceId: page.resourceId,
          invocationId: newEntityId(),
          action: activateAction()
        })
      ).toMatchObject({
        error: {
          code: 'operation_unknown',
          message: '之前的调用可能已执行，不会重复执行。',
          recovery: 'reobserve'
        }
      });
    }
    {
      const mismatchSetup = make();
      const page = await openApp(mismatchSetup);
      const realClaim = mismatchSetup.store.claimNextOperation.bind(mismatchSetup.store);
      vi.spyOn(mismatchSetup.store, 'claimNextOperation').mockImplementationOnce(
        async (resourceId, input) => {
          const claim = await realClaim(resourceId, input);
          if (claim === null || 'stalled' in claim) return claim;
          return { ...claim, operation: { ...claim.operation, argsDigest: 'f'.repeat(64) } };
        }
      );
      expect(
        await mismatchSetup.service.act({
          context: mismatchSetup.context,
          resourceId: page.resourceId,
          invocationId: newEntityId(),
          action: activateAction()
        })
      ).toMatchObject({
        error: {
          code: 'result_too_large',
          message: '请求摘要不匹配：相同幂等键对应了不同的参数。',
          recovery: 'reconfigure'
        }
      });
    }
    {
      const emptySetup = make();
      const page = await openApp(emptySetup);
      vi.spyOn(emptySetup.store, 'claimNextOperation').mockResolvedValueOnce(null);
      expect(
        await emptySetup.service.act({
          context: emptySetup.context,
          resourceId: page.resourceId,
          invocationId: newEntityId(),
          action: activateAction()
        })
      ).toMatchObject({
        error: {
          code: 'resource_busy',
          message: '队列未能处理该操作。',
          recovery: 'retry'
        }
      });
    }
    {
      const receiptSetup = make();
      const page = await openApp(receiptSetup);
      const act = provider.act;
      provider.act = async () => ({}) as never;
      try {
        expect(
          await receiptSetup.service.act({
            context: receiptSetup.context,
            resourceId: page.resourceId,
            invocationId: newEntityId(),
            action: activateAction()
          })
        ).toMatchObject({
          error: {
            code: 'operation_unknown',
            message: '已结算的操作回执在写入账本后无法还原。',
            recovery: 'reobserve'
          }
        });
      } finally {
        provider.act = act;
      }
    }
  });

  it('localizes browser human port refusals', async () => {
    const target = { observationId: newEntityId(), targetRef: 'dom:x', revision: 1 };
    const makeStore = async () => {
      const store = new InMemoryInteractionStore();
      const resourceId = newEntityId();
      await store.openResource({
        resourceId,
        scope: testScope(),
        ownerSubjectId: FAKE_AUTHORITY_ACCOUNT,
        nodeId: newEntityId(),
        kind: 'browser',
        exclusivityKey: null,
        launchSpec: makeSpec({ resourceId }),
        now: new Date()
      });
      return { store, resourceId };
    };
    const token = (resourceId: string, leaseId: string = newEntityId()) => ({
      token: 'token',
      leaseId,
      subjectId: FAKE_AUTHORITY_ACCOUNT,
      resourceId,
      fence: 0
    });

    // Missing activation.
    {
      const { store, resourceId } = await makeStore();
      const port = new BrowserHumanPort({ store, provider: {} as never });
      await expect(port.observeLive(resourceId, ['dom'])).rejects.toThrow(
        '该资源当前没有可用的激活。'
      );
    }

    const started = async () => {
      const { store, resourceId } = await makeStore();
      await store.startActivation({
        activationId: newEntityId(),
        resourceId,
        now: new Date()
      });
      return { store, resourceId };
    };

    // Native window wheel has one axis only.
    {
      const { store, resourceId } = await started();
      const port = new BrowserHumanPort({ store, provider: {} as never, native: true });
      expect(
        await port.execute({
          action: {
            kind: 'scroll',
            target,
            axis: 'y',
            delta: 10,
            deltaX: 1,
            at: { frameRef: 'f', transformRevision: 1, x: 0, y: 0 }
          } as never,
          controllerToken: token(resourceId)
        })
      ).toEqual({
        refused: { code: 'capability_unavailable', message: '原生窗口滚动仅支持单轴。' }
      });
    }

    // Live drag needs the driver's streaming drag channel.
    {
      const { store, resourceId } = await started();
      const port = new BrowserHumanPort({ store, provider: {} as never });
      expect(
        await port.execute({
          action: {
            kind: 'drag',
            target,
            frameRef: 'f',
            transformRevision: 1,
            from: { x: 0, y: 0 },
            to: { x: 1, y: 1 },
            stream: { key: 'k', phase: 'start' }
          } as never,
          controllerToken: token(resourceId)
        })
      ).toEqual({
        refused: { code: 'capability_unavailable', message: '实时浏览器拖拽暂不可用。' }
      });
    }

    // Unknown controller lease.
    {
      const { store, resourceId } = await started();
      const port = new BrowserHumanPort({ store, provider: {} as never });
      expect(
        await port.execute({
          action: activateAction() as never,
          controllerToken: token(resourceId)
        })
      ).toEqual({
        refused: { code: 'not_controller', message: '控制权已改变，请重新接管。' }
      });
    }

    // Enterprise use guard refuses before touching the page.
    {
      const { store, resourceId } = await started();
      const port = new BrowserHumanPort({
        store,
        provider: {} as never,
        useGuard: async () => ({
          refused: { code: 'revoked', message: '企业资源已撤销。', recovery: 'stop' }
        })
      });
      expect(
        await port.execute({
          action: activateAction() as never,
          controllerToken: token(resourceId)
        })
      ).toEqual({
        refused: { code: 'authorization_revoked', message: '企业资源已撤销。' }
      });
      await expect(port.observeLive(resourceId, ['dom'])).rejects.toThrow('企业资源已撤销。');
    }
  });

  it('localizes agent publication ownership and release refusals', async () => {
    const owner = { kind: 'account' as const, id: 'acct:me' };
    const principal = {
      kind: 'account' as const,
      accountId: 'acct:me',
      scope: { tenantId: 't', userId: 'u' },
      proof: { kind: 'session' as const, sessionId: newEntityId() }
    };
    const baseStore = () => ({
      getAgent: async () => ({ id: 'a', tenantId: 't' }),
      getCreationEvidence: async () => ({}),
      getRelease: async () => null,
      getRevision: async () => null,
      getCandidate: async () => null
    });
    const makeSource = (
      store: Record<string, unknown> = {},
      options: { ownerValue?: unknown; authorize?: boolean } = {}
    ) => {
      const merged = { ...baseStore(), ...store };
      const authority = {
        authorize: async () => options.authorize ?? true,
        owner: async () => ('ownerValue' in options ? options.ownerValue : owner)
      };
      return new AgentPublicationSource(
        { listItems: async () => [] } as never,
        merged as never,
        authority as never
      );
    };
    const messageOf = async (work: () => Promise<unknown>): Promise<string> => {
      try {
        await work();
      } catch (error) {
        expect(error).toBeInstanceOf(AgentPlatformError);
        return (error as Error).message;
      }
      throw new Error('expected refusal');
    };

    expect(
      await messageOf(() =>
        makeSource({ getAgent: async () => null }).authorizeResource(principal, 't', 'a', owner)
      )
    ).toBe('缺少来源所有权，需要完成所有权迁移（ownership migration is required）。');
    expect(
      await messageOf(() =>
        makeSource({ getCreationEvidence: async () => null }).authorizeResource(
          principal,
          't',
          'a',
          owner
        )
      )
    ).toBe('缺少来源所有权，需要完成所有权迁移（ownership migration is required）。');
    expect(
      await messageOf(() =>
        makeSource().authorizeResource(
          { ...principal, scope: { tenantId: 'other', userId: 'u' } },
          't',
          'a',
          owner
        )
      )
    ).toBe('需要当前的 Agent 编写权限。');
    expect(
      await messageOf(() =>
        makeSource({}, { authorize: false }).authorizeResource(principal, 't', 'a', owner)
      )
    ).toBe('需要当前的 Agent 编写权限。');
    expect(
      await messageOf(() =>
        makeSource({}, { ownerValue: null }).authorizeResource(principal, 't', 'a', owner)
      )
    ).toBe('无法确认来源所有权，需要完成所有权迁移（ownership migration is required）。');
    expect(
      await messageOf(() =>
        makeSource({}, { ownerValue: { kind: 'local-owner', id: 'acct:me' } }).authorizeResource(
          principal,
          't',
          'a',
          owner
        )
      )
    ).toBe('无法确认来源所有权，需要完成所有权迁移（ownership migration is required）。');
    expect(
      await messageOf(() =>
        makeSource({}, { ownerValue: { kind: 'account', id: 'acct:other' } }).authorizeResource(
          principal,
          't',
          'a',
          owner
        )
      )
    ).toBe('发布不能转移来源所有权。');
    expect(
      await messageOf(() =>
        makeSource().authorizeResource({ ...principal, accountId: 'acct:other' }, 't', 'a', owner)
      )
    ).toBe('需要已认证的来源所有者。');

    const baseRelease = {
      id: 'rel',
      tenantId: 't',
      agentId: 'a',
      revisionId: 'r',
      revisionDigest: DIGEST,
      channel: 'stable' as const,
      audience: 'store' as const,
      releaseNotes: '',
      rolloutConstraints: [],
      createdBy: 'u',
      createdAt: new Date(0)
    };
    const release = { ...baseRelease, releaseDigest: releaseDigest(baseRelease) };
    const publish = (store: Record<string, unknown> = {}) =>
      makeSource(store).publish({
        principal,
        owner,
        release: release as never,
        visibility: 'owner'
      });

    expect(await messageOf(() => publish())).toBe(
      '需要明确的商店发布版本（explicit store release）。'
    );
    expect(
      await messageOf(() =>
        publish({ getRelease: async () => ({ ...release, audience: 'private' }) })
      )
    ).toBe('需要明确的商店发布版本（explicit store release）。');
    expect(
      await messageOf(() =>
        publish({ getRelease: async () => ({ ...release, releaseDigest: DIGEST }) })
      )
    ).toBe('需要明确的商店发布版本（explicit store release）。');
    expect(await messageOf(() => publish({ getRelease: async () => release }))).toBe(
      '需要确切通过准入的修订版本。'
    );
    const revision = {
      agentId: 'a',
      revisionDigest: release.revisionDigest,
      behaviorDigest: DIGEST,
      candidateId: 'cand',
      decisionId: 'dec'
    };
    expect(
      await messageOf(() =>
        publish({ getRelease: async () => release, getRevision: async () => revision })
      )
    ).toBe('候选版本绑定无效。');
    expect(
      await messageOf(() =>
        publish({
          getRelease: async () => release,
          getRevision: async () => revision,
          getCandidate: async () => ({
            id: 'cand',
            agentId: 'a',
            candidateDigest: release.revisionDigest,
            behaviorDigest: 'b'.repeat(64)
          })
        })
      )
    ).toBe('候选版本绑定无效。');
  });
});

describe('localized skills, artifacts, sync, automation, channels and knowledge messages', () => {
  it('localizes skill service, hub and skill package preview failures', async () => {
    const skills = new SkillService(new InMemorySkillStore());
    await expect(skills.getSkill('tenant-missing', { key: 'absent' })).rejects.toMatchObject({
      code: 'skill_not_found',
      message: '未找到此技能。'
    });
    const client = new SkillHubClient({
      sources: [],
      credentials: { resolveApiKey: async () => null }
    });
    expect(() => client.publicSkills).toThrow('公开技能下载不可用。');
    expect(() => parseAgentSkill(new TextEncoder().encode('no frontmatter'))).toThrow(
      'SKILL.md 需要 YAML frontmatter。'
    );
    expect(() =>
      parseStandaloneSkillPackage([
        { path: 'notes.md', content: new TextEncoder().encode('notes') }
      ])
    ).toThrow('缺少 SKILL.md。');
  });

  it('localizes artifact material validation and sync cursor, selection and handoff failures', () => {
    const transfer = new MaterialTransfer({} as never, {} as never, {
      review: async () => ({ allowed: true, disposition: 'migrate' })
    });
    return expect(
      transfer.submit({
        requestKey: '',
        descriptor: {
          tenantId: 't',
          createdBy: 'u',
          name: 'n',
          mediaType: 'text/plain',
          digest: `sha256:${'a'.repeat(64)}`,
          purpose: 'attachment',
          recipients: ['r'],
          retentionUntil: new Date(Date.now() + 60_000).toISOString()
        },
        content: (async function* () {})()
      })
    ).rejects.toMatchObject({
      code: 'material_invalid',
      message: 'requestKey 长度必须为 1..256 个字符。'
    });
  });

  it('localizes sync cursor, selection, watermark and automation scheduling failures', async () => {
    expect(() => decodeCursor('nonsense')).toThrow('游标格式错误。');
    expect(() =>
      normalizeSyncSelection({ resourceIds: ['a'] }, { resourceId: false, workspace: true })
    ).toThrow('此资源类型不支持标识白名单。');
    expect(() => new SyncWatermarkWindow({ maxTransactionDurationMs: -1 })).toThrow(
      'maxTransactionDurationMs 必须是非负有限数字。'
    );
    expect(() => nextOccurrence({ kind: 'daily', time: '10:00' }, new Date(Number.NaN))).toThrow(
      '无效的日程游标。'
    );
    const dispatcher = new AutomationDispatcher(
      { materializeDue: async () => 0, claim: async () => null } as never,
      {} as never
    );
    await dispatcher.close();
    await expect(dispatcher.runOnce()).rejects.toThrow('自动化调度器已关闭。');
  });

  it('localizes channel authentication and knowledge engine failures', async () => {
    expect(new ChannelRateLimitError(1000).message).toBe('渠道消息频率超过限制。');
    const fake = new FakeKnowledgeEngine();
    const dataset = await fake.createDataset({ name: 'd', description: '', engineConfig: {} });
    const doc = { id: 'doc' };
    const chunk = await fake.addChunk(dataset, doc, { content: 'x' });
    await fake.deleteChunk(dataset, doc, { id: chunk.id });
    await expect(fake.deleteChunk(dataset, doc, { id: chunk.id })).rejects.toThrow(
      '模拟引擎：未找到分块'
    );
    expect(
      () => new RagflowKnowledgeEngine({ baseUrl: 'ftp://rag.local', apiKey: '', timeoutMs: 1 })
    ).toThrow('ragflow：base url 必须是绝对的 http(s) 端点。');
  });
});

describe('localized remaining module messages', () => {
  it('localizes trusted code archive and package identity failures', () => {
    expect(() => decodeCodeArchive(Buffer.from('not-an-archive'))).toThrow(
      '受信任代码归档缺少头部。'
    );
    expect(() => stripCodeArchivePackage([])).toThrow('代码归档路径未以包根为基准。');
    expect(() =>
      parsePluginPackageMetadata({
        keeco: { runtime: { schemaVersion: 1, bundle: { patch: 'one.yml' } } },
        dsh: { bundle: { patch: 'two.yml' } }
      })
    ).toThrow('keeco.runtime.bundle 与 dsh.bundle 冲突。');
    expect(() => directoryStorage(undefined, 'SqlRoleDirectoryStore')).toThrow(
      'SqlRoleDirectoryStore 需要事务句柄。'
    );
  });

  it('localizes tool catalog failures', () => {
    expect(() =>
      composeToolCatalog([
        { module: 'bad', entrypoint: 'not-a-package', owner: 'x', status: 'migrated', groups: [] }
      ] as never)
    ).toThrow('内置模块无效或重复：bad');
  });

  it('localizes office compute, custom MCP and desktop RPC refusals', async () => {
    await expect(runOfficeCompute({ operation: 'validate-image' })).rejects.toThrow(
      'office：需要图片内容。'
    );
    await expect(runOfficeCompute({ operation: 'inspect', format: 'pptx' })).rejects.toThrow(
      'office：需要文档内容。'
    );
    await expect(
      runOfficeCompute({
        operation: 'render-pages',
        format: 'pptx',
        content: new Uint8Array([1])
      })
    ).rejects.toThrow('页面图片渲染需要 PDF 文档。');
    const actor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user' as const
    };
    expect(() =>
      customMcpSupply(actor, {
        idempotencyKey: 'two-servers',
        mcpServers: {
          one: { type: 'streamable-http', url: 'https://one.invalid/mcp' },
          two: { type: 'streamable-http', url: 'https://two.invalid/mcp' }
        }
      })
    ).toThrow('需要恰好一个 MCP 服务器。');
    expect(() =>
      customMcpSupply(actor, {
        idempotencyKey: 'sse',
        mcpServers: { one: { type: 'sse', url: 'https://one.invalid/mcp' } }
      })
    ).toThrow('仅支持 Streamable HTTP 或 stdio 传输。');
    const lines: string[] = [];
    const stdin = { write: (line: string) => lines.push(line), on: () => {} };
    const listeners: Array<(chunk: Buffer) => void> = [];
    const stdout = {
      on: (event: string, listener: (chunk: Buffer) => void) => {
        if (event === 'data') listeners.push(listener);
      }
    };
    void new DesktopAgentRpc({ stdin, stdout, wait: () => new Promise(() => {}) } as never, true);
    for (const listener of listeners)
      listener(
        Buffer.from(
          JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'host/unsupported', params: {} }) + '\n'
        )
      );
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.parse(lines[0]!)).toMatchObject({
      id: 7,
      error: { code: -32601, message: '不支持该宿主操作。' }
    });
  });

  it('localizes ended storage transactions and invalid Cordis effects', async () => {
    let leaked!: Parameters<Parameters<typeof transactionScope>[1]>[0];
    await transactionScope(
      {
        now: async () => '2026-01-01T00:00:00.000Z',
        query: async () => ({ rows: [], changes: 0 }),
        batch: async () => [],
        lock: async () => {},
        guard: async () => []
      },
      async (tx) => {
        leaked = tx;
      }
    );
    await expect(leaked.query('SELECT 1')).rejects.toThrow('事务已结束。');
    expect(() => new Context().effect(() => 123 as never)).toThrow('效果无效。');
  });

  it('localizes delegation transport and read-view route refusals', async () => {
    const service = {
      receiveOrder: vi.fn(async () => ({ kind: 'created', receipt: {} })),
      receiveCancel: vi.fn(async () => ({ outcome: 'unknown_order' })),
      renew: vi.fn(async () => ({
        outcome: 'rejected',
        reason: 'unknown_order',
        receipt: null
      })),
      readReceipt: vi.fn(async () => null),
      readResult: vi.fn(async () => null)
    };
    const app = makeApp();
    registerDelegationTransportRoutes(app, {
      service: service as never,
      resolvePrincipal: () => ({ tenantId: 'tenant-a' })
    });
    const identity = {
      orderKey: 'order-1',
      initiatorScope: 'cloud:tenant-a',
      initiatorSeq: 1,
      orderDigest: 'digest'
    };
    const payload = {
      taskPrompt: 'task',
      resultSchema: {},
      context: {},
      authorityCeiling: null,
      hardDeadline: 1,
      budgetReference: null,
      materials: null,
      materialsDigest: null,
      sessionRef: 'session-1',
      delegationRef: 'delegation-1'
    };
    const order = { protocolVersion: 1, tenantId: 'tenant-a', identity, payload };

    const invalidOrder = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      payload: {}
    });
    expect(invalidOrder.statusCode).toBe(400);
    assertChineseError(invalidOrder.json(), 'INVALID_REQUEST');
    expect(invalidOrder.json().error.message).toBe('委派订单请求无效。');

    const foreignOrder = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      payload: { ...order, tenantId: 'tenant-b' }
    });
    expect(foreignOrder.statusCode).toBe(403);
    assertChineseError(foreignOrder.json(), 'delegation_scope_mismatch');
    expect(foreignOrder.json().error.message).toBe('委派租户不属于当前调用方。');

    const invalidCancel = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/cancel',
      payload: {}
    });
    expect(invalidCancel.statusCode).toBe(400);
    assertChineseError(invalidCancel.json(), 'INVALID_REQUEST');
    expect(invalidCancel.json().error.message).toBe('委派取消请求无效。');

    const mismatchedCancel = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/cancel',
      payload: { protocolVersion: 1, tenantId: 'tenant-a', orderKey: 'order-2' }
    });
    expect(mismatchedCancel.statusCode).toBe(400);
    assertChineseError(mismatchedCancel.json(), 'INVALID_REQUEST');
    expect(mismatchedCancel.json().error.message).toBe('取消请求的正文与路径指定了不同订单。');

    const foreignCancel = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/cancel',
      payload: { protocolVersion: 1, tenantId: 'tenant-b', orderKey: 'order-1' }
    });
    expect(foreignCancel.statusCode).toBe(403);
    assertChineseError(foreignCancel.json(), 'delegation_scope_mismatch');

    const unknownCancel = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/cancel',
      payload: { protocolVersion: 1, tenantId: 'tenant-a', orderKey: 'order-1' }
    });
    expect(unknownCancel.statusCode).toBe(404);
    assertChineseError(unknownCancel.json(), 'delegation_order_not_found');
    expect(unknownCancel.json().error.message).toBe('未找到该委派订单。');

    const invalidRenew = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/renew',
      payload: {}
    });
    expect(invalidRenew.statusCode).toBe(400);
    assertChineseError(invalidRenew.json(), 'INVALID_REQUEST');
    expect(invalidRenew.json().error.message).toBe('委派续期请求无效。');

    const renewBody = {
      protocolVersion: 1,
      tenantId: 'tenant-a',
      orderKey: 'order-1',
      renewalSeq: 1,
      extendedDeadline: 2,
      requestedAt: 3
    };
    const mismatchedRenew = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/renew',
      payload: { ...renewBody, orderKey: 'order-2' }
    });
    expect(mismatchedRenew.statusCode).toBe(400);
    assertChineseError(mismatchedRenew.json(), 'INVALID_REQUEST');
    expect(mismatchedRenew.json().error.message).toBe('续期请求的正文与路径指定了不同订单。');

    const foreignRenew = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/renew',
      payload: { ...renewBody, tenantId: 'tenant-b' }
    });
    expect(foreignRenew.statusCode).toBe(403);
    assertChineseError(foreignRenew.json(), 'delegation_scope_mismatch');

    const unknownRenew = await app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders/order-1/renew',
      payload: renewBody
    });
    expect(unknownRenew.statusCode).toBe(404);
    assertChineseError(unknownRenew.json(), 'delegation_order_not_found');

    const missingReceipt = await app.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/order-1/receipt'
    });
    expect(missingReceipt.statusCode).toBe(404);
    assertChineseError(missingReceipt.json(), 'delegation_order_not_found');

    const anonymousApp = makeApp();
    registerDelegationTransportRoutes(anonymousApp, {
      service: service as never,
      resolvePrincipal: () => {
        throw new Error('no session');
      }
    });
    const anonymous = await anonymousApp.inject({
      method: 'GET',
      url: '/api/v1/delegation-orders/order-1/receipt'
    });
    expect(anonymous.statusCode).toBe(401);
    assertChineseError(anonymous.json(), 'delegation_authentication_required');
    expect(anonymous.json().error.message).toBe('缺少已认证的委派主体。');

    const views = makeApp();
    registerDelegationViewRoutes(views, {
      readDeps: {
        delegations: {
          listOpenDelegations: async () => [],
          listRecentDelegations: async () => []
        },
        outbox: { getOrderByDelegation: async () => null }
      } as never,
      usage: { adjustmentFor: async () => ({}) } as never,
      resolvePrincipal: () => ({ tenantId: 'tenant-a' })
    });
    const badDelegations = await views.inject({
      method: 'GET',
      url: '/api/v1/delegations?limit=999'
    });
    expect(badDelegations.statusCode).toBe(400);
    assertChineseError(badDelegations.json(), 'INVALID_REQUEST');
    expect(badDelegations.json().error.message).toBe('委派视图查询无效。');
    const badBudget = await views.inject({ method: 'GET', url: '/api/v1/delegation-budget' });
    expect(badBudget.statusCode).toBe(400);
    assertChineseError(badBudget.json(), 'INVALID_REQUEST');
  });

  it('localizes initiator delegation transport and target resolver failures', async () => {
    const identity = {
      orderKey: 'order-1',
      initiatorScope: 'cloud:tenant-a',
      initiatorSeq: 1,
      orderDigest: 'digest'
    };
    const payload = {
      taskPrompt: 'task',
      resultSchema: {},
      context: {},
      authorityCeiling: null,
      hardDeadline: 1,
      budgetReference: null,
      materials: null,
      materialsDigest: null,
      sessionRef: 'session-1',
      delegationRef: 'delegation-1'
    };
    const okFetch = (async () => new Response('{}', { status: 200 })) as never;
    const transport = createHttpDelegationTransport({
      baseUrl: 'https://target.example',
      tenantId: 'tenant-a',
      fetchImpl: (async () => new Response('boom', { status: 500 })) as never
    });
    await expect(transport.receiveOrder('tenant-b', identity, payload)).rejects.toMatchObject({
      code: 'delegation_scope_mismatch',
      message: '传输范围与当前租户不一致。'
    });
    await expect(transport.receiveOrder('tenant-a', identity, payload)).rejects.toMatchObject({
      code: 'transport_error',
      message: '委派传输失败（状态码 500）。'
    });
    const failingCredential = createHttpDelegationTransport({
      baseUrl: 'https://target.example',
      tenantId: 'tenant-a',
      fetchImpl: okFetch,
      credential: {
        credential: async () => {
          throw new Error('vault locked');
        }
      }
    });
    await expect(
      failingCredential.receiveOrder('tenant-a', identity, payload)
    ).rejects.toMatchObject({
      code: 'delegation_credential_unavailable',
      message: '委派凭据查找失败：vault locked'
    });
    const missingCredential = createHttpDelegationTransport({
      baseUrl: 'https://target.example',
      tenantId: 'tenant-a',
      fetchImpl: okFetch,
      credential: { credential: async () => ({ kind: 'unavailable', reason: 'no_device_key' }) }
    });
    await expect(
      missingCredential.receiveOrder('tenant-a', identity, payload)
    ).rejects.toMatchObject({
      code: 'delegation_credential_unavailable',
      message: '没有可用的委派凭据：no_device_key'
    });
    const unsupported = createHttpDelegationTransport({
      baseUrl: 'https://target.example',
      tenantId: 'tenant-a',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'delegation_version_unsupported',
              message: 'x',
              supportedProtocolVersions: [2, 3]
            }
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )) as never
    });
    await expect(unsupported.receiveOrder('tenant-a', identity, payload)).rejects.toThrow(
      '目标支持的委派协议版本：2, 3'
    );
    const resolver = createDelegationTargetResolver(
      { resolve: async () => ({ baseUrl: 'https://target.example', tenantId: 'tenant-target' }) },
      { fetchImpl: okFetch, resolveSourceTenant: async () => 'tenant-home' }
    );
    await expect(
      resolver('cloud:tenant-target').receiveOrder('tenant-foreign', identity, payload)
    ).rejects.toMatchObject({
      code: 'delegation_scope_mismatch',
      message: '调用方不在本主机账号范围内。'
    });
  });

  it('localizes connection transport schema refusals', async () => {
    const app = makeApp();
    registerConnectionTransportRoutes(app, {
      connections: { managementPort: () => ({}) } as never,
      readToken: () => 'session-token'
    });
    for (const url of [
      '/api/v1/connectors/devices/pairing/invitations',
      '/api/v1/connectors/devices/pairing/consume',
      '/api/v1/connectors/devices/credentials/status',
      '/api/v1/connectors/devices/lease'
    ]) {
      const response = await app.inject({ method: 'POST', url, payload: {} });
      expect(response.statusCode).toBe(400);
      assertChineseError(response.json(), 'INVALID_REQUEST');
      expect(response.json().error.message).toBe('请求正文未通过结构校验。');
    }
  });

  it('localizes artifact upload validation refusals', async () => {
    const app = makeApp();
    registerArtifactRoutes(app, {
      service: { put: vi.fn() } as never,
      resolveActor: () => ({ tenantId: 'tenant-a', userId: 'user-1' })
    });
    const missingName = await app.inject({
      method: 'POST',
      url: '/api/v1/artifacts',
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('bytes')
    });
    expect(missingName.statusCode).toBe(400);
    assertChineseError(missingName.json(), 'artifact_invalid');
    expect(missingName.json().error.message).toBe('需要提供 x-artifact-name 请求头。');

    const missingBody = await app.inject({
      method: 'POST',
      url: '/api/v1/artifacts',
      headers: { 'x-artifact-name': 'n.bin' }
    });
    expect(missingBody.statusCode).toBe(400);
    assertChineseError(missingBody.json(), 'artifact_invalid');
    expect(missingBody.json().error.message).toBe('请求正文不能为空。');
  });

  it('localizes outbound enrollment route failures', async () => {
    let lookup: unknown = null;
    let response = (): Response => new Response('{}', { status: 200 });
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const fetchImpl = (async () => response()) as never;
    const credentials = {
      recordOutboundCredential: vi.fn(async (input: Record<string, unknown>) => ({
        ...input,
        expiresAt: null,
        learnedAt: 1,
        updatedAt: 1
      })),
      rotateOutboundCredential: vi.fn(async (input: Record<string, unknown>) => ({
        ...input,
        expiresAt: null,
        learnedAt: 1,
        updatedAt: 1
      })),
      forgetOutboundCredential: vi.fn(async () => undefined),
      outboundCredentialOf: vi.fn(async () => lookup)
    };
    const app = makeApp();
    registerOutboundEnrollmentRoutes(app, {
      credentials: credentials as never,
      localOrigin: 'http://127.0.0.1:4310',
      fetchImpl,
      timeoutMs: 2_000
    });
    for (const [url, message] of [
      ['/api/v1/connectors/devices/enrollments', '注册请求正文无效。'],
      ['/api/v1/connectors/devices/enrollments/rotate', '轮换请求正文无效。'],
      ['/api/v1/connectors/devices/enrollments/revoke', '撤销请求正文无效。']
    ] as const) {
      const answer = await app.inject({ method: 'POST', url, payload: {} });
      expect(answer.statusCode).toBe(400);
      assertChineseError(answer.json(), 'INVALID_REQUEST');
      expect(answer.json().error.message).toBe(message);
    }
    const enroll = (body: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/api/v1/connectors/devices/enrollments', payload: body });
    for (const [body, status, code, message] of [
      [
        { targetScope: 'device:x', targetBaseUrl: 'https://peer.example', code: 'c' },
        400,
        'outbound_enrollment_scope_unsupported',
        '只能通过配对注册 cloud:<tenantId> 范围的设备。'
      ],
      [
        { targetScope: 'cloud:t', targetBaseUrl: 'not-a-url', code: 'c' },
        400,
        'ENDPOINT_INVALID',
        'targetBaseUrl 必须是绝对地址。'
      ],
      [
        { targetScope: 'cloud:t', targetBaseUrl: 'ftp://peer.example', code: 'c' },
        400,
        'ENDPOINT_INVALID',
        'targetBaseUrl 必须是 http(s) 地址。'
      ],
      [
        { targetScope: 'cloud:t', targetBaseUrl: 'https://user:pass@peer.example', code: 'c' },
        400,
        'ENDPOINT_INVALID',
        'targetBaseUrl 必须包含主机名，且不能带凭据或查询串。'
      ],
      [
        { targetScope: 'cloud:t', targetBaseUrl: `https://${'a'.repeat(2040)}`, code: 'c' },
        400,
        'ENDPOINT_INVALID',
        'targetBaseUrl 过长。'
      ]
    ] as const) {
      const answer = await enroll(body);
      expect(answer.statusCode).toBe(status);
      assertChineseError(answer.json(), code);
      expect(answer.json().error.message).toBe(message);
    }
    response = () => {
      throw new Error('connect ECONNREFUSED');
    };
    const unreachable = await enroll({
      targetScope: 'cloud:t',
      targetBaseUrl: 'https://peer.example',
      code: 'c'
    });
    expect(unreachable.statusCode).toBe(502);
    assertChineseError(unreachable.json(), 'outbound_target_unreachable');
    expect(unreachable.json().error.message).toBe('无法连接目标：connect ECONNREFUSED');
    response = () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    };
    const timedOut = await enroll({
      targetScope: 'cloud:t',
      targetBaseUrl: 'https://peer.example',
      code: 'c'
    });
    expect(timedOut.statusCode).toBe(504);
    assertChineseError(timedOut.json(), 'outbound_target_timeout');
    expect(timedOut.json().error.message).toBe('目标未在注册超时时间内响应。');
    response = () => new Response('no', { status: 500 });
    const refused = await enroll({
      targetScope: 'cloud:t',
      targetBaseUrl: 'https://peer.example',
      code: 'c'
    });
    expect(refused.statusCode).toBe(502);
    assertChineseError(refused.json(), 'outbound_target_refused');
    expect(refused.json().error.message).toBe('目标返回状态码 500。');
    response = () => json({ nonsense: true });
    const drifted = await enroll({
      targetScope: 'cloud:t',
      targetBaseUrl: 'https://peer.example',
      code: 'c'
    });
    expect(drifted.statusCode).toBe(502);
    assertChineseError(drifted.json(), 'outbound_pairing_protocol_invalid');
    expect(drifted.json().error.message).toBe('目标返回的配对响应无法通过本主机校验。');
    response = () =>
      json({
        accountId: 'account-t',
        tenantId: 'tenant-b',
        deviceId: 'device-t',
        expiresAt: null,
        generation: 1
      });
    const crossTenant = await enroll({
      targetScope: 'cloud:tenant-a',
      targetBaseUrl: 'https://peer.example',
      code: 'c'
    });
    expect(crossTenant.statusCode).toBe(409);
    assertChineseError(crossTenant.json(), 'outbound_enrollment_tenant_mismatch');
    expect(crossTenant.json().error.message).toBe('目标把本设备配对到了与注册范围不同的租户。');
    response = () =>
      json({
        accountId: 'account-t',
        tenantId: 'tenant-a',
        deviceId: 'device-t',
        expiresAt: '2026-11-01T00:00:00',
        generation: 1
      });
    const ambiguous = await enroll({
      targetScope: 'cloud:tenant-a',
      targetBaseUrl: 'https://peer.example',
      code: 'c'
    });
    expect(ambiguous.statusCode).toBe(502);
    assertChineseError(ambiguous.json(), 'outbound_pairing_protocol_invalid');
    expect(ambiguous.json().error.message).toBe(
      '目标返回的 credential expiry 不是明确的时间点；在任何持久化写入前拒绝。'
    );
    response = () =>
      json({
        accountId: 'account-t',
        tenantId: 'tenant-a',
        deviceId: 'device-t',
        expiresAt: null,
        generation: 1
      });
    credentials.recordOutboundCredential.mockRejectedValueOnce(
      new DeviceTrustError('OUTBOUND_SECRETS_UNAVAILABLE')
    );
    const unsaved = await enroll({
      targetScope: 'cloud:tenant-a',
      targetBaseUrl: 'https://peer.example',
      code: 'c'
    });
    expect(unsaved.statusCode).toBe(403);
    expect(unsaved.json().error.code).toBe('OUTBOUND_SECRETS_UNAVAILABLE');
    expect(unsaved.json().error.message).toContain('目标端配对成功，但本地注册未保存：');
    const rotate = (body: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/enrollments/rotate',
        payload: body
      });
    const missing = await rotate({ targetScope: 'cloud:tenant-a' });
    expect(missing.statusCode).toBe(404);
    assertChineseError(missing.json(), 'outbound_enrollment_missing');
    expect(missing.json().error.message).toBe('该范围尚无出站注册记录。');
    lookup = {
      kind: 'ok',
      targetScope: 'cloud:tenant-a',
      deviceKey: 'device-key',
      generation: 1,
      expiresAt: null,
      baseUrl: 'https://peer.example/',
      targetTenantId: 'tenant-a',
      learnedAt: 1,
      updatedAt: 1
    };
    response = () => json({ nonsense: true });
    const driftedRotation = await rotate({ targetScope: 'cloud:tenant-a' });
    expect(driftedRotation.statusCode).toBe(502);
    assertChineseError(driftedRotation.json(), 'outbound_pairing_protocol_invalid');
    expect(driftedRotation.json().error.message).toBe('目标返回的轮换响应无法通过本主机校验。');
    response = () =>
      json({ deviceId: 'device-t', generation: 3, retiredGeneration: 1, expiresAt: null });
    const unadvanced = await rotate({ targetScope: 'cloud:tenant-a' });
    expect(unadvanced.statusCode).toBe(502);
    assertChineseError(unadvanced.json(), 'outbound_rotation_invalid');
    expect(unadvanced.json().error.message).toBe('目标返回的代数未能推进本次注册。');
    response = () =>
      json({ deviceId: 'device-t', generation: 2, retiredGeneration: 1, expiresAt: null });
    credentials.rotateOutboundCredential.mockRejectedValueOnce(
      new DeviceTrustError('OUTBOUND_CREDENTIAL_CHANGED')
    );
    const unupdated = await rotate({ targetScope: 'cloud:tenant-a' });
    expect(unupdated.statusCode).toBe(403);
    expect(unupdated.json().error.code).toBe('OUTBOUND_CREDENTIAL_CHANGED');
    expect(unupdated.json().error.message).toContain('目标端已轮换凭据，但本地注册未更新：');
  });

  it('localizes http-request adapter refusals', async () => {
    const adapter = createHttpRequestConnector();
    const credential = {
      kind: 'bearer' as const,
      token: 'long-enough-token',
      audience: 'https://api.example.com'
    };
    await expect(adapter.personalGrant.connect({ accessToken: 'short' })).rejects.toThrow(
      '连接 HTTP 服务账号需要至少 8 个字符的 accessToken。'
    );
    await expect(
      adapter.personalGrant.connect({
        accessToken: 'long-enough-token',
        audience: 'http://api.example.com'
      })
    ).rejects.toThrow('只能调用 https:// 地址。');
    await expect(
      adapter.personalGrant.connect({ accessToken: 'long-enough-token', audience: 'not-a-url' })
    ).rejects.toThrow('服务地址无效。');
    await expect(adapter.personalGrant.refresh(null)).rejects.toThrow('凭据不是 HTTP 请求账号。');
    await expect(
      adapter.personalGrant.invoke('get', null, { url: 'https://a.example.com' }, {})
    ).rejects.toThrow('凭据不是 HTTP 请求账号。');
    await expect(
      adapter.personalGrant.invoke('delete', credential, { url: 'https://api.example.com/x' }, {})
    ).rejects.toThrow('未知的 HTTP 请求操作：delete');
    await expect(adapter.personalGrant.invoke('get', credential, {}, {})).rejects.toThrow(
      'url 必须是非空字符串。'
    );
    await expect(
      adapter.personalGrant.invoke('get', credential, { url: 'https://127.0.0.1/x' }, {})
    ).rejects.toThrow('不能直接调用 IP 地址，请使用服务域名。');
    await expect(
      adapter.personalGrant.invoke(
        'get',
        credential,
        { url: 'https://user:pass@api.example.com/x' },
        {}
      )
    ).rejects.toThrow('地址中不能包含凭据。');
    await expect(
      adapter.personalGrant.invoke(
        'get',
        credential,
        { url: `https://api.example.com/${'a'.repeat(2100)}` },
        {}
      )
    ).rejects.toThrow('地址超过长度上限。');
    await expect(
      adapter.personalGrant.invoke('get', credential, { url: 'https://evil.example.com/x' }, {})
    ).rejects.toThrow(
      '已连接账号仅授权访问 https://api.example.com，不能访问 https://evil.example.com。'
    );
    await expect(
      resolvePublicAddress('api.example.com', async () => [{ address: '127.0.0.1' }])
    ).rejects.toThrow('域名 api.example.com 解析到非公网地址，连接器调用已拒绝。');
    await expect(
      resolvePublicAddress('api.example.com', async () => {
        throw new Error('dns');
      })
    ).rejects.toThrow('域名 api.example.com 无法解析。');
  });

  it('localizes connection service and registry refusals', async () => {
    const tenantId = newEntityId();
    const userId = newEntityId();
    const handle = createInMemoryTestConnector();
    const service = new ConnectionsService({
      resolveAccountId: async (_tenant, user) => user,
      store: new InMemoryCredentialStore(),
      adapters: [handle.adapter]
    });
    expect(() => service.registerAdapter(handle.adapter)).toThrow('连接器定义必须具有唯一标识符。');
    await expect(
      service.connect({
        tenantId,
        userId,
        connectorId: TEST_CONNECTOR_ID,
        visibility: 'personal',
        account: { consentCode: 'pair' },
        reservedConnectionId: 'not-a-uuid'
      })
    ).rejects.toThrow('连接预留标识无效。');
    await expect(service.disconnect(tenantId, userId, 'not-a-uuid')).rejects.toThrow(
      'connectionId 必须是 UUID v7。'
    );
    await expect(
      service.authorizeUse(tenantId, userId, {
        connectorId: TEST_CONNECTOR_ID,
        connectionId: newEntityId(),
        operations: ['echo']
      })
    ).rejects.toThrow('未找到该连接。');
    expect(() => parseLegacyConnectionRecord({}, 'legacy')).toThrow('连接记录格式无效（legacy）。');
    const empty = new ConnectionsService({
      resolveAccountId: async (_tenant, user) => user,
      store: new InMemoryCredentialStore()
    });
    await expect(empty.select(tenantId, userId, TEST_CONNECTOR_ID, ['echo'])).rejects.toThrow(
      '请先连接此服务的账号。'
    );
    service.close();
    expect(() => service.registerAdapter(createInMemoryTestConnector().adapter)).toThrow(
      '连接服务已关闭。'
    );
  });

  it('localizes connection core store validation refusals', async () => {
    const store = new SqlConnectionCoreStore({
      query: async () => ({ rows: [], changes: 0 })
    } as never);
    await expect(
      store.saveApp({
        providerId: 'github',
        appType: 'personal',
        clientType: 'public',
        clientId: 'client',
        tenantId: null,
        redirectUris: []
      })
    ).rejects.toThrow('个人应用需要显式所有者（kind 为 account 或 local-owner，id 为 UUID v7）。');
    await expect(
      store.saveApp({
        providerId: 'github',
        appType: 'product',
        clientType: 'public',
        clientId: 'client',
        tenantId: 'tenant',
        redirectUris: []
      })
    ).rejects.toThrow('产品应用为全局应用：tenantId 必须为 null。');
    await expect(
      store.saveApp({
        providerId: 'github',
        appType: 'enterprise',
        clientType: 'public',
        clientId: 'client',
        tenantId: null,
        redirectUris: []
      })
    ).rejects.toThrow('企业应用需要非空的 tenantId。');
    await expect(
      store.saveApp({
        providerId: 'github',
        appType: 'enterprise',
        clientType: 'public',
        clientId: 'client',
        tenantId: 'tenant',
        redirectUris: [],
        owner: { kind: 'account', id: newEntityId() }
      })
    ).rejects.toMatchObject({
      code: 'connection_core_invalid',
      message: '所有者仅适用于个人应用。'
    });
    await expect(store.claimRefresh('id', 'tenant', 0, 'owner', 'until')).rejects.toThrow(
      '刷新租约无效。'
    );
    await expect(store.claimRevocation('id', '', 'now', 'later')).rejects.toThrow('撤销租约无效。');
  });

  it('localizes session connector selection and resolution refusals', async () => {
    const parsed = sessionConnectorSelectionSchema.safeParse({
      connectorId: 'Bad',
      connectionId: 'not-a-uuid',
      storeInstallationId: 'also-bad',
      operations: ['read']
    });
    expect(parsed.success).toBe(false);
    const messages = parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
    expect(messages).toContain('connectorId 必须是包含小写字母、数字和连字符的标识符。');
    expect(messages).toContain('connectionId 必须是 UUID v7。');
    expect(messages).toContain('storeInstallationId 必须是 UUID v7。');
    const tenantId = newEntityId();
    const userId = newEntityId();
    const principal = {
      tenantId,
      workspaceId: 'default',
      subject: { kind: 'user', id: userId },
      source: 'http-session',
      delegatedBy: null
    };
    await expect(
      resolveSessionConnectors(
        () => null,
        { ...principal, subject: { kind: 'service', id: 'svc' } } as never,
        []
      )
    ).rejects.toThrow('连接器连接只能由用户主体使用。');
    await expect(
      resolveSessionConnectors(() => null, principal as never, [
        {
          connectorId: TEST_CONNECTOR_ID,
          connectionId: newEntityId(),
          storeInstallationId: newEntityId(),
          operations: ['echo']
        }
      ])
    ).rejects.toThrow('安装选择需要已安装绑定解析器。');
    await expect(resolveSessionConnectors(() => null, principal as never, [])).rejects.toThrow(
      '连接器授权服务不可用。'
    );
    const handle = createInMemoryTestConnector();
    const service = new ConnectionsService({
      resolveAccountId: async (_tenant, user) => user,
      store: new InMemoryCredentialStore(),
      adapters: [handle.adapter]
    });
    const facts = await service.connect({
      tenantId,
      userId,
      connectorId: TEST_CONNECTOR_ID,
      visibility: 'personal',
      account: {}
    });
    await expect(
      resolveSessionConnectors(
        () =>
          ({
            authorizeUse: async () => ({
              connectorId: TEST_CONNECTOR_ID,
              connectionId: facts.connectionId,
              ownerAccountId: 'user',
              visibility: 'personal',
              accountLabel: null,
              grantedOperations: ['echo']
            }),
            personalConnectorOf: () => null
          }) as never,
        principal as never,
        [
          {
            connectorId: TEST_CONNECTOR_ID,
            connectionId: facts.connectionId,
            operations: ['echo']
          }
        ]
      )
    ).rejects.toThrow(`当前运行环境未组合连接器 ${TEST_CONNECTOR_ID}。`);
  });

  it('localizes connector and workflow task target refusals', async () => {
    const connector = new ConnectorToolTarget({
      store: {} as never,
      connections: () => null
    });
    await expect(
      connector.invokeTool(
        'connector.test-service.echo',
        {},
        { id: 'run' } as never,
        undefined,
        undefined
      )
    ).rejects.toThrow('缺少原生派发引用。');
    await connector.close();
    const connectorReceipt = await connector.execute({
      attemptId: 'attempt',
      leaseGeneration: 1,
      capabilityId: 'connector.test-service.echo',
      input: {}
    } as never);
    expect(connectorReceipt.error).toMatchObject({
      code: 'connector_unavailable',
      message: '连接器执行目标已关闭。'
    });
    const workflow = new WorkflowTaskTarget({
      store: {} as never,
      subtasks: () => null,
      wake: () => {}
    });
    const workflowReceipt = await workflow.execute({
      attemptId: 'attempt',
      leaseGeneration: 1,
      capabilityId: 'not-workflow',
      input: {}
    } as never);
    expect(workflowReceipt.error).toMatchObject({
      code: 'workflow_task_unavailable',
      message: '该能力不是 workflow.task。'
    });
  });

  it('defines connection and workflow error translations in both locales', () => {
    const zh = JSON.parse(
      readFileSync(resolve(__dirname, '../src/client/shared/locales/zh-CN.json'), 'utf8')
    );
    const en = JSON.parse(
      readFileSync(resolve(__dirname, '../src/client/shared/locales/en-US.json'), 'utf8')
    );
    const codes = [
      'connector_call_invalid',
      'connector_unsealed',
      'connector_invocation_invalid',
      'connector_binding_invalid',
      'connector_user_required',
      'connection_core_invalid',
      'connection_core_conflict',
      'connection_core_not_found',
      'connection_core_unavailable',
      'http_request_invalid_url',
      'http_request_https_required',
      'http_request_dns_failed',
      'http_request_blocked_host',
      'http_request_consent_invalid',
      'http_request_bad_credential',
      'http_request_unknown_operation',
      'http_request_audience_mismatch',
      'http_request_timeout',
      'http_request_canceled',
      'http_request_response_too_large',
      'http_request_failed',
      'workflow_task_unavailable',
      'workflow_task_invocation_invalid',
      'workflow_task_binding_invalid',
      'workflow_task_call_invalid',
      'workflow_nesting_not_allowed',
      'workflow_task_unsealed',
      'workflow_task_user_required',
      'workflow_task_limit_exceeded',
      'workflow_task_timeout'
    ];
    for (const code of codes) {
      expect(zh.errors[code], code).toMatch(CHINESE);
      expect(en.errors[code], code).toBeTruthy();
    }
  });
});

describe('localized model gateway publication, identity and runtime messages', () => {
  const TENANT = 't1';
  const PRINCIPAL = { tenantId: TENANT, userId: 'user-1' };

  function gatewayStack() {
    const keys = new GatewayKeyService(new InMemoryGatewayApiKeyStore(), {
      now: () => new Date('2026-09-19T00:00:00.000Z')
    });
    const access = new GatewayAccess(
      keys,
      new QuotaGuard(
        createInMemoryRateWindows(() => Date.parse('2026-09-19T00:00:00.000Z')),
        () => Date.parse('2026-09-19T00:00:00.000Z')
      )
    );
    return { keys, access };
  }

  it('localizes gateway access authentication, scope and quota refusals', async () => {
    const { keys, access } = gatewayStack();
    await expect(access.authenticate(undefined)).rejects.toMatchObject({
      code: 'gateway_auth_missing',
      message: '需要提供 Bearer 网关 API 密钥。'
    });
    await expect(access.authenticate('Bearer wrong-token')).rejects.toMatchObject({
      code: 'gateway_auth_invalid',
      message: '网关 API 密钥被拒绝。'
    });
    const { token } = await keys.create({
      tenantId: TENANT,
      name: 'machine',
      scopes: { endpoints: ['chat'] }
    });
    const principal = await access.authenticate(`Bearer ${token}`);
    expect(() => access.assertScope(principal, { endpoint: 'embeddings' })).toThrow(
      GatewayAuthError
    );
    expect(() => access.assertScope(principal, { endpoint: 'embeddings' })).toThrow(
      /网关 API 密钥未获授权访问 endpoint/
    );
    await expect(access.consumeQuota(principal, 'rpm', 1, 60_000)).resolves.toBeUndefined();
    await expect(access.consumeQuota(principal, 'rpm', 1, 60_000)).rejects.toMatchObject({
      code: 'gateway_quota_exceeded',
      message: expect.stringMatching(/超出配额，请在 \d+ms 后重试。/)
    });
  });

  it('localizes gateway key service verify, inspect and lifecycle refusals', async () => {
    const { keys } = gatewayStack();
    await expect(keys.verify('not-plausible')).rejects.toMatchObject({
      code: 'gateway_key_invalid',
      message: '网关 API 密钥格式无效。'
    });
    await expect(keys.verify('keeco-sk-' + '0'.repeat(48))).rejects.toMatchObject({
      code: 'gateway_key_invalid',
      message: '未知的网关 API 密钥。'
    });
    await keys.create({ tenantId: TENANT, name: 'key' });
    await expect(keys.inspect(TENANT, 'missing')).rejects.toMatchObject({
      code: 'gateway_key_not_found',
      message: '未找到网关 API 密钥。'
    });
    const store = new InMemoryGatewayApiKeyStore();
    const service = new GatewayKeyService(store, {
      now: () => new Date('2026-09-19T00:00:00.000Z')
    });
    const timed = await service.create({
      tenantId: TENANT,
      name: 'timed',
      expiresAt: '2020-01-01T00:00:00.000Z'
    });
    await expect(service.verify(timed.token)).rejects.toMatchObject({
      code: 'gateway_key_expired',
      message: '网关 API 密钥已过期。'
    });
  });

  it('localizes governed gateway key service refusals', async () => {
    const acct = 'svc-account-1';
    const grants = new Map([
      [
        `${TENANT}/${acct}`,
        {
          ownerUserId: 'owner-1',
          scopes: ['models.read'],
          endpointScope: ['chat'],
          modelScope: ['gpt-x'],
          workspaceScope: [],
          ipAllowlist: []
        }
      ]
    ]);
    const keysStore = new InMemoryGatewayApiKeyStore();
    const audit = new InMemoryGatewayKeyAuditLog();
    const service = new GovernedGatewayKeyService({
      store: new InMemoryGovernedKeyStore(keysStore),
      accounts: {
        read: async ({ tenantId, subjectId }) => grants.get(`${tenantId}/${subjectId}`) ?? null
      },
      permissions: { authorize: async () => 'allow' },
      transactor: new InMemoryGatewayKeyTransactor(keysStore, audit),
      audit,
      now: () => new Date('2026-09-19T00:00:00.000Z')
    });
    const actor = { tenantId: TENANT, userId: 'admin-1' };
    await expect(
      service.create(actor, { serviceAccountId: acct, name: 'key', scopes: ['models.write'] })
    ).rejects.toMatchObject({
      code: 'gateway_key_forbidden',
      message: '请求的作用域超出服务账号授权。'
    });
    const denyService = new GovernedGatewayKeyService({
      store: new InMemoryGovernedKeyStore(keysStore),
      accounts: {
        read: async ({ tenantId, subjectId }) => grants.get(`${tenantId}/${subjectId}`) ?? null
      },
      permissions: { authorize: async () => 'deny' },
      transactor: new InMemoryGatewayKeyTransactor(keysStore, audit),
      audit,
      now: () => new Date('2026-09-19T00:00:00.000Z')
    });
    await expect(
      denyService.create(actor, { serviceAccountId: acct, name: 'key' })
    ).rejects.toMatchObject({
      code: 'gateway_key_forbidden',
      message: '需要 API 管理权限。'
    });
    service.close();
    await expect(
      service.create(actor, { serviceAccountId: acct, name: 'key' })
    ).rejects.toMatchObject({
      code: 'gateway_key_unavailable',
      message: '受管网关密钥服务已关闭。'
    });
  });

  it('localizes provider credential resolution failures', () => {
    const missing = new ProviderCredentialResolver({
      encrypt: () => 'x',
      decrypt: () => 'x'
    });
    expect(() =>
      missing.resolve({
        id: 'p1',
        tenantId: TENANT,
        baseUrl: 'https://x.invalid/v1',
        credentialRef: ''
      })
    ).toThrow('供应商 p1 没有已保存的凭据。');
    const broken = new ProviderCredentialResolver({
      encrypt: () => 'x',
      decrypt: () => {
        throw new SecretsError('secret_decrypt_failed', 'bad');
      }
    });
    expect(() =>
      broken.resolve({
        id: 'p1',
        tenantId: TENANT,
        baseUrl: 'https://x.invalid/v1',
        credentialRef: 'sealed-value'
      })
    ).toThrow('无法打开供应商 p1 的凭据：bad');
  });

  it('localizes descriptor and publication revision validation', async () => {
    expect(() => validateDescriptorCapabilities('bad', [])).toThrow(
      '模型描述符包含不支持或不完整的声明，已保留现有目录数据。'
    );
    const descriptors = new ModelDescriptorRevisionService({
      getDescriptor: async () => null
    } as never);
    await expect(descriptors.read(TENANT, 'descriptor-1')).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '未找到模型描述符。'
    });
    const revisions = new ModelPublicationRevisionService(
      new InMemoryModelCatalogStore(),
      { canUse: async () => true },
      { save: async () => {}, read: async () => null }
    );
    await expect(revisions.resolve(PRINCIPAL, DIGEST)).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '未找到模型发布修订。'
    });
  });

  it('localizes model catalog provider, model, route and grant refusals', async () => {
    const store = new InMemoryModelCatalogStore();
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const service = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({ store, credentials }),
      new TenantScopeModelAccessPolicy(store)
    );
    const actor = { tenantId: TENANT, userId: 'user-1', admin: true };
    const baseProvider = {
      providerKey: 'zai',
      name: 'Z.ai',
      baseUrl: 'https://provider.invalid/v1',
      apiKey: 'synthetic-secret'
    };
    await expect(
      service.createProvider(actor, { ...baseProvider, baseUrl: 'ftp://bad/v1' })
    ).rejects.toMatchObject({
      code: 'modelhub_invalid_request',
      message: '需要提供供应商标识以及不含凭据、查询参数或片段的 HTTP(S) 或 WSS 端点。'
    });
    const provider = await service.createProvider(actor, baseProvider);
    await expect(service.createProvider(actor, baseProvider)).rejects.toMatchObject({
      code: 'modelhub_conflict',
      message: '当前作用域已存在供应商 zai。'
    });
    await expect(service.getProvider(actor, 'missing')).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '未找到供应商 missing。'
    });
    await expect(
      service.updateProvider(actor, provider.id, { baseUrl: 'https://bad credential/v1' })
    ).rejects.toMatchObject({
      code: 'modelhub_invalid_request',
      message: '请输入不含内嵌凭据、查询参数或片段的端点。'
    });
    await expect(
      service.updateProvider(actor, provider.id, { baseUrl: 'https://other-provider.invalid/v1' })
    ).rejects.toMatchObject({
      code: 'modelhub_invalid_request',
      message: '更换连接来源需要提供新的 API Key。'
    });
    await expect(
      service.createModel(actor, {
        providerId: provider.id,
        modelId: '',
        upstreamModelId: ''
      })
    ).rejects.toMatchObject({
      code: 'modelhub_invalid_request',
      message: 'modelId 和 upstreamModelId 为必填项。'
    });
    await expect(
      service.createModel(actor, {
        providerId: 'missing-provider',
        modelId: 'm1',
        upstreamModelId: 'up'
      })
    ).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '当前作用域未找到供应商 missing-provider。'
    });
    const model = await service.createModel(actor, {
      providerId: provider.id,
      modelId: 'm1',
      upstreamModelId: 'up'
    });
    await expect(
      service.createModel(actor, {
        providerId: provider.id,
        modelId: 'm1',
        upstreamModelId: 'up'
      })
    ).rejects.toMatchObject({
      code: 'modelhub_conflict',
      message: '当前作用域已存在模型 m1。'
    });
    await expect(service.getModel(actor, 'missing-model')).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '未找到模型 missing-model。'
    });
    await expect(
      service.updateRoute(actor, 'missing-route', { priority: 1 })
    ).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '未找到路由 missing-route。'
    });
    await expect(service.deleteRoute(actor, 'missing-route')).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '未找到路由 missing-route。'
    });
    await expect(
      service.createGrant(actor, {
        scope: 'tenant',
        subjectId: 'other-tenant',
        modelCatalogId: model.id
      })
    ).rejects.toMatchObject({
      code: 'modelhub_invalid_request',
      message: '租户授权主体必须与操作者所在租户一致。'
    });
    await expect(
      service.createGrant(actor, { scope: 'tenant', subjectId: TENANT, modelCatalogId: 'missing' })
    ).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '未找到模型 missing。'
    });
    const grant = await service.createGrant(actor, {
      scope: 'tenant',
      subjectId: TENANT,
      modelCatalogId: model.id
    });
    await expect(
      service.createGrant(actor, { scope: 'tenant', subjectId: TENANT, modelCatalogId: model.id })
    ).rejects.toMatchObject({
      code: 'modelhub_conflict',
      message: '授权已存在。'
    });
    await expect(service.deleteGrant(actor, 'missing-grant')).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '未找到授权 missing-grant。'
    });
    expect(grant).toBeTruthy();
    await expect(service.setCatalogDefault(actor, 'missing')).rejects.toMatchObject({
      code: 'modelhub_invalid_request',
      message: '默认模型必须是已启用的共享目录模型。'
    });
    const noUser = { tenantId: TENANT, userId: null, admin: true };
    await expect(service.getPreference(noUser, 'personal')).rejects.toMatchObject({
      code: 'modelhub_unauthorized',
      message: '需要已认证的用户。'
    });
    const plain = { tenantId: TENANT, userId: 'user-1', admin: false };
    await expect(
      service.createGrant(plain, { scope: 'tenant', subjectId: TENANT, modelCatalogId: model.id })
    ).rejects.toMatchObject({
      code: 'modelhub_unauthorized',
      message: '需要租户管理员权限。'
    });
  });

  it('localizes model source management and disabled model service refusals', async () => {
    const store = new InMemoryModelCatalogStore();
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const service = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({ store, credentials }),
      new TenantScopeModelAccessPolicy(store)
    );
    const author = {
      tenantId: TENANT,
      userId: 'user-1',
      admin: true,
      sourceAuthor: {
        owner: { kind: 'account' as const, id: 'acct-1' },
        author: { kind: 'account' as const, id: 'acct-1' },
        scope: { tenantId: TENANT, userId: 'user-1' }
      }
    };
    await expect(
      service.createProvider(author, {
        providerKey: 'sourced',
        name: 'Sourced',
        baseUrl: 'https://sourced.invalid/v1',
        apiKey: null
      })
    ).rejects.toMatchObject({
      code: 'modelhub_unavailable',
      message: '模型来源管理暂不可用。'
    });
    const scopedStore = new InMemoryModelCatalogStore();
    const scoped = new ModelCatalogService(
      scopedStore,
      credentials,
      new ProviderProbe({ store: scopedStore, credentials }),
      new TenantScopeModelAccessPolicy(scopedStore)
    );
    const disabledStore = new (class extends InMemoryModelCatalogStore {
      override async getSecurityPolicy() {
        return gatewaySecurityPolicySchema.parse({
          disabledModelServices: ['Model/keeco/deepseek']
        });
      }
    })();
    const disabled = new ModelCatalogService(
      disabledStore,
      credentials,
      new ProviderProbe({ store: disabledStore, credentials }),
      new TenantScopeModelAccessPolicy(disabledStore)
    );
    const actor = { tenantId: 'disabled-tenant', userId: 'user-1', admin: true };
    await expect(
      disabled.createProvider(actor, {
        providerKey: 'deepseek',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'synthetic-secret'
      })
    ).rejects.toMatchObject({
      code: 'model_not_authorized',
      message: '你的组织已停用此地址上的模型服务。'
    });
    expect(scoped).toBeTruthy();
  });

  it('localizes provider probe discovery failures', async () => {
    const store = new InMemoryModelCatalogStore();
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const service = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({
        store,
        credentials,
        fetchImpl: async () => {
          throw new Error('offline');
        }
      }),
      new TenantScopeModelAccessPolicy(store)
    );
    const actor = { tenantId: TENANT, userId: 'user-1', admin: true };
    const provider = await service.createProvider(actor, {
      providerKey: 'unreachable',
      name: 'Unreachable',
      baseUrl: 'https://provider.example.com/v1',
      apiKey: 'synthetic-secret'
    });
    await expect(service.discoverModels(actor, provider.id)).rejects.toMatchObject({
      code: 'modelhub_unavailable',
      message: '供应商端点不可达：provider.example.com'
    });
    const missingService = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({
        store,
        credentials,
        fetchImpl: async () => new Response('', { status: 404 })
      }),
      new TenantScopeModelAccessPolicy(store)
    );
    await expect(missingService.discoverModels(actor, provider.id)).rejects.toMatchObject({
      code: 'modelhub_unavailable',
      message:
        '供应商查询失败：endpoint_missing (404)。 请检查基础 URL 是否包含额外路径（例如 /chat/completions）。'
    });
    await expect(
      service.checkProtocol(actor, provider.id, 'openai.embeddings')
    ).rejects.toMatchObject({
      code: 'modelhub_protocol_unsupported',
      message: '协议 openai.embeddings 没有探测端点。'
    });
  });

  it('localizes model resolver, native binding and binding validation refusals', async () => {
    const store = new InMemoryModelCatalogStore();
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const service = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({ store, credentials }),
      new TenantScopeModelAccessPolicy(store)
    );
    const actor = { tenantId: TENANT, userId: PRINCIPAL.userId, admin: false };
    const policy = new TenantScopeModelAccessPolicy(store);
    const provider = await service.createProvider(actor, {
      providerKey: 'zai',
      name: 'Z.ai',
      baseUrl: 'https://provider.invalid/v1',
      apiKey: 'synthetic-secret'
    });
    const model = await service.createModel(actor, {
      providerId: provider.id,
      modelId: 'm1',
      upstreamModelId: 'up',
      name: 'M1'
    });
    await expect(resolveAuthorizedModel(store, policy, PRINCIPAL, 'missing')).rejects.toMatchObject(
      {
        code: 'modelhub_not_found',
        message: '未找到模型 missing。'
      }
    );
    await expect(
      resolveAuthorizedModel(store, policy, { tenantId: TENANT, userId: 'other' }, model.id)
    ).rejects.toMatchObject({
      code: 'model_not_authorized',
      message: expect.stringMatching(/模型 .* 存在，但当前用户不可用。/)
    });
    await expect(
      resolveAuthorizedModelById(store, policy, PRINCIPAL, 'missing')
    ).rejects.toMatchObject({
      code: 'modelhub_not_found',
      message: '未找到模型。'
    });
    const binding = await resolveAuthorizedModel(store, policy, PRINCIPAL, model.id);
    await expect(
      validateAuthorizedModelBinding(store, policy, PRINCIPAL, binding, ['required-tag'])
    ).rejects.toMatchObject({
      code: 'model_revision_drift',
      message: '所选路由缺少必需的合规标签。'
    });
    await expect(
      validateAuthorizedModelBinding(store, policy, PRINCIPAL, binding)
    ).resolves.toBeUndefined();
    const nativeBinding = await resolveNativeBinding(
      store,
      policy,
      PRINCIPAL,
      `personal/${provider.id}/vendor/model`
    );
    const ownerlessPolicy = {
      subjects: async () => [{ tenantId: TENANT, userId: 'other-user' }],
      canUse: async () => true
    };
    await expect(
      validateNativeBinding(store, ownerlessPolicy, PRINCIPAL, nativeBinding)
    ).rejects.toMatchObject({
      code: 'model_not_authorized',
      message: '个人提供方归属已不可用。'
    });
    await expect(
      currentProviderOrFail(async () => ({ ...provider, rpmLimit: 7 }) as never, {
        provider
      } as never)
    ).rejects.toMatchObject({
      code: 'model_route_unavailable',
      message: `供应商 ${provider.id} 偏离已授权绑定（rpmLimit），模型调用已拒绝（fail closed）。`
    });
    await expect(
      currentProviderOrFail(async () => null, { provider } as never)
    ).rejects.toMatchObject({
      code: 'model_route_unavailable',
      message: `供应商 ${provider.id} 已不存在，模型调用已拒绝（fail closed）。`
    });
    await expect(
      currentProviderOrFail(async () => ({ ...provider, status: 'disabled' }) as never, {
        provider
      } as never)
    ).rejects.toMatchObject({
      code: 'model_route_unavailable',
      message: `供应商 ${provider.id} 未启用，模型调用已拒绝（fail closed）。`
    });
    const logicalBinding = {
      model: { ...model, protocolCapabilities: model.protocolCapabilities ?? null }
    };
    await expect(
      validateLogicalModelBinding(store, policy, PRINCIPAL, logicalBinding as never)
    ).resolves.toBeUndefined();
    await store.updateModel(TENANT, model.id, { maxOutputTokens: 4096 }, PRINCIPAL.userId);
    await expect(
      validateLogicalModelBinding(store, policy, PRINCIPAL, logicalBinding as never)
    ).rejects.toMatchObject({
      code: 'model_revision_drift',
      message: '模型能力在调度前已变更。'
    });
  });

  it('localizes provider model media and protocol route refusals', async () => {
    await expect(
      readProviderMedia(async () => new Response('x', { status: 500 }), 'https://x.invalid/y', 10)
    ).rejects.toMatchObject({
      code: 'provider_invalid_response',
      message: '无法在限制范围内读取供应商媒体。'
    });
    expect(() => readPublicProviderOutput('http://x.invalid/y', 10)).toThrow(
      '供应商输出 URL 无效。'
    );
    await expect(
      createModelProviderFetch({ allowPrivate: false })('http://127.0.0.1/x')
    ).rejects.toMatchObject({
      code: 'provider_permission_denied',
      message: '不允许访问该模型供应商网络地址。'
    });
    await expect(
      createModelProviderFetch({
        allowPrivate: false,
        resolve: async () => {
          throw new Error('dns');
        }
      })('https://no.example.test/x')
    ).rejects.toMatchObject({
      code: 'provider_unreachable',
      message: '模型供应商请求失败。'
    });
    const binding = {
      model: { id: 'model-1', tenantId: TENANT },
      route: { id: 'route-1' }
    } as never;
    await expect(
      readProtocolRouteGraph({ get: async () => ({ graph: { routing: {}, bad: true } }) }, binding)
    ).rejects.toMatchObject({
      code: 'model_route_unavailable',
      message: '模型路由策略无效。'
    });
    const store = new InMemoryModelCatalogStore();
    const policy = new TenantScopeModelAccessPolicy(store);
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const service = new ModelCatalogService(
      store,
      credentials,
      new ProviderProbe({ store, credentials }),
      policy
    );
    const actor = { tenantId: TENANT, userId: PRINCIPAL.userId, admin: false };
    const provider = await service.createProvider(actor, {
      providerKey: 'route-provider',
      name: 'Route provider',
      baseUrl: 'https://route.invalid/v1',
      apiKey: 'synthetic-secret'
    });
    const model = await service.createModel(actor, {
      providerId: provider.id,
      modelId: 'route-model',
      upstreamModelId: 'up',
      name: 'Route model'
    });
    const catalogBinding = await resolveAuthorizedModel(store, policy, PRINCIPAL, model.id);
    await store.updateRoute(TENANT, catalogBinding.route.id, { status: 'disabled' });
    await expect(
      nativeRouteCandidates(
        store,
        catalogBinding,
        { protocol: 'openai.chat', body: {} } as never,
        null
      )
    ).rejects.toMatchObject({
      code: 'model_protocol_mismatch',
      message: '没有原生路由支持所请求的协议。'
    });
    const graph = {
      modelId: model.id,
      protocols: ['openai.chat'],
      edges: [
        { ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat', strategy: 'native' }
      ],
      routing: {
        version: 1 as const,
        strategy: 'priority' as const,
        maxAttempts: 1,
        retryStatuses: [429, 503] as const,
        requiredTags: ['missing-tag'],
        cooldownMs: 0
      }
    };
    await expect(
      nativeRouteCandidates(
        store,
        catalogBinding,
        { protocol: 'openai.chat', body: {} } as never,
        graph as never
      )
    ).rejects.toMatchObject({
      code: 'model_route_unavailable',
      message: '没有已授权的路由支持此请求。'
    });
    expect(() => new NativeRouteScheduler().order([], null)).toThrow('没有就绪的可用模型路由。');
  });

  it('localizes native model call, metering, tracing and content policy refusals', async () => {
    const store = new InMemoryModelCatalogStore();
    const policy = new TenantScopeModelAccessPolicy(store);
    const credentials = new ProviderCredentialResolver(
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const call = createNativeModelCall({ store, policy, credentials });
    await expect(
      call({
        tenantId: TENANT,
        userId: PRINCIPAL.userId,
        modelIdentifier: 'missing',
        request: { protocol: 'unknown.protocol', body: {} }
      } as never)
    ).rejects.toMatchObject({
      code: 'provider_unsupported_protocol',
      message: '不支持的模型操作。'
    });
    await expect(
      call({
        tenantId: TENANT,
        userId: PRINCIPAL.userId,
        modelIdentifier: 'missing',
        request: { protocol: 'openai.embeddings', body: new FormData() }
      } as never)
    ).rejects.toMatchObject({
      code: 'provider_unsupported_protocol',
      message: '嵌入操作需要 JSON 输入。'
    });
    const contentPolicy = gatewaySecurityPolicySchema.parse({
      dlpEnabled: true,
      dlpRules: [{ name: 'r', kind: 'contains', pattern: 'SECRET' }]
    });
    expect(() => checkModelContent(contentPolicy, 'SECRET', 'input')).toThrow(
      '模型内容策略拒绝了本次输入。'
    );
    expect(() => checkModelContent(contentPolicy, 'SECRET', 'output')).toThrow(
      '模型内容策略拒绝了本次输出。'
    );
    await expect(
      readModelContentPolicy(
        {
          getSecurityPolicy: async () => {
            throw new Error('down');
          }
        },
        TENANT
      )
    ).rejects.toMatchObject({
      code: 'model_dlp_policy_unavailable',
      message: '模型内容策略暂不可用。'
    });
    expect(() => gatewaySecurityPolicySchema.parse({ dlpEnabled: true })).toThrow(
      '启用 DLP 需要至少一条受支持的规则。'
    );
    expect(() => gatewaySecurityPolicySchema.parse({ wafEnabled: true })).toThrow(
      '启用 WAF 需要至少一条受支持的规则。'
    );
    const meteredErrors: string[] = [];
    const metered = createMeteredModelClient(
      { id: 'inner', generate: async () => ({ content: '', toolCalls: [] }) },
      {
        record: async () => {
          throw new Error('write failed');
        }
      },
      {
        tenantId: TENANT,
        requestId: 'run:call',
        modelId: 'm1',
        protocol: 'openai.chat'
      },
      { onError: (message) => meteredErrors.push(message) }
    );
    await metered.generate({ transcript: [], tools: [] } as never);
    expect(meteredErrors).toContain('用量计量写入失败，该事件未被记录。');
    const traceErrors: string[] = [];
    const traced = createTracedModelClient(
      { id: 'inner', generate: async () => ({ content: '', toolCalls: [] }) },
      {
        tenantId: TENANT,
        userId: PRINCIPAL.userId,
        requestId: 'run:call',
        modelCatalogId: null,
        modelId: 'm1',
        upstreamModel: null,
        providerId: null,
        providerName: null,
        protocol: 'openai.chat'
      },
      {
        sink: {
          write: async () => {
            throw new Error('write failed');
          }
        },
        onError: (message) => traceErrors.push(message)
      }
    );
    await traced.generate({ transcript: [], tools: [] } as never);
    expect(traceErrors).toContain('请求追踪写入失败，该追踪未被记录。');
  });

  it('localizes identity service account governance refusals', async () => {
    const h = await openIdentityDirectory({ now: () => new Date('2026-09-19T00:00:00.000Z') });
    closers.push(() => h.close());
    const authorization = new IdentityAuthorizationService({
      users: h.users,
      directory: h.directory,
      transactor: h.transactor,
      audit: h.audit,
      now: () => new Date('2026-09-19T00:00:00.000Z')
    });
    const service = new ServiceAccountService({
      store: h.serviceAccounts,
      authorization,
      transactor: h.transactor,
      audit: h.audit,
      now: () => new Date('2026-09-19T00:00:00.000Z')
    });
    await h.seedUser({ id: 'manager', tenantId: TENANT, roles: ['api_admin'] });
    await h.seedUser({ id: 'plain', tenantId: TENANT, roles: ['member'] });
    await expect(
      service.create({ userId: 'plain', tenantId: TENANT }, { tenantId: TENANT, name: 'Bot' })
    ).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'api_manage_required',
      message: '需要 API 管理权限。'
    });
    await expect(
      service.create({ userId: 'manager', tenantId: TENANT }, { tenantId: TENANT, name: '  ' })
    ).rejects.toMatchObject({
      kind: 'invalid',
      code: 'invalid_service_account_request',
      message: '服务账号名称和租户为必填项。'
    });
    await expect(
      service.create(
        { userId: 'manager', tenantId: TENANT },
        { tenantId: 'other-tenant', name: 'Bot' }
      )
    ).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'api_manage_required',
      message: '禁止跨租户管理服务账号。'
    });
    await expect(
      service.update({ userId: 'manager', tenantId: TENANT }, '  ', {
        tenantId: TENANT,
        name: 'Bot'
      })
    ).rejects.toMatchObject({
      kind: 'invalid',
      code: 'invalid_service_account_request',
      message: '服务账号标识为必填项。'
    });
    service.close();
    await expect(
      service.create({ userId: 'manager', tenantId: TENANT }, { tenantId: TENANT, name: 'Bot' })
    ).rejects.toMatchObject({
      kind: 'unavailable',
      code: 'service_closed',
      message: '服务账号服务已关闭。'
    });
  });

  it('localizes skill publication source refusals', async () => {
    const catalog = {
      getSource: async () => ({
        sourceClass: 'developer-tool',
        sourceIdentity: NATIVE_SKILL_PRODUCER,
        publicationHead: { versionId: 'v1', revision: 1 },
        artifact: JSON.stringify({ tenantId: TENANT, revisionId: 'rev-1', pin: {} })
      }),
      getSourceOwner: async () => ({ kind: 'account' as const, id: 'owner-1' }),
      getItem: async () => ({ id: 'item-1', visibility: 'owner' }),
      getVersion: async (_owner: unknown, _item: unknown, versionId: string) => ({
        id: versionId,
        manifest: { schemaVersion: 1 },
        artifactDigest: DIGEST
      })
    };
    const skills = {
      getSkill: async () => ({ id: 's', tenantId: TENANT, creation: undefined }),
      getRevision: async () => ({ skillId: 's', id: 'rev-1' }),
      listRevisions: async () => [],
      readOnly: () => ({})
    };
    const authorit = {
      authorize: async () => true,
      owner: async () => ({ kind: 'account' as const, id: 'owner-1' })
    };
    const source = new SkillPublicationSource(
      catalog as never,
      skills as never,
      {
        capture: async () => ({
          revisionId: 'rev-1',
          skillId: 's',
          sourceDigest: DIGEST,
          revisionDigest: DIGEST,
          manifestDigest: DIGEST,
          entryContentDigest: DIGEST
        }),
        resolveReadOnly: async () => ({
          revisionId: 'rev-1',
          skillId: 's',
          sourceDigest: DIGEST,
          revisionDigest: DIGEST,
          manifestDigest: DIGEST,
          entryContentDigest: DIGEST
        })
      } as never,
      authorit as never
    );
    const owner = { kind: 'local-owner' as const, id: 'owner-1' };
    const principal = {
      kind: 'local-owner' as const,
      ownerId: owner.id,
      deviceId: 'device-1',
      scope: { tenantId: TENANT, userId: 'user-1' },
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: '2026-01-01T00:00:00Z'
      }
    };
    await expect(
      source.authorizeResource(principal as never, TENANT, 's', owner)
    ).rejects.toMatchObject({
      code: 'app_store_admission_denied',
      message: '原始技能归属未得到证明，需要显式迁移。'
    });
    await expect(source.verify({ owner } as never)).rejects.toMatchObject({
      code: 'app_store_admission_denied',
      message: '缺少技能发布固定信息。'
    });
    const catalogExternal = {
      ...catalog,
      getSource: async () => ({
        sourceClass: 'external',
        sourceIdentity: NATIVE_SKILL_PRODUCER,
        publicationHead: { versionId: 'v1', revision: 1 },
        artifact: JSON.stringify({
          tenantId: TENANT,
          revisionId: 'rev-1',
          pin: { revisionDigest: DIGEST }
        })
      })
    };
    const external = new SkillPublicationSource(
      catalogExternal as never,
      skills as never,
      {
        capture: async () => ({
          revisionId: 'rev-1',
          skillId: 's',
          sourceDigest: DIGEST,
          revisionDigest: DIGEST,
          manifestDigest: DIGEST,
          entryContentDigest: DIGEST
        }),
        resolveReadOnly: async () => ({
          revisionId: 'rev-1',
          skillId: 's',
          sourceDigest: DIGEST,
          revisionDigest: DIGEST,
          manifestDigest: DIGEST,
          entryContentDigest: DIGEST
        })
      } as never,
      authorit as never
    );
    await expect(
      external.revalidate(owner as never, [{ itemId: 'item-1', versionId: 'v1' }])
    ).rejects.toMatchObject({
      code: 'app_store_admission_denied',
      message: '技能来源已不再符合条件。'
    });
    await expect(
      external.publish({
        principal: principal as never,
        owner: owner as never,
        tenantId: TENANT,
        revisionId: 'rev-1',
        idempotencyKey: 'key',
        visibility: 'owner'
      })
    ).rejects.toMatchObject({
      code: 'app_store_admission_denied'
    });
  });

  it('localizes model publication source refusals', async () => {
    const catalog = {
      findSource: async () => null,
      getSource: async () => null,
      getSourceOwner: async () => ({ kind: 'account' as const, id: 'owner-1' }),
      getItem: async () => ({ id: 'item-1', visibility: 'owner' }),
      getVersion: async (_owner: unknown, _item: unknown, versionId: string) => ({
        id: versionId,
        manifest: { schemaVersion: 1 },
        artifactDigest: DIGEST
      })
    };
    const descriptors = {
      read: async () => ({
        id: 'rev-1',
        tenantId: TENANT,
        modelId: 'model-1',
        digest: DIGEST,
        owner: { kind: 'local-owner', id: 'owner-1' },
        publicDescriptor: { name: 'N', description: '', protocols: [] }
      }),
      resolve: async () => ({
        id: 'rev-1',
        tenantId: TENANT,
        modelId: 'model-1',
        digest: DIGEST,
        owner: { kind: 'local-owner', id: 'owner-1' },
        publicDescriptor: { name: 'N', description: '', protocols: [] }
      }),
      originalOwner: async () => ({ kind: 'local-owner', id: 'owner-1' })
    };
    const source = new ModelPublicationSource(catalog as never, descriptors as never, {
      authorize: async () => true,
      ownerAvailable: async () => false
    });
    const owner = { kind: 'local-owner' as const, id: 'owner-1' };
    const principal = {
      kind: 'local-owner' as const,
      ownerId: owner.id,
      deviceId: 'device-1',
      scope: { tenantId: TENANT, userId: 'user-1' },
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: '2026-01-01T00:00:00Z'
      }
    };
    await expect(
      source.publish({
        principal: principal as never,
        owner: owner as never,
        tenantId: TENANT,
        modelId: 'model-1',
        descriptorRevisionId: 'rev-1',
        idempotencyKey: 'key',
        visibility: 'owner'
      })
    ).rejects.toMatchObject({
      code: 'app_store_admission_denied',
      message: '原始模型资源所有者不可用。'
    });
    const external = new ModelPublicationSource(
      {
        ...catalog,
        getSource: async () => ({
          sourceClass: 'external',
          sourceIdentity: MODEL_DESCRIPTOR_PRODUCER,
          publicationHead: { versionId: 'v1', revision: 1 },
          artifact: JSON.stringify({
            tenantId: TENANT,
            descriptorRevisionId: 'rev-1',
            pin: { revisionDigest: DIGEST }
          })
        })
      } as never,
      descriptors as never,
      { authorize: async () => true, ownerAvailable: async () => true }
    );
    await expect(
      external.revalidate(owner as never, [{ itemId: 'item-1', versionId: 'v1' }])
    ).rejects.toMatchObject({
      code: 'app_store_admission_denied',
      message: '模型来源已不再符合条件。'
    });
  });

  it('localizes workflow plan guards, pin authority and store authority refusals', async () => {
    expect(() => compileSealedPlan({ legacy: 'x' })).toThrow(
      '已封存的规范定义不是可执行的图定义（旧版规格不可执行）。'
    );
    expect(() =>
      assertExecutableGraphPlan({
        definition: {
          graph: { nodes: [] },
          dependencyRequirements: []
        },
        requiredNodeKinds: ['SubWorkflow']
      } as never)
    ).toThrow('图声明了此运行时无法执行的端口节点类型 SubWorkflow。');
    expect(() =>
      assertExecutableGraphPlan({
        definition: {
          graph: {
            nodes: [
              {
                id: 'n1',
                kind: 'HumanApproval',
                config: { humanApproval: { approverUserIds: [] } }
              }
            ]
          },
          dependencyRequirements: []
        },
        requiredNodeKinds: []
      } as never)
    ).toThrow('审批节点 n1 需要显式指定审批人。');
    expect(() =>
      assertExecutableGraphPlan({
        definition: {
          graph: { nodes: [] },
          dependencyRequirements: [
            { id: 'dep', kind: 'model', revisionDigest: `sha256:${'0'.repeat(64)}` }
          ]
        },
        requiredNodeKinds: []
      } as never)
    ).toThrow('模型依赖 dep 携带了占位修订摘要。');
    const authority = new WorkflowAgentPinAuthority({
      store: {
        getInstallation: async () => null,
        getWorkflowDebugRevision: async () => null,
        getWorkflowRuntimeRevision: async () => null,
        listWorkflowReleases: async () => []
      } as never,
      models: new InMemoryModelCatalogStore()
    });
    await expect(
      authority.resolveInstalledRelease({
        tenantId: TENANT,
        agentId: 'missing',
        pinned: { storeInstallation: true }
      } as never)
    ).rejects.toMatchObject({
      code: 'agent_installation_not_found',
      message: '已安装 Agent 的授权不可用。'
    });
    await expect(
      authority.resolveInstalledRelease({ tenantId: TENANT, agentId: 'missing' })
    ).rejects.toMatchObject({
      code: 'agent_installation_not_found',
      message: '已封存的工作流运行时修订不可用。'
    });
    await expect(
      authority.admitLatestProduction({ tenantId: TENANT, workflowId: 'wf-1' })
    ).rejects.toMatchObject({
      code: 'agent_installation_not_found',
      message: '该工作流当前没有可执行的已发布运行时修订。'
    });
    const runtime = new WorkflowRuntime({
      platform: { getWorkflowRuntimeRevision: async () => null } as never,
      executions: {} as never,
      graph: {} as never,
      models: {} as never,
      runs: {} as never,
      workspaceId: 'ws-1',
      workerId: 'worker-1'
    });
    expect(runtime).toBeTruthy();
  });

  it('localizes store publication and local model authority refusals', async () => {
    const ownerId = newEntityId();
    const tenantId = newEntityId();
    const userId = newEntityId();
    const principal = {
      kind: 'local-owner' as const,
      ownerId,
      deviceId: newEntityId(),
      scope: { tenantId, userId },
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: new Date().toISOString()
      }
    };
    const services = {
      management: { resolveOwner: async () => ({ kind: 'local-owner' as const, id: ownerId }) }
    };
    const source = { authorizeResource: async () => {}, publish: async () => ({}) };
    const store = { listReleases: async () => [] };
    const publisher = agentStorePublisher(
      source as never,
      store as never,
      {} as never,
      services as never,
      () => services as never
    );
    const request = {
      localActor: { tenantId, userId, ownerId },
      keecoPrincipal: principal,
      body: {},
      query: {}
    } as never;
    await expect(
      publisher(request, {
        tenantId,
        agentId: newEntityId(),
        revisionId: newEntityId(),
        channel: 'stable',
        audience: 'private',
        actor: userId
      } as never)
    ).rejects.toMatchObject({
      code: 'agent_admission_forbidden',
      message: '个人使用版本不能发布到应用商店。'
    });
    const authority = localModelStoreAuthority(async () => null);
    await expect(
      authority.author(request, {
        tenantId,
        userId,
        admin: false,
        managementScope: 'own'
      } as never)
    ).rejects.toMatchObject({
      code: 'modelhub_unauthorized',
      message: '需要当前有效的模型管理权限。'
    });
  });
});

describe('localized device host messages', () => {
  const capabilities: DeviceCapabilities = {
    collect: ['heart_rate'],
    actions: ['buzzer'],
    streams: ['heart_rate'],
    limits: {
      maxCollectWindowMs: 10_000,
      maxSamples: 32,
      maxBufferedEvents: 4,
      maxBufferTtlMs: 60_000,
      maxActionsPerMinute: 1
    }
  };
  const request = (op: string, fields: Record<string, unknown> = {}) => ({
    v: 1,
    id: `req-${op.replace('.', '-')}`,
    op,
    ...fields
  });
  const hello = () =>
    request('hello', {
      deviceId: 'band-001',
      token: 'pairing-token-0123456789',
      device: { model: 'Band', firmware: '1.0.0' }
    });
  const session = (overrides: Partial<DeviceCapabilities> = {}) =>
    new DeviceSession({
      capabilities: { ...capabilities, ...overrides },
      pairing: { verify: (id, token) => id === 'band-001' && token === 'pairing-token-0123456789' },
      sensors: { read: async () => [] },
      actions: { execute: async () => ({ ok: true }) },
      now: () => 1_000_000
    });
  const ready = async (s: DeviceSession) => {
    await s.handle(hello() as never);
    await s.handle(request('negotiate') as never);
  };
  const message = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('expected rejection');
  };

  it('localizes protocol line parsing and request shape failures', () => {
    const cases: Array<[string, RegExp]> = [
      ['not json', /有效的 JSON/],
      ['[]', /必须是 JSON 对象/],
      ['{"v":2}', /协议版本必须为 1/],
      ['{"v":1,"op":"nope","id":"req-1"}', /不允许该操作/],
      ['{"v":1,"op":"hello"}', /请求 id 缺失或格式无效/],
      ['{"v":1,"op":"hello","id":"req-1"}', /字段 "deviceId" 必须是非空字符串/],
      [
        '{"v":1,"op":"hello","id":"req-1","deviceId":"band-001","token":"pairing-token-0123456789","device":"x"}',
        /字段 "device" 必须是对象/
      ],
      [
        '{"v":1,"op":"hello","id":"req-1","deviceId":"BAD ID","token":"pairing-token-0123456789","device":{}}',
        /设备身份格式无效/
      ],
      ['{"v":1,"op":"negotiate","id":"req-1","limits":[]}', /字段 "limits" 必须是对象/],
      ['{"v":1,"op":"collect","id":"req-1","sensor":"heart_rate"}', /字段 "windowMs" 必须是有限数/],
      ['{"v":1,"op":"buffer.flush","id":"req-1","max":"x"}', /字段 "max" 必须是有限数/]
    ];
    for (const [line, pattern] of cases) {
      expect(() => parseDeviceLine(line)).toThrow(pattern);
      expect(() => parseDeviceLine(line)).toThrow(CHINESE);
    }
    expect(parseDeviceLine('x'.repeat(64), 16)).toBeNull();
  });

  it('localizes session handshake, capability and parameter failures', async () => {
    const revoked = session();
    revoked.revoke();
    expect(await message(revoked.handle(hello() as never))).toBe('设备会话已关闭。');

    const unknown = session();
    expect(await message(unknown.handle(request('nope') as never))).toBe('此通道不允许该操作。');
    expect(await message(unknown.handle(request('negotiate') as never))).toBe(
      '必须先完成 hello 握手。'
    );
    expect(
      await message(
        unknown.handle(
          request('hello', {
            deviceId: 'band-001',
            token: 'short',
            device: { model: 'Band' }
          }) as never
        )
      )
    ).toBe('设备身份或凭据格式无效。');
    expect(
      await message(
        unknown.handle(
          request('hello', {
            deviceId: 'band-001',
            token: 'pairing-token-0123456789',
            device: null
          }) as never
        )
      )
    ).toBe('缺少设备信息。');

    const rejected = session();
    expect(
      await message(
        rejected.handle(
          request('hello', {
            deviceId: 'band-001',
            token: 'wrong-token-00000000',
            device: { model: 'Band' }
          }) as never
        )
      )
    ).toBe('配对凭据被拒绝。');

    const s = session();
    await s.handle(hello() as never);
    expect(await message(s.handle(hello() as never))).toBe('hello 握手已完成。');
    expect(
      await message(s.handle(request('collect', { sensor: 'heart_rate', windowMs: 1000 }) as never))
    ).toBe('请先协商能力再使用设备。');
    await s.handle(request('negotiate') as never);
    expect(await message(s.handle(request('negotiate') as never))).toBe('能力已完成协商。');
    expect(
      await message(s.handle(request('collect', { sensor: 'camera', windowMs: 1000 }) as never))
    ).toBe('此设备未声明所请求的传感器。');
    expect(
      await message(s.handle(request('collect', { sensor: 'heart_rate', windowMs: 0 }) as never))
    ).toBe('windowMs 必须是正数。');
    expect(
      await message(
        s.handle(
          request('collect', { sensor: 'heart_rate', windowMs: 1000, maxSamples: 0 }) as never
        )
      )
    ).toBe('maxSamples 必须是正整数。');
    expect(
      await message(s.handle(request('action', { action: 'laser', params: {} }) as never))
    ).toBe('此设备未声明所请求的操作。');
    expect(
      await s.handle(request('action', { action: 'buzzer', params: {} }) as never)
    ).toMatchObject({ accepted: true });
    expect(
      await message(s.handle(request('action', { action: 'buzzer', params: {} }) as never))
    ).toBe('此设备的操作频率已达上限。');

    const p = session();
    await ready(p);
    const tooMany = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`k${index}`, 1]));
    expect(
      await message(p.handle(request('action', { action: 'buzzer', params: tooMany }) as never))
    ).toBe('操作参数过多。');
    expect(
      await message(
        p.handle(request('action', { action: 'buzzer', params: { 'bad-key': 1 } }) as never)
      )
    ).toBe('操作参数名必须是简单标识符。');
    expect(
      await message(
        p.handle(
          request('action', { action: 'buzzer', params: { level: { nested: true } } }) as never
        )
      )
    ).toBe('操作参数值必须是字符串、数字或布尔值。');
    expect(
      await message(
        p.handle(
          request('action', { action: 'buzzer', params: { level: 'x'.repeat(513) } }) as never
        )
      )
    ).toBe('操作参数过长。');
    expect(
      await message(
        p.handle(request('action', { action: 'buzzer', params: { level: Number.NaN } }) as never)
      )
    ).toBe('操作参数数值必须是有限数。');
    expect(await message(p.handle(request('buffer.flush', { max: 0 }) as never))).toBe(
      'max 必须是正整数。'
    );
  });

  it('localizes reply framing and host capability declarations', async () => {
    const s = session();
    const oversized = await s.receive('x'.repeat(32 * 1024 + 1));
    expect(oversized.reply).toMatchObject({
      ok: false,
      error: { code: 'device_line_too_large', message: '请求行超出通道上限。' }
    });
    const malformed = await s.receive('not json');
    expect(malformed.reply).toMatchObject({
      ok: false,
      error: { code: 'device_json_invalid', message: '请求不是有效的 JSON。' }
    });
    expect(malformed.close).toBe(true);

    expect(() => assertDeviceCapabilities({ ...capabilities, collect: [] })).toThrow(
      '设备宿主必须声明至少一个传感器。'
    );
    expect(() =>
      assertDeviceCapabilities({
        ...capabilities,
        limits: { ...capabilities.limits, maxSamples: 10_000 }
      })
    ).toThrow('设备上限 maxSamples 必须为正数且不超过硬上限。');
  });

  it('localizes gateway link bounds and event sequencer guards', () => {
    const linkSession = session();
    expect(() => attachGatewayLink(linkSession, { send: () => {}, maxFrameBytes: 0 })).toThrow(
      'maxFrameBytes 必须是正的安全整数。'
    );
    expect(() => attachGatewayLink(linkSession, { send: () => {}, maxPendingFrames: 0 })).toThrow(
      'maxPendingFrames 必须是正的安全整数。'
    );
    const replies: string[] = [];
    const bounded = attachGatewayLink(linkSession, {
      send: (frame) => {
        replies.push(frame);
      },
      maxPendingFrames: 1
    });
    bounded.receiveFrame(
      `${JSON.stringify(request('buffer.status'))}\n${JSON.stringify(request('buffer.status'))}\n`
    );
    const limit = JSON.parse(replies[0]!) as { error: { code: string; message: string } };
    expect(limit.error).toEqual({
      code: 'device_limit_exceeded',
      message: '待处理请求队列超出上限。'
    });
    expect(bounded.closed).toBe(true);

    const lineReplies: string[] = [];
    const large = attachGatewayLink(session(), {
      send: (frame) => {
        lineReplies.push(frame);
      },
      maxFrameBytes: 8
    });
    large.receiveFrame('{"v":1,"op":"buffer.status"}\n');
    expect(JSON.parse(lineReplies[0]!)).toMatchObject({
      error: { code: 'device_line_too_large', message: '请求行超出通道上限。' }
    });

    expect(() => new DeviceEventSequencer({} as never)).toThrow(
      'DeviceEventSequencer 需要一个 release() 接收器。'
    );
    expect(() => new DeviceEventSequencer({ release: () => {}, maxDelayMs: 0 })).toThrow(
      'maxDelayMs 必须是正数。'
    );
  });

  it('localizes host server options and loopback restriction', async () => {
    const options = {
      capabilities,
      pairing: { verify: () => false },
      sensors: { read: async () => [] },
      actions: { execute: async () => ({ ok: true }) },
      transport: { port: 0 }
    };
    await expect(DeviceHostServer.start({ ...options, maxLineBytes: 0 })).rejects.toThrow(
      'maxLineBytes 必须是正的安全整数。'
    );
    await expect(DeviceHostServer.start({ ...options, maxPendingRequests: 0 })).rejects.toThrow(
      'maxPendingRequests 必须是正的安全整数。'
    );
    await expect(
      DeviceHostServer.start({ ...options, transport: { host: '0.0.0.0', port: 0 } })
    ).rejects.toThrow('设备宿主只监听回环地址。');
  });
});

describe('localized edge sync messages', () => {
  const scope = {
    tenantId: 't-1',
    principal: { type: 'user' as const, id: 'u-1' },
    resourceKind: 'session' as const,
    resourceId: ''
  };
  const highWater = { value: 'w-1', committedAt: '2026-10-17T00:00:00.000Z' };
  const entry = {
    requestKey: 'k-1',
    resourceId: 'res-1',
    operation: 'upsert' as const,
    payload: {},
    createdAt: '2026-10-17T00:00:00.000Z'
  };
  const outbox = (response: unknown) => {
    const store = new InMemorySyncOutboxStore();
    return new SyncOutbox({
      transport: { post: async () => response },
      scope,
      store
    });
  };
  const replica = (responses: unknown[], maxPages?: number) => {
    let next = 0;
    return new SyncReplica({
      transport: {
        post: async () => {
          const value = responses[next];
          next += 1;
          return value;
        }
      },
      scope,
      checkpointId: 'ckpt-1',
      apply: async () => {},
      ...(maxPages === undefined ? {} : { maxPages })
    });
  };
  const status = (hasCursor: boolean, cursor: string | null) => ({
    scope,
    checkpointId: 'ckpt-1',
    hasCursor,
    cursor,
    authorizationGeneration: '1',
    pendingIntents: 0,
    tombstones: 0
  });
  const snapshotPage = (complete: boolean, nextCursor: string | null) => ({
    snapshotId: 's-1',
    items: [],
    position: 'p-1',
    highWater,
    nextCursor,
    complete
  });

  it('localizes outbox entry and response validation', async () => {
    const box = outbox({});
    await expect(box.append({ ...entry, requestKey: '' })).rejects.toMatchObject({
      code: 'invalid_entry',
      message: 'requestKey 不能为空。'
    });
    await box.append(entry);
    await expect(box.flush()).rejects.toMatchObject({
      code: 'invalid_response',
      message: '意图入队未通过校验。'
    });
    await expect(box.recover('k-1')).rejects.toMatchObject({
      code: 'invalid_response',
      message: '重连未通过校验。'
    });
  });

  it('localizes replica status, baseline, incremental and transport failures', async () => {
    await expect(replica([{}]).status()).rejects.toThrow('状态响应未通过校验。');
    await expect(replica([status(true, null)]).pull()).rejects.toThrow(
      'hasCursor 已置位但没有已存储的游标。'
    );
    await expect(replica([status(false, null), {}]).pull()).rejects.toThrow('快照分页未通过校验。');
    await expect(replica([status(false, null), snapshotPage(true, null)]).pull()).rejects.toThrow(
      '快照结束页缺少基线游标。'
    );
    await expect(replica([status(false, null), snapshotPage(false, null)]).pull()).rejects.toThrow(
      '快照分页缺少后续游标。'
    );
    await expect(
      replica(
        [status(false, null), snapshotPage(false, 'c-1'), snapshotPage(false, 'c-2')],
        2
      ).pull()
    ).rejects.toThrow('快照超出分页预算。');
    await expect(
      replica([status(false, null), snapshotPage(true, 'base'), { result: 'stale' }]).pull()
    ).rejects.toThrow('检查点基线已被并发提交。');
    await expect(
      replica([status(false, null), snapshotPage(true, 'base'), {}]).pull()
    ).rejects.toThrow('基线提交确认未通过校验。');
    await expect(
      replica([
        status(true, 'c-1'),
        {
          fromCursor: 'c-1',
          changes: [{ kind: 'upsert', resourceId: 'r-1', version: '1', digest: null, item: {} }],
          nextCursor: null,
          hasMore: false,
          highWater
        }
      ]).pull()
    ).rejects.toThrow('增量变更缺少推进游标。');
    await expect(replica([{ error: { code: 'sync_gap' } }]).status()).rejects.toMatchObject({
      code: 'server_refused',
      serverCode: 'sync_gap',
      message: '服务器拒绝了同步请求。'
    });
    const failing = new SyncReplica({
      transport: {
        post: async () => {
          throw 'offline';
        }
      },
      scope,
      checkpointId: 'ckpt-1',
      apply: async () => {}
    });
    await expect(failing.status()).rejects.toMatchObject({
      code: 'transport_failed',
      message: '同步传输失败。'
    });
  });
});

describe('localized document messages', () => {
  const actor = { tenantId: 't-1', userId: 'u-1' };
  const digest = 'a'.repeat(64);
  const revision = (version: number, content = Buffer.from(`v${version}`)) => ({
    id: 'doc-1',
    version,
    content,
    digest: documentDigest(content),
    format: 'text' as const,
    sourceName: 'doc.txt'
  });

  it('localizes store validation, missing documents and idempotency conflicts', async () => {
    const store = new InMemoryDocumentStore();
    await expect(store.readDocument(actor, 'doc-1', 0)).rejects.toMatchObject({
      code: 'document_not_found',
      message: 'document：未找到文档。'
    });
    await expect(
      store.readDocument({ tenantId: '', userId: 'u-1' }, 'doc-1', 0)
    ).rejects.toMatchObject({
      code: 'document_invalid',
      message: 'document：请求无效。'
    });
    await expect(store.resolveIdentity(actor, 'not-a-digest', 'doc-1')).rejects.toMatchObject({
      code: 'document_invalid',
      message: 'document：身份绑定无效。'
    });
    await store.commitBatch(actor, 'doc-1', {
      expectedVersion: 0,
      revision: revision(1),
      proposals: [],
      receipt: { key: 'k-1', digest, response: { ok: true } }
    });
    await expect(
      store.commitBatch(actor, 'doc-1', {
        expectedVersion: 1,
        revision: revision(2),
        proposals: [],
        receipt: { key: 'k-1', digest: 'b'.repeat(64), response: { ok: true } }
      })
    ).rejects.toMatchObject({
      code: 'document_idempotency_conflict',
      message: 'document：幂等键被用于不同输入。'
    });
    await expect(
      store.commitBatch(actor, 'doc-1', {
        expectedVersion: 5,
        revision: null,
        proposals: [],
        receipt: { key: 'k-2', digest, response: { ok: true } }
      })
    ).rejects.toMatchObject({
      code: 'document_version_conflict',
      message: 'document：版本冲突。'
    });
    await expect(store.readRevisionMetadata(actor, 'doc-1', 0)).rejects.toMatchObject({
      code: 'document_invalid',
      message: 'document：请求无效。'
    });
    await expect(store.readReceipt(actor, 'doc-1', 'missing')).rejects.toMatchObject({
      code: 'document_not_found',
      message: 'document：未找到文档。'
    });
  });

  it('localizes host token construction, scope and permission failures', async () => {
    expect(() => new HostTokenSigner('short', 1000)).toThrow(CHINESE);
    const signer = new HostTokenSigner('k'.repeat(16), 60_000);
    expect(() => signer.resolveHostToken('bad')).toThrow('宿主令牌无效或已过期。');
    expect(() => signer.resolveHostToken('a.b')).toThrow('宿主令牌无效或已过期。');
    const base = {
      actor,
      installationId: 'i-1',
      turnId: 'turn-1',
      callId: 'call-1',
      operation: 'create',
      effect: 'write',
      idempotencyKey: 'idem-1',
      arguments: '{}',
      grants: []
    };
    await expect(signer.issueInvocation(base)).rejects.toMatchObject({
      code: 'document_invalid',
      message: '宿主令牌：创建文档需要文档权限。'
    });
    const withStore = new HostTokenSigner('k'.repeat(16), 60_000, {
      store: new InMemoryDocumentStore()
    });
    await expect(
      withStore.issueInvocation({
        ...base,
        operation: 'open',
        arguments: JSON.stringify({ attachmentId: 'a-1' })
      })
    ).rejects.toMatchObject({
      code: 'document_invalid',
      message: '宿主令牌：导入需要附件权限。'
    });
    await expect(withStore.issueInvocation({ ...base, arguments: '[]' })).rejects.toMatchObject({
      code: 'document_invalid',
      message: '宿主令牌无效或已过期。'
    });
  });

  it('localizes handoff snapshots, content references, aliases and legacy history', async () => {
    expect(() => documentHandoffState(actor, 'doc-1', 'not json')).toThrow(
      'document：交接快照无效。'
    );
    expect(() => documentHandoffState(actor, 'doc-1', '{}')).toThrow('document：交接快照无效。');
    const content = new DocumentContentStore({
      get: async () => null,
      put: async () => undefined
    });
    await expect(
      content.get(actor, 'doc-1', {
        storage: 'document-object-v1',
        key: 'wrong',
        digest,
        bytes: 1
      })
    ).rejects.toMatchObject({ code: 'document_invalid', message: 'document：内容引用无效。' });
    await expect(
      content.get(actor, 'doc-1', {
        storage: 'document-object-v1',
        key: `documents/v1/${documentDigest(new TextEncoder().encode(JSON.stringify([actor.tenantId, actor.userId, 'doc-1'])))}/${digest}`,
        digest,
        bytes: 1
      })
    ).rejects.toMatchObject({
      code: 'document_invalid',
      message: 'document：文件缺失或完整性校验失败。'
    });
    expect(() =>
      identityAliases(
        { aliasDigest: digest, legacyDocumentId: 'doc-1' },
        Array.from({ length: 16 }, () => ({ aliasDigest: digest, legacyDocumentId: 'doc-1' }))
      )
    ).toThrow('document：身份别名过多。');
    expect(() => identityAliases({ aliasDigest: 'bad', legacyDocumentId: 'doc-1' }, [])).toThrow(
      'document：身份绑定无效。'
    );
    expect(() =>
      identityAliases({ aliasDigest: digest, legacyDocumentId: 'doc-1' }, [
        { aliasDigest: digest, legacyDocumentId: 'doc-2' }
      ])
    ).toThrow('document：身份别名不一致。');
    expect(() =>
      legacyDocumentHistory(
        JSON.stringify({ revisions: [], revisionTimes: [], proposals: [], receipts: null }),
        actor,
        'doc-1'
      )
    ).toThrow('document：已存储的回执索引无效。');
    expect(new InvocationError('save', new Error('boom')).message).toBe(
      'document：调用 save 失败：boom'
    );
    expect(new InvocationError('save').message).toBe('document：调用 save 失败');
    expect(documentDigest(Buffer.from('x'))).toMatch(/^[0-9a-f]{64}$/);
    expect(zeroInvocationScope().operation).toBe('');
  });
});

describe('localized contract and office messages', () => {
  it('localizes capability index, catalog ranking, localization and utf8 validation', () => {
    expect(() => createCapabilityIndex([{ name: ' ', owner: 'o', description: '' }])).toThrow(
      '缺少能力名称或所有者。'
    );
    expect(() =>
      createCapabilityIndex([
        { name: 'a', owner: 'o', description: '' },
        { name: 'a', owner: 'o', description: '' }
      ])
    ).toThrow('能力名称重复。');
    const index = createCapabilityIndex([{ name: 'a', owner: 'o', description: 'd' }]);
    expect(() =>
      index.route('q', {
        minScore: -1,
        minOwnerShare: 0,
        topK: 1,
        maxTools: 1,
        maxBytes: 1
      })
    ).toThrow('能力路由配置无效。');
    expect(() => createSessionCatalogRanker({ maxBytes: -1 })).toThrow('目录索引预算无效。');
    expect(() => assetLocalization(123)).toThrow('资源元数据必须是对象。');
    expect(() => readGatewayKeyTransferCode(`keeco-api-key:${'x'.repeat(1600)}`)).toThrow(
      '网关密钥转移无效。'
    );
    const decoder = createUtf8StreamDecoder({ fatal: true });
    expect(() => decoder.push(new Uint8Array([0xff]))).toThrow('编码数据不是有效的 UTF-8。');
  });

  it('localizes model schema, profile bundle and model service registration failures', () => {
    expect(() => assertModelOperationSchema({ type: 'string' })).toThrow('需要对象类型的 schema。');
    expect(() => assertModelOperationSchema({ type: 'object', required: ['missing'] })).toThrow(
      '未知的必需字段。'
    );
    expect(() =>
      assertModelOperationSchema({
        type: 'object',
        properties: { a: { type: 'string', minLength: 5, maxLength: 1 } }
      })
    ).toThrow('schema 边界无效。');
    expect(() =>
      assertModelOperationSchema({
        type: 'object',
        properties: { a: { type: 'string', enum: [1] } }
      })
    ).toThrow('枚举成员无效。');
    expect(() => profileBundlePackageName('not a selection')).toThrow('Profile Bundle 选择无效。');
    const manifest = {
      name: '@scope/pkg',
      version: '1.0.0',
      exports: { './sub/package.json': './sub/package.json' }
    };
    expect(() => profileBundleManifestPath('@other/pkg', manifest)).toThrow(
      'Profile 选择不属于固定的包。'
    );
    expect(() =>
      profileBundleManifestPath('@scope/pkg/sub', {
        name: '@scope/pkg',
        version: '1.0.0',
        exports: { './sub/package.json': './sub/other.txt' }
      })
    ).toThrow('需要导出的 Bundle 清单。');
    expect(() => parsePluginPackageMetadata([])).toThrow('package.json 必须是对象。');
    expect(() =>
      parsePluginPackageMetadata(Object.assign(Object.create({ inherited: true }), { name: 'pkg' }))
    ).toThrow('package.json 必须是普通对象。');
    const registration = (id: string) => ({
      service: {
        id,
        name: id,
        title: id,
        version: '1.0.0',
        digest: 'sha256:' + 'a'.repeat(64),
        source: 'installed' as const,
        endpoints: [],
        modelQueries: [],
        usageQueries: []
      },
      routes: []
    });
    expect(() => new ModelServiceCatalog([registration('dup'), registration('dup')])).toThrow(
      '模型服务重复注册。'
    );
    expect(() =>
      modelServiceDirectory.configure('tenant-x', {
        builtin: modelServiceDirectory.builtin()
      })
    ).toThrow('服务器范围使用了宿主内置的服务。');
  });

  it('localizes office review scope messages', () => {
    const error = reviewScope();
    expect(error).toBeInstanceOf(OfficeServiceError);
    expect(error.code).toBe('review_scope_denied');
    expect(error.message).toBe('office：操作超出人工审阅范围。');
    expect(reviewScope('自定义范围。').message).toBe('自定义范围。');
  });
});

describe('localized plugin composition messages', () => {
  it('localizes session validation, provider and stdio collisions', () => {
    expect(() => validateSessionTool('office.use', {})).toThrow('office：必须提供 operation。');
    expect(() => optionalProvider([1, 2], 'cap')).toThrow('重复的提供者：cap');
    expect(optionalProvider([1], 'cap')).toBe(1);
    const provider = { authorization: () => ({ apply: () => {} }) };
    expect(() => linkFactory('authorization', [provider, provider])).toThrow(
      '重复的连接链接提供者：authorization'
    );
    expect(() =>
      resolvePluginStdioContributions(
        [{ executables: { node: { entry: '/node' } }, sessionPackages: [] }],
        []
      )
    ).toThrow('plugin_stdio_executable_duplicate：重复的可执行文件 node');
  });

  it('localizes host bundle ownership and discovery bounds', async () => {
    const owner = new HostBundleOwner({
      bundles: [],
      composition: { snapshot: () => [] } as never,
      platform: 'linux',
      service: () => ({ admitBundle: async () => ({}) }) as never
    });
    await expect(
      owner.acquire({
        component: { kind: 'client-module', id: 'c', name: 'c', assetPaths: [], descriptor: {} },
        acquisitionKey: 'k',
        installationId: 'i',
        actor: { tenantId: 't', subjectId: 'u', subjectKind: 'user' }
      } as never)
    ).rejects.toMatchObject({
      code: 'invalid_package',
      message: '需要宿主 Bundle 组件。'
    });
    expect(() => capabilityDiscoveryTool({ maxSearchTools: 0 } as never)).toThrow(
      '无效的发现搜索上限。'
    );
    const tools = interactionNativeTools(
      () =>
        ({
          genui: { interactions: { ask: async () => ({ question: {} }) } }
        }) as never
    );
    const run = {
      id: 'run-1',
      workspaceId: 'ws-1',
      input: {
        principal: { subject: { kind: 'user', id: 'u-1' }, tenantId: 't-1' },
        sessionContext: { sessionId: 's-1', parentRunId: 'p-1', sourceInputSeq: 0 }
      }
    };
    await expect(
      tools[0]!.run({ question: 'Continue?' }, run as never, undefined, { callId: 'call-1' })
    ).rejects.toThrow('child_question_requires_parent：请将问题交回父任务。');
  });

  it('localizes memory server host ownership checks', async () => {
    const anonymous = createMemoryServerHost({
      currentOwner: async () => null,
      target: { serverControl: { read: async () => undefined } }
    } as never);
    await expect(
      anonymous.status({ tenantId: 't-1', subjectId: 'u-1', subjectKind: 'user' })
    ).rejects.toMatchObject({ code: 'unauthorized', message: '需要宿主所有者身份。' });

    let owner = { ownerId: 'o-1', tenantId: 't-1', userId: 'u-1' };
    const host = createMemoryServerHost({
      currentOwner: async () => owner,
      coordinate: async (_key: string, fn: () => Promise<unknown>) => fn(),
      target: {
        serverControl: {
          read: async () => undefined,
          set: async () => {},
          initialize: async () => {}
        },
        select: async () => undefined
      },
      available: () => true,
      listener: {
        status: () => ({ listening: true }),
        start: async () => {},
        releaseMemoryListener: async () => {},
        restoreMemoryGrants: async () => {}
      },
      hosted: {
        origin: () => 'http://127.0.0.1:1',
        start: async () => {
          owner = { ...owner, ownerId: 'o-2' };
        },
        status: async () => undefined,
        stop: async () => {}
      },
      scan: async () => ({ listeners: [], scanFailed: false }),
      existingClient: async () => 'client',
      connect: async () => {},
      restoreFailed: () => {}
    } as never);
    await expect(
      host.start(
        { tenantId: 't-1', subjectId: 'u-1', subjectKind: 'user' },
        'inst-1',
        undefined,
        'server'
      )
    ).rejects.toMatchObject({ code: 'unauthorized', message: '宿主所有者已变更。' });
  });

  it('localizes repository push owner, plugin target and identity key errors', async () => {
    const store = new RepositoryPushStore({ query: async () => ({ rows: [] }) } as never, 'sqlite');
    await expect(
      store.list(
        {
          ownerId: '',
          accountId: '',
          connectionId: 'c-1',
          tenantId: 't-1',
          userId: 'u-1',
          validate: async () => {}
        } as never,
        'github',
        { projectId: 'p-1', owner: 'o', repo: 'r' } as never
      )
    ).rejects.toMatchObject({ code: 'project_denied', message: '仓库所有者与此宿主不匹配。' });

    expect(() =>
      buildPluginTarget({
        files: [],
        target: 'keeco',
        name: '@scope/pkg',
        version: '1.0.0'
      })
    ).toThrow('缺少 package.json。');

    const root = await mkdtemp(join(tmpdir(), 'keeco-identity-'));
    closers.push(() => rm(root, { recursive: true, force: true }));
    const keyFile = join(root, 'identity.pem');
    await writeFile(
      keyFile,
      generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
        type: 'pkcs8',
        format: 'pem'
      })
    );
    await expect(
      identityProof(keyFile, '', 'https://example.com', {
        grantType: 'authorization_code',
        token: 'token',
        nonce: 'nonce',
        keecoUserId: 'u-1'
      })
    ).rejects.toThrow('需要 Ed25519 身份密钥。');
  });

  it('localizes desktop-only plugin and knowledge engine messages', async () => {
    const ctx = new Context();
    closers.push(() => ctx.fiber.dispose());
    await ctx.plugin(createCredentialsPlugin(new InMemoryCredentialStore()));
    await ctx.plugin(createConnectionsPlugin({}));
    await ctx.plugin(createHostFactsPlugin(personalHostFacts('mobile')));
    await expect(
      ctx.plugin(
        createDesktopTencentMeetingPlugin({ root: '/unused', actor: async () => null as never })
      )
    ).rejects.toThrow('需要桌面宿主。');

    expect(
      () =>
        new RagflowKnowledgeEngine({
          baseUrl: 'http://rag.local',
          apiKey: 'k',
          timeoutMs: 1000,
          maxResponseBytes: 0
        })
    ).toThrow('ragflow：maxResponseBytes 必须是正的安全整数。');
    vi.stubGlobal('fetch', async () => Response.json({ code: 0, data: { chunk: {} } }));
    try {
      const engine = new RagflowKnowledgeEngine({
        baseUrl: 'http://rag.local',
        apiKey: 'k',
        timeoutMs: 1000
      });
      await expect(
        engine.addChunk({ id: 'ds' }, { id: 'doc' }, { content: 'hello' })
      ).rejects.toThrow('ragflow：添加分块未返回分块标识。');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('localized attachment and execution-plane messages', () => {
  it('localizes document attachment owner read, publish and digest checks', async () => {
    const meta = new InMemoryArtifactMetaStore();
    const blobs = new InMemoryBlobStore();
    const service = new ArtifactService(meta, blobs);
    const attachments = new PortableDocumentHostAttachments(service, meta);
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const id = newEntityId();
    const content = new Uint8Array([1, 2, 3, 4]);
    const published = await attachments.publish(actor, {
      id,
      name: 'report.txt',
      mediaType: 'text/plain',
      content
    });
    await expect(
      attachments.read({ ...actor, userId: '' }, published.artifactId!)
    ).rejects.toMatchObject({ code: 'document_invalid', message: 'document：请求无效。' });
    await expect(
      attachments.read({ ...actor, userId: newEntityId() }, published.artifactId!)
    ).rejects.toMatchObject({ code: 'document_not_found', message: 'document：未找到文档。' });
    await expect(attachments.assertReadable(actor, '')).rejects.toMatchObject({
      code: 'document_invalid',
      message: '附件无效。'
    });
    await expect(attachments.assertReadable(actor, newEntityId())).rejects.toMatchObject({
      code: 'document_not_found',
      message: '未找到附件。'
    });
    await expect(
      attachments.publish(actor, {
        id: newEntityId(),
        name: '',
        mediaType: 'text/plain',
        content
      })
    ).rejects.toMatchObject({ code: 'document_invalid', message: 'document：请求无效。' });
    await expect(
      attachments.publish(actor, {
        id,
        name: 'report.txt',
        mediaType: 'text/plain',
        content: new Uint8Array([9])
      })
    ).rejects.toMatchObject({
      code: 'document_idempotency_conflict',
      message: '附件身份已关联不同的内容或元数据。'
    });
    const record = await meta.get(actor.tenantId, published.artifactId!);
    const key = record!.blobKey!;
    blobs.blobs.set(key, new Uint8Array([9, 9, 9, 9]));
    await expect(attachments.read(actor, published.artifactId!)).rejects.toMatchObject({
      code: 'artifact_digest_mismatch',
      message: '附件字节与已存储发布不一致。'
    });
  });

  it('localizes oversized session attachment ranges', async () => {
    const content = Buffer.from('pdf bytes');
    const digest = `sha256:${sha256BytesHex(content)}`;
    const reader = createSessionAttachmentReader(
      {
        read: async () => ({
          id: 'att-1',
          name: 'scan.pdf',
          mediaType: 'application/pdf',
          content
        })
      },
      {
        understandAttachment: async () => ({
          attachmentId: 'att-1',
          name: 'scan.pdf',
          contentDigest: digest,
          format: 'pdf',
          parserVersion: 'test-1',
          text: 'x'.repeat(30 * 1024),
          structure: {},
          coverage: 'complete',
          target: null
        })
      }
    );
    const run = {
      input: { principal: { tenantId: 't-1', subject: { kind: 'user', id: 'u-1' } } }
    } as never;
    await expect(
      reader(run, {
        attachmentId: 'att-1',
        digest,
        mode: 'structure',
        target: { pages: [1] }
      })
    ).rejects.toThrow('附件范围过大。请选择更小的范围，或对文本使用 target.offset。');
  });

  it('localizes native tool error rethrow and receipt facts', () => {
    const uncertain = Object.assign(new Error('side effect'), { code: 'EXTERNAL_UNKNOWN' });
    expect(() => rethrowNativeToolError(uncertain)).toThrow('外部副作用状态未知。');
    expect(() => rethrowNativeToolError(uncertain)).toThrow(
      expect.objectContaining({ code: 'EXTERNAL_UNKNOWN' })
    );
    const unknown = toolResultToReceiptFacts({ callId: ToolCallId('call-1') }, {
      isError: true,
      error: {
        message: '外部副作用状态未知。',
        info: { name: 'Error', code: 'EXTERNAL_UNKNOWN' }
      },
      content: []
    } as never);
    expect(unknown).toMatchObject({ outcome: 'unknown', externalUnknown: true });
    const plain = toolResultToReceiptFacts({ callId: ToolCallId('call-2') }, {
      isError: true,
      error: { message: '普通错误' },
      content: []
    } as never);
    expect(plain).toMatchObject({ outcome: 'business-failure', externalUnknown: false });
  });

  it('localizes agent pin authority refusals', async () => {
    const lifecycle = {
      resolveInstalledConfig: async () => ({
        installation: {
          id: 'inst-1',
          agentId: 'agent-1',
          installedBy: 'u-1',
          status: 'installed'
        },
        release: { audience: 'personal' },
        revision: { candidateId: null },
        candidate: {},
        decision: {},
        canonicalSpec: { graph: { nodes: [] } }
      })
    };
    await expect(
      agentPinAuthorityOf(lifecycle as never, null).resolveInstalledRelease({
        tenantId: 't-1',
        agentId: 'agent-1',
        pinned: {
          storeInstallation: {
            installationRevisionId: 'r-1',
            itemId: 'i-1',
            versionId: 'v-1',
            artifactDigest: 'sha256:' + 'a'.repeat(64)
          }
        } as never
      })
    ).rejects.toMatchObject({
      code: 'agent_binding_drift',
      message: '已安装的 Agent 运行时不可用。'
    });
    await expect(
      agentPinAuthorityOf(lifecycle as never, null).resolveInstalledRelease({
        tenantId: 't-1',
        agentId: 'agent-1',
        installationId: 'other-installation'
      })
    ).rejects.toMatchObject({
      code: 'agent_binding_drift',
      message: '所选安装不匹配。'
    });
    const legacyLifecycle = {
      resolveInstalledConfig: async () => ({
        installation: {
          id: 'inst-1',
          agentId: 'agent-1',
          installedBy: 'u-1',
          status: 'installed'
        },
        release: { audience: 'personal' },
        revision: { candidateId: null },
        candidate: {},
        decision: {},
        canonicalSpec: { graph: { nodes: [{ id: 'n-1' }] } }
      })
    };
    await expect(
      agentPinAuthorityOf(legacyLifecycle as never, null).resolveInstalledRelease({
        tenantId: 't-1',
        agentId: 'agent-1'
      })
    ).rejects.toMatchObject({
      code: 'agent_graph_unsupported',
      message: '旧版图定义不可执行。'
    });
  });
});

describe('localized desktop, config, connections and graph wait messages', () => {
  const fakeSafeStorage: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`cipher:${value}`, 'utf8'),
    decryptString: (value) => value.toString('utf8').replace(/^cipher:/, '')
  };

  it('localizes desktop bootstrap argument failures', () => {
    expect(() => parseDesktopArgs(['--dev-browser=unexpected'])).toThrow(DesktopBootstrapError);
    expect(() => parseDesktopArgs(['--dev-browser=unexpected'])).toThrow('浏览器启动选项无效。');
  });

  it('localizes desktop vault failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-localized-vault-'));
    closers.push(() => rm(root, { recursive: true, force: true }));
    const vault = new OsKeyVault({
      directory: root,
      safeStorage: fakeSafeStorage,
      platform: 'darwin'
    });
    await expect(vault.get('missing')).rejects.toMatchObject({
      code: 'host_key_not_found',
      message: '该密钥 ID 下没有存储密钥。'
    });
    await writeFile(join(root, 'broken.key'), 'not json', 'utf8');
    await expect(vault.get('broken')).rejects.toMatchObject({
      code: 'host_key_storage_failed',
      message: '密钥库条目不是有效的 JSON。'
    });
    await writeFile(
      join(root, 'foreign.key'),
      JSON.stringify({ v: 1, keyId: 'someone-else', cipher: 'safeStorage', data: 'AA==' }),
      'utf8'
    );
    await expect(vault.get('foreign')).rejects.toMatchObject({
      code: 'host_key_storage_failed',
      message: '密钥库条目结构不符合预期。'
    });
    const file = join(root, 'not-a-directory');
    await writeFile(file, 'x', 'utf8');
    const brokenDirectory = new OsKeyVault({
      directory: file,
      safeStorage: fakeSafeStorage,
      platform: 'darwin'
    });
    await expect(brokenDirectory.list()).rejects.toMatchObject({
      code: 'host_key_storage_failed',
      message: '无法读取密钥库目录。'
    });
  });

  it('localizes application storage selection and config schema messages', () => {
    expect(() =>
      selectApplicationStorage(
        configSchema.parse({
          personal: { dataRoot: '/x' },
          database: { connectionString: 'postgresql://u@localhost/d' }
        })
      )
    ).toThrow('必须且只能配置一个应用数据库；SQLite 与 PostgreSQL 不能同时拥有此实例。');
    expect(() =>
      selectApplicationStorage(configSchema.parse({ storage: { engine: 'sqlite' } }))
    ).toThrow('应用存储引擎必须与已配置的数据库位置一致。');
    expect(() => configSchema.parse({ gateway: { legacyKeyPepper: 'short' } })).toThrow(
      '旧版网关密钥 pepper 至少需要 32 字节。'
    );
  });

  it('localizes online plugin configuration failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-localized-plugin-config-'));
    closers.push(() => rm(root, { recursive: true, force: true }));
    const file = join(root, 'plugins.enc');
    const config = configSchema.parse({ secrets: { masterKey: generateMasterKey() } });
    const store = new PlatformPluginConfiguration(file, config);
    await writeFile(
      file,
      store.box!.encrypt(
        JSON.stringify({ version: 1, groups: { unknown: {} } }),
        Buffer.from('keeco:cordis-platform-configuration:v1')
      )
    );
    await expect(store.load()).rejects.toThrow('未知的插件配置。');
    await writeFile(file, 'x'.repeat(1_000_001), 'utf8');
    await expect(store.read()).rejects.toThrow('插件配置超出上限。');
  });

  it('localizes connection account provider and module policy failures', async () => {
    expect(() =>
      mountAccountProvider({} as never, 'p', [{ id: 'a', provider: 'other' } as never])
    ).toThrow('账号操作属于其他提供方：a');
    await expect(
      readDisabledConnectionModules(
        { readRecord: async () => ({ disabledModules: 'x' }) } as never,
        't',
        'c'
      )
    ).rejects.toThrow('连接模块策略无效。');
    await expect(
      readDisabledConnectionModules(
        { readRecord: async () => ({ disabledModules: [], enabledModules: 'bad' }) } as never,
        't',
        'c'
      )
    ).rejects.toThrow('连接模块策略无效。');
  });

  it('localizes graph wait question evaluation failures', async () => {
    const interactions = new GraphWaitInteractions(
      {
        ensureAndPoll: async () => {
          throw new Error('store should not be called');
        }
      },
      () => new Date()
    );
    const result = await interactions.poll(
      {
        key: 'k',
        attempt: 1,
        runId: 'run-1',
        generation: 0,
        planDigest: DIGEST,
        node: {
          ...baseNode('q'),
          kind: 'Question',
          config: {
            question: {
              question: {
                kind: 'literal',
                literal: { value: { kind: 'boolean', boolean: true } }
              },
              options: ['a'],
              timeoutSeconds: 60
            }
          }
        },
        path: [],
        input: { kind: 'string', value: 'x' },
        outputs: [],
        locals: []
      } as never,
      { leaseGeneration: 1 } as never
    );
    expect(result).toMatchObject({
      kind: 'ready',
      outcome: 'failed',
      code: 'workflow_node_input_invalid',
      message: 'Question 必须求值为文本。'
    });
  });
});

describe('localized harness host, lifecycle and package messages', () => {
  it('localizes harness host admission, activation and config update failures', async () => {
    const { host, generation } = await preparedGeneration('pub-localized-1');
    closers.push(() => host.close());
    await expect(
      host.acquire({ publicationId: 'pub-localized-1', bindingId: 'b', kind: 'tool' })
    ).rejects.toMatchObject({ fact: { reason: '当前调用没有可用的代。' } });
    await expect(
      host.activate(generation, { publicationId: 'other-publication' })
    ).rejects.toMatchObject({
      fact: { reason: '候选发布 pub-localized-1 与期望的头部 other-publication 不一致。' }
    });
    await host.activate(generation, { publicationId: 'pub-localized-1' });
    await expect(
      host.activate(generation, { publicationId: 'pub-localized-1' })
    ).rejects.toMatchObject({
      fact: { reason: expect.stringContaining('候选代状态为 active') }
    });
    await expect(
      host.acquire({ publicationId: 'other-publication', bindingId: 'b', kind: 'tool' })
    ).rejects.toMatchObject({
      fact: {
        reason: expect.stringContaining('绑定锁定发布 other-publication，但代 ')
      }
    });
    await expect(generation.updateEntryConfig('missing', {})).rejects.toMatchObject({
      fact: { reason: '条目 missing 不属于当前代。' }
    });
    const released = await host.prepare({
      publicationId: 'pub-localized-2',
      entries: [],
      moduleResolver: stubResolver
    });
    await host.release(released);
    await expect(released.updateEntryConfig('missing', {})).rejects.toMatchObject({
      fact: {
        reason: '当前代状态为 released；原地配置更新需要处于 ready 或 active 的代。'
      }
    });
  });

  it('localizes lifecycle transitions, config classification and coordinator refusals', async () => {
    expect(() => assertRuntimeTransition('released', 'active')).toThrow(
      '实例状态转换非法：released → active。'
    );
    expect(
      classifyConfigChange({
        affectsCapabilityContract: false,
        replacesCode: true,
        modulesRequireRestart: false,
        volatileOnly: false
      })
    ).toEqual({ kind: 'restart-required', reason: '该插件包的代码替换需要重启进程。' });
    expect(
      classifyConfigChange({
        affectsCapabilityContract: true,
        replacesCode: false,
        modulesRequireRestart: false,
        volatileOnly: false
      })
    ).toEqual({ kind: 'candidate-generation', reason: '能力契约变更需要新的可绑定版本。' });
    expect(
      classifyConfigChange({
        affectsCapabilityContract: false,
        replacesCode: false,
        modulesRequireRestart: false,
        volatileOnly: false
      })
    ).toEqual({ kind: 'reload', reason: '普通配置变更。' });
    const gate: ControlGate = {
      begin: async () => ({ controlVersion: 1 }),
      progress: async () => {},
      commit: async () => {},
      listUnsettled: async () => [],
      adoptStale: async () => false,
      assertCurrent: async () => {}
    };
    const coordinator = new LifecycleCoordinator(gate);
    const request: ManagementRequest = {
      installationId: 'inst-1',
      kind: 'configure',
      expectedControlVersion: 1,
      idempotencyKey: 'key-1'
    };
    await expect(
      coordinator.run(request, async (ctx) => {
        ctx.assertCurrent(999);
        return {
          kind: 'applied',
          operationId: ctx.operationId,
          effectiveVersion: '1',
          effectivePublicationId: 'pub-1'
        };
      })
    ).rejects.toMatchObject({
      fact: { reason: '控制版本已从 999 变更为 1；拒绝提交过期操作。' }
    });
    await expect(
      coordinator.run(request, async (ctx) => {
        const outcome: ManagementOutcome = {
          kind: 'applied',
          operationId: ctx.operationId,
          effectiveVersion: '1',
          effectivePublicationId: 'pub-1'
        };
        await ctx.commit(outcome, {});
        await ctx.commit(outcome, {});
        return outcome;
      })
    ).rejects.toThrow('操作准入已提交。');
  });

  it('localizes package store and closure failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-localized-packages-'));
    closers.push(() => rm(root, { recursive: true, force: true }));
    const store = new PackageStore(join(root, 'store'));
    const approval: PackageApproval = {
      kind: 'builtin',
      approvedBy: 'localized-test',
      approvedAt: new Date().toISOString()
    };
    const install = (
      name: string,
      version: string,
      dependencies: Record<string, string> = {},
      extra: Record<string, string> = {}
    ) =>
      store.install(
        { name, version, source: 'builtin', approval, dependencies },
        {
          entries: (async function* () {
            yield {
              path: 'package.json',
              kind: 'file' as const,
              size: Buffer.byteLength(JSON.stringify({ name, version, dependencies })),
              bytes: Buffer.from(JSON.stringify({ name, version, dependencies }))
            };
            yield {
              path: 'index.js',
              kind: 'file' as const,
              size: 17,
              bytes: Buffer.from('export const x = 1;\n')
            };
            for (const [path, content] of Object.entries(extra))
              yield {
                path,
                kind: 'file' as const,
                size: content.length,
                bytes: Buffer.from(content)
              };
          })()
        }
      );
    const alpha = await install('@keeco/alpha', '1.0.0');
    await expect(
      store.install(
        { name: '@keeco/alpha', version: '1.0.0', source: 'builtin', approval, dependencies: {} },
        {
          entries: (async function* () {
            yield { path: 'index.js', kind: 'file' as const, size: 4, bytes: Buffer.from('diff') };
          })()
        }
      )
    ).rejects.toThrow('该插件包版本已存在不同内容；请发布新版本。');
    const linkTree = join(root, 'link-tree');
    await mkdir(linkTree);
    await symlink('package.json', join(linkTree, 'package.json'));
    await expect(digestTree(linkTree)).rejects.toThrow('插件包内容包含不支持的文件系统条目。');
    await expect(
      buildClosure(store, [
        { ...alpha.descriptor, name: '@keeco/alpha', version: '2.0.0', contentDigest: DIGEST }
      ])
    ).rejects.toMatchObject({
      fact: { reason: '插件包 @keeco/alpha@2.0.0 内容尚未安装。' }
    });
    const packageDir = join(root, 'pkg');
    await mkdir(packageDir);
    await writeFile(
      join(packageDir, 'package.json'),
      JSON.stringify({ name: 'pkg', version: '1.0.0', exports: { './ok': './ok.js' } })
    );
    await writeFile(join(packageDir, 'ok.js'), 'export {};\n');
    await expect(resolvePackageEntry(packageDir, './bad/../x')).rejects.toMatchObject({
      fact: { reason: '插件包子路径无效：./bad/../x。' }
    });
    await expect(resolvePackageEntry(packageDir, './missing')).rejects.toMatchObject({
      fact: { reason: '插件包 pkg 未导出 ./missing。' }
    });
    const resolver = new ModuleResolver({ mode: 'release' });
    await expect(resolver.resolve('unknown-package')).rejects.toThrow(
      '插件包 unknown-package 不在固定模块闭包内。'
    );
    const devResolver = new ModuleResolver({ mode: 'release' });
    const devDir = join(root, 'dev');
    await mkdir(devDir);
    await writeFile(
      join(devDir, 'package.json'),
      JSON.stringify({ name: 'dev-pkg', version: '1.0.0', main: 'index.js' })
    );
    await writeFile(join(devDir, 'index.js'), 'export {};\n');
    await expect(
      devResolver.add(
        {
          name: 'dev-pkg',
          version: '1.0.0',
          source: 'local-dev',
          contentDigest: DIGEST,
          dependencies: {}
        },
        devDir
      )
    ).rejects.toMatchObject({ fact: { reason: '开发来源插件包 dev-pkg 不能在发布模式下加载。' } });
  });

  it('localizes package archive, fetch, acquisition and runtime failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-localized-fetch-'));
    closers.push(() => rm(root, { recursive: true, force: true }));
    const archiveRoot = join(root, 'archive');
    await mkdir(join(archiveRoot, 'package'), { recursive: true });
    await writeFile(
      join(archiveRoot, 'package/package.json'),
      JSON.stringify({ name: 'a', version: '1.0.0' })
    );
    await writeFile(join(archiveRoot, 'package/index.js'), 'export {};\n');
    const tarBytes = async (cwd: string, entries: string[]): Promise<Buffer> => {
      const chunks: Buffer[] = [];
      for await (const chunk of createTar({ cwd }, entries)) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    };
    const valid = await tarBytes(archiveRoot, ['package']);
    expect((await readPackageTar(valid, true)).map((entry) => entry.path).sort()).toEqual([
      'index.js',
      'package.json'
    ]);
    const outsideRoot = join(root, 'outside');
    await mkdir(outsideRoot);
    await writeFile(join(outsideRoot, 'a.js'), 'export {};\n');
    await expect(readPackageTar(await tarBytes(root, ['outside']), true)).rejects.toThrow(
      'npm 归档条目不在 package/ 目录内。'
    );
    const dotRoot = join(root, 'dot');
    await mkdir(dotRoot);
    await writeFile(join(dotRoot, 'a.js'), 'export {};\n');
    const dotArchive = await tarBytes(root, ['./dot/a.js']);
    await expect(readPackageTar(dotArchive, false)).rejects.toThrow('归档路径必须是规范化路径。');
    const dupRoot = join(root, 'dup');
    await mkdir(dupRoot);
    await writeFile(join(dupRoot, 'a.js'), 'export {};\n');
    await writeFile(join(dupRoot, 'A.js'), 'export {};\n');
    await expect(readPackageTar(await tarBytes(dupRoot, ['a.js', 'A.js']), false)).rejects.toThrow(
      '归档路径重复。'
    );
    const linkRoot = join(root, 'link');
    await mkdir(linkRoot);
    await writeFile(join(linkRoot, 'a.js'), 'export {};\n');
    await symlink('a.js', join(linkRoot, 'l.js'));
    await expect(readPackageTar(await tarBytes(linkRoot, ['a.js', 'l.js']), false)).rejects.toThrow(
      '不支持插件包归档中的链接或特殊文件。'
    );
    await expect(readPackageTar(valid, true, 10)).rejects.toThrow('插件包归档解压后超出字节上限。');
    const options = {
      store: new PackageStore(join(root, 'store')),
      temporaryRoot: join(root, 'tmp'),
      approval: {
        kind: 'approved-archive' as const,
        approvedBy: 't',
        approvedAt: new Date().toISOString()
      },
      authorizeUrl: () => true
    };
    const url = new URL('https://registry.example/a.tgz');
    await expect(
      fetchPackageBytes(url, { ...options, authorizeUrl: () => false }, 10)
    ).rejects.toThrow('插件包来源未获授权。');
    await expect(
      fetchPackageBytes(
        url,
        { ...options, request: async () => ({ status: 302, bytes: new Uint8Array() }) },
        10
      )
    ).rejects.toThrow('插件包来源重定向缺少目标地址。');
    await expect(
      fetchPackageBytes(
        url,
        { ...options, request: async () => ({ status: 404, bytes: new Uint8Array() }) },
        10
      )
    ).rejects.toThrow('插件包来源返回 HTTP 404。');
    await expect(
      fetchPackageBytes(
        url,
        { ...options, request: async () => ({ status: 200, bytes: new Uint8Array(11) }) },
        10
      )
    ).rejects.toThrow('插件包下载超出字节上限。');
    let redirects = 0;
    await expect(
      fetchPackageBytes(
        url,
        {
          ...options,
          request: async () => {
            redirects++;
            return {
              status: 302,
              location: 'https://registry.example/b.tgz',
              bytes: new Uint8Array()
            };
          }
        },
        10
      )
    ).rejects.toThrow('插件包来源重定向次数超出上限。');
    expect(redirects).toBe(6);
    await expect(
      acquirePluginPackage({ name: 'a', version: '^1.0.0', source: { type: 'npm' } }, options)
    ).rejects.toThrow('插件包获取需要精确版本。');
    await expect(
      acquirePluginPackage(
        { name: 'a', version: '1.0.0', source: { type: 'npm' } },
        {
          ...options,
          rootEntries: [{ path: 'index.js', kind: 'file', size: 3, bytes: Buffer.from('x') }]
        }
      )
    ).rejects.toThrow('插件包归档缺少 package.json。');
    await expect(
      acquirePluginPackage(
        { name: 'a', version: '1.0.0', source: { type: 'npm' } },
        {
          ...options,
          rootEntries: [
            {
              path: 'package.json',
              kind: 'file',
              size: 40,
              bytes: Buffer.from(JSON.stringify({ name: 'other', version: '1.0.0' }))
            }
          ]
        }
      )
    ).rejects.toThrow('插件包身份与所选版本不一致。');
    await expect(
      acquirePluginPackage(
        { name: 'a', version: '1.0.0', source: { type: 'npm' } },
        {
          ...options,
          rootEntries: [
            {
              path: 'package.json',
              kind: 'file',
              size: 60,
              bytes: Buffer.from(
                JSON.stringify({ name: 'a', version: '1.0.0', os: ['nonexistent-os'] })
              )
            }
          ]
        }
      )
    ).rejects.toThrow('插件包 a 不支持当前平台。');
    await expect(
      acquirePluginPackage(
        { name: 'a', version: '1.0.0', source: { type: 'npm' } },
        {
          ...options,
          rootEntries: [
            {
              path: 'package.json',
              kind: 'file',
              size: 70,
              bytes: Buffer.from(
                JSON.stringify({ name: 'a', version: '1.0.0', engines: { node: '>=99' } })
              )
            }
          ]
        }
      )
    ).rejects.toThrow('插件包 a 不支持当前 Node.js 版本。');
    await expect(
      acquirePluginPackage(
        { name: 'a', version: '1.0.0', source: { type: 'npm' } },
        {
          ...options,
          rootEntries: [
            {
              path: 'package.json',
              kind: 'file',
              size: 80,
              bytes: Buffer.from(
                JSON.stringify({
                  name: 'a',
                  version: '1.0.0',
                  dependencies: { '@deepseek-ai/cordis': '1.0.0' }
                })
              )
            }
          ]
        }
      )
    ).rejects.toThrow('上游内核必须先适配才能获取。');
    await expect(
      acquirePluginPackage(
        { name: 'a', version: '1.0.0', source: { type: 'npm' } },
        {
          ...options,
          rootEntries: [
            {
              path: 'package.json',
              kind: 'file',
              size: 80,
              bytes: Buffer.from(
                JSON.stringify({
                  name: 'a',
                  version: '1.0.0',
                  dependencies: { dep: 'not-a-range' }
                })
              )
            }
          ]
        }
      )
    ).rejects.toThrow('依赖 dep 需要注册表版本范围。');
    await expect(
      acquirePluginPackage(
        { name: 'a', version: '1.0.0', source: { type: 'npm' } },
        {
          ...options,
          hostPeers: { dep: '2.0.0' },
          rootEntries: [
            {
              path: 'package.json',
              kind: 'file',
              size: 80,
              bytes: Buffer.from(
                JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { dep: '^1.0.0' } })
              )
            }
          ]
        }
      )
    ).rejects.toThrow('宿主对等依赖版本冲突：dep。');
    await expect(
      acquirePluginPackage(
        { name: 'a', version: '1.0.0', source: { type: 'npm' } },
        {
          ...options,
          hostPeers: { '@deepseek-ai/cordis': '1.0.0' },
          rootEntries: [
            {
              path: 'package.json',
              kind: 'file',
              size: 80,
              bytes: Buffer.from(
                JSON.stringify({
                  name: 'a',
                  version: '1.0.0',
                  peerDependencies: { '@deepseek-ai/cordis': '^1.0.0' }
                })
              )
            }
          ]
        }
      )
    ).rejects.toThrow('上游内核不能作为 KeeCo 宿主对等依赖。');
  });

  it('localizes package supply, runtime and subprocess failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-localized-supply-'));
    closers.push(() => rm(root, { recursive: true, force: true }));
    const store = new PackageStore(join(root, 'store'));
    const approval: PackageApproval = {
      kind: 'approved-archive',
      approvedBy: 't',
      approvedAt: new Date().toISOString()
    };
    const installed = await store.install(
      {
        name: 'pkg',
        version: '1.0.0',
        source: 'approved-archive',
        approval,
        dependencies: {}
      },
      {
        entries: (async function* () {
          yield {
            path: 'package.json',
            kind: 'file' as const,
            size: 42,
            bytes: Buffer.from('{"name":"pkg","version":"1.0.0"}')
          };
        })()
      }
    );
    await writeFile(join(installed.directory, 'tampered.js'), 'export {};\n');
    await expect(readInstalledPackage(installed)).rejects.toThrow('插件包内容已变化。');
    const clean = await store.install(
      { name: 'clean', version: '1.0.0', source: 'approved-archive', approval, dependencies: {} },
      {
        entries: (async function* () {
          yield {
            path: 'package.json',
            kind: 'file' as const,
            size: 42,
            bytes: Buffer.from('{"name":"clean","version":"1.0.0"}')
          };
        })()
      }
    );
    const HEX64 = 'a'.repeat(64);
    const lockOf = (overrides: Record<string, unknown> = {}) => ({
      path: 'keeco.lock.json',
      content: Buffer.from(
        JSON.stringify({
          version: 1,
          root: {
            name: 'clean',
            version: '1.0.0',
            contentDigest: clean.descriptor.contentDigest,
            dependencies: {}
          },
          packages: [],
          ...overrides
        })
      )
    });
    const manifestFile = (manifest: Record<string, unknown>) => ({
      path: 'package.json',
      content: Buffer.from(JSON.stringify(manifest))
    });
    await expect(
      sealPortablePackage({
        store,
        files: [
          manifestFile({ name: 'clean', version: '1.0.0' }),
          lockOf({
            packages: [
              {
                name: 'dep',
                version: '1.0.0',
                contentDigest: HEX64,
                dependencies: {},
                prefix: '.keeco-packages/p0/'
              },
              {
                name: 'dep',
                version: '1.0.0',
                contentDigest: HEX64,
                dependencies: {},
                prefix: '.keeco-packages/p1/'
              }
            ]
          })
        ],
        approval,
        hostPeers: []
      })
    ).rejects.toThrow('插件包闭包身份重复。');
    await expect(
      sealPortablePackage({ store, files: [lockOf()], approval, hostPeers: [] })
    ).rejects.toThrow('闭包中缺少插件包清单。');
    await expect(
      sealPortablePackage({
        store,
        files: [manifestFile({ name: '@deepseek-ai/x', version: '1.0.0' })],
        approval,
        hostPeers: []
      })
    ).rejects.toThrow('闭包中的插件包身份不受支持。');
    await expect(
      sealPortablePackage({
        store,
        files: [
          manifestFile({ name: 'clean', version: '1.0.0' }),
          lockOf({
            root: {
              name: 'other',
              version: '1.0.0',
              contentDigest: clean.descriptor.contentDigest,
              dependencies: {}
            }
          })
        ],
        approval,
        hostPeers: []
      })
    ).rejects.toThrow('闭包身份不一致。');
    await expect(
      sealPortablePackage({
        store,
        files: [manifestFile({ name: 'clean', version: '1.0.0', dependencies: { dep: '^1.0.0' } })],
        approval,
        hostPeers: []
      })
    ).rejects.toThrow('依赖 dep 未锁定且未由宿主提供。');
    await expect(
      sealPortablePackage({
        store,
        files: [
          manifestFile({ name: 'clean', version: '1.0.0' }),
          lockOf({
            root: {
              name: 'clean',
              version: '1.0.0',
              contentDigest: clean.descriptor.contentDigest,
              dependencies: { dep: '1.0.0' }
            }
          })
        ],
        approval,
        hostPeers: []
      })
    ).rejects.toThrow('闭包依赖不一致。');
    await expect(
      sealPortablePackage({
        store,
        files: [
          manifestFile({ name: 'clean', version: '1.0.0' }),
          lockOf({
            root: { name: 'clean', version: '1.0.0', contentDigest: HEX64, dependencies: {} }
          })
        ],
        approval,
        hostPeers: []
      })
    ).rejects.toThrow('闭包内容摘要不一致。');
    await expect(
      sealPortablePackage({
        store,
        files: [
          manifestFile({ name: 'clean', version: '1.0.0' }),
          lockOf({
            packages: [
              {
                name: '@keeco/cordis',
                version: '0.1.0',
                contentDigest: HEX64,
                dependencies: {},
                prefix: '.keeco-packages/p0/'
              }
            ]
          })
        ],
        approval,
        hostPeers: [{ name: '@keeco/cordis', version: '0.1.0' }]
      })
    ).rejects.toThrow('闭包不能内嵌宿主对等依赖。');
    await expect(
      sealPortablePackage({
        store,
        files: [
          manifestFile({ name: 'clean', version: '1.0.0' }),
          lockOf(),
          { path: '.keeco-packages/p9/a.js', content: Buffer.from('x') }
        ],
        approval,
        hostPeers: []
      })
    ).rejects.toThrow('闭包中存在未列出的插件包。');
    await expect(
      sealPortablePackage({
        store,
        files: [manifestFile({ name: 'clean', version: '1.0.0' })],
        approval,
        hostPeers: []
      })
    ).rejects.toThrow('需要适配后的 KeeCo 根插件包。');
    const locked = await store.install(
      { name: 'locked', version: '1.0.0', source: 'approved-archive', approval, dependencies: {} },
      {
        entries: (async function* () {
          yield {
            path: 'package.json',
            kind: 'file' as const,
            size: 42,
            bytes: Buffer.from('{"name":"locked","version":"1.0.0"}')
          };
          yield {
            path: 'keeco.lock.json',
            kind: 'file' as const,
            size: 2,
            bytes: Buffer.from('{}')
          };
        })()
      }
    );
    await expect(
      portablePackageFiles({
        root: { descriptor: locked.descriptor, directory: locked.directory },
        packages: [],
        buildScripts: [],
        skippedOptional: []
      })
    ).rejects.toThrow('源插件包使用了保留的闭包路径。');
    const runtimeStore = new PackageStore(join(root, 'runtime-store'));
    const runtimePkg = await runtimeStore.install(
      { name: 'rt', version: '1.0.0', source: 'approved-archive', approval, dependencies: {} },
      {
        entries: (async function* () {
          yield {
            path: 'package.json',
            kind: 'file' as const,
            size: 42,
            bytes: Buffer.from('{"name":"rt","version":"1.0.0"}')
          };
        })()
      }
    );
    const peerDir = join(root, 'peer');
    await mkdir(peerDir);
    await writeFile(
      join(peerDir, 'package.json'),
      JSON.stringify({ name: 'peer', version: '1.0.0' })
    );
    await expect(
      preparePackageRuntime({
        store: runtimeStore,
        roots: [runtimePkg.descriptor],
        runtimeRoot: join(root, 'runtime'),
        hostPeers: [
          { name: 'peer', version: '1.0.0', directory: peerDir },
          { name: 'peer', version: '1.0.0', directory: peerDir }
        ]
      })
    ).rejects.toThrow('运行时宿主对等依赖重复或属于上游内核。');
    await expect(
      preparePackageRuntime({
        store: runtimeStore,
        roots: [runtimePkg.descriptor],
        runtimeRoot: join(root, 'runtime'),
        hostPeers: [{ name: 'peer', version: '2.0.0', directory: peerDir }]
      })
    ).rejects.toThrow('运行时宿主对等依赖身份不一致。');
    await expect(
      preparePackageRuntime({
        store: runtimeStore,
        roots: [runtimePkg.descriptor],
        runtimeRoot: join(root, 'runtime'),
        hostPeers: [{ name: '@deepseek-ai/cordis', version: '1.0.0', directory: peerDir }]
      })
    ).rejects.toThrow('运行时宿主对等依赖重复或属于上游内核。');
    const embedded = await runtimeStore.install(
      {
        name: '@deepseek-ai/embedded',
        version: '1.0.0',
        source: 'approved-archive',
        approval,
        dependencies: {}
      },
      {
        entries: (async function* () {
          yield {
            path: 'package.json',
            kind: 'file' as const,
            size: 45,
            bytes: Buffer.from('{"name":"@deepseek-ai/embedded","version":"1.0.0"}')
          };
        })()
      }
    );
    await expect(
      preparePackageRuntime({
        store: runtimeStore,
        roots: [embedded.descriptor],
        runtimeRoot: join(root, 'runtime'),
        hostPeers: []
      })
    ).rejects.toThrow('运行时插件包内嵌了宿主服务；请使用声明宿主对等依赖的适配目标。');
    const badPeer = await runtimeStore.install(
      {
        name: 'bad-peer',
        version: '1.0.0',
        source: 'approved-archive',
        approval,
        dependencies: {}
      },
      {
        entries: (async function* () {
          yield {
            path: 'package.json',
            kind: 'file' as const,
            size: 90,
            bytes: Buffer.from(
              '{"name":"bad-peer","version":"1.0.0","peerDependencies":{"missing-peer":"*"}}'
            )
          };
        })()
      }
    );
    await expect(
      preparePackageRuntime({
        store: runtimeStore,
        roots: [badPeer.descriptor],
        runtimeRoot: join(root, 'runtime'),
        hostPeers: []
      })
    ).rejects.toThrow('运行时对等依赖 missing-peer@* 未由固定依赖图提供。');
    const processRoot = join(root, 'proc');
    await mkdir(processRoot);
    await expect(
      runPackageProcess(process.execPath, ['-e', 'process.exit(3)'], { cwd: processRoot })
    ).rejects.toThrow('插件包子进程退出，退出码 3。');
    await expect(
      runPackageProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
        cwd: processRoot,
        timeoutMs: 50
      })
    ).rejects.toThrow('插件包获取超时。');
  });
});

describe('localized harness runtime prompt and model messages', () => {
  it('localizes prompt registry validation, interpolation and contribution diagnostics', async () => {
    const root = new Context();
    try {
      await expect(
        root.plugin(SystemPrompt, { toolOrder: ['a', 'a', TOOL_ORDER_REST] })
      ).rejects.toThrow('toolOrder 多次列出 "a"。');
      await expect(root.plugin(SystemPrompt, { toolOrder: ['a'] })).rejects.toThrow(
        'toolOrder 必须包含 "<unlisted-tools>" 兜底项（未列出的工具插入于此）。'
      );
      await root.plugin(SystemPrompt, { includeHarnessIdentity: false });
      const prompt = root.systemPrompt;
      expect(() => prompt.section({ name: 's', order: Number.NaN, text: '' })).toThrow(TypeError);
      expect(() => prompt.section({ name: 's', order: Number.NaN, text: '' })).toThrow(
        '提示分段 "s" 的 order 必须是有限数值。'
      );
      expect(() => prompt.context({ name: 'c', order: Infinity, text: '' })).toThrow(
        '提示上下文 "c" 的 order 必须是有限数值。'
      );
      expect(() => prompt.variable('Bad', () => '')).toThrow(
        '提示变量名 "Bad" 无效（必须匹配 /^[a-z][a-z0-9_]*$/）。'
      );
      expect(() => prompt.includeContributions(prompt)).toThrow(
        '提示贡献需要私有贡献命名空间和宿主。'
      );
      const removeSection = prompt.section({ name: 'dup', order: 1, text: 'x' });
      expect(() => prompt.section({ name: 'dup', order: 1, text: 'y' })).toThrow(
        '提示分段 "dup" 已注册（如需按智能体覆盖，请通过该智能体的 `agent.ctx` 注册）。'
      );
      removeSection();
      const removeContext = prompt.context({ name: 'dup', order: 1, text: 'x' });
      expect(() => prompt.context({ name: 'dup', order: 1, text: 'y' })).toThrow(
        '提示上下文 "dup" 已注册（如需按智能体覆盖，请通过该智能体的 `agent.ctx` 注册）。'
      );
      removeContext();
      const assembly = (overrides: Partial<PromptAssembly>): PromptAssembly => ({
        sections: [],
        contexts: [],
        tools: [],
        variables: {},
        ...overrides
      });
      expect(() =>
        renderPrompt(
          assembly({
            sections: [{ name: 's', text: '{{x}}' }]
          })
        )
      ).toThrow('section "s" 中的提示变量未知："{{x}}"；已注册变量：（无）');
      expect(() =>
        renderPrompt(
          assembly({
            sections: [{ name: 's', text: '{{x}}' }],
            variables: { y: '1' }
          })
        )
      ).toThrow('section "s" 中的提示变量未知："{{x}}"；已注册变量：y');
      expect(() =>
        renderPrompt(
          assembly({
            sections: [{ name: 's', text: '{{x}}' }],
            variables: { x: undefined }
          })
        )
      ).toThrow('提示变量 "{{x}}" 在本次组装中没有值（section "s"）。');
      expect(() =>
        renderPrompt(
          assembly({
            sections: [{ name: 's', text: '{{a{{b}}' }]
          })
        )
      ).toThrow(
        'section "s" 中的提示变量引用格式错误："{{a{{b}}…"（引用必须是完整的简单 {{name}} 组）。'
      );
      expect(() =>
        renderPrompt(
          assembly({
            sections: [{ name: 's', text: '{{Bad}}' }]
          })
        )
      ).toThrow(
        'section "s" 中的提示变量引用格式错误："{{Bad}}"（变量名需匹配 /^[a-z][a-z0-9_]*$/）。'
      );
      expect(() =>
        renderContextSections(
          assembly({
            contexts: [{ name: 'c', text: '{{x}}' }]
          })
        )
      ).toThrow('context "c" 中的提示变量未知："{{x}}"；已注册变量：（无）');
    } finally {
      await root.fiber.dispose();
    }
  });

  it('localizes retry policy, stream assembly, assistant stream and LlmError validation', () => {
    expect(() => resolveRetryPolicy({ mode: 'normal', maxRetries: -1 }, 'p')).toThrow(
      'p.maxRetries 必须是非负安全整数。'
    );
    expect(() => resolveRetryPolicy({ mode: 'normal', retryableCodes: [] }, 'p')).toThrow(
      'p.retryableCodes 不能为空。'
    );
    expect(() => resolveRetryPolicy({ mode: 'normal', retryableCodes: [''] }, 'p')).toThrow(
      'p.retryableCodes 只能包含非空字符串。'
    );
    expect(() => resolveRetryPolicy({ mode: 'normal', retryableCodes: ['A', 'A'] }, 'p')).toThrow(
      'p.retryableCodes 不能包含重复项。'
    );
    expect(() => resolveRetryPolicy({ mode: 'x' } as never, 'p')).toThrow(
      'p.mode 必须是 "normal" 或 "always"。'
    );
    expect(() => resolveRetryPolicy({ mode: 'normal', extra: 1 } as never, 'p')).toThrow(
      'p：未知键 "extra"'
    );
    expect(() =>
      resolveRetryPolicy({ mode: 'normal', backoff: { initialDelayMs: 0 } }, 'p')
    ).toThrow('p.backoff.initialDelayMs 必须是大于 0 且不超过 2147483647 的有限数值。');
    expect(() => resolveRetryPolicy({ mode: 'normal', backoff: { maxDelayMs: 0 } }, 'p')).toThrow(
      'p.backoff.maxDelayMs 必须是大于 0 且不超过 2147483647 的有限数值。'
    );
    expect(() =>
      resolveRetryPolicy(
        { mode: 'normal', backoff: { initialDelayMs: 1000, maxDelayMs: 500 } },
        'p'
      )
    ).toThrow('p.backoff.initialDelayMs 不能大于 maxDelayMs。');
    expect(() => resolveRetryPolicy({ mode: 'normal', backoff: { jitterRatio: 2 } }, 'p')).toThrow(
      'p.backoff.jitterRatio 必须在 0 到 1 之间。'
    );

    const assembler = new BlockAssembler();
    assembler.push({ type: 'block-start', index: 0, blockType: 'image' });
    expect(() => assembler.blocks()).toThrow('无法组装不完整的块类型 "image"。');

    const accumulator = new AssistantStreamAccumulator();
    expect(() =>
      accumulator.push({
        time: 1.5,
        chunk: { type: 'finish', reason: { kind: 'stop' } }
      } as never)
    ).toThrow('Assistant stream 时间必须是安全整数，实际为 1.5。');
    expect(() =>
      accumulator.push({
        time: 0,
        chunk: { type: 'text-delta', index: -1, text: 'a' }
      })
    ).toThrow('text-delta 索引必须是非负安全整数。');
    expect(() =>
      accumulator.push({
        time: 0,
        chunk: { type: 'text-delta', index: 0, text: 1 }
      } as never)
    ).toThrow('text-delta 文本必须是字符串。');
    expect(() =>
      accumulator.push({
        time: 0,
        chunk: { type: 'text-delta', index: 0, text: () => '' }
      } as never)
    ).toThrow('Assistant stream 分块必须可无损 JSON 序列化。');
    expect(() =>
      accumulator.push({
        time: 0,
        chunk: { type: 'tool-call-delta', index: 0, id: 1, argumentsDelta: '' }
      } as never)
    ).toThrow('tool-call-delta id 必须是字符串。');
    expect(() =>
      accumulator.push({
        time: 0,
        chunk: { type: 'tool-call-delta', index: 0, id: 'a', name: 1, argumentsDelta: '' }
      } as never)
    ).toThrow('tool-call-delta name 必须是字符串。');
    expect(() =>
      accumulator.push({
        time: 0,
        chunk: { type: 'tool-call-delta', index: 0, id: 'a', argumentsDelta: 1 }
      } as never)
    ).toThrow('tool-call-delta argumentsDelta 必须是字符串。');

    expect(() => expandAssistantStream([null as never])).toThrow(
      'Assistant stream 记录必须是对象。'
    );
    expect(() =>
      expandAssistantStream([
        { type: 'text-chunks', time0: 0, index: 0, dt: [], texts: [] } as never
      ])
    ).toThrow('text-chunks texts 不能为空。');
    expect(() =>
      expandAssistantStream([
        { type: 'text-chunks', time0: 0, index: 0, dt: [], texts: 'a' } as never
      ])
    ).toThrow('text-chunks texts 必须是字符串数组。');
    expect(() =>
      expandAssistantStream([
        { type: 'tool-call-chunks', time0: 0, index: 0, dt: [], id: 'a', args: [] } as never
      ])
    ).toThrow('tool-call-chunks args 不能为空。');
    expect(() =>
      expandAssistantStream([
        { type: 'tool-call-chunks', time0: 0, index: 0, dt: [], id: '', args: [''] } as never
      ])
    ).toThrow('tool-call-chunks id 必须是非空字符串。');
    expect(() =>
      expandAssistantStream([
        {
          type: 'tool-call-chunks',
          time0: 0,
          index: 0,
          dt: [],
          id: 'a',
          name: '',
          args: ['']
        } as never
      ])
    ).toThrow('tool-call-chunks name 必须是非空字符串。');
    expect(() => expandAssistantStream([{ type: 'chunk', time: 0, chunk: [] } as never])).toThrow(
      'Assistant stream 原始分块必须是可无损序列化的 JSON 对象。'
    );
    expect(() => expandAssistantStream([{ type: 'x' } as never])).toThrow(
      '不支持的 Assistant stream 记录 "x"。'
    );
    expect(() =>
      expandAssistantStream([
        { type: 'text-chunks', time0: 0, index: 0, dt: [], texts: ['a', 'b'] } as never
      ])
    ).toThrow('text-chunks dt 长度必须比成员数少 1。');
    expect(() =>
      expandAssistantStream([
        {
          type: 'text-chunks',
          time0: Number.MAX_SAFE_INTEGER,
          index: 0,
          dt: [1],
          texts: ['a', 'b']
        } as never
      ])
    ).toThrow('text-chunks 成员时间必须保持为安全整数。');
    expect(() =>
      expandAssistantStream([
        { type: 'text-chunks', time0: 0, index: 0, dt: [], texts: ['a'], extra: 1 } as never
      ])
    ).toThrow('text-chunks Assistant stream 记录必须恰好包含 type, time0, index, dt, texts。');

    expect(() => new LlmError('', 'X')).toThrow('LlmError message 必须是非空字符串。');
    expect(() => new LlmError('m', '')).toThrow('LlmError code 必须是非空字符串。');
    expect(() => new LlmError('m', 'X', { status: 99 })).toThrow(
      'LlmError status 必须是 100 到 599 之间的整数。'
    );
    expect(() => new LlmError('m', 'X', { retryCount: 0 })).toThrow(
      'LlmError retryCount 必须是正安全整数。'
    );
    expect(() => new LlmError('m', 'X', { providerRetryAfterMs: 0 })).toThrow(
      'LlmError providerRetryAfterMs 必须是正有限数值。'
    );
    expect(() => new LlmError('m', 'X', { requestId: '' as never })).toThrow(
      'LlmError requestId 必须是非空字符串。'
    );
    expect(() => new LlmError('m', 'X', { offloadImages: 0 })).toThrow(
      'LlmError offloadImages 必须是正安全整数。'
    );
  });
});

describe('localized harness runtime LlmRuntime messages', () => {
  class LocalizedAdapter extends LlmAdapter {
    info?: (provider: string) => { id: string; name: string };
    models?: (provider: string) => Promise<readonly LlmModelInfo[]>;
    resolved?: (provider: string, model: string) => Promise<LlmResolvedModelInfo>;
    override providerInfo(provider: string) {
      return this.info ? this.info(provider) : super.providerInfo(provider);
    }
    override listModels(provider: string) {
      return this.models ? this.models(provider) : super.listModels(provider);
    }
    override resolveModel(provider: string, model: string) {
      return this.resolved ? this.resolved(provider, model) : super.resolveModel(provider, model);
    }
    async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }

  it('localizes adapter registration, configurable providers and model discovery guards', async () => {
    const root = new Context();
    try {
      await root.plugin(LlmRuntime);
      const llm = root.get('llm') as LlmRuntime;
      const adapter = new LocalizedAdapter();
      expect(() => llm.registerAdapter([], adapter)).toThrow('适配器必须至少注册一个 provider。');
      expect(() => llm.registerAdapter([''], adapter)).toThrow('适配器 provider 名称不能为空。');
      const badInfo = new LocalizedAdapter();
      badInfo.info = () => ({ id: 'other', name: 'x' });
      expect(() => llm.registerAdapter(['p'], badInfo)).toThrow(
        'provider "p" 的适配器元数据必须保留其 id 且 name 非空。'
      );
      expect(() => llm.registerAdapter(['p'], adapter, 'Bad:')).toThrow(
        '绑定的适配器命名空间无效。'
      );
      const handle = llm.registerAdapter(['p'], adapter);
      expect(() => llm.registerAdapter(['p'], new LocalizedAdapter())).toThrow(
        'provider "p" 的适配器已注册。'
      );
      expect(() => handle.replace(['q'])).not.toThrow();
      handle();
      expect(() => handle.replace(['q'])).toThrow('已释放的适配器注册不能替换其路由。');

      expect(() => llm.registerConfigurableProviders([])).toThrow(
        '可配置 provider 注册必须至少声明一个 provider。'
      );
      expect(() =>
        llm.registerConfigurableProviders([
          { provider: '', displayName: '', settingsNs: '', settingsPath: [] }
        ])
      ).toThrow('可配置 provider 需要非空的 provider、displayName 和 settingsNs。');
      expect(() =>
        llm.registerConfigurableProviders([
          { provider: 'cp', displayName: 'CP', settingsNs: 'ns', settingsPath: ['a', ''] }
        ])
      ).toThrow('可配置 provider "cp" 的 settingsPath 存在空段。');
      const directory = llm.registerConfigurableProviders([
        { provider: 'cp', displayName: 'CP', settingsNs: 'ns', settingsPath: [] }
      ]);
      expect(() =>
        llm.registerConfigurableProviders([
          { provider: 'cp', displayName: 'CP', settingsNs: 'ns', settingsPath: [] }
        ])
      ).toThrow('可配置 provider "cp" 已声明。');
      directory();
      expect(() =>
        directory.replace([
          { provider: 'cp', displayName: 'CP', settingsNs: 'ns', settingsPath: [] }
        ])
      ).toThrow('该可配置 provider 注册已释放。');

      expect(() => llm.registerModelDiscovery('', async () => [])).toThrow(
        '模型发现需要非空的设置命名空间。'
      );
      llm.registerModelDiscovery('n', async () => []);
      expect(() => llm.registerModelDiscovery('n', async () => [])).toThrow(
        '设置命名空间 "n" 的模型发现已注册。'
      );
      await expect(llm.discoverModels('missing', { provider: 'p' })).rejects.toThrow(
        '设置命名空间 "missing" 未注册模型发现。'
      );
      await expect(llm.discoverModels('n', {})).rejects.toThrow(
        '模型发现需要 provider 路由或 baseURL。'
      );
    } finally {
      await root.fiber.dispose();
    }
  });

  it('localizes adapter metadata validation, reasoning checks and prepared call guards', async () => {
    const root = new Context();
    try {
      await root.plugin(LlmRuntime);
      const llm = root.get('llm') as LlmRuntime;
      const make = (setup: (adapter: LocalizedAdapter) => void) => {
        const adapter = new LocalizedAdapter();
        setup(adapter);
        llm.registerAdapter(['p'], adapter);
      };
      make((adapter) => {
        adapter.models = async () => [{ provider: 'p', id: '', name: 'x' }];
      });
      await expect(llm.listModels('p')).rejects.toThrow(
        '适配器为 provider "p" 返回了无效或重复的模型元数据。'
      );
      const calls: Array<{ dispose: () => void }> = [];
      const withRoute = (setup: (adapter: LocalizedAdapter) => void) => {
        const adapter = new LocalizedAdapter();
        setup(adapter);
        const handle = llm.registerAdapter(['m'], adapter);
        calls.push({ dispose: handle });
        return handle;
      };
      const h1 = withRoute((adapter) => {
        adapter.resolved = async (provider, model) => ({ provider, id: model, name: '' });
      });
      await expect(llm.resolveModelInfo('m', 'model')).rejects.toThrow(
        '适配器为 provider "m" 模型 "model" 返回了无效的精确模型元数据。'
      );
      h1.replace([]);
      const h2 = withRoute((adapter) => {
        adapter.resolved = async (provider, model) => ({
          provider,
          id: model,
          name: model,
          context: { contextWindow: 0 }
        });
      });
      await expect(llm.resolveModelInfo('m', 'model')).rejects.toThrow(
        '适配器为 provider "m" 模型 "model" 返回了无效的上下文元数据。'
      );
      h2.replace([]);
      const h3 = withRoute((adapter) => {
        adapter.resolved = async (provider, model) => ({
          provider,
          id: model,
          name: model,
          systemPromptUpdate: 'x' as never
        });
      });
      await expect(llm.resolveModelInfo('m', 'model')).rejects.toThrow(
        '适配器为 provider "m" 模型 "model" 返回了无效的系统提示更新模式。'
      );
      h3.replace([]);
      const h4 = withRoute((adapter) => {
        adapter.resolved = async (provider, model) => ({
          provider,
          id: model,
          name: model,
          toolUpdate: 'x' as never
        });
      });
      await expect(llm.resolveModelInfo('m', 'model')).rejects.toThrow(
        '适配器为 provider "m" 模型 "model" 返回了无效的工具更新模式。'
      );
      h4.replace([]);
      const h5 = withRoute((adapter) => {
        adapter.resolved = async (provider, model) => ({
          provider,
          id: model,
          name: model,
          defaultMaxTokens: 0
        });
      });
      await expect(llm.resolveModelInfo('m', 'model')).rejects.toThrow(
        '适配器为 provider "m" 模型 "model" 返回了无效的默认 maxTokens。'
      );
      h5.replace([]);
      const h6 = withRoute((adapter) => {
        adapter.resolved = async (provider, model) => ({
          provider,
          id: model,
          name: model,
          reasoning: { efforts: [] }
        });
      });
      await expect(llm.resolveModelInfo('m', 'model')).rejects.toThrow(
        '适配器为 provider "m" 模型 "model" 返回了无效的推理元数据。'
      );
      h6.replace([]);
      const h7 = withRoute((adapter) => {
        adapter.resolved = async (provider, model) => ({
          provider,
          id: model,
          name: model,
          reasoning: { efforts: [{ id: '' as never, name: 'a' }] }
        });
      });
      await expect(llm.resolveModelInfo('m', 'model')).rejects.toThrow(
        '适配器为 provider "m" 模型 "model" 返回了无效或重复的推理强度元数据。'
      );
      h7.replace([]);
      const h8 = withRoute((adapter) => {
        adapter.resolved = async (provider, model) => ({
          provider,
          id: model,
          name: model,
          reasoning: {
            efforts: [{ id: 'low' as never, name: 'Low' }],
            defaultEffort: 'x' as never
          }
        });
      });
      await expect(llm.resolveModelInfo('m', 'model')).rejects.toThrow(
        '适配器为 provider "m" 模型 "model" 返回了未知的默认推理强度。'
      );
      h8.replace([]);
      const h9 = withRoute(() => {});
      await expect(
        llm.resolveCallConfig({ provider: 'm', model: 'model', reasoningEffort: 'high' as never })
      ).rejects.toThrow('provider "m" 模型 "model" 不支持推理强度 "high"。');
      const prepared = await llm.prepareCall({ provider: 'm', model: 'model' });
      const options = { provider: 'm', model: 'model', messages: [] };
      prepared.stream(options);
      expect(() => prepared.stream(options)).toThrow('准备好的 LLM 调用只能派发一次。');
      const prepared2 = await llm.prepareCall({ provider: 'm', model: 'model' });
      expect(() => prepared2.stream({ ...options, model: 'other' })).toThrow(
        '准备好的 LLM 调用配置在适配器派发前发生了变化。'
      );
      expect(() => llm.registration('missing')).toThrow('provider "missing" 未注册适配器。');
      await expect(
        llm.prepareCall({ provider: 'm', model: 'model', maxTokens: Number.NaN })
      ).rejects.toThrow('准备好的 LLM 调用配置必须是可无损序列化的 JSON 对象。');
      h9.replace([]);
      for (const entry of calls) entry.dispose();
    } finally {
      await root.fiber.dispose();
    }
  });
});

describe('localized harness runtime tool messages', () => {
  const makeTool = (overrides: Partial<ToolDefinition> & { name?: string } = {}): ToolDefinition =>
    ({
      name: 't',
      description: 'd',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: () => [{ type: 'text', text: 'ok' }]
      },
      sideEffect: 'none',
      execute: async () => ({}),
      ...overrides
    }) as ToolDefinition;

  it('localizes tool construction, scope and registration guards', async () => {
    expect(() => new ToolExecutionError('m', 'c', [{ type: 'tool-call' } as never])).toThrow(
      '工具失败内容无效。'
    );
    expect(() =>
      defineTool({
        name: 't',
        description: 'd',
        parameters: {},
        output: { schema: { type: 'string' }, render: () => [] },
        execute: async () => 'x',
        timeoutMs: 0
      })
    ).toThrow('defineTool(t)：timeoutMs 必须是正有限数值。');
    const root = new Context();
    try {
      await root.plugin(SystemPrompt, { includeHarnessIdentity: false });
      await root.plugin(ToolRuntime);
      const tools = root.get('tools') as ToolRuntime;
      expect(() => tools.presentAs('ptc')).toThrow(
        'keeco tools: 不支持 presentAs("ptc") —— 仅组合原生展示方式（见 docs/runtime/ADOPTION-MAP.md）。'
      );
      expect(() => tools.presentAs('native')).toThrow(
        'tools.presentAs() 需要作用域上下文（agent.ctx）：上下文全局展示方式由 tools 行的 `mode` 配置字段指定。'
      );
      expect(() => tools.restrict({ allow: [] })).toThrow(
        'tools.restrict() 需要作用域上下文（agent.ctx）：上下文全局限制会屏蔽所有智能体 —— 请改为对目标智能体禁用该工具。'
      );
      expect(() => tools.guardAvailability(async () => undefined)).toThrow('需要智能体作用域。');
      const scope = createScope(root, {});
      try {
        const scoped = scope.ctx.get('tools') as ToolRuntime;
        scoped.presentAs('native');
        expect(() => scoped.presentAs('native')).toThrow(
          'tools.presentAs("native") 与此作用域已声明的 "native" 冲突；一次组合只能选择一种展示方式。'
        );
        expect(() => scoped.restrict({})).toThrow(
          'tools.restrict({}) 是空操作：请传入 `allow` 和/或 `deny`（空过滤器几乎总是空配置实体化导致的缺陷）。'
        );
        expect(scoped.guardAvailability(async () => undefined)).toBeTypeOf('function');
      } finally {
        await scope.dispose();
      }
      expect(() => tools.register(makeTool(), { x: 1 } as never)).toThrow(
        '条件工具注册需要显式的宿主适配器。'
      );
      expect(() => tools.register(makeTool({ name: 'bad', parameters: [] as never }))).toThrow(
        '工具 "bad" 必须声明 JSON 对象输入 schema。'
      );
      expect(() => tools.register(makeTool({ name: 'bad', output: undefined as never }))).toThrow(
        '工具 "bad" 必须声明 output { schema, render, presentationMeta? }。'
      );
      expect(() => tools.register(makeTool({ name: 'bad', timeoutMs: 0 }))).toThrow(
        '工具 "bad" 的 timeoutMs 必须是正有限数值。'
      );
      expect(() => tools.captureDispatchResult({} as never, {} as never)).toThrow(
        '工具执行状态不可用。'
      );
      expect(() => tools.bindArguments({} as never, { a: 1 })).toThrow(
        '工具参数已绑定到本次调用。'
      );
    } finally {
      await root.fiber.dispose();
    }
  });

  it('localizes tool execution, output projection, post-execute and approval failures', async () => {
    const root = new Context();
    try {
      await root.plugin(SystemPrompt, { includeHarnessIdentity: false });
      await root.plugin(ToolRuntime);
      root.provide('approval', {
        check: async () => ({ kind: 'allow' }) as never,
        request: async () => 'unavailable'
      });
      const tools = root.get('tools') as ToolRuntime;
      const signal = new AbortController().signal;
      const run = (name: string, args: unknown = {}) =>
        tools.execute({
          callId: `c-${name}` as never,
          name,
          arguments: args,
          signal
        });
      tools.register(makeTool({ name: 'plain' }));
      const badArgs = await run('plain', { bad: undefined });
      expect(badArgs).toMatchObject({
        isError: true,
        error: { message: '工具执行参数必须可无损 JSON 序列化。' }
      });
      tools.register(
        makeTool({
          name: 'bind',
          prepare: async () => ({ bad: undefined })
        })
      );
      const bound = await run('bind');
      expect(bound).toMatchObject({
        isError: true,
        error: { message: '准备好的参数必须是可无损序列化的 JSON。' }
      });
      tools.register(
        makeTool({
          name: 'render-bad',
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: () => [{ type: 'text', text: () => '' }] as never
          }
        })
      );
      const renderBad = await run('render-bad');
      expect(renderBad.isError).toBe(true);
      if (renderBad.isError)
        expect(renderBad.error.message).toContain('output.render 返回了不可无损序列化的 JSON。');
      tools.register(
        makeTool({
          name: 'meta-bad',
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: () => [{ type: 'text', text: 'ok' }],
            presentationMeta: () => ({ bad: undefined }) as never
          }
        })
      );
      const metaBad = await run('meta-bad');
      expect(metaBad.isError).toBe(true);
      if (metaBad.isError)
        expect(metaBad.error.message).toContain(
          'output.presentationMeta 返回了不可无损序列化的 JSON。'
        );
      tools.register(
        makeTool({
          name: 'value-bad',
          execute: async () => ({ bad: undefined })
        })
      );
      const valueBad = await run('value-bad');
      expect(valueBad.isError).toBe(true);
      if (valueBad.isError) expect(valueBad.error.message).toContain('值不是可无损序列化的 JSON。');
      tools.register(makeTool({ name: 'post' }));
      const offPost = root.on(
        'tools/post-execute',
        async () =>
          ({
            kind: 'accept',
            content: [],
            value: 1
          }) as never
      );
      const postBad = await run('post');
      expect(postBad.isError).toBe(true);
      if (postBad.isError)
        expect(postBad.error.message).toContain(
          'tools/post-execute 的 accept 决定不能同时替换 value 与 content。'
        );
      offPost();
      tools.register(
        makeTool({
          name: 'post-fail',
          execute: async () => {
            throw new Error('boom');
          }
        })
      );
      const offPostFail = root.on(
        'tools/post-execute',
        async () =>
          ({
            kind: 'accept',
            value: 1
          }) as never
      );
      const postFail = await run('post-fail');
      expect(postFail.isError).toBe(true);
      if (postFail.isError)
        expect(postFail.error.message).toContain('tools/post-execute 不能替换失败结果的值。');
      offPostFail();
      tools.register(makeTool({ name: 'ask' }));
      const offAsk = root.on('tools/pre-execute', async () => ({ kind: 'ask' }) as never);
      const askNoAgent = await run('ask');
      expect(askNoAgent).toMatchObject({
        isError: true,
        error: { message: '工具 "ask" 需要审批，但本次调用没有可路由的智能体。' }
      });
      const { host, generation } = await preparedGeneration('pub-localized-tools');
      closers.push(() => host.close());
      const ctx = generation.internalContext();
      ctx.provide('approval', {
        check: async () => ({ kind: 'allow' }) as never,
        request: async () => 'unavailable'
      });
      const agents = ctx.get('agents') as AgentRegistry;
      const handle = await agents.create({ sessionId: SessionId('localized-ask') });
      closers.push(() => handle.dispose());
      const askTools = ctx.get('tools') as ToolRuntime;
      const offGenAsk = ctx.on('tools/pre-execute', async () => ({ kind: 'ask' }) as never);
      askTools.register(makeTool({ name: 'ask2' }));
      const askUnavailable = await askTools.execute({
        callId: 'c-ask2' as never,
        name: 'ask2',
        arguments: {},
        signal,
        agent: handle.agent
      });
      expect(askUnavailable).toMatchObject({
        isError: true,
        error: { message: '工具 "ask2" 需要审批，但没有可用的审批通道。' }
      });
      offGenAsk();
      offAsk();
    } finally {
      await root.fiber.dispose();
    }
  });
});

describe('localized harness runtime agent messages', () => {
  it('localizes projection schemas and persisted inbox folds', () => {
    expect(() => turnBoundaryProjectionDefinition.stateSchema(null)).toThrow(
      'turnBoundary state 必须是对象。'
    );
    expect(() =>
      turnBoundaryProjectionDefinition.stateSchema({
        openTurnStartSeq: 'x',
        lastStepStartSeq: null,
        lastStepBoundary: null,
        lastTurn: 0
      })
    ).toThrow('turnBoundary openTurnStartSeq 必须是非负安全整数或 null。');
    expect(() =>
      turnBoundaryProjectionDefinition.stateSchema({
        openTurnStartSeq: null,
        lastStepStartSeq: null,
        lastStepBoundary: null,
        lastTurn: -1
      })
    ).toThrow('turnBoundary lastTurn 必须是非负安全整数。');
    expect(() =>
      turnBoundaryProjectionDefinition.stateSchema({
        openTurnStartSeq: null,
        lastStepStartSeq: null,
        lastStepBoundary: 5,
        lastTurn: 0
      })
    ).toThrow('turnBoundary lastStepBoundary 必须是对象或 null。');
    expect(() =>
      turnBoundaryProjectionDefinition.stateSchema({
        openTurnStartSeq: null,
        lastStepStartSeq: null,
        lastStepBoundary: { kind: 'x', seq: 0 },
        lastTurn: 0
      })
    ).toThrow('turnBoundary lastStepBoundary.kind 必须是 "start" 或 "end"。');
    expect(() =>
      turnBoundaryProjectionDefinition.stateSchema({
        openTurnStartSeq: null,
        lastStepStartSeq: null,
        lastStepBoundary: { kind: 'start', seq: -1 },
        lastTurn: 0
      })
    ).toThrow('turnBoundary lastStepBoundary.seq 必须是非负安全整数或 null。');
    expect(() => inboxProjectionDefinition.stateSchema(null)).toThrow('inbox state 必须是对象。');
    expect(() => inboxProjectionDefinition.stateSchema({ 'next-turn': [] })).toThrow(
      'inbox "next-step" 必须是数组。'
    );
    expect(() =>
      inboxProjectionDefinition.apply({ 'next-turn': [], 'next-step': [] }, {
        type: 'agent/inbox/spliced',
        seq: 1,
        data: { target: 'next-turn', start: 99, removedCount: 0, inserted: [] }
      } as never)
    ).toThrow('会话序号 1 的持久化 inbox splice 无效。');
    const message = createUserMessage({
      content: [{ type: 'text', text: 'x' }],
      source: { kind: 'user' }
    });
    expect(() =>
      inboxProjectionDefinition.apply({ 'next-turn': [message], 'next-step': [] }, {
        type: 'agent/inbox/spliced',
        seq: 1,
        data: { target: 'next-turn', start: 1, removedCount: 0, inserted: [message] }
      } as never)
    ).toThrow('会话序号 1 的持久化 inbox splice 无效。');
  });

  it('localizes AgentLoop config validation and agent lifecycle failures', async () => {
    const { host, generation } = await preparedGeneration('pub-localized-agent');
    closers.push(() => host.close());
    const ctx = generation.internalContext();
    await expect(
      ctx.isolate('agentLoop').plugin(AgentLoop, {
        maxParallelToolCalls: 1,
        agents: [{ id: 'a', sessionId: SessionId('s'), resumeSessionId: SessionId('r') }]
      })
    ).rejects.toThrow('智能体 "a"：sessionId 与 resumeSessionId 不能同时设置。');
    await expect(
      ctx.isolate('agentLoop').plugin(AgentLoop, {
        maxParallelToolCalls: 1,
        agents: [
          { id: 'a', sessionId: SessionId('s') },
          { id: 'b', sessionId: SessionId('s') }
        ]
      })
    ).rejects.toThrow('智能体 "a" 与 "b" 使用了重复的精确会话身份 "s"。');
    const agents = ctx.get('agents') as AgentRegistry;
    await expect(
      agents.create({
        sessionId: SessionId('localized-bad-options'),
        agentOptions: { maxTokens: 0 }
      })
    ).rejects.toThrow('agent maxTokens 必须是正安全整数。');
    await expect(
      agents.create({
        sessionId: SessionId('localized-aborted'),
        signal: AbortSignal.abort('why')
      })
    ).rejects.toThrow('智能体 "localized-aborted" 创建中止。');
    await expect(
      agents.resume({ resumeSessionId: SessionId('localized-missing') })
    ).rejects.toThrow('无法恢复：未配置会话持久化（请加载会话持久化后端）。');
  });
});

describe('localized model adapter messages', () => {
  it('localizes embedding response validation and client failures', async () => {
    expect(() => validateEmbeddingResponse({ model: 'm', data: [] }, { input: 'x' })).toThrow(
      '嵌入响应结构无效。'
    );
    expect(() =>
      validateEmbeddingResponse(
        { model: 'm', data: [{ index: 5, embedding: [1] }] },
        { input: 'x' }
      )
    ).toThrow('嵌入响应索引与输入不匹配。');
    expect(() =>
      validateEmbeddingResponse(
        { model: 'm', data: [{ index: 0, embedding: '***' }] },
        { input: 'x', encoding_format: 'base64' }
      )
    ).toThrow('嵌入向量 base64 无效。');
    expect(() =>
      validateEmbeddingResponse(
        { model: 'm', data: [{ index: 0, embedding: 'AAA=' }] },
        { input: 'x', encoding_format: 'base64' }
      )
    ).toThrow('嵌入向量字节长度无效。');
    expect(() =>
      validateEmbeddingResponse(
        { model: 'm', data: [{ index: 0, embedding: 'abc' }] },
        { input: 'x', encoding_format: 'float' }
      )
    ).toThrow('嵌入向量编码无效。');
    expect(() =>
      validateEmbeddingResponse(
        { model: 'm', data: [{ index: 0, embedding: [1, 'x'] }] },
        { input: 'x' }
      )
    ).toThrow('嵌入向量维度或数值无效。');
    expect(() =>
      validateEmbeddingResponse(
        {
          model: 'm',
          data: [{ index: 0, embedding: [1] }],
          usage: { prompt_tokens: -1, total_tokens: 0 }
        },
        { input: 'x' }
      )
    ).toThrow('嵌入用量无效。');
    const client = createEmbeddingClient(
      async () => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: new Response('<html>').body!
      }),
      { tenantId: 't', userId: 'u', modelIdentifier: 'm' }
    );
    await expect(client.embed({ input: 'x' })).rejects.toThrow('嵌入响应不是有效的 JSON。');
  });

  it('localizes multimodal embedding and output budget guards', () => {
    expect(() =>
      prepareMultimodalEmbeddingRequest(
        { protocol: 'multimodal.embeddings', body: new FormData() } as never,
        'jina.embeddings',
        'm'
      )
    ).toThrow('不支持的嵌入协议。');
    expect(() =>
      prepareMultimodalEmbeddingRequest(
        {
          protocol: 'multimodal.embeddings',
          body: {
            model: 'm',
            input: [{ type: 'text', text: 'a' }],
            task: 'retrieval.query'
          }
        } as never,
        'llamacpp.embeddings',
        'm'
      )
    ).toThrow('该提供方不支持嵌入任务选择。');
    expect(() => resolveOutputAllowance(null, 0)).toThrow('请求输出额度无效。');
    expect(() => resolveOutputAllowance(0)).toThrow('模型输出容量无效。');
  });

  it('localizes protocol translation and video task guards', async () => {
    expect(() =>
      translateProtocolRequest(
        { protocol: 'anthropic.messages', body: new FormData() } as never,
        'openai.chat',
        'm'
      )
    ).toThrow('此请求需要原生协议路由。');
    const result = (body: unknown) => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: new Response(JSON.stringify(body)).body!
    });
    await expect(
      translateProtocolResult(
        result({ choices: [{ message: { role: 'assistant', content: 'x' } }] }),
        'openai.chat',
        { protocol: 'anthropic.messages', body: { model: 'm', messages: [] } } as never,
        'm'
      )
    ).rejects.toThrow('转换后的模型响应无效。');
    await expect(
      translateProtocolResult(
        result({
          choices: [
            {
              message: { role: 'assistant', content: 'x', refusal: 'yes' },
              finish_reason: 'stop'
            }
          ]
        }),
        'openai.chat',
        { protocol: 'anthropic.messages', body: { model: 'm', messages: [] } } as never,
        'm'
      )
    ).rejects.toThrow('模型提供方拒绝了该请求。');
    await expect(
      translateProtocolResult(
        result({
          choices: [
            {
              message: { role: 'assistant', content: 'x' },
              finish_reason: 'content_filter'
            }
          ]
        }),
        'openai.chat',
        { protocol: 'anthropic.messages', body: { model: 'm', messages: [] } } as never,
        'm'
      )
    ).rejects.toThrow('模型提供方拒绝了该请求。');
    await expect(
      translateProtocolResult(
        result({ status: 'incomplete', output: [] }),
        'openai.responses',
        { protocol: 'anthropic.messages', body: { model: 'm', messages: [] } } as never,
        'm'
      )
    ).rejects.toThrow('模型提供方响应未完成。');
    await expect(
      translateProtocolResult(
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: new Response(new Uint8Array(17 * 1024 * 1024)).body!
        },
        'openai.chat',
        { protocol: 'anthropic.messages', body: { model: 'm', messages: [] } } as never,
        'm'
      )
    ).rejects.toThrow('模型响应超出大小上限。');
    const sse = translateProtocolResult(
      {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')
          .body!
      },
      'openai.chat',
      { protocol: 'anthropic.messages', body: { model: 'm', stream: true } } as never,
      'm'
    );
    const translated = await sse;
    await expect(new Response(translated.body).text()).rejects.toThrow('模型流在完成前中断。');
    expect(() => validateVideoInput({})).toThrow('视频输入无效或提供方参数不受支持。');
    expect(() => videoTaskPath('runway.video', 'bad id')).toThrow('视频任务身份无效。');
    expect(() => parseVideoObservation('runway.video', { id: 'ok' })).toThrow('缺少视频任务状态。');
    expect(() =>
      parseVideoObservation('runway.video', { id: 'a', status: 'running' }, 'b')
    ).toThrow('视频任务身份不匹配。');
    expect(() => parseVideoObservation('runway.video', { id: 'ok', status: 'succeeded' })).toThrow(
      '缺少视频结果。'
    );
    expect(() =>
      parseVideoObservation('runway.video', {
        id: 'ok',
        status: 'succeeded',
        output: ['http://x']
      })
    ).toThrow('视频结果 URL 不安全。');
    expect(() =>
      parseVideoObservation('runway.video', {
        id: 'ok',
        status: 'succeeded',
        output: ['not a url']
      })
    ).toThrow('视频结果无效。');
  });
});

describe('localized imports package messages', () => {
  const importBytes = (value: unknown) =>
    new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));

  it('localizes static import inspection messages', () => {
    expect(inspectImport({ source: 'dsh', name: 'x', version: 'not-semver' })).toMatchObject({
      error: expect.stringContaining('版本必须符合 semver 格式')
    });
    expect(
      inspectImport({ source: 'dsh', name: 'x', version: '1.0.0', entry: '../escape.js' })
    ).toMatchObject({ error: '入口路径必须是不含上级目录的相对路径' });
    const partial = inspectImport({
      source: 'skill',
      name: 'mixed',
      version: '0.1.0',
      declaresCapabilities: [
        { id: 'skill.ok.fetch', version: '1.0.0', sideEffect: 'idempotent' },
        { id: 'BadId', version: '1.0.0', sideEffect: 'none' }
      ]
    });
    expect(partial).toMatchObject({
      report: { verdict: 'partial', summary: expect.stringContaining('因不兼容被丢弃') }
    });
    const rejected = inspectImport({
      source: 'mcp',
      name: 'broken',
      version: '2.0.0',
      declaresCapabilities: [{ id: 'nope', version: '1', sideEffect: 'none' }]
    });
    expect(rejected).toMatchObject({
      report: { verdict: 'rejected', summary: '所有能力声明均因不兼容被拒绝，未索引任何能力。' }
    });
    expect(
      inspectImport({
        source: 'dsh',
        name: 'dup',
        version: '1.0.0',
        declaresCapabilities: [
          { id: 'dsh.dup.a', version: '1.0.0', sideEffect: 'none' },
          { id: 'dsh.dup.a', version: '1.0.0', sideEffect: 'none' }
        ]
      })
    ).toMatchObject({
      report: {
        verdict: 'partial',
        summary: expect.stringContaining('已记录清单，其中 1 条能力声明因不兼容被丢弃。')
      }
    });
  });

  it('localizes ecosystem format parsing findings', () => {
    const dshMissing = parseDshRelease({ market: 'dsh', files: [] });
    expect(dshMissing).toMatchObject({ ok: false, error: '包内缺少发布文档' });
    const dshInvalid = parseDshRelease({
      market: 'dsh',
      files: [{ path: 'release.json', content: importBytes('{') }]
    });
    expect(dshInvalid).toMatchObject({ ok: false, error: '发布文档不是有效的 JSON' });
    const dshUnknown = parseDshRelease({
      market: 'dsh',
      files: [
        {
          path: 'release.json',
          content: importBytes({
            schemaVersion: 'tlaic.plugin.release/v1',
            packageRef: { sourceNamespace: 'community', publisher: 'p', packageKey: 'pkg' },
            version: '1.0.0',
            manifestDigest: `sha256:${'a'.repeat(64)}`,
            descriptorClosureDigest: `sha256:${'b'.repeat(64)}`,
            artifacts: [
              {
                purpose: 'package',
                mediaType: 'application/zip',
                bytes: 1,
                digest: `sha256:${'c'.repeat(64)}`
              }
            ],
            contracts: ['harness.memory.v1', 'bad-contract'],
            compatibility: { hostMin: '99.0.0' },
            configurationSchemaRef: null,
            dependencies: [],
            license: { spdx: 'MIT' },
            publishedAt: '2026-01-01T00:00:00Z',
            permissionSummary: ['kernel_bypass']
          })
        }
      ]
    });
    expect(dshUnknown).toMatchObject({ ok: true });
    if (!dshUnknown.ok) throw new Error('expected dsh release');
    const messages = dshUnknown.pkg.findings.map((finding) => finding.message).join('\n');
    expect(messages).toContain('契约 "bad-contract"');
    expect(messages).toContain('当前版本支持到');
    expect(messages).toContain('不在已知权限注册表中');

    const mcpMissing = parseMcpServer({ market: 'mcp', files: [] });
    expect(mcpMissing).toMatchObject({ ok: false, error: '包内缺少服务描述' });
    const mcpLocal = parseMcpServer({
      market: 'mcp',
      files: [
        {
          path: 'server.json',
          content: importBytes({ protocol: 'mcp', command: 'npx' })
        }
      ]
    });
    expect(mcpLocal).toMatchObject({ ok: true });
    if (!mcpLocal.ok) throw new Error('expected mcp descriptor');
    expect(mcpLocal.pkg.findings.map((finding) => finding.message).join('\n')).toContain(
      '描述会启动本地进程 "npx"'
    );

    const skillMissing = parseSkillBundle({ market: 'clawhub', files: [] });
    expect(skillMissing).toMatchObject({ ok: false, error: '缺少 SKILL.md' });
    const skillOpen = parseSkillBundle({
      market: 'clawhub',
      files: [
        {
          path: 'SKILL.md',
          content: importBytes('---\nname: open\ndescription: d\n')
        }
      ]
    });
    expect(skillOpen).toMatchObject({ ok: false, error: 'YAML frontmatter 未闭合' });
    const skillSecret = parseSkillBundle({
      market: 'clawhub',
      files: [
        {
          path: 'SKILL.md',
          content: importBytes('---\nname: leak\ndescription: d\n---\n\nSet api_key=secret here.\n')
        }
      ]
    });
    expect(skillSecret).toMatchObject({ ok: true });
    if (!skillSecret.ok) throw new Error('expected skill bundle');
    expect(skillSecret.pkg.findings.map((finding) => finding.message).join('\n')).toContain(
      'SKILL.md 疑似包含凭据或密钥。'
    );
    const adapted = inspectEcosystemBundle({
      market: 'dsh',
      files: [{ path: 'release.json', content: importBytes('{') }]
    });
    expect(adapted).toMatchObject({ error: '发布文档不是有效的 JSON' });
  });

  it('localizes DSH market index decoding and acquisition failures', () => {
    const indexUrl = 'https://market.example/catalog/index.json';
    const catalog = (source: unknown) => ({
      format: 1,
      title: { en: 'Tools' },
      plugins: [
        {
          name: '@example/search',
          versions: [{ version: '1.0.0', publishTimestamp: 1, source }]
        }
      ]
    });
    expect(() =>
      parseDshMarketIndex(
        catalog({ type: 'git', url: 'https://github.com/e/p.git', commit: 'a'.repeat(40) }),
        indexUrl
      )
    ).not.toThrow();
    expect(() =>
      parseDshMarketIndex(
        catalog({ type: 'git', url: 'https://u:p@github.com/e/p.git', commit: 'a'.repeat(40) }),
        indexUrl
      )
    ).toThrow('来源 URL 需要 HTTP(S)，且不能包含凭据、查询参数或片段');
    expect(() =>
      parseDshMarketIndex(
        catalog({ type: 'git', url: 'https://github.com/e/p.git', commit: 'main' }),
        indexUrl
      )
    ).toThrow();
    expect(() =>
      parseDshMarketIndex(
        {
          ...catalog({ type: 'npm' }),
          plugins: [
            {
              name: '@example/search',
              icon: 'http://insecure.example/icon.png',
              versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' } }]
            }
          ]
        },
        indexUrl
      )
    ).toThrow('图标必须使用 HTTPS 或索引来源地址');
    expect(() =>
      parseDshMarketIndex(
        {
          ...catalog({ type: 'npm' }),
          plugins: [
            {
              name: '@example/search',
              versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' } }]
            },
            {
              name: '@example/search',
              versions: [{ version: '2.0.0', publishTimestamp: 1, source: { type: 'npm' } }]
            }
          ]
        },
        indexUrl
      )
    ).toThrow('plugins：身份重复');
    expect(() =>
      parseDshMarketIndex(
        {
          ...catalog({ type: 'npm' }),
          plugins: [
            {
              name: '@example/search',
              metadata: { category: 'absent' },
              versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' } }]
            }
          ]
        },
        indexUrl
      )
    ).toThrow('@example/search.metadata.categories：未声明的 id "absent"');
    const parsed = parseDshMarketIndex(
      {
        ...catalog({ type: 'npm' }),
        plugins: [
          {
            name: '@example/search',
            versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' } }]
          }
        ]
      },
      indexUrl
    );
    expect(parsed.plugins[0]).toBeDefined();
    expect(() => dshInstallSource(parsed.plugins[0]!, '9.9.9')).toThrow(
      '未找到市场版本 @example/search@9.9.9'
    );
  });

  it('localizes agent plugins manifest, package, export and reader diagnostics', () => {
    const manifest = (overrides: Record<string, unknown> = {}) => ({
      $schema: PLUGIN_SCHEMA,
      name: 'fixture',
      ...overrides
    });
    const parse = (pluginJson: unknown, extra: { path: string; content: Uint8Array }[] = []) =>
      parseAgentPluginPackage({
        market: 'agent-plugins',
        files: [{ path: 'plugin.json', content: importBytes(pluginJson) }, ...extra]
      });
    expect(parse('{')).toMatchObject({ ok: false, error: 'plugin.json 不是有效的 JSON' });
    expect(parse(manifest({ name: 'Bad Name' }))).toMatchObject({
      ok: false,
      error: 'Agent Plugins 名称无效'
    });
    expect(parse(manifest({ keywords: 'x' }))).toMatchObject({
      ok: false,
      error: '清单 keywords 无效'
    });
    expect(parse(manifest({ unknown: true }))).toMatchObject({
      ok: true,
      pkg: {
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ message: '未知顶层字段，已忽略' })
        ])
      }
    });
    expect(parse(manifest(), [{ path: '../escape', content: importBytes('x') }])).toMatchObject({
      ok: false,
      error: '包内路径无效'
    });
    expect(
      parse(manifest(), [{ path: 'plugin.json', content: importBytes(manifest()) }])
    ).toMatchObject({ ok: false, error: '包内路径重复' });
    expect(parse(manifest({ $schema: 'other' }))).toMatchObject({
      ok: false,
      error: '缺少或不支持 Agent Plugins schema'
    });
    const mcpBad = parseAgentPluginMcp(
      importBytes({ $schema: MCP_SCHEMA, mcpServers: { bad: { type: 'stdio', command: 'a b' } } })
    );
    expect(mcpBad.diagnostics.map((d) => d.message).join('\n')).toContain(
      'command 必须是单个可执行名称'
    );
    const mcpRoot = parseAgentPluginMcp(importBytes({ $schema: MCP_SCHEMA }));
    expect(mcpRoot.diagnostics[0]?.message).toBe('MCP 根配置无效，已停用 MCP');
    expect(() =>
      parseAgentPluginPackage({ market: 'agent-plugins', files: [] }, { maxFiles: 0 })
    ).toThrow('包资源上限无效');
    const good = parse(manifest(), [
      {
        path: 'skills/hello/SKILL.md',
        content: importBytes('---\nname: hello\ndescription: Hi\n---\nBody\n')
      }
    ]);
    expect(good).toMatchObject({ ok: true });
    if (!good.ok) throw new Error('expected parsed package');
    const exported = exportAgentPluginPackage(good.pkg);
    expect(exported.files.length).toBeGreaterThan(0);
    expect(
      parse(manifest(), [{ path: 'skills/hello/SKILL.md', content: importBytes('no frontmatter') }])
    ).toMatchObject({
      ok: true,
      pkg: {
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ message: 'SKILL.md 需要 YAML frontmatter。' })
        ])
      }
    });
    expect(() => toBundlePackageSupply([])).toThrow('Bundle 缺少 package.json');
    expect(() =>
      toBundlePackageSupply([
        { path: 'package.json', content: importBytes({ name: 'fixture', version: '1.0.0' }) }
      ])
    ).toThrow('Bundle 需要名称与版本元数据');
    expect(() =>
      toBundlePackageSupply([
        { path: 'package.json', content: importBytes({ name: 'fixture', version: '1.0.0' }) },
        { path: 'package.json', content: importBytes({ name: 'fixture', version: '1.0.0' }) }
      ])
    ).toThrow('Bundle 文件清单无效');
    expect(() =>
      toBundlePackageSupply([
        { path: 'package.json', content: importBytes({ name: 'fixture', version: '1.0.0' }) },
        { path: 'dir', content: importBytes('x') },
        { path: 'dir/file.txt', content: importBytes('y') }
      ])
    ).toThrow('文件与目录同名');
  });

  it('localizes manifest parsing, assembly, binding and target conversion failures', () => {
    const pluginDoc = (
      spec: Record<string, unknown> = {},
      metadata: Record<string, unknown> = {}
    ) =>
      stringify({
        apiVersion: 'keeco.dev/v1alpha1',
        kind: 'Plugin',
        metadata: { name: 'fixture', ...metadata },
        spec
      });
    const skillDoc = stringify({
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Skill',
      metadata: { name: 'a' },
      spec: { path: 'SKILL.md' }
    });
    expect(() => parseManifest(skillDoc + '---\n' + skillDoc)).toThrow('资源重复');
    expect(() =>
      parseManifest(
        stringify({
          apiVersion: 'keeco.dev/v1alpha1',
          kind: 'Plugin',
          metadata: { name: 'root' },
          spec: { contains: { skills: ['missing'] } }
        })
      )
    ).toThrow('缺少 Skill/missing');
    expect(() =>
      parseManifest(
        pluginDoc({ dependencies: { dep: { package: 'dep', version: 'not a range' } } })
      )
    ).toThrow('版本范围格式无效');
    expect(() =>
      parseManifest(
        stringify({
          apiVersion: 'keeco.dev/v1alpha1',
          kind: 'Plugin',
          metadata: { name: 'root' },
          spec: { patches: { insert: [{ id: 'x', name: 'x' }] }, requires: [] }
        })
      )
    ).not.toThrow();
    expect(() =>
      parseManifest(
        stringify({
          apiVersion: 'keeco.dev/v1alpha1',
          kind: 'Plugin',
          metadata: { name: 'root' },
          spec: {
            operations: {
              op: { kind: 'tool', entry: 'x', version: 'bad', title: 'T', description: 'D' }
            }
          }
        })
      )
    ).toThrow('操作版本格式无效');
    expect(() =>
      parseManifest(
        stringify({
          apiVersion: 'keeco.dev/v1alpha1',
          kind: 'Model',
          metadata: { name: 'model', version: '1.0.0' },
          spec: {
            credentials: { key: { label: 'Key', secret: true } },
            endpoints: {
              main: { baseUrl: 'https://api.example.com/v1', credentialOptions: ['missing'] }
            },
            services: {
              language: {
                routes: {
                  chat: {
                    endpoint: 'main',
                    protocol: 'openai.chat',
                    operations: { 'model.language.generate': '1.0.0' },
                    discovery: { mode: 'manual' }
                  }
                }
              }
            }
          }
        })
      )
    ).toThrow('未知凭据 missing');
    const modelDoc = stringify({
      apiVersion: 'keeco.dev/v1alpha1',
      kind: 'Model',
      metadata: { name: 'model', version: '1.0.0' },
      spec: {
        credentials: { key: { label: 'Key', secret: true } },
        endpoints: { main: { baseUrl: 'https://api.example.com/v1', credentialOptions: ['key'] } },
        services: {
          language: {
            routes: {
              chat: {
                endpoint: 'missing',
                protocol: 'openai.chat',
                operations: { 'model.language.generate': '1.0.0' },
                discovery: { mode: 'list', protocol: 'openai.models' }
              }
            }
          }
        }
      }
    });
    expect(() => parseManifest(modelDoc)).toThrow('未知端点 missing');

    const files = [
      { path: 'keeco.yaml', content: importBytes(pluginDoc({}, { version: '1.0.0' })) }
    ];
    const assembly = assembleManifestPackage(files);
    expect(assembly.resource.kind).toBe('Plugin');
    expect(() =>
      assembleManifestPackage([
        { path: 'keeco.yaml', content: importBytes(pluginDoc({}, { version: '1.0.0' })) },
        { path: './keeco.yaml', content: importBytes('') }
      ])
    ).toThrow('包内路径无效');
    expect(() =>
      assembleManifestPackage([
        { path: 'keeco.yaml', content: importBytes(pluginDoc({}, { version: '1.0.0' })) },
        { path: 'package.json', content: importBytes({ name: 'fixture', version: '1.0.0' }) }
      ])
    ).not.toThrow();
    expect(() =>
      assembleManifestPackage([{ path: 'keeco.yaml', content: importBytes('') }])
    ).toThrow();
    expect(() =>
      importManifestPackage([
        { path: 'keeco.yaml', content: importBytes(pluginDoc({}, { version: '1.0.0' })) }
      ])
    ).not.toThrow();
    expect(() =>
      matchManifestDependency(parseManifest(pluginDoc({}, { version: '1.0.0' })), 'absent', {
        packageKey: 'fixture',
        version: '1.0.0',
        revisionDigest: `sha256:${'a'.repeat(64)}`,
        members: []
      })
    ).toThrow('没有匹配的发行版本');
    expect(() => bindManifestDependencies(assembly, new Map())).not.toThrow();
    expect(() =>
      manifestToAgentPlugin([
        { path: 'keeco.yaml', content: importBytes(pluginDoc({}, { version: '1.0.0' })) }
      ])
    ).not.toThrow();
    expect(() =>
      agentPluginToManifest({
        market: 'agent-plugins',
        files: [
          { path: 'keeco.yaml', content: importBytes('x') },
          { path: 'plugin.json', content: importBytes({ $schema: PLUGIN_SCHEMA, name: 'fixture' }) }
        ]
      })
    ).toThrow('源包中已存在 keeco.yaml');
    expect(() =>
      manifestPackageSupply([
        { path: 'keeco.yaml', content: importBytes(pluginDoc({}, { version: '1.0.0' })) }
      ])
    ).not.toThrow();
    expect(() =>
      manifestPackageSupply([
        {
          path: 'keeco.yaml',
          content: importBytes(
            pluginDoc(
              {
                dependencies: { dep: { package: 'dep', version: '^1.0.0' } },
                requires: [{ kind: 'service', id: 'dep', version: '^1.0.0' }]
              },
              { version: '1.0.0' }
            )
          )
        }
      ])
    ).toThrow('运行时要求需要可执行安装包');
  });

  it('localizes scanner host settings and agent plugin directory reads', async () => {
    expect(() => new ExternalContentScanner({ toolDirectory: 'relative/path' })).toThrow(
      '扫描器宿主路径必须是绝对路径。'
    );
    expect(
      () =>
        new ExternalContentScanner({
          toolDirectory: '/tmp/tools',
          invocationMs: 0
        })
    ).toThrow('扫描器宿主限制无效。');
    const directory = await mkdtemp(join(tmpdir(), 'keeco-imports-local-'));
    try {
      await writeFile(
        join(directory, 'plugin.json'),
        JSON.stringify({ $schema: PLUGIN_SCHEMA, name: 'fixture' })
      );
      const read = await readAgentPluginDirectory(directory);
      expect(read).toMatchObject({ ok: true });
      const missing = await readAgentPluginDirectory(join(directory, 'absent'));
      expect(missing).toMatchObject({
        ok: false,
        error: '无法在配置边界内读取包目录。'
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('localized plugin declaration, contract and bundle patch messages', () => {
  const tool = {
    kind: 'tool',
    id: 'text.count',
    version: '1.0.0',
    title: 'Count',
    description: 'Count text',
    input: { type: 'object', properties: { text: { type: 'string' } } },
    output: { type: 'integer' },
    effect: 'none',
    permissions: []
  };
  const declaration = {
    specVersion: '1.1',
    displayName: 'Text kit',
    summary: 'Text utilities',
    purpose: 'content',
    capabilities: [tool]
  };
  const provider = {
    id: 'docs',
    title: 'Docs',
    appTypes: ['personal'],
    clientTypes: ['public'],
    authMethods: ['oauth-pkce'],
    scopes: {},
    endpoints: { origins: ['https://example.test'] }
  };
  const reference = () => ({ itemId: newEntityId(), versionId: newEntityId() });
  const parseError = (schema: z.ZodType, value: unknown) => {
    const result = schema.safeParse(value);
    expect(result.success).toBe(false);
    return result.success ? [] : result.error.issues.map((issue) => issue.message);
  };

  it('localizes plugin declaration validation issues', () => {
    expect(
      parseError(pluginDeclarationSchema, { ...declaration, capabilities: [tool, tool] })
    ).toContain('能力 id 重复');
    const member = { id: 'review', title: 'Review', description: 'Review records' };
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        agents: [member],
        clientMembers: [{ ...member, kind: 'agent' }]
      })
    ).toContain('智能体/工作流分组与旧版 clientMembers 只能选择一种');
    expect(
      parseError(pluginDeclarationSchema, { ...declaration, agents: [member, member] })
    ).toContain('客户端成员 id 重复');
    expect(parseError(pluginDeclarationSchema, { ...declaration, skills: ['x', 'x'] })).toContain(
      '成员名称重复'
    );
    expect(
      parseError(pluginDeclarationSchema, { ...declaration, platforms: ['web', 'web'] })
    ).toContain('平台重复');
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        publicActions: [{ id: 'missing' }]
      })
    ).toContain('未知公开操作绑定：missing');
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        publicActions: [{ id: tool.id }, { id: tool.id }]
      })
    ).toContain('公开操作绑定重复：text.count');
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        capabilities: [tool, { ...tool, id: 'text.alt', effect: 'external-unknown' }],
        publicActions: [{ id: tool.id, implementations: ['text.alt'] }]
      })
    ).toContain('公开操作实现需要声明相同的 effect：text.alt');
    const group = { id: 'docs', title: 'Docs', summary: 'Documents', capabilities: [tool.id] };
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        capabilityGroups: [group, group]
      })
    ).toContain('能力分组重复：docs');
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        capabilityGroups: [{ ...group, capabilities: ['missing'] }]
      })
    ).toContain('未知分组能力：missing');
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        capabilities: [tool, { ...tool, id: 'text.alt' }],
        publicActions: [{ id: tool.id }],
        capabilityGroups: [{ ...group, capabilities: ['text.alt'] }]
      })
    ).toContain('能力分组必须引用公开操作：text.alt');
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        publicActions: [{ id: tool.id }],
        capabilityGroups: [{ ...group, capabilities: [tool.id, tool.id] }]
      })
    ).toContain('分组能力重复：text.count');
    const permission = {
      id: 'p',
      resourceType: 'text',
      title: 'P',
      description: 'D',
      group: 'G',
      effect: 'none'
    };
    expect(
      parseError(pluginDeclarationSchema, { ...declaration, permissions: [permission, permission] })
    ).toContain('公开权限 id 重复');
    const connection = { id: 'mail', providerRef: 'pkg#mail@1.0.0' };
    expect(
      parseError(pluginDeclarationSchema, { ...declaration, connections: [connection, connection] })
    ).toContain('连接 id 重复');
    const withPermission = (p: object, extra: object = {}) => ({
      ...declaration,
      ...extra,
      capabilities: [{ ...tool, permissions: [{ resourceType: 'r', action: 'a', ...p }] }]
    });
    expect(
      parseError(pluginDeclarationSchema, withPermission({ connection: 'missing' }))
    ).toContain('未知连接：missing');
    expect(parseError(pluginDeclarationSchema, withPermission({ identities: ['user'] }))).toContain(
      '权限需要声明连接：text.count'
    );
    expect(
      parseError(pluginDeclarationSchema, withPermission({ identities: ['robot'] }))
    ).toContain('未知的凭据身份：text.count');
    const withProvider = (p: object) => withPermission(p, { connections: [provider] });
    expect(
      parseError(
        pluginDeclarationSchema,
        withProvider({ connection: 'docs', scopeAlternatives: [['missing']] })
      )
    ).toContain('未知权限范围：text.count');
    expect(
      parseError(
        pluginDeclarationSchema,
        withProvider({
          connection: 'docs',
          target: { input: '/text' },
          request: {
            method: 'GET',
            origin: 'https://other.test',
            path: '/{target.id}'
          }
        })
      )
    ).toContain('权限请求目标无效：text.count');
    expect(
      parseError(
        pluginDeclarationSchema,
        withProvider({ connection: 'docs', target: { input: '/missing' } })
      )
    ).toContain('权限目标需要声明字符串输入：text.count');
    expect(
      parseError(
        pluginDeclarationSchema,
        withProvider({
          connection: 'docs',
          target: { input: '/text' },
          request: {
            method: 'GET',
            origin: 'https://example.test',
            path: '/{target.id}',
            body: { input: '/text' }
          }
        })
      )
    ).toContain('请求方法不能携带声明的请求体：text.count');
    expect(
      parseError(
        pluginDeclarationSchema,
        withProvider({
          connection: 'docs',
          request: {
            method: 'POST',
            origin: 'https://example.test',
            path: '/{target.id}',
            body: { input: '/missing' }
          }
        })
      )
    ).toContain('请求体需要声明输入结构：text.count');
    expect(
      parseError(
        pluginDeclarationSchema,
        withProvider({
          connection: 'docs',
          target: { input: '/text' },
          request: { method: 'POST', origin: 'https://example.test', path: '/{target.id}' }
        })
      )
    ).toContain('只读操作不能发起写请求：text.count');
    const capability = {
      kind: 'service',
      id: 'svc.cap',
      entry: 'e',
      version: '1.0.0',
      title: 'Svc',
      description: 'Service cap',
      permissions: []
    };
    expect(
      parseError(pluginDeclarationSchema, { ...declaration, capabilities: [capability] })
    ).toContain('服务操作需要声明 Cordis 服务与方法：svc.cap');
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        capabilities: [{ ...capability, kind: 'connector', id: 'con.cap' }]
      })
    ).toContain('连接器契约不完整：con.cap');
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        capabilities: [
          {
            ...capability,
            kind: 'session',
            id: 'acct.cap',
            dataClasses: ['personal-read']
          }
        ]
      })
    ).toContain('账号操作无效：acct.cap');
    const accountPermission = [{ resourceType: 'r', action: 'a', connection: 'mail' }];
    const sessionAccount = {
      kind: 'session',
      id: 'mail.list',
      entry: 'e',
      version: '1.0.0',
      title: 'Mail',
      description: 'List mail',
      input: { type: 'object' },
      effect: 'none',
      dataClasses: ['personal-read'],
      permissions: accountPermission
    };
    const legacyAccount = {
      ...capability,
      kind: 'connector',
      id: 'mail.old',
      connector: 'mail',
      operation: 'list',
      input: { type: 'object' },
      effect: 'none',
      permissions: accountPermission
    };
    expect(
      parseError(pluginDeclarationSchema, {
        ...declaration,
        connections: [connection],
        capabilities: [sessionAccount, legacyAccount]
      })
    ).toContain('账号操作别名重复：connector.mail.list');
  });

  it('localizes provider, requirement, runtime metadata and package path messages', () => {
    expect(
      parseError(declaredProviderSchema, { ...provider, authMethods: ['oauth-pkce', 'oauth-pkce'] })
    ).toContain('认证方式重复：docs');
    expect(
      parseError(declaredProviderSchema, { ...provider, authorizationScopesByMethod: { cli: [] } })
    ).toContain('未知认证方式：cli');
    expect(
      parseError(declaredProviderSchema, { ...provider, authorizationScopes: ['missing'] })
    ).toContain('未知授权范围：docs');
    expect(
      parseError(declaredProviderSchema, {
        ...provider,
        endpoints: { origins: ['https://example.test'], token: 'https://other.test/token' }
      })
    ).toContain('未声明的认证来源：docs');
    const requirement = { kind: 'tool', id: 'a', version: '1.0.0' };
    expect(parseError(pluginCapabilityRequirementsSchema, [requirement, requirement])).toContain(
      '能力要求重复'
    );
    expect(
      parseError(pluginClientRequirementsSchema, [
        { id: 'a', version: '1.0.0' },
        { id: 'a', version: '1.0.0' }
      ])
    ).toContain('客户端模块要求重复');
    expect(() => pluginPackagePathSchema.parse('a/../b')).toThrow('需要包内相对路径');
    expect(() => pluginRuntimeMetadataSchema.parse({ schemaVersion: 1 })).toThrow(
      '运行时元数据需要 Bundle 或 Profile'
    );
    expect(() =>
      pluginRuntimeMetadataSchema.parse({ schemaVersion: 1, profile: { bundles: ['a', 'a'] } })
    ).toThrow('Bundle 选择重复');
    expect(() => parsePluginPackageMetadata({ name: 'pkg', keeco: { plugin: {} } })).toThrow(
      '请将 package.json 中的 keeco.plugin 移到 Bundle Cordis patch 的 keeco 行'
    );
  });

  it('localizes model service catalog conflicts', () => {
    const endpoint = (id: string, baseUrl: string) => ({
      id,
      baseUrl,
      aliases: [],
      credentials: []
    });
    const service = (
      id: string,
      endpoints: ReturnType<typeof endpoint>[],
      source: 'builtin' | 'installed' = 'installed'
    ) => ({
      service: {
        id,
        name: id,
        title: id,
        version: '1.0.0',
        digest: 'sha256:' + 'a'.repeat(64),
        source,
        endpoints,
        modelQueries: [],
        usageQueries: []
      },
      routes: []
    });
    expect(
      () =>
        new ModelServiceCatalog([
          service('first', [endpoint('ep', 'https://dup.test/v1')]),
          service('second', [endpoint('ep', 'https://dup.test/v1')])
        ])
    ).toThrow('second 与 first 的端点地址冲突');
    const route = (id: string, baseUrl: string, protocol: string, setup: boolean) => ({
      id,
      baseUrl,
      protocol,
      operations: {},
      modelService: {
        id: 'svc',
        name: 'svc',
        version: '1.0.0',
        endpoint: 'ep',
        discovery: { mode: 'manual' as const }
      },
      ...(setup ? { setup: { order: 1, label: 'Setup' } } : {})
    });
    expect(
      () =>
        new ModelServiceCatalog([
          {
            ...service('svc', [endpoint('ep', 'https://one.test/v1')]),
            routes: [
              route('r1', 'https://one.test/v1', 'chat-completions', true),
              route('r1', 'https://two.test/v1', 'responses', true)
            ]
          }
        ])
    ).toThrow('svc 重复声明了 setup r1');
    expect(
      () =>
        new ModelServiceCatalog([
          {
            ...service('svc', [endpoint('ep', 'https://one.test/v1')]),
            routes: [
              route('r1', 'https://one.test/v1', 'chat-completions', false),
              route('r2', 'https://one.test/v1', 'chat-completions', false)
            ]
          }
        ])
    ).toThrow('svc 重复声明了 chat-completions');
    expect(() =>
      modelServiceDirectory.configure('tenant-x', {
        installed: [service('builtin-one', [], 'builtin')]
      })
    ).toThrow('builtin-one 不是可安装的注册项');
  });

  it('localizes app store manifest, composition and settings messages', () => {
    const legacy = { schemaVersion: 1, hosts: ['desktop'], capabilities: [], permissions: [] };
    expect(
      parseError(appStoreManifestSchema, {
        ...legacy,
        configuration: [{ key: 'token', kind: 'string', required: true, configureAt: 'usage' }]
      })
    ).toContain('延后配置的资源项不能设为安装时必填');
    expect(
      parseError(appStoreManifestSchema, {
        ...legacy,
        presentation: { capabilityNotes: [{ capabilityKey: 'missing', text: 'note' }] }
      })
    ).toContain('每个已声明能力只能有一条说明');
    expect(
      parseError(appStoreManifestSchema, {
        ...legacy,
        presentation: { media: [{ url: '/app-store/a.png', alt: 'preview', host: 'web' }] }
      })
    ).toContain('预览宿主必须已声明');
    const v2 = (composition: object) => ({
      schemaVersion: 2,
      hosts: ['desktop'],
      capabilities: [],
      permissions: [],
      application: { position: 'standalone', display: 'application', domains: ['research'] },
      composition: {
        type: 'app-composition-v1',
        provides: [],
        contains: [],
        requires: [],
        uses: [],
        entrypoints: [],
        ...composition
      }
    });
    const provides = {
      key: 'research',
      kind: 'agent',
      locator: { kind: 'artifact-path', path: 'agent.json' }
    };
    expect(
      parseError(
        appStoreManifestSchema,
        v2({ provides: [provides], contains: [{ key: 'research', ...reference() }] })
      )
    ).toContain('交付组件不能重复');
    expect(
      parseError(
        appStoreManifestSchema,
        v2({
          contains: Array.from({ length: 33 }, (_, index) => ({
            key: `c${index}`,
            ...reference()
          })),
          requires: Array.from({ length: 33 }, () => reference())
        })
      )
    ).toContain('直接版本关系数量超出上限');
    expect(
      parseError(
        appStoreManifestSchema,
        v2({
          uses: [
            { key: 'u', kind: 'source', capabilityKey: 'web.search' },
            { key: 'u', kind: 'source', capabilityKey: 'web.search' }
          ]
        })
      )
    ).toContain('声明键不能重复');
    expect(
      parseError(
        appStoreManifestSchema,
        v2({
          provides: [provides],
          entrypoints: [{ key: 'start', componentKey: 'missing', action: 'run' }]
        })
      )
    ).toContain('入口必须引用已交付的组件');
    expect(() => appStoreStringListSchema.parse(['a', 'a'])).toThrow('列表值不能重复');
    const sessionId = newEntityId();
    expect(
      parseError(appStoreUsageInvestigationSchema, {
        initiator: { kind: 'local-owner', ownerId: newEntityId() },
        agentId: null,
        versionLabel: null,
        destination: null,
        navigation: { sessionId, path: `/session/${newEntityId()}` }
      })
    ).toContain('会话导航必须与权威 ID 一致');
  });

  it('localizes shared contract schema messages', () => {
    expect(
      parseError(managedConnectionSchema, {
        kind: 'service',
        connectionId: newEntityId(),
        connectorId: 'mail',
        ownerId: newEntityId(),
        ownerAccountId: 'acct:abc',
        visibility: 'personal',
        accountLabel: 'Mail',
        grantedOperations: [],
        status: 'active',
        connectedAt: '2026-01-01T00:00:00Z',
        expiresAt: null
      })
    ).toContain('连接必须且只能指定一个所有者');
    expect(
      parseError(outerRunSubmitSchema, {
        requestKey: 'request-1',
        prompt: 'hello',
        agents: ['a', 'a']
      })
    ).toContain('智能体 id 不能重复');
    expect(() => projectFileGlobSchema.parse({ pattern: 'C:/x' })).toThrow(
      '请使用项目内相对路径的 glob 模式。'
    );
    expect(() =>
      researchSourceSchema.parse({ url: 'https://example.test/page#frag', scope: 'page' })
    ).toThrow('请使用 HTTP(S) 页面或以 / 结尾的目录地址，且不能包含凭据或片段。');
    const attachmentId = newEntityId();
    expect(
      parseError(sessionContentSnapshotSchema, {
        version: 1,
        resourceKind: 'session',
        resourceId: newEntityId(),
        revision: 1,
        title: 'Snapshot',
        context: [
          {
            role: 'input',
            text: '',
            inputId: null,
            attachmentVersionIds: [attachmentId]
          }
        ],
        contentRefs: []
      })
    ).toContain('会话附件引用不完整');
    expect(
      parseError(sessionProcessEventPayloadSchema, {
        process: {
          version: 1,
          kind: 'meeting',
          role: 'input',
          status: 'running',
          title: 'Meeting',
          runId: 'run-1'
        },
        processSource: { producer: { type: 'service', id: 'meeting' }, generation: 0, revision: 1 },
        runId: 'run-2'
      })
    ).toContain('流程因果引用必须与完整检查点一致');
    const basis = {
      authority: 'device',
      domain: 'identity',
      scope: { tenantId: 't-1', userId: 'u-1' },
      id: newEntityId(),
      revision: 'r-1'
    };
    expect(
      parseError(authorizationEvidenceSchema, {
        schemaVersion: 1,
        basis: [
          { ...basis, contentDigest: 'sha256:' + 'a'.repeat(64) },
          { ...basis, contentDigest: 'sha256:' + 'b'.repeat(64) }
        ],
        confirmedScopeDigest: 'sha256:' + 'c'.repeat(64),
        policyVersion: 'v-1'
      })
    ).toContain('不可变修订摘要冲突');
    expect(
      parseError(PeerSessionScopeSchema, {
        sessionIds: [newEntityId()],
        actions: ['input.submit']
      })
    ).toContain('会话访问需要包含读取权限');
    expect(
      parseError(PeerSessionScopeSchema, {
        sessionIds: [newEntityId()],
        actions: ['read', 'attachment.submit']
      })
    ).toContain('发送附件需要输入权限');
    expect(() => authoringExecutionSchema.parse({ tools: ['a', 'a'] })).toThrow('工具重复');
    expect(
      parseError(sessionPlanCall, { id: 'toString', op: 'os.events.list', args: {} })
    ).toContain('方案名称使用了保留字');
    expect(
      parseError(sessionPlanCall, {
        id: 'A',
        op: 'os.events.list',
        args: {},
        each: { from: 'B.items', where: { due: {} } }
      })
    ).toContain('至少需要声明一个比较条件');
  });

  it('localizes system record action validation messages', () => {
    expect(
      parseError(systemRecordActions['events.create'], {
        title: 'Meeting',
        startAt: '2026-01-01T00:00:00Z',
        endAt: '2026-02-02T00:00:00Z'
      })
    ).toContain(
      'endAt 必须在 startAt 之后且不超过 31 天。全天日程的起止时间为 00:00，且不包含结束日期。'
    );
    expect(
      parseError(systemRecordActions['events.create'], {
        title: 'Meeting',
        startAt: '2026-01-01T00:00:00Z',
        endAt: '2026-01-01T01:00:00Z',
        repeat: { every: 'day', count: 2, until: '2026-01-05' }
      })
    ).toContain('count 和 until 不能同时填写。');
    expect(
      parseError(systemRecordActions['reminders.create'], {
        title: 'Report',
        dueAt: '2026-01-01T00:00:00Z',
        dueOn: '2026-01-01'
      })
    ).toContain('dueAt（具体时间）与 dueOn（全天日期）只能填写一个。');
    expect(
      parseError(systemRecordActions['reminders.create'], {
        title: 'Report',
        repeat: { every: 'day' }
      })
    ).toContain('重复提醒需要设置到期时间或日期。');
    expect(
      parseError(systemRecordActions['reminders.update'], {
        reminder: { ref: 'reminder-1', title: 'Report' }
      })
    ).toContain('至少需要指定一个要修改的字段。');
    expect(
      parseError(systemRecordActions['events.update'], {
        event: { ref: 'event-1', title: 'Meeting' },
        startAt: '2026-01-01T00:00:00Z'
      })
    ).toContain('startAt 与 endAt 需要同时填写，且间隔不超过 31 天。');
  });

  it('localizes mobile device payload messages while keeping the target code', () => {
    expect(
      parseError(mobileDevicePayloads['device.start'], {
        action: 'photo.fetch',
        input: {},
        importCopy: true
      })
    ).toContain('文件导入无效');
    expect(
      parseError(mobileDevicePayloads['device.start'], {
        action: 'file.pick',
        input: {},
        preview: true
      })
    ).toContain('图片预览无效');
    expect(
      parseError(mobileDevicePayloads['device.start'], {
        action: 'file.pick',
        input: {},
        file: { mode: 'read' }
      })
    ).toContain('设备文件请求无效');
    expect(
      parseError(mobileDevicePayloads['device.start'], { action: 'photo.fetch', input: {} })
    ).toContain('设备操作无效');
    expect(
      parseError(mobileDevicePayloads['device.start'], { action: 'wifiSetup.status', input: {} })
    ).toContain('device_target_required');
  });

  it('localizes bundle patch and profile compiler messages', async () => {
    expect(() => parseBundlePatch('- [', 'p.yml', false)).toThrow(/无效的 patch 文档 p\.yml：/);
    expect(() => parseBundlePatch('a: 1', 'p.yml', false)).toThrow(
      'patch 文档 p.yml 必须是顶层列表'
    );
    expect(() => parseBundlePatch('- keeco: {}\n  other: 1', 'p.yml', false)).toThrow(
      'p.yml 中只能有一条独立的 keeco 声明'
    );
    expect(() => parseBundlePatch('- id: a\n  config: !!js process.env', 'p.yml', false)).toThrow(
      'p.yml 中包含可执行配置表达式：未获批准的部署配置不允许使用'
    );
    expect(() => mergeBundleDeclaration(declaration as never, declaration as never)).toThrow(
      '一个 Bundle 的 patch 文件中只能包含一个插件声明'
    );
    const bundleMetadata = {
      format: 'package' as const,
      runtime: { schemaVersion: 1 as const, bundle: { patch: ['p.yml'] } }
    };
    expect(() => readBundleDeclaration(bundleMetadata, () => undefined)).toThrow(
      '缺少 Bundle patch：p.yml'
    );
    expect(() =>
      readBundleDeclaration(bundleMetadata, () => new Uint8Array(2 * 1024 * 1024 + 1))
    ).toThrow('Bundle patch 超过 2 MiB：p.yml');
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(() =>
      readBundleDeclaration(bundleMetadata, () =>
        encode(
          [
            '- keeco:',
            '    specVersion: "1.1"',
            '    displayName: T',
            '    summary: S',
            '    purpose: content',
            '    capabilities: []',
            '- insert:',
            '    - { id: a, name: m }',
            '    - { id: a, name: n }'
          ].join('\n')
        )
      )
    ).toThrow('Cordis 条目 id 必须显式且唯一');
    expect(() =>
      readBundleDeclaration(bundleMetadata, () =>
        encode(
          [
            '- keeco:',
            '    specVersion: "1.1"',
            '    displayName: T',
            '    summary: S',
            '    purpose: content',
            '    capabilities:',
            '      - { kind: tool, id: cap, version: "1.0.0", title: T, description: D, input: {}, output: {}, effect: none, permissions: [] }',
            '- insert:',
            '    - { id: a, name: m }',
            '    - { id: b, name: n }'
          ].join('\n')
        )
      )
    ).toThrow('能力必须指明其所属的 Cordis 插入条目：cap');
    const layer = (patches: object[]) => ({
      origin: { kind: 'deployment' as const, label: 'd' },
      expressionsApproved: true,
      patches
    });
    expect(() =>
      composeProfileLayers([
        {
          origin: { kind: 'deployment', label: 'x' },
          expressionsApproved: false,
          patches: [{ id: 'a', config: { v: { __jsExpr: '1' } } }]
        }
      ])
    ).toThrow(
      'layer {"kind":"deployment","label":"x"} 中包含可执行配置表达式：未获批准的部署配置不允许使用'
    );
    expect(() => validateLayerPatches([null as never], {})).toThrow(
      'Profile 的每个补丁必须是对象。'
    );
    expect(() => validateLayerPatches([{ id: 'a', unknown: true }], {})).toThrow(
      '原生 Include 补丁不支持字段 "unknown"'
    );
    expect(() => validateLayerPatches([{ id: 'a' }], { forbiddenPatchFields: ['id'] })).toThrow(
      '部署策略拒绝补丁字段 "id"'
    );
    const composed = composeProfileLayers([
      layer([
        {
          insert: [
            { id: 'dup', name: 'm' },
            { id: 'dup', name: 'n' }
          ]
        }
      ])
    ]);
    expect(composed.diagnostics.map((item) => item.message)).toContain('条目 id 重复：dup');
    const compiled = await compileNativeProfile(
      [layer([{ insert: [{ id: 'a', name: 'missing' }] }])],
      {
        resolveModule: () => false,
        assignRole: () => undefined,
        requiredRoles: ['api']
      }
    );
    expect(compiled.diagnostics.map((item) => item.message)).toEqual(
      expect.arrayContaining([
        '条目 a 的模块 missing 无法在包闭包中解析',
        '条目 a（missing）未分配任何运行时角色',
        '必需角色 api 在组合后没有任何条目'
      ])
    );
  });
});

describe('localized harness session and registry messages', () => {
  it('localizes session sequence and log-offset bounds', async () => {
    const { SessionSeq, SessionLogOffset } = await import('@keeco/harness/runtime/session');
    expect(() => SessionSeq(-1)).toThrow('SessionSeq 必须是非负安全整数，实际为 -1。');
    expect(() => SessionSeq(1.5)).toThrow(/SessionSeq 必须是非负安全整数/);
    expect(() => SessionLogOffset(-2)).toThrow('SessionLogOffset 必须是非负安全整数，实际为 -2。');
  });

  it('localizes session header validation', async () => {
    const { Session, SessionId } = await import('@keeco/harness/runtime/session');
    const id = SessionId('localized-header');
    expect(() =>
      Session.create(id, undefined, {
        version: 4,
        id: SessionId('other'),
        createdAt: 1,
        isSeeded: false
      })
    ).toThrow(/与会话 id .* 不一致/);
    expect(() =>
      Session.create(id, undefined, { version: 4, id, createdAt: -1, isSeeded: false })
    ).toThrow('会话头 createdAt 必须是非负安全整数。');
    expect(() =>
      Session.create(id, undefined, {
        version: 4,
        id,
        createdAt: 1,
        isSeeded: false,
        cwd: 'relative/path'
      })
    ).toThrow(/会话头 cwd 必须是绝对路径/);
    expect(() =>
      Session.create(id, undefined, { version: 4, id, createdAt: 1, isSeeded: 'no' as never })
    ).toThrow('会话头 isSeeded 必须是布尔值。');
    expect(() =>
      Session.create(id, undefined, {
        version: 4,
        id,
        createdAt: 1,
        isSeeded: false,
        origin: 'x' as never
      })
    ).toThrow('会话头 origin 必须是 "subagent"。');
    expect(() =>
      Session.create(id, undefined, { version: 3 as never, id, createdAt: 1, isSeeded: false })
    ).toThrow(/会话头版本必须是 4/);
  });

  it('localizes seed envelope, surface and trace failures', async () => {
    const { Session, SessionId } = await import('@keeco/harness/runtime/session');
    const id = SessionId('localized-seed');
    expect(() =>
      Session.create(id, [{ type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } } as never])
    ).toThrow(/种子事件序号为 1（期望 0）/);
    expect(() =>
      Session.create(id, [{ type: 'user/message', seq: 0, time: 1, data: {}, extra: 1 } as never])
    ).toThrow(/种子事件的事件信封无效/);
    const session = Session.create(id);
    session.append('turn/start', { turn: 1 });
    expect(() => session.append('turn/start', { turn: 2 })).toThrow(/仍处于打开状态/);
    expect(() => session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })).toThrow(
      /与当前打开的 turn 1 不一致/
    );
    expect(() =>
      // @ts-expect-error image/offload is a plugin-projected event outside the core SessionEventMap
      session.append('image/offload', { messageId: 'm' } as never)
    ).toThrow(/需要消息投影/);
  });

  it('localizes session store, fork and handle errors', async () => {
    const { Context } = await import('@keeco/cordis');
    const {
      SessionStore,
      SessionId,
      SessionSeq,
      SessionAlreadyExistsError,
      SessionAlreadyOwnedError,
      SessionReadOnlyError,
      SessionHandleClosedError
    } = await import('@keeco/harness/runtime/session');
    const ctx = new Context();
    const store = new SessionStore(ctx);
    try {
      const source = store.create(SessionId('localized-store'));
      source.append('turn/start', { turn: 1 });
      expect(() => store.create(SessionId('localized-store'))).toThrow(
        '会话 "localized-store" 已存在。'
      );
      expect(() => store.fork(source, SessionSeq(99), SessionId('child'))).toThrow(
        /fork 边界 99 在会话 "localized-store" 中不存在/
      );
      expect(() => store.fork(SessionId('ghost'))).toThrow('会话 "ghost" 不存在');
      expect(() => store.fork(source, undefined, SessionId('localized-store'))).toThrow(
        /会话 "localized-store" 已存在/
      );
      expect(new SessionAlreadyExistsError(SessionId('x')).message).toBe('会话 "x" 已存在。');
      expect(new SessionAlreadyOwnedError(SessionId('x')).message).toBe(
        '会话 "x" 已被一个活跃写句柄占用。'
      );
      expect(new SessionReadOnlyError(SessionId('x'), 'append').message).toBe(
        '会话 "x"：读句柄不支持 append。'
      );
      expect(new SessionHandleClosedError(SessionId('x'), 'flush').message).toBe(
        '会话 "x"：句柄已关闭，无法执行 flush。'
      );
      expect(store.get(SessionId('localized-store'))).toBe(source);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('localizes agent registry, scope, timeout, kernel and capability messages', async () => {
    const { Context } = await import('@keeco/cordis');
    const { AgentRegistry } = await import('@keeco/harness/runtime/agent');
    const { bindScopeParent } = await import('@keeco/harness/runtime/scope');
    const { clampTimeout, idleWatchdog } =
      await import('../packages/harness/src/runtime/timeout.js');
    const { requestedCapabilities } = await import('@keeco/harness/kernel');
    const { Session, SessionId } = await import('@keeco/harness/runtime/session');
    const ctx = new Context();
    const registry = new AgentRegistry(ctx);
    try {
      const a: Record<string, unknown> = {};
      const b: Record<string, unknown> = {};
      bindScopeParent(b, a);
      expect(() => bindScopeParent(a, b)).toThrow('keeco 作用域：父级作用域链接会形成环。');
      expect(() => clampTimeout(0, 10, 100)).toThrow('timeoutMs 必须是正有限数值。');
      const watchdog = idleWatchdog(undefined, 100, 'code');
      let release: ((value: IteratorResult<string>) => void) | undefined;
      const iterator: AsyncIterator<string> = {
        next: () => new Promise((resolve) => (release = resolve))
      };
      const pending = watchdog.next(iterator);
      await expect(watchdog.next(iterator)).rejects.toThrow(
        'idleWatchdog 的 next 已有未完成调用。'
      );
      watchdog[Symbol.dispose]();
      await expect(watchdog.next(iterator)).rejects.toThrow('idleWatchdog 已释放。');
      release?.({ value: 'done', done: true });
      await expect(pending).resolves.toEqual({ value: 'done', done: true });
      expect(() =>
        requestedCapabilities({ name: 'p', kernel: true, apply: 1 as never } as never, {})
      ).toThrow('p：内核插件是带有 apply(ctx) 的对象。');
      expect(() =>
        requestedCapabilities(
          { name: 'p', kernel: true, apply: () => {}, provide: 'x' } as never,
          {}
        )
      ).toThrow('p：内核插件不能提供 Cordis 服务。');
      expect(() => registry.setFactory({} as never)).not.toThrow();
      expect(() => registry.setFactory({} as never)).toThrow('智能体工厂已注册。');
      const session = Session.create(SessionId('agent-id'));
      const agent = { id: 'other', session } as never;
      expect(() => registry.enter(agent, undefined)).toThrow(/与会话 id "agent-id" 不一致/);
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

describe('localized harness session errors and execution-plane refusals', () => {
  it('localizes late-write, input conflict and input refusal errors', () => {
    expect(
      new LateWriteError({
        runId: 'run-1',
        callId: 'call-1',
        expectedFence: 'fence-a',
        cause: 'fence-mismatch',
        currentFence: 'fence-b'
      }).message
    ).toBe(
      '迟到写入被拒绝：运行 run-1 调用 call-1 期望围栏 fence-a（fence-mismatch，当前 fence-b）'
    );
    expect(new LateWriteError({ runId: 'run-2', expectedFence: 'fence-a' }).message).toBe(
      '迟到写入被拒绝：运行 run-2 期望围栏 fence-a（fence-mismatch，当前 （无））'
    );
    expect(
      new RunInputConflictError({
        runId: 'run-1',
        inputId: 'in-1',
        conflict: 'content',
        recorded: { role: 'user', content: 'a' },
        replayed: { role: 'user', content: 'b' }
      }).message
    ).toBe('运行 run-1 的输入 in-1 已持久化记录为不同的 content（已记录 "a"，重放 "b"）');
    expect(
      new AcceptRunInputRefusalError({
        runId: 'run-1',
        runtimeSessionId: 'sess-1',
        inputId: 'in-1',
        reason: 'session-event-conflict'
      }).message
    ).toBe('运行 run-1 上的输入 in-1 被拒绝：session-event-conflict');
    expect(
      new AcceptRunInputRefusalError({
        runId: 'run-1',
        runtimeSessionId: 'sess-1',
        inputId: 'in-1',
        reason: 'session-seq-stale',
        actualEventCount: 3
      }).message
    ).toBe('运行 run-1 上的输入 in-1 被拒绝：session-seq-stale（已存储事件数 3）');
    expect(
      new AcceptRunInputRefusalError({
        runId: 'run-1',
        runtimeSessionId: 'sess-1',
        inputId: 'in-1',
        reason: 'tenant-mismatch',
        mappingTenantId: 'tenant-2'
      }).message
    ).toBe('运行 run-1 上的输入 in-1 被拒绝：tenant-mismatch（映射租户 tenant-2）');
  });

  it('localizes harness bootstrap and graph execution-plane refusals', async () => {
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'owner-1' });
    await expect(
      bootstrap.mountCandidate({
        role: 'api',
        publicationId: 'pub-1',
        candidateId: 'cand-1',
        entries: [],
        ownerId: 'owner-1',
        moduleResolver: {
          import: () => {
            throw new Error('unused');
          },
          list: () => []
        } as never
      })
    ).rejects.toThrow('harness 引导（api）的候选挂载需要 installationId；进程默认组合没有候选通道');
    expect(() =>
      bootstrap.switchInstallation('inst-1', 'cand-1', { publicationId: 'pub-1' })
    ).toThrow('harness 引导（api）没有安装 inst-1 的候选 cand-1');
    await bootstrap.close();
  });

  it('localizes trusted section refusal, missing session persistence and capability archive refusals', async () => {
    const root = new Context();
    try {
      expect(() =>
        registerTrustedSection(root, {
          name: 'mem',
          order: 1,
          trust: 'authorized-reference',
          text: 'reference'
        })
      ).toThrow('区段 mem：授权参考材料必须注册为上下文，而不是系统区段');
      expect(new MissingSessionPersistenceError('gen-1', 'pub-1', 'no backend').message).toBe(
        '代次 gen-1（发布 pub-1）没有会话持久化后端：no backend'
      );
      await expect(
        archivedWorkerCapabilitySources({
          importModule: async () => ({})
        })
      ).rejects.toThrow(
        '归档包 @keeco/agent-context 未导出 agentContextPlugin；固定的字节无法构建此能力行'
      );
      await expect(
        archivedWorkerCapabilitySources({
          importModule: async (name: string) =>
            name === '@keeco/agent-context'
              ? { agentContextPlugin: {} }
              : { createBudgetPlugin: () => undefined }
        })
      ).rejects.toThrow(/归档包 .* 未导出 .*；固定的字节无法构建此能力行/);
    } finally {
      await root.fiber.dispose();
    }
  });

  it('localizes personal-local governance refusal without a governed client factory', () => {
    expect(() =>
      createPersonalLocalModelClient({
        store: {} as never,
        credentials: {} as never,
        principal: { tenantId: 't', userId: 'u' } as never,
        governance: { quotaGuard: {} as never, usageMeter: null, traceSink: null }
      })
    ).toThrow(
      '个人本地治理需要受治理的调度客户端工厂（model-governance 仅限 Node；便携宿主无法提供配额/用量治理）'
    );
  });

  it('localizes bridged run settlement blocked and unreachable variant messages', async () => {
    let settlement:
      ((runId: string, context: { writerFence: string }) => Promise<void>) | undefined;
    const router = createBridgedRunRouter({
      orchestrator: {
        selectOrCreate: async (_input, onSettled) => {
          settlement = onSettled;
          return { path: 'bridge' } as never;
        },
        deliver: async () => true,
        canServeBinding: () => true
      },
      ledger: {
        settleBridgedRun: async () => ({
          settled: false,
          outcome: 'failed',
          blocked: 'writer-lost'
        }),
        resolveSessionForRun: async () => ({
          tenantId: 'tenant',
          publicationId: 'pub-1',
          conversationId: 'personal-local:run-1',
          runId: 'run-1',
          runtimeSessionId: 'personal-local-run-1',
          createdAt: new Date(0).toISOString(),
          generationId: 'gen-1',
          writerFence: 'fence-1'
        }),
        claimQueuedRun: async () => ({ claimed: false, reason: 'writer-conflict' }),
        releaseWriter: async () => undefined
      },
      runs: {
        getRun: async () =>
          ({
            id: 'run-1',
            tenantId: 'tenant',
            status: 'running',
            executionKind: 'harness',
            binding: { bindingId: 'b1' },
            input: { prompt: 'hi' },
            leaseGeneration: 1,
            createdAt: new Date(0),
            composition: { publicationId: 'pub-1' }
          }) as never,
        refuseQueuedRun: async () => ({ refused: false })
      },
      scanRecoverable: async () => [],
      generation: () => ({ id: 'gen-1', publicationId: 'pub-1' }),
      sessionPersistence: () => true,
      agentOptionsOf: async () => ({}) as never,
      prefix: 'personal-local'
    });
    expect(await router.route('run-1')).toBe('bridge');
    await expect(settlement!('run-1', { writerFence: 'fence-1' })).rejects.toThrow(
      '运行 run-1 结算受阻（writer-lost）；等待持久化收敛'
    );
    expect(() => assertNever('unexpected' as never, 'switch-site')).toThrow(
      '不可达分支（位于 switch-site）："unexpected"'
    );
    expect(() => assertNever('unexpected' as never)).toThrow('不可达分支："unexpected"');
  });
});

describe('localized plugin platform, interaction and bridge messages', () => {
  it('localizes plugin platform version, digest and route refusals', async () => {
    expect(() => assertValidVersion('latest')).toThrow('version 必须是显式的 semver');
    expect(() => assertValidVersion('v1.2.3')).toThrow(/显式的 semver/);
  });

  it('localizes A2UI JSONL validation', async () => {
    const { validateA2uiJsonl } = await import('@keeco/genui');
    expect(() => validateA2uiJsonl('')).toThrow('A2UI 需要 1–256 条 JSONL 消息。');
    expect(() => validateA2uiJsonl('{"not":"a message"}')).toThrow(/A2UI 消息 1：/);
  });

  it('localizes interaction view frame and control refusals', async () => {
    const { FrameRing } = await import('@keeco/interaction-view');
    const ring = new FrameRing();
    expect(() => ring.ingest({ dataRef: '', width: 1, height: 1, capturedAt: 0 } as never)).toThrow(
      '不含字节的帧不是有效帧'
    );
    const { ControlChannel } = await import('@keeco/interaction-view/control');
    const channel = new ControlChannel(
      {} as never,
      { execute: async () => ({ refused: { code: 'x', message: 'x' } }) },
      { currentTransformRevision: () => null }
    );
    await expect(
      channel.submit({ token: '', action: { kind: 'scroll' } as never })
    ).resolves.toMatchObject({
      refused: { code: 'token_unknown', message: '控制者令牌在此处未知' }
    });
  });

  it('localizes interaction node option bounds and pairing validation', async () => {
    const { NodeBrokerClient, NodeWsClient } = await import('@keeco/interaction-node');
    expect(
      () =>
        new NodeBrokerClient({
          baseUrl: 'http://127.0.0.1:1',
          nodeId: 'node-1',
          secret: 'secret',
          maxResponseBytes: 0
        })
    ).toThrow('maxResponseBytes 必须是正安全整数');
    expect(
      () =>
        new NodeWsClient({
          url: 'ws://127.0.0.1:1',
          claims: {} as never,
          secret: 'secret',
          link: {} as never,
          maxPayloadBytes: 0
        })
    ).toThrow('maxPayloadBytes 必须是正安全整数');
  });
});

describe('localized round4 package, sync and client messages', () => {
  it('localizes ZIP package framing, naming and part-size errors', () => {
    const bytes = new TextEncoder().encode('part');
    expect(() => parseZip(new Uint8Array(4))).toThrow('Office 包不是有效的 ZIP。');
    expect(() => parseZip(new Uint8Array(22))).toThrow('未找到 ZIP 中央目录结束记录。');
    expect(() => zipFromParts({ '../escape': bytes })).toThrow('ZIP 条目路径越出包根目录。');
    expect(() => zipFromParts({ '/absolute': bytes })).toThrow(
      'ZIP 条目名称是绝对路径或 UNC 风格。'
    );
    expect(() => zipFromParts({ 'C:drive': bytes })).toThrow('ZIP 条目名称带有盘符。');
  });

  it('localizes Redis rate-limit argument errors', async () => {
    const connection = { client: {}, isReady: () => true, close: async () => {} } as never;
    const limiter = createRateLimiter(connection, new RedisNamespace('keeco')).forTenant(
      'tenant-1'
    );
    await expect(limiter.consume('bucket', 0, 1000)).rejects.toThrow('限流值必须是正整数');
    await expect(limiter.consume('bucket', 5, 0)).rejects.toThrow('限流窗口必须是正毫秒数');
    await expect(limiter.consume('bucket', 5, 1000, 0)).rejects.toThrow('限流数量必须是正整数');
    await expect(limiter.status('bucket', 0, 1000)).rejects.toThrow('限流值必须是正整数');
    await expect(limiter.status('bucket', 5, 0)).rejects.toThrow('限流窗口必须是正毫秒数');
  });

  it('localizes ASR protocol payload and upstream errors', () => {
    for (const parse of [
      parseOpenAICompatibleMessage,
      parseDashScopeMessage,
      parseXfyunRTASRMessage
    ]) {
      const [event] = parse('[]') as [{ kind: string; cause: AsrProviderError }, boolean];
      expect(event.kind).toBe('error');
      expect(event.cause).toBeInstanceOf(AsrProviderError);
      expect(event.cause.message).toContain('消息载荷格式错误');
    }
    const [badType] = parseOpenAICompatibleMessage('{"type":5}');
    expect((badType as { cause: AsrProviderError }).cause.message).toContain('消息类型格式错误');
    const [upstream] = parseOpenAICompatibleMessage('{"type":"error"}');
    expect((upstream as { cause: AsrProviderError }).cause.message).toContain('上游错误');
  });

  it('localizes S3 object store configuration and pagination errors', async () => {
    const base = {
      endpoint: 'http://127.0.0.1:9000',
      region: 'us-east-1',
      bucket: 'keeco-test',
      prefix: 'traces/',
      forcePathStyle: true,
      accessKeyId: 'a',
      secretAccessKey: 'b',
      timeoutMs: 5_000
    };
    expect(() => new S3ObjectStore({ ...base, endpoint: 'not a url' })).toThrow('S3 endpoint 无效');
    expect(() => new S3ObjectStore({ ...base, bucket: 'BAD' })).toThrow('S3 bucket 名称无效');
    expect(() => new S3ObjectStore({ ...base, timeoutMs: 0 })).toThrow('S3 timeoutMs 必须是正整数');
    expect(() => new S3ObjectStore({ ...base, bucket: 'BAD' })).toThrow(ObjectStoreError);
  });

  it('localizes public Skill source URLs, GitHub links and hub errors', async () => {
    const source = new PublicSkillSource(async () => new TextEncoder().encode('x'));
    await expect(source.discover('http://example.test/skill')).rejects.toThrow(
      '请使用不含登录信息和查询参数或片段的公开 HTTPS 仓库或文件链接。'
    );
    await expect(source.discover('https://user:secret@example.test/skill')).rejects.toThrow(
      SkillHubError
    );
    await expect(source.discover('https://example.test/skill?x=1')).rejects.toThrow(
      '请使用不含登录信息和查询参数或片段的公开 HTTPS 仓库或文件链接。'
    );
    await expect(source.discover('https://github.com/Example/.git')).rejects.toThrow(
      'GitHub 仓库链接无效。'
    );
    expect(typeof inspectHubPackage).toBe('function');
  });

  it('localizes Office argument, error factory and image validation messages', () => {
    expect(invalidRequest().message).toBe('office: 请求无效');
    expect(notFound().message).toBe('office: 未找到文档或方案');
    expect(conflict().message).toBe('office: 文档变更冲突');
    expect(idempotencyConflict().message).toBe('office: 幂等键被用于不同的输入');
    expect(() => parseInvocation('create', '{"title":"x"}')).toThrow(
      'office: create 需要显式 format'
    );
    expect(() => parseInvocation('setdefaults', '{"themeId":"briefing"}')).toThrow(
      '按主题名称设置默认值时需要 format'
    );
    expect(() => parseInvocation('transact', '{"commands":[]}')).toThrow(
      'office: transact 需要来自文档回执或所选文档的 arguments.documentId。'
    );
    expect(() => parseInvocation('startgeneration', '{"documentId":"d","outline":"[]"}')).toThrow(
      'outline 必须是对象。'
    );
    expect(() => parseInvocation('transact', '{"documentId":"d","commands":[]}')).toThrow(
      OfficeArgumentError
    );
    expect(() => validateImage(new Uint8Array([1, 2, 3]))).toThrow('图像不是可解码的 PNG 或 JPEG');
    expect(() => validateImage(new Uint8Array([1, 2, 3]))).toThrow(ImageValidationError);
  });

  it('localizes Office inspection window failures', () => {
    expect(() => wordInspectionWindow({})).toThrow('Word 块不可用。');
    expect(() => pptxInspectionWindow({})).toThrow('演示文稿幻灯片不可用。');
    expect(() => wordInspectionWindow({ blocks: [] }, 'missing')).toThrow('未找到 Word 块。');
    expect(() =>
      wordInspectionWindow({ blocks: [{ blockId: 'a', type: 'paragraph', text: 'x' }] }, 'a', 9)
    ).toThrow('请使用来自 outline 或 next.input 的 Word 块偏移量。');
  });

  it('localizes credential store conflicts and ambiguous records', async () => {
    const store = new InMemoryCredentialStore();
    const key = credentialKey('notes', 'one');
    await store.modifyRecord('t1', key, async () => ({ grant: { token: 'x' } }));
    await store.modifyRecord('t2', key, async () => ({ grant: { token: 'y' } }));
    await expect(store.readSole(key)).rejects.toThrow('有多条凭证记录匹配此键。');
    await expect(store.readSole(key)).rejects.toThrow(CredentialError);
  });

  it('localizes identity closure, personal purge and activation cleanup errors', () => {
    expect(new AccountClosureError([]).message).toBe(
      '账号注销需要完成所有权交接或待处理的迁移清理'
    );
    expect(new PersonalSpaceBusyError().message).toBe(
      '个人空间仍有进行中的任务或上传，请待其结束后重试'
    );
    const error = new PluginActivationCleanupError({ release: async () => {} }, new Error('x'));
    expect(error.message).toBe('插件激活清理失败');
  });

  it('localizes execution admission, exit plan, account claim and export channel messages', async () => {
    expect(new RunCompositionAdmissionError().message).toBe(
      '已发布的插件组合在此执行节点上尚未就绪'
    );
    expect(unknownDocumentBoundary().detail).toBe(
      '文档域未枚举，且未提供云端计数投影：其大小未知而非零。在文档所有者提供事实之前，不得批准删除计划。'
    );
    const plan = buildCloudExitPlan({
      tenantId: 't',
      generatedAt: '2026-01-01T00:00:00.000Z',
      resources: [
        { resourceKind: 'session', resourceId: 's1', authority: 'cloud', governance: 'restricted' },
        { resourceKind: 'session', resourceId: 's2', authority: 'local', governance: 'none' },
        { resourceKind: 'session', resourceId: 's3', authority: 'cloud', governance: 'none' }
      ],
      pendingIntents: [],
      handoffs: []
    });
    expect(plan.resources.map((row) => row.reason)).toEqual([
      '企业/第三方策略将此资源保留在其授权方',
      '本地授权已是导出源',
      '云端授权必须先完成移交，其副本才可信'
    ]);
    expect(plan.blockers.map((row) => row.detail)).toContain('云端授权资源尚无移交记录');
    const refused = planAccountClaim({
      tenantId: 't',
      from: { principal: { type: 'user', id: 'u1' }, accountId: 'a1' },
      to: { principal: { type: 'user', id: 'u2' }, accountId: 'a2' },
      provenSameHuman: false,
      checkpoints: [],
      openIntents: [],
      fromPreference: null,
      toPreference: null,
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    expect(refused).toMatchObject({
      status: 'refused',
      reason: '账号认领需要 A02 证明两个身份属于同一人'
    });
    const claimed = planAccountClaim({
      tenantId: 't',
      from: { principal: { type: 'user', id: 'u1' }, accountId: 'a1' },
      to: { principal: { type: 'user', id: 'u2' }, accountId: 'a2' },
      provenSameHuman: true,
      checkpoints: [{ checkpointId: 'c1', resourceKind: 'session', resourceId: 's' }],
      openIntents: [],
      fromPreference: null,
      toPreference: null,
      createdAt: '2026-01-01T00:00:00.000Z'
    });
    if (claimed.status !== 'planned') throw new Error('expected plan');
    expect(claimed.plan.steps[0]?.detail).toBe('游标绑定按主体隔离；目标将基于全新快照重建');
    const channel = createArtifactExportChannel({
      authority: {
        describe: async () => null,
        read: async () => {
          throw 'boom';
        }
      },
      artifacts: {
        put: async () => {
          throw new Error('unused');
        }
      }
    });
    const delivered = await channel.deliver({
      idempotencyKey: 'k',
      target: { targetId: 't1', kind: 'export', destination: 'd' },
      items: [{ resourceId: 'r', versionRef: 'v', digest: 'sha256:' + 'a'.repeat(40) }],
      tenantId: 't'
    });
    expect(delivered).toMatchObject({ outcome: 'unknown', evidenceRef: '导出失败' });
  });

  it('localizes handoff restore decisions and conversation group store validation', async () => {
    const sealed = {
      transferId: 'tr-1',
      tenantId: 't1',
      resourceKind: 'session',
      resourceId: 's1',
      phase: 'source-sealed',
      supersededBy: null,
      aborted: null
    } as never;
    const coordinator = new AuthorityHandoffCoordinator({
      create: async () => 'created',
      read: async () => null,
      update: async () => null,
      listByResource: async () => [sealed]
    });
    expect(await coordinator.inspectRestore('t1', 'session', 's1')).toMatchObject({
      mode: 'read-only',
      reason: '已存在封存的交接；写入前请对照当前权威核对。'
    });
    const open = new AuthorityHandoffCoordinator({
      create: async () => 'created',
      read: async () => null,
      update: async () => null,
      listByResource: async () => []
    });
    expect(await open.inspectRestore('t1', 'session', 's1')).toEqual({
      mode: 'writable',
      reason: '此资源没有已封存的移交'
    });
    const store = new ConversationGroupStore();
    expect(() =>
      store.prepareAndInstall(
        { entries: [{ kind: 'group', key: 'a' }], groups: { kind: 'replace', snapshots: [] } },
        () => undefined
      )
    ).toThrow('会话分组记录与根引用必须一一对应');
    expect(() =>
      store.prepareAndInstall(
        {
          entries: [
            { kind: 'group', key: 'a' },
            { kind: 'group', key: 'a' }
          ],
          groups: {
            kind: 'replace',
            snapshots: [
              {
                key: 'a',
                members: [],
                data: { turn: 1, closed: false, summary: { counts: [], runningDetail: '' } }
              }
            ]
          }
        },
        () => undefined
      )
    ).toThrow('会话分组 "a" 存在重复的根引用');
  });

  it('localizes legacy import CLI and agenda schema messages', async () => {
    expect(() =>
      parseLegacyArchiveCliArgs(['--config', 'a', '--source', 'b', '--plan-digest', 'x'])
    ).toThrow('--plan-digest 只能与 --apply 一起使用');
    expect(() =>
      parseLegacyUsageImportCliArgs([
        '--config',
        'a',
        '--source',
        'b',
        '--target',
        'c',
        '--plan-digest',
        'x'
      ])
    ).toThrow('--plan-digest 只能与 --apply 一起使用');
    expect(() =>
      parseLegacyImportCliArgs([
        '--config',
        'a',
        '--source',
        'b',
        '--target',
        'c',
        '--plan-digest',
        'x'
      ])
    ).toThrow('--plan-digest 只能与 --apply 一起使用');
    expect(() => parseLegacyImportCliArgs(['--config', '--source', 'b'])).toThrow(
      '--config 需要提供值'
    );
    await expect(
      importLegacyDocumentHistory({} as never, {
        sourceSchema: 'a',
        targetSchema: 'b',
        planDigest: 'x'
      })
    ).rejects.toThrow('计划摘要仅对 apply 有效');
    await expect(
      importLegacyDocumentHistory({} as never, { sourceSchema: 'a', targetSchema: 'a' })
    ).rejects.toThrow(LegacyDocumentImportError);
    const unused = async () => {
      throw new Error('unused');
    };
    const read = agendaTools(() => undefined, unused, unused).find(
      (tool) => tool.id === 'agenda.events.read'
    )!;
    const parsed = read.schema.safeParse({
      from: '2026-01-02T00:00:00+08:00',
      until: '2026-01-01T00:00:00+08:00'
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues[0]?.message).toBe('查询范围不能为空，且跨度不能超过 366 天。');
  });
});

describe('localized round5 package, runtime and client messages', () => {
  it('localizes JSON schema and value schema DSL diagnostics', () => {
    expect(() =>
      assertSupportedJsonSchema({ type: 'object', additionalProperties: 'yes' })
    ).toThrow('不支持的 JSON schema：schema.additionalProperties 必须是布尔值');
    expect(() =>
      assertSupportedJsonSchema({ type: 'object', required: ['missing'], properties: {} })
    ).toThrow('不支持的 JSON schema：schema.required 列出了 "missing"，但它不在 properties 中');
    expect(() => assertSupportedJsonSchema({ oneOf: [{ type: 'string' }] })).toThrow(
      '不支持的 JSON schema：schema.oneOf 必须是至少包含两个 schema 的数组'
    );
    expect(() => assertSupportedJsonSchema({ type: 'object', pattern: 'x' })).toThrow(
      '不是支持的关键字（支持子集：type/oneOf/properties/required/additionalProperties/items/enum/const + 注解）'
    );
    expect(() => assertSupportedJsonSchema({ type: ['string'] })).toThrow(
      'schema.type 必须是单个类型字符串（不支持类型数组）'
    );
    expect(() => assertObjectJsonSchema({ type: 'string' })).toThrow(
      'schema.type 必须是 "object"（结构化输出以对象为根）'
    );
    expect(() =>
      assertSupportedJsonSchema({
        type: 'object',
        properties: { a: { type: 'string' } },
        additionalProperties: false,
        required: ['b']
      })
    ).toThrow(JsonSchemaError);
  });

  it('localizes tool lookup, output and argument diagnostics', () => {
    expect(new ToolNotFoundError('missing').message).toBe('未知工具 "missing"');
    expect(new ToolNotFoundError('hidden', '由其他工具代理').message).toBe(
      '未知工具 "hidden"：由其他工具代理'
    );
    expect(new ToolOutputError('t', ['a', 'b', 'c', 'd', 'e', 'f', 'g']).message).toBe(
      '工具 "t" 返回了无效输出：a; b; c; d; e; 另有 2 项'
    );
    expect(validateArgs({ limit: { type: 'integer', required: true } }, { limit: 1.5 })).toEqual([
      '"limit" 必须是整数'
    ]);
    expect(validateArgs({ title: { type: 'string', required: true } }, { title: 3 })).toEqual([
      '"title" 必须是字符串'
    ]);
    expect(
      validateArgs({ count: { type: 'number', required: true } }, { count: Number.NaN })
    ).toEqual(['"count" 必须是有限的 JSON 数字']);
  });

  it('localizes schemastery validation messages', () => {
    const schema = Schema.object({
      name: Schema.string().required(),
      count: Schema.number().min(1),
      flag: Schema.boolean(),
      list: Schema.array(Schema.string()),
      choice: Schema.union(['a', 'b']),
      pattern: Schema.string().pattern(/^[a-z]+$/),
      multiple: Schema.number().step(2)
    });
    expect(() => schema({})).toThrow('缺少必填值');
    expect(() => schema({ name: 1 } as never)).toThrow('期望字符串，实际为 1');
    expect(() => schema({ name: 'a', count: 'x' } as never)).toThrow('期望数字，实际为 x');
    expect(() => schema({ name: 'a', count: 0 })).toThrow('$.count 期望 数字 >= 1，实际为 0');
    expect(() => schema({ name: 'a', flag: 'yes' } as never)).toThrow('期望布尔值，实际为 yes');
    expect(() => schema({ name: 'a', list: 'x' } as never)).toThrow('期望数组，实际为 x');
    expect(() => schema({ name: 'a', list: [1] } as never)).toThrow('期望字符串，实际为 1');
    expect(() => schema({ name: 'a', choice: 'c' } as never)).toThrow(
      '$.choice 期望 "a" | "b"，实际为 "c"'
    );
    expect(() => schema({ name: 'a', pattern: 'A' })).toThrow('字符串必须匹配正则 /^[a-z]+$/');
    expect(() => schema({ name: 'a', multiple: 3 })).toThrow('期望数字为 2 的倍数，实际为 3');
    expect(() => Schema.date()('bad')).toThrow('期望 Date | string，实际为 "bad"');
  });

  it('localizes JSON comparison domain diagnostics', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => jsonDomainDeepEqual(cyclic, cyclic)).toThrow(JsonDomainError);
    expect(() => jsonDomainDeepEqual(cyclic, cyclic)).toThrow('值超出 JSON 比较域：left.self');
    expect(() => jsonDomainDeepEqual(new Date(), {})).toThrow('的原型不是普通对象原型');
    const getter = {};
    Object.defineProperty(getter, 'a', { get: () => 1, enumerable: true });
    expect(() => jsonDomainDeepEqual(getter, {})).toThrow('是访问器属性');
    expect(() => jsonDomainDeepEqual({ s: 1, [Symbol('x')]: 1 }, {})).toThrow('带有 Symbol 键属性');
    expect(() => jsonDomainDeepEqual(Number.NaN, 0)).toThrow('left 为 NaN');
  });

  it('localizes delegation result schema diagnostics', () => {
    const schema = {
      type: 'object' as const,
      required: ['summary'],
      properties: {
        summary: { type: 'string' as const },
        tags: { type: 'array' as const, items: { type: 'number' as const } }
      }
    };
    expect(validateDelegationResult(schema, { summary: 'ok', extra: true })).toEqual({ ok: true });
    expect(validateDelegationResult(schema, { summary: 1 })).toEqual({
      ok: false,
      path: '$.summary',
      message: '应为字符串'
    });
    expect(validateDelegationResult(schema, {})).toEqual({
      ok: false,
      path: '$',
      message: "缺少必填属性 'summary'"
    });
    expect(validateDelegationResult(schema, { summary: 's', tags: [2, 'a'] })).toEqual({
      ok: false,
      path: '$.tags[1]',
      message: '应为数字'
    });
    expect(validateDelegationResult({ type: 'boolean' }, 'x')).toEqual({
      ok: false,
      path: '$',
      message: '应为布尔值'
    });
    expect(validateDelegationResult({ type: 'null' }, 'x')).toEqual({
      ok: false,
      path: '$',
      message: '应为 null'
    });
    expect(validateDelegationResult({ type: 'object' }, [])).toEqual({
      ok: false,
      path: '$',
      message: '应为对象'
    });
    expect(validateDelegationResult({ type: 'array' }, {})).toEqual({
      ok: false,
      path: '$',
      message: '应为数组'
    });
  });

  it('localizes mobile draft, read-surface and tier messages', async () => {
    expect(
      resolveMobileTier({ secureContext: false, online: true, shell: 'pwa' }, 'M0')
    ).toMatchObject({
      ok: false,
      detail: '移动外壳需要安全上下文（HTTPS）；拒绝明文 HTTP。'
    });
    expect(
      resolveMobileTier(
        { secureContext: true, online: true, shell: 'pwa', localBackend: true },
        'M0'
      )
    ).toMatchObject({ ok: false, detail: '移动客户端绝不托管本地 KeeCo 后端或 Cordis 运行时。' });
    expect(
      resolveMobileEntry({ secureContext: true, online: true, shell: 'native' })
    ).toMatchObject({
      ok: false,
      reason: 'mobile_native_claims_unverified',
      detail:
        '原生外壳必须满足 M1 要求（已验证的移动运行时、本地 SQLite、私有文件、系统安全存储、待同步队列）；目前均未实现或配置。'
    });
    const drafts = createMobileDrafts({
      store: {
        list: async () => [],
        read: async () => null,
        put: async () => 'created',
        remove: async () => {},
        prune: async () => 0
      },
      now: () => 0
    });
    expect(await drafts.save({ target: '', body: 'x' })).toMatchObject({
      ok: false,
      detail: 'target 必须是非空字符串，且长度不超过 200 个字符'
    });
    expect(await drafts.save({ target: 'a', body: '' })).toMatchObject({
      ok: false,
      detail: '空正文应使用 clear，而不是草稿；请调用 clear(target)'
    });
    const surface = createMobileReadSurface({
      environment: { secureContext: true, online: false, shell: 'pwa' },
      request: async () => ({}),
      now: () => 0,
      cache: { read: async () => undefined, write: async () => {} }
    });
    const offline = await surface.read('/api/v1/status', (value) => Number(value));
    expect(offline).toMatchObject({
      ok: false,
      reason: 'mobile_read_offline_uncached',
      detail: '/api/v1/status 没有缓存副本；离线读取无缓存时会被拒绝，而不是显示为空。'
    });
  });

  it('localizes xfyun result framing and plugin SQL refusals', async () => {
    const [segments] = parseXfyunRTASRMessage(
      JSON.stringify({ action: 'result', data: '{"not":"an array"}' })
    );
    if (!segments) throw new Error('expected an ASR error segment');
    expect(segments.kind).toBe('error');
    expect((segments as { cause: AsrProviderError }).cause.message).toContain('结果段格式错误');
    const { assertOwnTables } = await import('../packages/plugin-platform/src/kernel-sql.ts');
    expect(() => assertOwnTables('select * from missing', new Set())).toThrow(
      '插件 SQL 使用了未声明的表 missing：select * from missing'
    );
    expect(() => assertOwnTables('-- hi\nselect 1', new Set())).toThrow('包含注释');
  });
});

describe('localized round6 package, mobile and client messages', () => {
  it('localizes branding profile and asset policy messages', () => {
    const profile = {
      companyName: 'Acme',
      companyShortName: 'Acme',
      productName: 'Acme',
      productShortName: 'Acme',
      loginCardSubtitle: '欢迎',
      loginStoryLines: ['第一行'],
      adminTitle: '管理',
      appTitle: 'Acme',
      defaultLocale: 'zh-CN',
      themeColor: '#7C3AED',
      copyrightText: '',
      supportEmail: '',
      supportUrl: '',
      privacyUrl: '',
      termsUrl: '',
      icpNumber: ''
    };
    expect(() =>
      normalizeAndValidateProfile({ ...profile, supportUrl: 'ftp://acme.test' })
    ).toThrow('支持与法律条款 URL 必须使用 http 或 https 且不能包含凭据');
    expect(() => normalizeAndValidateProfile({ ...profile, companyName: ' ' })).toThrow(
      '公司、产品、登录页与浏览器标题字段必填且不能超过 120 个字符'
    );
    expect(() => normalizeAndValidateProfile({ ...profile, defaultLocale: 'xx-XX' })).toThrow(
      'default_locale 无效'
    );
    expect(() => normalizeAndValidateProfile({ ...profile, themeColor: 'purple' })).toThrow(
      'theme_color 必须是六位十六进制颜色'
    );
    expect(() =>
      normalizeAndValidateProfile({ ...profile, copyrightText: 'x'.repeat(121) })
    ).toThrow('版权、支持邮箱与 ICP 字段不能超过 120 个字符');
    expect(() =>
      normalizeAndValidateProfile({
        ...profile,
        supportUrl: 'https://' + 'a'.repeat(300) + '.test'
      })
    ).toThrow('支持与法律条款 URL 不能超过 300 个字符');
    expect(() => normalizeAndValidateProfile({ ...profile, loginStoryLines: [] })).toThrow(
      'login_story_lines 必须包含 1 到 12 行'
    );
    expect(() =>
      normalizeAndValidateProfile({ ...profile, loginStoryLines: ['x'.repeat(121)] })
    ).toThrow('每条登录故事行不能超过 120 个字符');
    expect(() => normalizeAndValidateProfile({ ...profile, loginStoryLines: [' ', ''] })).toThrow(
      'login_story_lines 必须包含非空行'
    );
    expect(() => normalizeAndValidateProfile({ ...profile, supportEmail: 'bad' })).toThrow(
      'support_email 无效'
    );
    expect(() => validateAsset('logo', 'image/png', new Uint8Array())).toThrow('品牌素材为空');
    expect(() => validateAsset('logo', 'image/png', new Uint8Array(MAX_LOGO_BYTES + 1))).toThrow(
      '品牌素材超出该槽位的字节上限'
    );
    expect(() => validateAsset('logo', 'image/svg+xml', new Uint8Array([1, 2, 3]))).toThrow(
      '仅支持 PNG、JPEG、WebP 或网站图标 ICO 图片'
    );
    expect(() =>
      validateAsset('favicon', 'image/png', new Uint8Array([0, 0, 1, 0, ...new Array(20).fill(0)]))
    ).toThrow('声明的图片类型与实际图片内容不符');
    expect(() =>
      validateAsset(
        'logo',
        'image/png',
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
      )
    ).toThrow('PNG 内容格式无效：');
  });

  it('localizes media admission and authority ceiling messages', async () => {
    const attachments = {
      write: async () => ({ attachmentId: 'att-1' })
    } as never;
    const refused = (result: { outcome: string; error?: { message: string } }) =>
      result.outcome === 'refused' ? result.error?.message : undefined;
    expect(
      refused(
        await admitMedia({
          ownerSubjectId: 'u',
          runId: 'r',
          mimeType: 'image/png',
          base64: 'A'.repeat(20),
          attachments,
          limits: { ...defaultMediaLimits(), maxBytes: 4 }
        })
      )
    ).toContain('base64 载荷');
    expect(
      refused(
        await admitMedia({
          ownerSubjectId: 'u',
          runId: 'r',
          mimeType: 'image/tiff',
          base64: 'AAAA',
          attachments
        })
      )
    ).toBe('媒体类型 image/tiff 不在允许的范围内');
    expect(
      refused(
        await admitMedia({
          ownerSubjectId: 'u',
          runId: 'r',
          mimeType: 'image/png',
          base64: '!!!',
          attachments
        })
      )
    ).toBe('载荷为空');
    expect(
      refused(
        await admitMedia({
          ownerSubjectId: 'u',
          runId: 'r',
          mimeType: 'image/png',
          base64: Buffer.from([1, 2, 3]).toString('base64'),
          attachments
        })
      )
    ).toBe('载荷不是可识别的图片容器');
  });

  it('localizes conditional finish refusals', () => {
    expect(
      finishRefusal({
        runId: 'r',
        calls: [],
        callId: 'c',
        args: { summary: 'done' },
        settles: () => true,
        interrupted: true
      })?.result.error.message
    ).toContain('本次结束已作废');
    expect(
      finishRefusal({
        runId: 'r',
        calls: [],
        callId: 'c',
        args: { summary: 'done', ifVerified: {} },
        settles: () => true,
        interrupted: false
      })?.result.error.message
    ).toContain('使用 ifVerified 时');
  });

  it('localizes mobile shell host, sqlite driver and bridge messages', async () => {
    expect(() => createMobileShellHost(null as never)).toThrow(
      '移动端 shell 宿主 options 必须是对象'
    );
    expect(() =>
      createMobileShellHost({
        environment: { secureContext: true, online: true, shell: 'pwa' },
        request: 'x' as never,
        now: () => 0
      })
    ).toThrow('移动端 shell 宿主 request 必须是函数');
    expect(() =>
      createMobileShellHost({
        environment: { secureContext: true, online: true, shell: 'pwa' },
        request: async () => ({}),
        now: () => 0
      })
    ).toThrow('M0 shell 需要缓存：请提供 cache 端口或 privateFiles 绑定');
    expect(validateMobileNativePayload('x')).toMatchObject({
      ok: false,
      failure: { detail: 'payload 必须是普通对象或 null' }
    });
    expect(validateMobileNativeOperationPayload('host.describe', { extra: true })).toMatchObject({
      ok: false,
      failure: { detail: 'host.describe 不接受载荷' }
    });
    expect(validateMobileNativeOperationPayload('host.events', { topic: 3 })).toMatchObject({
      ok: false,
      failure: { detail: 'topic 必须是 1 到 128 个字符的字符串' }
    });
    expect(validateMobileNativeRequestEnvelope({})).toMatchObject({
      ok: false,
      failure: { detail: '请求信封必须是 kind 为 "request" 的对象' }
    });
  });

  it('localizes agent platform snapshot and config messages', () => {
    expect(() => decodeCandidateConfigurationSnapshot(null)).toThrow('候选配置快照格式无效');
    expect(() => decodeCandidateConfigurationSnapshot({})).toThrow('候选配置快照 schema 不匹配');
    expect(() => decodeValidationEvidenceSnapshot(null, 'sha256:x')).toThrow(
      '验证证据快照格式无效'
    );
    expect(() => assertStoreKey('/abs')).toThrow('对象键无效："/abs"');
    expect(() => configSchema.parse({ personal: { dataRoot: 'relative' } })).toThrow(
      'personal.dataRoot 必须是绝对路径'
    );
  });

  it('localizes storage engine and driver messages', () => {
    expect(() =>
      configSchema.parse({ personal: { dataRoot: '/ok', workspaceRoot: 'rel' } })
    ).toThrow('personal.workspaceRoot 必须是绝对路径');
  });

  it('localizes redis address and mobile pending transport messages', async () => {
    await expect(connectRedis({ address: 'bad' })).rejects.toThrow(
      'Redis 地址必须为 host:port（IPv6 加方括号）；请检查 redis.address 设置'
    );
    const writer = createMobileHttpPendingWriter({
      resolveTarget: () => ({ url: 'not-a-url' })
    });
    await expect(
      writer.send({
        id: 'e1',
        key: 'k1',
        target: 't',
        body: '{}',
        createdAt: 0,
        attempts: 0,
        state: 'pending',
        quarantine: null
      })
    ).rejects.toThrow('目标路由不是绝对 URL');
  });
});

describe('localized round7 package, runtime and client messages', () => {
  it('localizes websearch, identity, installation configuration and model parameter messages', () => {
    expect(new WebSearchError('policy_denied', 'ssrf_blocked').message).toBe(
      'policy_denied: ssrf_blocked. 目标解析到受限地址；重试前请检查执行宿主的 DNS/网络配置。'
    );
    expect(new WebSearchError('upstream_error', 'tls_failed').message).toContain(
      '目标未通过 TLS 校验'
    );
    expect(new InvalidRolesError(['nope']).message).toBe('未知角色代码：nope');
    const schema = [
      {
        name: 'x',
        type: 'number',
        required: true,
        default: '',
        sensitive: false,
        changeImpact: 'restart'
      }
    ];
    expect(() =>
      normalizeInstallationConfiguration(
        [{ name: 'x', value: 'abc', secretRef: '' }],
        schema as never
      )
    ).toThrow('配置 "x" 必须是数字。');
    expect(() =>
      normalizeInstallationConfiguration(
        [{ name: 'y', value: '1', secretRef: '' }],
        schema as never
      )
    ).toThrow('配置 "y" 未由已安装的包声明。');
    expect(() =>
      normalizeInstallationConfiguration(
        [
          { name: 'x', value: '1', secretRef: '' },
          { name: 'x', value: '2', secretRef: '' }
        ],
        schema as never
      )
    ).toThrow('配置 "x" 重复。');
    expect(() =>
      normalizeInstallationConfiguration([{ name: 'x', value: '', secretRef: '' }], schema as never)
    ).toThrow('配置 "x" 必须包含 value 或 secretRef 之一。');
    const sensitive = [
      {
        name: 's',
        type: 'string',
        required: true,
        default: '',
        sensitive: true,
        changeImpact: 'restart'
      }
    ];
    expect(() =>
      normalizeInstallationConfiguration(
        [{ name: 's', value: 'plain', secretRef: '' }],
        sensitive as never
      )
    ).toThrow('敏感配置 "s" 必须使用受治理的 secretRef。');
    expect(() =>
      modelRouteParameterProfilesSchema.parse([
        { models: ['m'], profile: { revision: 'r1', controls: [] } }
      ])
    ).toThrow('需要 controls 以及仅 body 的绑定与兼容动作');
    expect(() =>
      modelRouteParameterProfilesSchema.parse([
        {
          models: ['m'],
          profile: {
            revision: 'r1',
            controls: [
              {
                id: 'reasoning.effort',
                label: 'Reasoning',
                widget: 'select',
                options: [
                  { value: 'low', label: 'low' },
                  { value: 'high', label: 'high' }
                ],
                bindings: [{ target: 'body', path: 'reasoning_effort', values: { low: 'a' } }]
              }
            ]
          }
        }
      ])
    ).toThrow('每个可选项都需要一个线上值');
    const validProfile = {
      revision: 'r1',
      controls: [
        {
          id: 'reasoning.effort',
          label: 'Reasoning',
          widget: 'select',
          options: [{ value: 'low', label: 'low' }],
          bindings: [{ target: 'body', path: 'reasoning_effort' }]
        }
      ]
    };
    expect(() =>
      modelRouteParameterProfilesSchema.parse([
        { models: ['m'], profile: validProfile },
        { models: ['m'], profile: validProfile }
      ])
    ).toThrow('每个模型只能有一个参数配置');
  });

  it('localizes queued run claim, unsupported content and embedding content messages', () => {
    expect(
      new QueuedRunClaimError({
        runId: 'r1',
        runtimeSessionId: 's1',
        reason: 'writer-conflict',
        publicationId: 'p1',
        currentFence: 'f1'
      }).message
    ).toBe('会话 s1 由活跃 fence f1 持有');
    expect(
      new QueuedRunClaimError({
        runId: 'r1',
        runtimeSessionId: 's1',
        reason: 'wrong-publication',
        publicationId: 'p1',
        sealedPublicationId: 'p2'
      }).message
    ).toContain('已封存到发布 p2；此桥接服务 p1');
    expect(
      new QueuedRunClaimError({
        runId: 'r1',
        runtimeSessionId: 's1',
        reason: 'terminal',
        publicationId: 'p1'
      }).message
    ).toBe('排队运行 r1 已处于终态——任何循环都不得推进它');
    expect(
      new QueuedRunClaimError({
        runId: 'r1',
        runtimeSessionId: 's1',
        reason: 'already-advancing',
        publicationId: 'p1'
      }).message
    ).toContain('在无会话映射的情况下推进；由旧循环负责');
    expect(
      new QueuedRunClaimError({
        runId: 'r1',
        runtimeSessionId: 's1',
        reason: 'binding-changed',
        publicationId: 'p1'
      }).message
    ).toContain('在写入者准入前改变了代次或绑定');
    expect(
      new QueuedRunClaimError({
        runId: 'r1',
        runtimeSessionId: 's1',
        reason: 'not-found',
        publicationId: 'p1'
      }).message
    ).toBe('排队运行 r1 不存在');
    expect(new UnsupportedContentError('image', 'user').message).toBe(
      "受治理模型管线无法在 user 消息中携带 'image' 块；拒绝派发而不是丢弃内容"
    );
    expect(() =>
      prepareMultimodalEmbeddingRequest(
        {
          protocol: 'multimodal.embeddings',
          body: {
            model: 'm',
            input: [
              { type: 'audio', source: { type: 'base64', media_type: 'audio/ogg', data: 'YWJj' } }
            ]
          }
        } as never,
        'llamacpp.embeddings',
        'm'
      )
    ).toThrow('该嵌入提供方不支持此内容类型');
  });

  it('localizes graph compile, topology, plan and snapshot diagnostics', () => {
    const spec = definition([start(), end()], [edge('start', 'end')]);
    expect(graphStructureDiagnostics(spec)).toEqual([]);
    expect(compileGraphSource(spec)).toMatchObject({ ok: true });
    const duplicate = definition([start(), end()], [edge('start', 'end')]);
    duplicate.graph.schemas.push(duplicate.graph.schemas[0]!);
    expect(graphStructureDiagnostics(duplicate).map((d) => d.message)).toContain('schema 重复');
    const compiled = compileGraphSource(duplicate);
    expect(compiled.ok).toBe(false);
    if (!compiled.ok) expect(compiled.diagnostics.map((d) => d.message)).toContain('schema 重复');
    const badEntry = definition([start(), end()], [edge('start', 'end')]);
    badEntry.graph.entryNodeId = 'missing';
    expect(graphStructureDiagnostics(badEntry).map((d) => d.message)).toContain(
      "入口节点 'missing' 未声明"
    );
    const ghost = definition([start(), end()], [edge('start', 'end'), edge('end', 'ghost')]);
    expect(graphStructureDiagnostics(ghost).map((d) => d.message)).toContain(
      "边引用了未声明的节点 'ghost'"
    );
    const duplicateNode = definition([start(), start(), end()], [edge('start', 'end')]);
    expect(graphStructureDiagnostics(duplicateNode).map((d) => d.message)).toContain(
      '节点 id 重复'
    );
    expect(() => compileGraphPlan(definition([start()], []))).toThrow('缺少 End 节点');
    const wrongEntry = definition([start(), end()], [edge('start', 'end')]);
    wrongEntry.graph.entryNodeId = 'end';
    expect(() => compileGraphPlan(wrongEntry)).toThrow('入口必须是唯一的 Start 节点');
    const plan = compileGraphPlan(definition([start(), end()], [edge('start', 'end')]));
    const corrupt = JSON.parse(JSON.stringify(plan));
    corrupt.version = 'keeco-graph-plan/v999';
    expect(() => verifyGraphPlan(corrupt)).toThrow('不支持的计划版本');
    const accessor = definition([start(), end()], [edge('start', 'end')]);
    Object.defineProperty(accessor, 'metadata', {
      enumerable: true,
      get() {
        throw new Error('getter');
      }
    });
    expect(() => compileGraphPlan(accessor)).toThrow('定义包含访问器/隐藏字段');
  });

  it('localizes isolation notes and untrusted sandbox refusals', async () => {
    const probe = probePlatformIsolation();
    expect(probe.notes.length).toBeGreaterThan(0);
    expect(probe.notes.every((note) => CHINESE.test(note))).toBe(true);
    if (probe.osIsolation)
      expect(probe.notes.join('\n')).toContain('macOS Seatbelt 是本切片唯一已验证的 OS 适配器。');
    else {
      expect(probe.notes).toContain('此平台没有已验证的 OS 隔离适配器。');
      expect(probe.notes).toContain('不受信任的执行被拒绝；同用户进程不是沙箱。');
    }
    const events: string[] = [];
    const target = new IsolatedProcessTarget({
      tools: [{ id: 'sbx.echo', entry: '/nonexistent/echo.mjs' }],
      isolation: 'process',
      onEvent: (name, message) => events.push(`${name}:${message}`)
    });
    const receipt = await target.execute({
      callId: 'call_sbx_echo_0000',
      attemptId: 'att_sbx_echo_0000',
      leaseGeneration: 1,
      capabilityId: 'sbx.echo',
      capabilityVersion: '1.0.0',
      input: {},
      idempotencyKey: 'idem-sbx-echo',
      deadlineMs: Date.now() + 60_000,
      authorization: { tenantId: 'tenant-a', workspaceId: 'ws-1', subject: 'test', grants: [] },
      target: { id: 'isolated-process', kind: 'sandbox' as const }
    });
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('isolation_unavailable');
    expect(receipt.error?.message).toContain('不受信任的能力 sbx.echo 未执行');
    expect(events).toEqual(['sandbox.rejected:不受信任的能力 sbx.echo 被拒绝（隔离：process）']);
    await target.close();
  });

  it('localizes MCP capability statements and A2A errors', () => {
    const statement = mcpRuntimeCapabilityStatement();
    const reasonOf = (features: typeof statement.features, feature: string) =>
      features.find((item) => item.feature === feature)?.reason;
    expect(reasonOf(statement.features, 'tools')).toBe(
      '此运行时在已批准的传输上实现了 tools/list 与 tools/call'
    );
    expect(reasonOf(statement.features, 'resources')).toContain('resource.list');
    expect(reasonOf(statement.features, 'prompts')).toContain('prompts/list');
    const empty = mcpRuntimeCapabilityStatement({});
    expect(reasonOf(empty.features, 'tools')).toBe('此运行时表面未实现 tools 操作族');
    expect(reasonOf(empty.features, 'resources')).toBe(
      '此运行时表面未实现 resources 操作族（list、templates、read）'
    );
    expect(new A2AUnknownPeerError('peer-1').message).toBe('对端 peer-1 不是已批准的 A2A 对端');
    expect(new A2AOutboundConflictError('peer-1', 'msg-1').message).toBe(
      '发往对端 peer-1 的外发消息 msg-1 已以不同摘要记录'
    );
    expect(new A2AOutboundClosedError().message).toBe('A2A 外发服务已关闭');
    expect(new A2AOutboundNotOwnedError('detail-1').message).toBe(
      '此主体名下没有匹配的外发意图：detail-1'
    );
    expect(new A2APeerCredentialConflictError('peer-1', 3).message).toBe(
      '对端 peer-1 凭据被并发修改（写入者观察到修订 3）'
    );
    const message = agentMessageOfRun(
      { status: 'failed', failure: { code: 'boom', message: 'bad' }, output: null } as never,
      { messageId: 'm1', taskId: 't1', contextId: 'c1' }
    );
    expect(message.parts[0]?.content).toEqual({ $case: 'text', value: '运行失败（boom）：bad' });
  });

  it('localizes interaction node broker and capability scope messages', async () => {
    const cache = new NodeCapabilitiesCache();
    expect(
      cache.publish(
        'node-1',
        { providers: [{ providerId: 'p', providerVersion: '1', available: true }] },
        { kinds: [], providers: [] }
      )
    ).toEqual({ status: 'out_of_scope', detail: '提供方 p 不在配对范围内' });
    const redirect = new NodeBrokerClient({
      baseUrl: 'https://broker.test/api/v1/interactions/node-broker',
      nodeId: 'node-1',
      secret: 'secret',
      fetchImpl: (async () => new Response(null, { status: 307 })) as unknown as typeof fetch
    });
    expect(await redirect.putResult({ invocationId: 'inv-1', result: { ok: true } })).toEqual({
      status: 'refused',
      detail: 'broker 重定向被拒绝（307）'
    });
    const unauthorized = new NodeBrokerClient({
      baseUrl: 'https://broker.test/api/v1/interactions/node-broker',
      nodeId: 'node-1',
      secret: 'secret',
      fetchImpl: (async () => new Response(null, { status: 401 })) as unknown as typeof fetch
    });
    expect(await unauthorized.putResult({ invocationId: 'inv-2', result: { ok: true } })).toEqual({
      status: 'refused',
      detail: 'broker 鉴权被拒绝（401）'
    });
  });

  it('localizes mobile private files, computer-use verification and desktop permission denials', async () => {
    expect(() =>
      createMobilePrivateFileStore({
        write: async () => {},
        remove: async () => {},
        list: async () => []
      } as never)
    ).toThrow('私有文件绑定缺少 read()');
    const store = createMobilePrivateFileStore({
      read: async () => null,
      write: async () => {},
      remove: async () => {},
      list: async () => []
    });
    await expect(store.write('bad name', 'x')).rejects.toThrow(
      '私有文件名必须为单层名称，以字母或数字开头，且不超过 128 个字符：bad name'
    );
    const dir = await mkdtemp(join(tmpdir(), 'keeco-cua-verify-'));
    try {
      const file = join(dir, 'driver');
      await writeFile(file, 'x');
      await chmod(file, 0o755);
      const missing = await verifyDriverInstallation({
        binaryPath: join(dir, 'missing'),
        expectedSha256: 'a'.repeat(64)
      });
      expect(missing.ok).toBe(false);
      expect(missing.detail).toContain('驱动二进制不可用（');
      const directory = await verifyDriverInstallation({
        binaryPath: dir,
        expectedSha256: 'a'.repeat(64)
      });
      expect(directory.detail).toContain('驱动二进制路径不是常规文件：');
      const mismatch = await verifyDriverInstallation({
        binaryPath: file,
        expectedSha256: 'a'.repeat(64)
      });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.detail).toContain('驱动二进制摘要不匹配（');
      expect(mismatch.detail).toContain('拒绝组装 computer-use');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const rpc = {
      request: vi.fn(async (method: string) =>
        method === 'session/create'
          ? {
              protocol: { name: 'ZCode Protocol', version: 1 },
              session: { sessionId: 'owned' },
              settings: { permission: { mode: 'build' } }
            }
          : {}
      ),
      notifications: new Set<(method: string, params: Record<string, unknown>) => void>()
    };
    const protocol = desktopProtocol('zcode', rpc as never, {
      cwd: '/tmp',
      model: 'm',
      signal: new AbortController().signal,
      timeoutMs: 1000,
      writable: true
    });
    expect(await protocol.prepare()).toBe('owned');
    const request = {
      sessionId: 'owned',
      requestId: 'req',
      toolCallId: 'call',
      toolName: 'Write',
      input: {},
      options: [{ response: { decision: 'allow' } }]
    };
    expect(await protocol.requestPermission!({ ...request, sessionId: 'other' })).toEqual({
      decision: 'deny',
      reason: '需要 KeeCo 文件权限'
    });
    expect(
      await protocol.requestPermission!({
        ...request,
        options: [{ response: { decision: 'allow', permissionUpdates: [] } }]
      })
    ).toEqual({ decision: 'deny', reason: '一次性权限不可用' });
  });

  it('localizes plan progress and lookup reminders', () => {
    const modelCall = (
      id: string,
      name: string,
      seconds: number,
      args: Record<string, unknown> = {}
    ) =>
      ({
        runId: 'run',
        callId: `m:${id}`,
        kind: 'model',
        dispatchState: 'completed',
        intentRecordedAt: new Date(seconds * 1000).toISOString(),
        receiptRecordedAt: new Date((seconds + 1) * 1000).toISOString(),
        receipt: {
          outcome: 'succeeded',
          result: { text: '', toolCalls: [{ id, name, arguments: JSON.stringify(args) }] }
        }
      }) as CallCorrelationRecord;
    const toolCall = (id: string, value: unknown) =>
      ({
        runId: 'run',
        callId: `tool:${id}`,
        kind: 'tool',
        dispatchState: 'completed',
        receipt: { outcome: 'succeeded', result: { value } }
      }) as CallCorrelationRecord;
    const finalizeCalls = [
      {
        runId: 'run',
        callId: 'm:final',
        kind: 'model',
        dispatchState: 'completed',
        receipt: {
          outcome: 'succeeded',
          result: {
            text: '',
            toolCalls: [
              { id: 'finish', name: 'agent.finish', arguments: '{}' },
              {
                id: 'plan',
                name: 'agent.plan',
                arguments: JSON.stringify({ steps: [{ text: 'Done', status: 'completed' }] })
              }
            ]
          }
        }
      } as CallCorrelationRecord
    ];
    expect(nativeFinalizationRefusal('run', finalizeCalls, 'finish')).toBe(
      '在 agent.finish 之前成功记录最终的 agent.plan 更新；待定或失败的计划不能结束任务。'
    );
    const plan = {
      steps: [{ text: 'Connect the caller', status: 'in_progress', editPaths: ['a.ts', 'b.ts'] }]
    };
    const saved = (id: string, path: string) =>
      ({
        ...toolCall(id, { file: { path, version: 2 }, replacements: 1 }),
        providerOrTool: 'workspace.files.edit',
        intent: { arguments: { path }, schemaDigest: 'test', sideEffect: 'external-unknown' }
      }) as CallCorrelationRecord;
    const calls = [
      modelCall('plan', 'agent.plan', 0, plan),
      toolCall('plan', plan),
      modelCall('a', 'workspace.files.edit', 2),
      saved('a', 'a.ts'),
      saved('a2', 'a.ts'),
      { ...saved('b', 'b.ts'), runId: 'another' },
      { ...saved('bad', 'b.ts'), receipt: { outcome: 'failed' as const } },
      { ...saved('wrong', 'b.ts'), intent: saved('a', 'a.ts').intent! }
    ];
    const reminders = () =>
      runtimeReminders(
        {
          runId: 'run',
          calls,
          humanInputTools: new Set<string>(),
          reportProgress: false,
          lookupEvents: undefined,
          sessionEvents: []
        },
        { messages: [], events: [] }
      )
        .map((section) => section.text)
        .join('\n');
    expect(reminders()).toContain('本次运行中有回执的计划保存：1/2. 未确认路径（数据）：["b.ts"]');
    const revised = { steps: [{ ...plan.steps[0], editPaths: ['a.ts', 'c.ts'] }] };
    calls.push(
      modelCall('revised', 'agent.plan', 4, revised),
      toolCall('revised', revised),
      modelCall('c', 'workspace.files.edit', 6),
      saved('c', 'c.ts')
    );
    expect(reminders()).toContain(
      '本次运行中有回执的计划保存：2/2. 在完成计划前，检查受影响的调用方并在当前源码上验证每项要求的行为。'
    );
    const userEvent = {
      type: 'user/message',
      data: createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Find sources.' }]
      })
    };
    const toolResultEvent = (id: string, step: number, body: string) => ({
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step,
        message: createToolResultMessage({
          callId: ToolCallId(id),
          isError: false,
          content: [{ type: 'text', text: JSON.stringify({ result: { statusCode: 200, body } }) }]
        })
      }
    });
    const lookupCall = (id: string, body: string, statusCode = 200) =>
      ({
        runId: 'run',
        callId: `tool:${id}`,
        attemptId: `attempt:${id}`,
        providerOrTool: 'web.fetch',
        kind: 'tool',
        dispatchState: 'completed',
        intent: {
          executionPin: { capability: 'web.fetch' },
          sideEffect: 'none',
          activity: 'webRead',
          schemaDigest: 'web.fetch',
          arguments: { url: 'https://example.test/page' }
        },
        receipt: { outcome: 'succeeded', result: { value: { result: { statusCode, body } } } }
      }) as CallCorrelationRecord;
    expect(
      lookupReminder(
        'run',
        [userEvent, toolResultEvent('a', 1, 'same'), toolResultEvent('b', 2, 'same')] as never,
        [lookupCall('a', 'same'), lookupCall('b', 'same')]
      )
    ).toBe(
      '一次读取返回了与之前步骤相同的内容。如果仍然适用，请复用匹配的结果；缺少信息时请更换来源或范围。继续必要的监控、验证和未完成的工作。'
    );
    expect(
      lookupReminder('run', [userEvent, toolResultEvent('a', 1, 'fresh')] as never, [
        lookupCall('a', 'fresh')
      ])
    ).toBe(
      '现在核对来源、日期和相关性。如果已核实的事实足以回答请求，请在本轮给出带来源的回答；页面不完整、存在冲突或用户要求研究时，请继续补查具体缺失的证据。'
    );
    const failedMessage = createToolResultMessage({
      callId: ToolCallId('f'),
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ result: { statusCode: 403 } }) }]
    });
    expect(
      lookupReminder(
        'run',
        [
          userEvent,
          {
            type: 'tool/result',
            surfaceOp: 'append',
            data: { turn: 1, step: 1, message: failedMessage }
          }
        ] as never,
        [lookupCall('f', '', 403)]
      )
    ).toBe('页面未成功加载。请检查失败原因和可用证据，遵守访问限制，不要重复未变化的失败请求。');
  });
});

describe('localized round8 package, runtime and CLI messages', () => {
  it('localizes package manifest and runtime package compiler messages', () => {
    expect(() => decodePackageManifest('')).toThrow('清单为空');
    expect(() => decodePackageManifest('not: [valid')).toThrow('清单不是有效的 JSON 或 YAML');
    expect(() =>
      decodePackageManifest('apiVersion: sandbox.tlaic.io/v1alpha1\nsurprise: true\n')
    ).toThrow('清单不符合 v1alpha1 契约');
    expect(() => compileRuntimePackage('')).toThrow('清单为空');
    expect(() => new SecretsBox({})).toThrow('未配置主密钥');
    expect(() => new SecretsBox({})).toThrow(SecretsError);
    expect(() => new SecretsBox({ masterKey: 'bad' })).toThrow(SecretsError);
  });

  it('localizes installation configuration and identity crypto messages', () => {
    const declarations = [
      {
        name: 'LOG_LEVEL',
        type: 'string',
        required: false,
        default: '',
        sensitive: false,
        changeImpact: 'restart' as const
      }
    ];
    expect(() =>
      normalizeInstallationConfiguration(
        [{ name: 'UNKNOWN', value: 'x', secretRef: '' }],
        declarations
      )
    ).toThrow('未由已安装的包声明');
    expect(() =>
      normalizeInstallationConfiguration(
        [{ name: 'LOG_LEVEL', value: 'x', secretRef: 'secret://a' }],
        declarations
      )
    ).toThrow('必须包含 value 或 secretRef 之一');
    expect(() =>
      normalizeInstallationConfiguration(
        [{ name: 'LOG_LEVEL', value: 'x', secretRef: '' }],
        [{ ...declarations[0]!, type: 'number' }]
      )
    ).toThrow('必须是数字');
    expect(() => assertIdentityCryptoShape(null)).toThrow('身份加密能力不是对象');
    expect(() => assertIdentityCryptoShape({})).toThrow('身份加密能力缺少成员');
  });

  it('localizes redis, legacy import and conformance messages', async () => {
    const connection = { client: null, isReady: () => false } as never;
    const limiter = createRateLimiter(connection, new RedisNamespace('keeco')).forTenant('t');
    await expect(limiter.consume('bucket', 1, 1000)).rejects.toThrow(
      'Redis 连接尚未就绪（已关闭或正在重连）'
    );
    expect(() => asRequiredTimestamptz(new Date(), 'created_at')).toThrow('微秒');
    expect(() => asTextArray('not-an-array', 'legacy_model_ids')).toThrow('文本数组');
    expect(() => parseLegacyImportCliArgs(['--config', 'x.yaml'])).toThrow('用法');
    expect(LEGACY_IMPORT_CLI_USAGE).toMatch(/no implicit YAML path/);
    expect(() => traceArchiveKey('tenant-1', new Date('2026-12-09T00:00:00Z'), 'bad/id')).toThrow(
      '归档键的 request id 无效'
    );
    expect(() => new SecretsBox({})).toThrow(SecretsError);
  });

  it('localizes CLI users and runs output', async () => {
    const messages: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => messages.push(args.map(String).join(' '));
    try {
      await runsCommand(
        ['list'],
        {
          listRuns: async () => [],
          getRun: async () => null,
          listCalls: async () => [],
          listCheckpoints: async () => [],
          listEvents: async () => ({ events: [], nextAfter: 0 })
        } as never,
        { tenantId: 't', workspaceId: 'w' } as never
      );
    } finally {
      console.log = original;
    }
    expect(messages.join('\n')).toContain('条运行，最新在前');
  });
});
