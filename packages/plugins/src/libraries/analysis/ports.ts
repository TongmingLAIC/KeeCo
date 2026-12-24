import type {
  ExecutionTarget,
  ExecutionPrincipal,
  BoundTool,
  BoundSessionPlugin,
  ExecutionBinding,
  RunRecord,
  RunHistorySource,
  RunStore,
  RunToolEvidence,
  SessionToolEvidence,
  BoundModel
} from '@keeco/agent-runtime';
import type {
  AssetLocalization,
  AssetText,
  PluginReference,
  SessionPluginSelection
} from '@keeco/contracts';
import type { ArtifactService } from '@keeco/artifacts';
import type { SqliteDatabase } from '@keeco/storage';
import type { LocalOwnerStore } from '@keeco/identity';
import type { DocumentStore, DocumentAttachments } from '@keeco/document';
import type { AttachmentTextExtraction } from '@keeco/document/portable';
import type { StandardActor } from '@keeco/plugin-platform';
import type {
  ModelCatalogStore,
  ProviderCredentialResolver,
  NativeModelCall
} from '@keeco/model-gateway';
import type { ModelPrincipal } from '@keeco/model-gateway/portable';
import type { PluginRegistration } from '../../composition/mount.js';
import type { SkillService } from '@keeco/skills';
import type { FastifyInstance } from 'fastify';
import type { DataApplicationPermission as DataChatTool } from './application.js';
import type { DataPluginBinding, DataPluginPort } from './binding.js';
import type { VersionRef } from './contracts.js';
import type { DataDirectoryCompletion } from './directory.js';
import type { DataProjectFilesPort } from '../workspace/extraction.js';
import type { DataSourceEvidence } from './source-evidence.js';
import type { recordedDataResultSources } from './recorded.js';
import type {
  CapabilityPermissions,
  ApplicationDependencyResolver,
  SessionEvidenceSourceScope,
  SessionMaintenanceSourceRequest,
  SessionMaintenanceEvidenceScope,
  SessionMaintenanceSourceAuthorizer
} from '../evidence/source-scopes.js';
type ExecutingDependencyOrigin = Parameters<
  NonNullable<ApplicationDependencyResolver['executing']>
>[3];

export interface DataSourceDependencyOptions {
  db: SqliteDatabase;
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  owners: Pick<LocalOwnerStore, 'current'>;
  application: DataPluginPort;
  directoryAccess?: {
    permissions: Pick<CapabilityPermissions, 'offer' | 'allows' | 'withApplicationPolicy'> &
      Partial<Pick<CapabilityPermissions, 'assertApplicationMaintenanceSourcePermission'>>;
    executingCompletion?(
      run: Parameters<ApplicationDependencyResolver>[0],
      capability: string,
      args: Record<string, unknown>,
      origin: ExecutingDependencyOrigin
    ): DataDirectoryCompletion | null;
  };
  archiveAccess?: {
    artifacts: Pick<ArtifactService, 'open' | 'get'>;
    permissions: Pick<CapabilityPermissions, 'offer' | 'allows' | 'withApplicationPolicy'>;
  };
  projectFiles?: DataProjectFilesPort;
  probe(): Promise<unknown>;
}
export interface DataModelSourcePorts<Run extends { id: string }> {
  readToolEvidence(runId: string, callId: string): Promise<RunToolEvidence | null>;
  resolveOperation?: DataSourceOperationResolver<Run>;
  consume(
    run: Run,
    tool: DataChatTool,
    args: Record<string, unknown>,
    sources: readonly VersionRef[],
    signal: AbortSignal | undefined,
    evidence: DataSourceEvidence | undefined,
    receipt: RunToolEvidence
  ): Promise<void>;
}
export type DataSourceOperationResolver<Run> = (
  run: Run,
  capability: string
) => Promise<DataChatTool | null>;
export interface DataHistorySourceContext {
  accessRun: RunHistorySource;
  sourceRun: RunRecord;
  entry: SessionToolEvidence;
  sourceScope: SessionEvidenceSourceScope;
}
export type DataHistorySourceMaterial = ReturnType<typeof recordedDataResultSources> & {
  receipt: RunToolEvidence;
};
export type DataHistorySourceConsumer = (
  context: DataHistorySourceContext,
  material: DataHistorySourceMaterial,
  signal?: AbortSignal
) => Promise<void>;

export interface DataMaintenanceSourceContext {
  request: SessionMaintenanceSourceRequest;
  sourceRun: RunRecord;
  entry: SessionToolEvidence;
  sourceScope: SessionMaintenanceEvidenceScope;
}
export type DataMaintenanceSourceConsumer = (
  context: DataMaintenanceSourceContext,
  material: DataHistorySourceMaterial,
  signal?: AbortSignal
) => Promise<void>;

export type SourceOptions<Context> = {
  runs: Pick<RunStore, 'getRun' | 'readToolEvidence'>;
  resolveOperation?: DataSourceOperationResolver<RunRecord>;
  consume(
    context: Context,
    material: DataHistorySourceMaterial,
    signal?: AbortSignal
  ): Promise<void>;
};

