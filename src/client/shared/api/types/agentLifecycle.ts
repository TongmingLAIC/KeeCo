import type { AgentSpec } from '@keeco/contracts/graph-definition';
import type { AssetDisplayMetadata } from '@keeco/shared/assetLocalization';

export interface WorkflowSecurityMaterial {
  key: 'ucp-dap-authorization';
  pluginKey: 'ucp_dap_history';
  definitionRevisionDigest: string;
  operations: string[];
  available: boolean;
  unavailableReason?: string;
  defaultApproverUserId?: string;
}

/** Conversational agent authoring record. Independent of Workflow. */
export interface Agent extends Omit<AssetDisplayMetadata, 'name' | 'description'> {
  id: string;
  name: import('@keeco/contracts').AssetText;
  /** Draft metadata.description when returned by list/detail projections. */
  description?: import('@keeco/contracts').AssetText;
  /** Bound independent Workflow id; omitted means unbound. */
  boundWorkflowId?: string;
  /**
   * Server-side avatar identity: a bundled static asset path or
   * `attachment:<id>` on the agent attachment plane. Omitted means the
   * platform default; never a data URL.
   */
  avatarRef?: string;
  version: number;
  /** Latest construction source kind; list projection defaults to native. */
  sourceKind?: 'native' | 'git' | 'oci' | 'source' | 'template';
  /** Catalog inspection readiness from the latest construction artifact report. */
  inspectionStatus?:
    | 'not_started'
    | 'running'
    | 'passed'
    | 'failed'
    | 'blocked'
    | 'risk_accepted'
    | 'not_applicable';
  /** Runtime package / platform environment readiness for the catalog table. */
  environmentStatus?: 'platform' | 'not_configured' | 'ready' | 'needs_resolution' | 'blocked';
  /** Latest non-revoked release channel, or not_released. */
  releaseStatus?: 'not_released' | 'stable' | 'beta' | 'canary' | 'revoked';
  publishedAt?: string;
  createdBy?: string;
  updatedBy?: string;
}

/** Preflight counts for a destructive agent delete, reported by the server preview. */
export interface AgentDeletionCounts {
  releases: number;
  installations: number;
  candidates: number;
  constructionRuns: number;
  revisions: number;
}

export interface AgentDeletionSummary extends AgentDeletionCounts {
  deleted: true;
  agentId: string;
  revokedReleases: number;
  uninstalledInstallations: number;
}

export interface AgentDraft {
  modelCatalogIdsByRevision?: Record<string, string>;
  id: string;
  agentId: string;
  spec: AgentSpec;
  digest: string;
  version: number;
  /**
   * Post-save agent projection returned by the unified draft update so
   * the studio can reset pending binding/avatar state from the server row.
   */
  agent?: Agent;
}