export interface AnalysisProduct {
  schemaVersion: 'keeco.plugin.display/v4';
  product: AssetLocalization & {
    sourceNamespace: string;
    packageKey: string;
    name: AssetText;
    summary: AssetText;
    documentation?: string;
    references?: PluginReference[];
    icon?: string;
    publisher: string;
    publisherOrigin: 'first-party';
    distributionSource: 'bundled';
    delivery: 'builtin-static';
    sceneTags: string[];
    contracts: string[];
  };
  release: null;
  context: {
    kind: 'public';
    installation: 'installed' | 'not-installed';
    health: 'available' | 'unavailable';
    admission: 'session_available' | 'session_unavailable';
  };
  sessionExecution?: {
    selection: SessionPluginSelection;
    version: string;
    defaultForSession: boolean;
  };
  actions: [];
}
export interface AnalysisRuntime {
  assertLive(): void;
  onDispose(callback: () => void): () => void;
  executingDirectoryCompletion(
    run: RunRecord,
    capability: string,
    args: Record<string, unknown>,
    origin: ExecutingDependencyOrigin
  ): DataDirectoryCompletion | null;
  probe(): Promise<{ version: string; abi: string; incarnation: string }>;
  target: ExecutionTarget;
  compose(
    principal: ExecutionPrincipal,
    selection: SessionPluginSelection,
    metadataOnly?: boolean
  ): Promise<{
    product: AnalysisProduct['product'];
    composition: BoundSessionPlugin[];
    tools: BoundTool[];
  }>;
  validateBinding(entry: BoundSessionPlugin, principal: ExecutionPrincipal): Promise<void>;
  validateModelSources(
    ref: { id: string; read(): Promise<RunRecord> },
    messages: readonly unknown[],
    signal?: AbortSignal
  ): Promise<void>;
  validateLegacyModelSources(
    ref: RunRecord,
    messages: readonly unknown[],
    signal?: AbortSignal
  ): Promise<void>;
  authorizeHistorySources(
    run: RunHistorySource,
    evidence: readonly SessionToolEvidence[],
    signal?: AbortSignal,
    ancestry?: readonly string[],
    sourceScope?: SessionEvidenceSourceScope
  ): Promise<readonly (boolean | 'unsupported')[]>;
  authorizeMaintenanceSources: SessionMaintenanceSourceAuthorizer;
  authorizeRunResult(run: RunRecord, receipt: RunToolEvidence, signal?: AbortSignal): Promise<void>;
  catalog(actor: StandardActor, metadataOnly?: boolean): Promise<AnalysisProduct[]>;
  defaultSessionPlugins(
    principal: ExecutionPrincipal,
    metadataOnly?: boolean
  ): Promise<SessionPluginSelection[]>;
  registration(entry: BoundSessionPlugin, binding: ExecutionBinding): PluginRegistration;
  sweep(): Promise<void>;
}
export interface AnalysisInfrastructure {
  localActor(
    request: import('fastify').FastifyRequest
  ): { tenantId: string; userId: string } | undefined | null;
  assertSessionEvidenceSourceScope(
    scope: SessionEvidenceSourceScope | undefined,
    run: RunHistorySource,
    evidence: SessionToolEvidence
  ): void;
  assertSessionMaintenanceEvidenceScope(
    scope: SessionMaintenanceEvidenceScope | undefined,
    request: SessionMaintenanceSourceRequest,
    evidence: SessionToolEvidence
  ): void;
  createDataHistorySourceAuthorizer(
    options: SourceOptions<DataHistorySourceContext>
  ): AnalysisRuntime['authorizeHistorySources'];
  createDataMaintenanceSourceAuthorizer(
    options: SourceOptions<DataMaintenanceSourceContext>
  ): AnalysisRuntime['authorizeMaintenanceSources'];
  createDataRunResultAuthorizer(
    ports: DataModelSourcePorts<RunRecord>
  ): AnalysisRuntime['authorizeRunResult'];
  createNativeDataModelSourceValidator(
    ports: DataModelSourcePorts<RunRecord>
  ): AnalysisRuntime['validateModelSources'];
  createLocalDataModelSourceValidator(
    ports: DataModelSourcePorts<RunRecord> & { format: 'legacy'; listCalls: RunStore['listCalls'] }
  ): AnalysisRuntime['validateLegacyModelSources'];
  localDataGateway(
    db: SqliteDatabase,
    store: ModelCatalogStore,
    credentials: ProviderCredentialResolver
  ): Promise<NativeModelCall>;
  boundDataGenerationBody(
    store: ModelCatalogStore,
    principal: ModelPrincipal,
    bound: BoundModel,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
}
export type AnalysisOptions = {
  app: FastifyInstance;
  db: SqliteDatabase;
  artifacts: ArtifactService;
  skills?: SkillService;
  documents: DocumentStore;
  documentAccess: import('@keeco/document').DocumentConsumerGuard;
  attachments: DocumentAttachments;
  projectFiles?: DataProjectFilesPort;
  extractAttachmentText(
    actor: import('@keeco/document').DocumentActor,
    id: string
  ): Promise<AttachmentTextExtraction>;
  runs: RunStore;
  permissions: CapabilityPermissions;
  publishCapabilities(target: ExecutionTarget | null): void;
  workspaceId: string;
  /** Verified current local account mapping; never request/model supplied identity. */
  identity(userId: string): Promise<{ ownerId: string; tenantId: string } | null>;
  gateway(): Promise<{
    catalog: ModelCatalogStore;
    credentials: ProviderCredentialResolver;
  } | null>;
  plugin?: DataPluginPort & { context(actor: StandardActor): Promise<DataPluginBinding | null> };
};
declare module '@keeco/cordis' {
  interface Context {
    dataPluginHost: {
      readonly service: AnalysisRuntime;
      readonly active: boolean;
      assertLive(): void;
      onDispose(callback: () => void): () => void;
      probe(): ReturnType<AnalysisRuntime['probe']>;
    };
  }
}

export const dataHistorySourceAuthority = (run: RunRecord) => ({
  id: run.id,
  tenantId: run.tenantId,
  workspaceId: run.workspaceId,
  input: run.input,
  binding: run.binding,
  executionKind: run.executionKind
});