export interface EditorNodeView {
  nodeId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EditorViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface EditorPanelState {
  activePanel: string;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
}

/**
 * Presentation-only grouping for a generated UCP/DAP authorization recipe.
 * The workflow graph continues to persist every member node and edge; this
 * metadata only controls how the editor projects that graph on the canvas.
 */
export interface AuthorizationGroup {
  id: string;
  kind: 'ucp_dap_authorization';
  nodeIds: string[];
  entryNodeId: string;
  exitNodeId: string;
  x: number;
  y: number;
}

export interface EditorDocument {
  nodeViews: EditorNodeView[];
  viewport: EditorViewport;
  collapsedGroupIds: string[];
  nodeGroups?: AuthorizationGroup[];
  selectedElementIds: string[];
  panel: EditorPanelState;
}

export interface DraftEditorDocument {
  id: string;
  agentId: string;
  draftId: string;
  document: EditorDocument;
  viewDigest: string;
  viewVersion: number;
}

// The legacy agent debug compile API (debug-snapshots / debug runtime
// revisions / debug execution admission) was retired with its server routes:
// debug conversations now run through the unified session debug chain
// (session-debug-snapshots + session submit with agentDebug).

export type AgentConstructionSource =
  | {
      kind: 'native';
      version: 'native/v1';
      native: Record<string, never>;
    }
  | {
      kind: 'git';
      version: 'git/v2';
      git: {
        repositoryUrl: string;
        commitSha: string;
        subdirectory?: string;
        buildPlan?: {
          kind: 'dockerfile' | 'buildpacks';
          descriptorPath: string;
        };
        manifest?: AgentSpec;
      };
    }
  | {
      kind: 'template';
      version: 'template/v1';
      template: {
        revisionDigest: string;
        spec: AgentSpec;
      };
    };

export interface StartAgentConstructionRequest {
  expectedDraftVersion: number;
  idempotencyKey: string;
  source: AgentConstructionSource;
}

export type ConstructionRunStatus =
  | 'accepted'
  | 'fetching'
  | 'parsing'
  | 'converting'
  | 'resolving_dependencies'
  | 'building_artifacts'
  | 'validating'
  | 'candidate_ready'
  | 'succeeded'
  | 'needs_resolution'
  | 'blocked'
  | 'cancelled'
  | 'failed_permanent';

export interface ConstructionResolutionItem {
  code: string;
  path: string;
  sourceElementId: string;
  message: string;
}

export interface ConstructionRun {
  id: string;
  agentId: string;
  /** Historical OCI runs remain readable; new requests cannot select OCI. */
  sourceKind?: AgentConstructionSource['kind'] | 'oci';
  status: ConstructionRunStatus;
  candidateId?: string;
  diagnosticCodes: string[];
  resolutionItems: ConstructionResolutionItem[];
  version: number;
  createdAt: string;
  updatedAt: string;
  artifactInspection?: ArtifactInspectionReport;
  source?: {
    kind: AgentConstructionSource['kind'] | 'oci';
    version: string;
  };
}

export interface ArtifactInspectionCheck {
  key: string;
  result: 'passed' | 'failed' | 'generated';
  outcome?:
    | 'passed'
    | 'evidence_generated'
    | 'policy_failed'
    | 'execution_failed'
    | 'precondition_failed'
    | 'not_applicable';
  reasonCode?: string;
  executor: string;
  evidenceDigest: string;
  findingCount: number;
  metricKind?: 'finding_count' | 'component_count' | 'artifact_count';
  metricValue?: number;
  summary: string;
}

export interface ArtifactInspectionReport {
  revisionDigest: string;
  artifactReference: string;
  artifactDigest: string;
  policyRevision: string;
  builderIdentity: string;
  createdAt: string;
  checks: ArtifactInspectionCheck[];
}

export type CandidateConfigurationDependencyKind =
  'plugin' | 'model' | 'skill' | 'agent' | 'artifact';

export interface CandidateConfigurationDependency {
  id: string;
  kind: CandidateConfigurationDependencyKind;
  revisionId: string;
  revisionDigest: string;
}

export interface CandidateConfigurationModel {
  dependencyId: string;
  modelId: string;
  catalogId: string;
  providerId: string;
  providerRouteId: string;
  ingressProtocol: string;
  upstreamProtocol: string;
  revisionDigest: string;
  routeRevisionDigest: string;
  policyDigest: string;
}

export interface CandidateConfigurationPlugin {
  dependencyId: string;
  bindingId: string;
  pluginKey: string;
  resolutionId: string;
  resolutionDigest: string;
  providerRevisionId: string;
  providerRevisionDigest: string;
  providerKind: 'platform' | 'package' | 'skill' | 'agent';
  providerProtocol: 'native' | 'http' | 'mcp' | 'agent';
  allowedOperations: string[];
}

export interface CandidateConfigurationTool {
  bindingId: string;
  pluginResolutionDigest: string;
  operations: string[];
}

export interface CandidateConfigurationResolution {
  id: string;
  agentId: string;
  candidateId: string;
  candidateDigest: string;
  artifactRevisionId: string;
  artifactRevisionDigest: string;
  closureDigest: string;
  dependencies: CandidateConfigurationDependency[];
  models: CandidateConfigurationModel[];
  plugins: CandidateConfigurationPlugin[];
  tools: CandidateConfigurationTool[];
  createdAt: string;
}

export interface ConstructionOutputChunk {
  sequence: number;
  stream: 'stdout' | 'stderr';
  text: string;
}

export interface ConstructionOutputBatch {
  chunks: ConstructionOutputChunk[];
  cursor: number;
}

export interface BuildEnvironmentDiagnostics {
  healthy: boolean;
  chunks: ConstructionOutputChunk[];
}

export interface ValidationEvidence {
  id: string;
  agentId: string;
  candidateId: string;
  candidateDigest: string;
  suite: string;
  executor: string;
  environmentFingerprint: string;
  policyRevision: string;
  result: 'passed' | 'failed' | 'inconclusive';
  payloadDigest: string;
  evidenceDigest: string;
  reasonCodes: string[];
  findings: ValidationFinding[];
  expiresAt?: string;
  createdBy: string;
  createdAt: string;
}

export interface ValidationFinding {
  code: string;
  path: string;
  nodeId: string;
  port: string;
  expressionPath: string;
  expected: string;
  actual: string;
  message: string;
}

export interface PackageProviderSelection {
  installationHandle: string;
  projectionDigest: string;
  componentKey: string;
  definitionRevisionDigest: string;
}

export type PluginProviderSelection =
  | {
      bindingId: string;
      providerRevisionId: string;
      package?: never;
    }
  | {
      bindingId: string;
      providerRevisionId?: never;
      package: PackageProviderSelection;
    };

export interface AgentPluginView extends Omit<AssetDisplayMetadata, 'description'> {
  installationScope?: 'tenant' | 'workspace' | 'user';
  cordisIdentity?: string;
  selectable?: boolean;
  installationHandle: string;
  packageKey: string;
  packageVersion: string;
  pluginKey: string;
  displayName: string;
  description: import('@keeco/contracts').AssetText;
  projectionDigest: string;
  policyReceiptDigest: string;
  componentKey: string;
  componentKind: 'builtin' | 'mcp_server' | 'http_toolset';
  definitionRevisionDigest: string;
  interfaceSchemaDigest: string;
  operations: string[];
  protocol: 'builtin' | 'mcp' | 'http';
}

export interface PluginResolution {
  id: string;
  agentId: string;
  candidateId: string;
  candidateDigest: string;
  dependencyId: string;
  bindingId: string;
  pluginDefinitionId: string;
  pluginKey: string;
  definitionRevisionDigest: string;
  providerRevisionId: string;
  providerRevisionDigest: string;
  providerKind: 'platform' | 'package' | 'skill' | 'agent';
  providerProtocol: 'native' | 'http' | 'mcp' | 'agent';
  sourceId: string;
  sourceRevisionId: string;
  sourceRevisionDigest: string;
  interfaceSchemaDigest: string;
  policyDigest: string;
  allowedOperations: string[];
  resolutionDigest: string;
  createdAt: string;
}

export interface AdmissionRequirement {
  suite: string;
  evidence?: ValidationEvidence;
  reasonCode?: string;
  waivedByWaiverId?: string;
}

export interface AdmissionWaiver {
  id: string;
  suite: string;
  reasonCode: string;
  expiresAt: string;
}

export interface AgentAdmissionStatus {
  candidateId: string;
  candidateDigest: string;
  requiredSuites: string[];
  requirements: AdmissionRequirement[];
  selectedEvidence: ValidationEvidence[];
  activeWaivers: AdmissionWaiver[];
  missingSuites: string[];
  reasonCodes: string[];
  admissible: boolean;
  evidenceSetDigest: string;
  waiverSetDigest: string;
}

export interface AgentAdmissionDecision {
  id: string;
  agentId: string;
  candidateId: string;
  candidateDigest: string;
  evidenceSetDigest: string;
  waiverSetDigest: string;
  policyRevision: string;
  outcome: 'approved' | 'denied' | 'revoked';
  reasonCodes: string[];
  decisionDigest: string;
  createdBy: string;
  createdAt: string;
}

export interface AgentAdmissionResult {
  decision: AgentAdmissionDecision;
  revision?: AgentRevision;
}

export interface AgentRevision {
  id: string;
  agentId: string;
  candidateId: string;
  decisionId: string;
  spec: AgentSpec;
  behaviorDigest: string;
}

/**
 * Identity and provenance of an admitted revision, without the canonical spec.
 * The release form needs to name a version, not to read it.
 */
export interface AgentRevisionSummary {
  id: string;
  agentId: string;
  candidateId: string;
  decisionId: string;
  behaviorDigest: string;
  createdBy: string;
  createdAt: string;
}

export type AgentReleaseChannel = 'stable' | 'beta' | 'canary';

/**
 * T7 release audience — WHO the release exists for. 'store' is the explicit
 * share/publish act; 'personal' is the private publish+install transaction
 * behind 用于会话 (never listed on any store surface).
 */
export type AgentReleaseAudience = 'personal' | 'store';

export interface AgentRelease {
  createdAt: string;
  id: string;
  agentId: string;
  revisionId: string;
  revisionDigest: string;
  channel: AgentReleaseChannel;
  /** T7 lifecycle audience; always present in new responses.
   * Optional only for pre-upgrade servers. */
  audience?: AgentReleaseAudience;
  revokedAt?: string | null;
  revocationReasonCode?: string | null;
  canRevoke?: boolean;
  releaseNotes: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  rolloutConstraints: string[];
}

/** T7 用于会话 result: the private release plus the installation pin. */
export interface AgentPersonalUseActivation {
  release: AgentRelease;
  installation: {
    id: string;
    agentId: string;
    releaseId: string;
    status: 'installed' | 'uninstalled';
    version: number;
  };
}

export interface CreateAgentReleaseRequest {
  revisionId: string;
  channel: AgentReleaseChannel;
  publicationTarget?: 'enterprise';
  releaseNotes: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  rolloutConstraints: string[];
  idempotencyKey: string;
}

export interface AgentReleaseRevocation {
  id: string;
  agentId: string;
  releaseId: string;
  reasonCode: string;
}

export interface InstallationConfigurationBinding {
  name: string;
  value?: string;
  secretRef?: string;
}

export interface InstallationOperatorConfigDeclaration {
  name: string;
  type: 'string' | 'number' | 'bool';
  required: boolean;
  default?: string;
  sensitive: boolean;
  changeImpact: 'reload' | 'restart';
}

export interface InstallationConfiguration {
  installationId: string;
  environmentId: string;
  generation: number;
  specDigest: string;
  configuration: InstallationConfigurationBinding[];
  schema: InstallationOperatorConfigDeclaration[];
  createdBy?: string;
  updatedBy?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateInstallationConfigurationRequest {
  environmentId: string;
  expectedGeneration: number;
  configuration: InstallationConfigurationBinding[];
}
