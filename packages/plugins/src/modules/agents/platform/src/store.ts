import type { PoolClient } from 'pg';
import type { AgentCreationEvidence } from './creation-evidence.js';
import type { AgentDerivationSource } from './source-evidence.js';
import type { AgentServiceLicense, AgentServiceLicenseRevocation } from './service-license.js';
import type { AdmissionCommit } from './admission-commit.js';
import type { AgentAuthoringSnapshotRecord } from './agent-debug.js';
import type { CandidateConfigurationResolutionRecord } from './candidate-configuration.js';
import type {
  AdvanceConstructionCommand,
  ArtifactRevision,
  CandidateArtifactBinding,
  CandidateSourceBinding,
  CompleteConstructionCommand,
  ConstructionArtifactBinding,
  ConstructionConversionPersistence,
  ConstructionInput,
  ConstructionRun,
  ConstructionRunSummary,
  ConstructionStepEvidence,
  RetryConstructionCommand,
  SourceKind,
  SourceSnapshot
} from './construction.js';
import type { InstallationDesiredConfigurationRecord } from './installation-configuration.js';
import type {
  AdmissionDecisionRecord,
  AgentCandidateRecord,
  AgentInstallationRecord,
  AgentReleaseRecord,
  AgentReleaseRevocationRecord
} from './lifecycle.js';
import type { NativeBuildCommand, NativeBuildResult } from './native-build.js';
import type { NativeConstructionCommand, NativeConstructionResult } from './native-construction.js';
import type {
  PluginDefinitionRecord,
  PluginProviderRevisionRecord,
  PluginResolutionRecord,
  WorkflowPluginResolutionRecord
} from './plugin-resolution.js';
import type {
  AgentDraftRecord,
  AgentRecord,
  AgentRevisionRecord,
  DraftEditorDocumentRecord,
  WorkflowDraftRecord,
  WorkflowEditorDocumentRecord,
  WorkflowRecord,
  WorkflowRevisionRecord
} from './types.js';
import type { ValidationEvidenceRecord } from './validation-evidence.js';
import type { WorkflowDebugRuntimeRevisionRecord } from './workflow-debug.js';
import type {
  WorkflowAdmissionDecisionRecord,
  WorkflowAuthoringSnapshotRecord,
  WorkflowCandidateRecord,
  WorkflowProductionReleaseRecord,
  WorkflowReleaseRevocationRecord,
  WorkflowRuntimeRevisionRecord,
  WorkflowValidationEvidenceRecord
} from './workflow-lifecycle.js';

/**
 * Agent platform persistence port. Implementations must enforce the
 * CAS preconditions atomically (UPDATE ... WHERE version = expected) — the
 * service computes, the store guarantees. Revisions are append-only: this
 * port deliberately exposes no revision mutation.
 */
export interface AuthoringListOptions {
  limit?: number;
  /** Stable resource order for paged catalogs; existing authoring lists retain updated order. */
  order?: 'id';
  beforeId?: string;
  createdBy?: string;
}

export type WorkflowListOptions = AuthoringListOptions;

/** Preflight counts for a destructive agent delete (subject to tenant scope). */
export interface AgentDeletionCounts {
  readonly releases: number;
  readonly installations: number;
  readonly candidates: number;
  readonly constructionRuns: number;
  readonly revisions: number;
}

export interface AgentDeletionSummary extends AgentDeletionCounts {
  readonly revokedReleases: number;
  readonly uninstalledInstallations: number;
}

export interface AgentPlatformStore {
  /** Trusted source consumption only; absent adapters cannot issue guarded preparation receipts. */
  withReadCommitGuard?<T>(task: () => Promise<T>): Promise<T>;
  insertServiceLicense(record: AgentServiceLicense): Promise<AgentServiceLicense>;
  replaceServiceLicense(
    record: AgentServiceLicense,
    revocation: AgentServiceLicenseRevocation
  ): Promise<AgentServiceLicense>;
  getServiceLicense(tenantId: string, id: string): Promise<AgentServiceLicense | null>;
  findServiceLicenseByKey(tenantId: string, key: string): Promise<AgentServiceLicense | null>;
  insertServiceLicenseRevocation(
    record: AgentServiceLicenseRevocation
  ): Promise<AgentServiceLicenseRevocation>;
  getServiceLicenseRevocation(
    tenantId: string,
    licenseId: string
  ): Promise<AgentServiceLicenseRevocation | null>;
  /** Atomic trio: agent + initial draft + initial editor document. */
  createAgent(
    agent: AgentRecord,
    draft: AgentDraftRecord,
    editor: DraftEditorDocumentRecord,
    creation?: AgentCreationEvidence,
    upstream?: AgentDerivationSource
  ): Promise<void>;
  /** Immutable creation root; null is legacy/incomplete, never inferred from createdBy. */
  getCreationEvidence(tenantId: string, agentId: string): Promise<AgentCreationEvidence | null>;
  getAgent(tenantId: string, id: string): Promise<AgentRecord | null>;
  findAgentByIdempotencyKey(tenantId: string, key: string): Promise<AgentRecord | null>;
  listAgents(tenantId: string, options?: AuthoringListOptions): Promise<AgentRecord[]>;
  /**
   * Destructive cascade preview. Never mutates. Callers must have authorized
   * the delete; this only reports the rows the cascade would remove.
   */
  previewAgentDeletion(tenantId: string, agentId: string): Promise<AgentDeletionCounts>;
  /**
   * Remove an agent and every row it owns in one transaction: installations
   * (marked uninstalled first), releases (revoked first), revocation records,
   * candidates, admission decisions, revisions, construction runs and their
   * inputs/outputs/steps/bindings, artifacts, evidence, plugin/candidate
   * configuration resolutions, snapshots, drafts and editor documents.
   * Append-only history is cleaned up together with its owner; the returned
   * summary is the audit witness. A missing agent is a no-op returning zeroes.
   */
  deleteAgent(
    tenantId: string,
    agentId: string,
    input: { actor: string; reasonCode: string }
  ): Promise<AgentDeletionSummary>;

  getDraft(
    tenantId: string,
    agentId: string,
    options?: { client: PoolClient; lock: 'share' }
  ): Promise<AgentDraftRecord | null>;
  /** Throws agent_version_conflict when expectedVersion no longer matches. */
  saveDraft(
    draft: AgentDraftRecord,
    expectedVersion: number,
    source?: import('./source-evidence.js').DraftConstructionSource
  ): Promise<void>;
  /**
   * T1 unified save transaction: draft CAS and agent identity columns
   * (workflow binding, avatar) commit together or not at all. Either CAS
   * failing rolls the whole save back — never a half-updated association.
   */
  saveDraftWithAgent(
    draft: AgentDraftRecord,
    expectedDraftVersion: number,
    agent: AgentRecord,
    expectedAgentVersion: number
  ): Promise<void>;

  getEditorDocument(tenantId: string, agentId: string): Promise<DraftEditorDocumentRecord | null>;
  saveEditorDocument(
    document: DraftEditorDocumentRecord,
    expectedViewVersion: number
  ): Promise<void>;

  insertRevision(revision: AgentRevisionRecord): Promise<void>;
  getRevision(tenantId: string, id: string): Promise<AgentRevisionRecord | null>;
  listRevisions(
    tenantId: string,
    agentId: string,
    options?: { limit?: number }
  ): Promise<AgentRevisionRecord[]>;

  // P12b lifecycle: candidates and decisions are append-only; releases and
  // revocations are idempotent via uniqueness (insert returns null on replay).
  /** A source-bearing candidate must bind the current draft under its original CAS. */
  insertCandidate(candidate: AgentCandidateRecord, expectedDraftVersion?: number): Promise<void>;
  /** Atomically compare the draft version and persist native bytes, candidate and binding. */
  commitNativeBuild(command: NativeBuildCommand): Promise<NativeBuildResult>;
  commitNativeConstruction(command: NativeConstructionCommand): Promise<NativeConstructionResult>;
  getCandidate(tenantId: string, id: string): Promise<AgentCandidateRecord | null>;
  findCandidateByDigest(
    tenantId: string,
    agentId: string,
    candidateDigest: string
  ): Promise<AgentCandidateRecord | null>;
  listCandidates(tenantId: string, agentId: string): Promise<AgentCandidateRecord[]>;

  /** Atomically commit/replay a decision and its exact approval revision.
   * Serialize per candidate; repair historical missing revisions using the
   * stored decision's provenance, never the retrying caller's metadata. */
  commitAdmissionDecision(
    decision: AdmissionDecisionRecord,
    revisionId: string
  ): Promise<AdmissionCommit>;
  /** Low-level import/fixture operation. Online admission uses atomic commit. */
  insertDecision(decision: AdmissionDecisionRecord): Promise<void>;
  getDecision(tenantId: string, id: string): Promise<AdmissionDecisionRecord | null>;
  listDecisionsForCandidate(
    tenantId: string,
    candidateId: string
  ): Promise<AdmissionDecisionRecord[]>;

  /** Returns null when the (tenant, agent, revision, channel, audience) row exists. */
  insertRelease(release: AgentReleaseRecord): Promise<AgentReleaseRecord | null>;
  getRelease(tenantId: string, id: string): Promise<AgentReleaseRecord | null>;
  listReleases(tenantId: string, agentId: string): Promise<AgentReleaseRecord[]>;

  /** Returns null when the release is already revoked (idempotent replay). */
  insertRevocation(
    revocation: AgentReleaseRevocationRecord
  ): Promise<AgentReleaseRevocationRecord | null>;
  getRevocationForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<AgentReleaseRevocationRecord | null>;

  /** CAS upsert: expectedVersion null = insert path, else must match. */
  saveInstallation(
    installation: AgentInstallationRecord,
    expectedVersion: number | null
  ): Promise<void>;
  getInstallation(tenantId: string, agentId: string): Promise<AgentInstallationRecord | null>;
  /** Lookup by installation id (legacy ResolveInstallationRevision first hop). */
  getInstallationById(
    tenantId: string,
    installationId: string
  ): Promise<AgentInstallationRecord | null>;
  listInstallations(tenantId: string): Promise<AgentInstallationRecord[]>;

  // P12c batch 6 (b-4e): installation desired configuration plane. One mutable
  // row per (tenant, installation, environment) guarded by generation CAS —
  // a stale expectedGeneration is a 409 conflict.
  getInstallationConfiguration(
    tenantId: string,
    installationId: string,
    environmentId: string
  ): Promise<InstallationDesiredConfigurationRecord | null>;
  /** Legacy PutInstallationConfiguration: generation must equal expectedGeneration. */
  putInstallationConfiguration(
    desired: InstallationDesiredConfigurationRecord,
    expectedGeneration: number
  ): Promise<void>;

  /** Agent row CAS update (rename / workflow binding). */
  saveAgent(agent: AgentRecord, expectedVersion: number): Promise<void>;

  getWorkflowInstallation(
    accountId: string,
    id: string
  ): Promise<import('./workflow-installation.js').WorkflowInstallationRecord | null>;
  listWorkflowInstallations(
    accountId: string,
    options?: import('./workflow-installation.js').WorkflowInstallationListOptions
  ): Promise<import('./workflow-installation.js').WorkflowInstallationRecord[]>;
  putWorkflowInstallation(
    row: import('./workflow-installation.js').WorkflowInstallationRecord,
    expectedVersion: number | null
  ): Promise<void>;

  // P12c workflow authoring: same invariants as the agent side.
  createWorkflow(
    workflow: WorkflowRecord,
    draft: WorkflowDraftRecord,
    editor: WorkflowEditorDocumentRecord
  ): Promise<void>;
  getWorkflow(tenantId: string, id: string): Promise<WorkflowRecord | null>;
  findWorkflowByIdempotencyKey(tenantId: string, key: string): Promise<WorkflowRecord | null>;
  listWorkflows(tenantId: string, options?: WorkflowListOptions): Promise<WorkflowRecord[]>;
  saveWorkflow(workflow: WorkflowRecord, expectedVersion: number): Promise<void>;

  getWorkflowDraft(
    tenantId: string,
    workflowId: string,
    options?: { client: PoolClient; lock: 'share' }
  ): Promise<WorkflowDraftRecord | null>;
  saveWorkflowDraft(draft: WorkflowDraftRecord, expectedVersion: number): Promise<void>;

  getWorkflowEditorDocument(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowEditorDocumentRecord | null>;
  saveWorkflowEditorDocument(
    document: WorkflowEditorDocumentRecord,
    expectedViewVersion: number
  ): Promise<void>;

  insertWorkflowRevision(revision: WorkflowRevisionRecord): Promise<void>;
  getWorkflowRevision(tenantId: string, id: string): Promise<WorkflowRevisionRecord | null>;
  listWorkflowRevisions(
    tenantId: string,
    workflowId: string,
    options?: { limit?: number }
  ): Promise<WorkflowRevisionRecord[]>;

  // P12c batch 4: workflow production chain.
  insertWorkflowSnapshot(snapshot: WorkflowAuthoringSnapshotRecord): Promise<void>;
  findWorkflowSnapshot(
    tenantId: string,
    workflowId: string,
    purpose: string,
    behaviorDigest: string,
    viewDigest: string
  ): Promise<WorkflowAuthoringSnapshotRecord | null>;
  getWorkflowSnapshot(
    tenantId: string,
    id: string
  ): Promise<WorkflowAuthoringSnapshotRecord | null>;

  insertWorkflowCandidate(candidate: WorkflowCandidateRecord): Promise<void>;
  findWorkflowCandidateByDigest(
    tenantId: string,
    workflowId: string,
    candidateDigest: string
  ): Promise<WorkflowCandidateRecord | null>;
  getWorkflowCandidate(tenantId: string, id: string): Promise<WorkflowCandidateRecord | null>;
  listWorkflowCandidates(tenantId: string, workflowId: string): Promise<WorkflowCandidateRecord[]>;

  /** Returns null when the evidence digest already exists (replay). */
  insertWorkflowEvidence(
    evidence: WorkflowValidationEvidenceRecord
  ): Promise<WorkflowValidationEvidenceRecord | null>;
  listWorkflowEvidence(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowValidationEvidenceRecord[]>;

  insertWorkflowDecision(decision: WorkflowAdmissionDecisionRecord): Promise<void>;
  getWorkflowDecision(
    tenantId: string,
    id: string
  ): Promise<WorkflowAdmissionDecisionRecord | null>;
  listWorkflowDecisionsForCandidate(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowAdmissionDecisionRecord[]>;

  /** Atomically persist a release and its runtime pins, or return the complete prior publication. */
  commitWorkflowPublication(
    release: WorkflowProductionReleaseRecord,
    runtimeRevision: WorkflowRuntimeRevisionRecord
  ): Promise<{
    release: WorkflowProductionReleaseRecord;
    runtimeRevision: WorkflowRuntimeRevisionRecord;
    replayed: boolean;
  }>;
  getWorkflowRelease(tenantId: string, id: string): Promise<WorkflowProductionReleaseRecord | null>;
  listWorkflowReleases(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowProductionReleaseRecord[]>;

  /** Returns null when the release already has a revocation (replay). */
  insertWorkflowReleaseRevocation(
    revocation: WorkflowReleaseRevocationRecord
  ): Promise<WorkflowReleaseRevocationRecord | null>;
  getWorkflowReleaseRevocationForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<WorkflowReleaseRevocationRecord | null>;

  getWorkflowRuntimeRevision(
    tenantId: string,
    id: string
  ): Promise<WorkflowRuntimeRevisionRecord | null>;
  getWorkflowRuntimeRevisionForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<WorkflowRuntimeRevisionRecord | null>;

  // P12c batch 5: workflow debug compile records.
  /** Returns null when the revision digest already exists (compile replay). */
  insertWorkflowDebugRevision(
    revision: WorkflowDebugRuntimeRevisionRecord
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null>;
  getWorkflowDebugRevision(
    tenantId: string,
    id: string
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null>;
  findWorkflowDebugRevisionByDigest(
    tenantId: string,
    revisionDigest: string
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null>;

  // P19 batch 26: agent authoring snapshots. The legacy agent debug compile
  // plane (agent_debug_runtime_revisions) was retired in the 2026-10 cycle;
  // only the snapshot surface below remains (sealed by the unified session
  // debug authority).
  insertAgentSnapshot(snapshot: AgentAuthoringSnapshotRecord): Promise<void>;
  getAgentSnapshot(tenantId: string, id: string): Promise<AgentAuthoringSnapshotRecord | null>;
  /**
   * T8 快照清理: delete debug-purpose snapshots older than the admission
   * window that no recorded reference (audit history, recovery, an in-flight
   * admitted run) still names. `isReferenced` is the caller's per-snapshot
   * retention predicate; a snapshot it retains is NEVER purged here,
   * regardless of age. Returns the number purged (bounded by `limit`).
   */
  purgeExpiredDebugSnapshots(input: {
    tenantId: string;
    now: Date;
    admissionWindowMs: number;
    isReferenced: (snapshotId: string) => Promise<boolean>;
    limit?: number;
  }): Promise<number>;

  // P12c batch 6 (b-1): construction build plane. Inputs, outputs, resolution
  // items, step evidence, snapshots and bindings are append-only; runs mutate
  // exclusively through the fence-token CAS commands below (stale fences must
  // throw construction_execution_conflict).
  insertConstructionRun(run: ConstructionRun): Promise<void>;
  getConstructionRun(tenantId: string, id: string): Promise<ConstructionRun | null>;
  findConstructionRunByIdempotencyKey(
    tenantId: string,
    key: string
  ): Promise<ConstructionRun | null>;
  listConstructionRuns(
    tenantId: string,
    agentId: string,
    options?: { sourceKind?: SourceKind; limit?: number }
  ): Promise<ConstructionRunSummary[]>;

  /** Attempt/fence increment; rejects terminal runs. */
  beginConstructionRun(tenantId: string, runId: string, now: Date): Promise<ConstructionRun>;
  advanceConstructionRun(command: AdvanceConstructionCommand): Promise<ConstructionRun>;
  completeConstructionRun(command: CompleteConstructionCommand): Promise<ConstructionRun>;
  releaseConstructionForRetry(command: RetryConstructionCommand): Promise<ConstructionRun>;

  insertConstructionInput(input: ConstructionInput): Promise<void>;
  getConstructionInput(tenantId: string, runId: string): Promise<ConstructionInput | null>;

  persistConstructionConversion(persistence: ConstructionConversionPersistence): Promise<void>;
  getConstructionConversion(
    tenantId: string,
    runId: string
  ): Promise<ConstructionConversionPersistence | null>;

  appendConstructionStep(step: ConstructionStepEvidence): Promise<void>;
  listConstructionSteps(tenantId: string, runId: string): Promise<ConstructionStepEvidence[]>;

  createOrGetSourceSnapshot(
    snapshot: SourceSnapshot
  ): Promise<{ snapshot: SourceSnapshot; created: boolean }>;

  insertCandidateSourceBinding(binding: CandidateSourceBinding): Promise<void>;
  getCandidateSourceBindingByRun(
    tenantId: string,
    runId: string
  ): Promise<CandidateSourceBinding | null>;

  createOrGetArtifactRevision(
    revision: ArtifactRevision
  ): Promise<{ revision: ArtifactRevision; created: boolean }>;
  insertConstructionArtifactBinding(binding: ConstructionArtifactBinding): Promise<void>;
  getArtifactRevisionForConstruction(
    tenantId: string,
    runId: string
  ): Promise<ArtifactRevision | null>;
  insertCandidateArtifactBinding(binding: CandidateArtifactBinding): Promise<void>;

  // P12c batch 6 (b-4b): plugin resolution plane. Definitions are tenant-free
  // immutable content addressed by revision digest; provider revisions are
  // tenant-scoped and content-addressed per tenant; resolutions are sealed
  // per (tenant, candidate, binding) — a conflicting re-resolution reads back
  // the stored row and the service rejects the digest drift as a 409.
  createOrGetPluginDefinition(
    definition: PluginDefinitionRecord
  ): Promise<{ definition: PluginDefinitionRecord; created: boolean }>;
  getPluginDefinitionByDigest(digest: string): Promise<PluginDefinitionRecord | null>;

  createOrGetPluginProviderRevision(
    provider: PluginProviderRevisionRecord
  ): Promise<{ provider: PluginProviderRevisionRecord; created: boolean }>;
  getPluginProviderRevision(
    tenantId: string,
    id: string
  ): Promise<PluginProviderRevisionRecord | null>;

  createOrGetPluginResolution(
    resolution: PluginResolutionRecord
  ): Promise<{ resolution: PluginResolutionRecord; created: boolean }>;
  /** Seal the complete candidate plugin set atomically; conflicting or partial prior sets fail. */
  createOrGetPluginResolutionsBatch(
    resolutions: readonly PluginResolutionRecord[]
  ): Promise<PluginResolutionRecord[]>;
  listPluginResolutions(tenantId: string, candidateId: string): Promise<PluginResolutionRecord[]>;
  /** Workflow candidates use the same provider plane with their own typed owner. */
  createOrGetWorkflowPluginResolutionsBatch(
    resolutions: readonly WorkflowPluginResolutionRecord[]
  ): Promise<WorkflowPluginResolutionRecord[]>;
  listWorkflowPluginResolutions(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowPluginResolutionRecord[]>;

  // P12c batch 6 (b-4c): candidate configuration resolution plane. One
  // immutable closure per (tenant, candidate) — UNIQUE(tenant_id,
  // candidate_id) makes resolution idempotent and a different closure a 409.
  createOrGetCandidateConfigurationResolution(
    resolution: CandidateConfigurationResolutionRecord
  ): Promise<{ resolution: CandidateConfigurationResolutionRecord; created: boolean }>;
  getCandidateConfigurationResolution(
    tenantId: string,
    candidateId: string
  ): Promise<CandidateConfigurationResolutionRecord | null>;
  /** Exact artifact revision bound to the candidate (legacy GetArtifactRevisionForCandidate). */
  getCandidateArtifactRevision(
    tenantId: string,
    candidateId: string
  ): Promise<ArtifactRevision | null>;

  // P12c batch 6 (b-4d): validation evidence plane. Evidence is immutable and
  // digest-addressed — UNIQUE(tenant_id, candidate_id, evidence_digest) makes
  // recording idempotent and a different binding for the same digest a 409.
  createOrGetEvidence(
    evidence: ValidationEvidenceRecord
  ): Promise<{ evidence: ValidationEvidenceRecord; created: boolean }>;
  /** Legacy FindEvidenceByDigest (null when absent). */
  findEvidenceByDigest(
    tenantId: string,
    candidateId: string,
    evidenceDigest: string
  ): Promise<ValidationEvidenceRecord | null>;
  /** Legacy ListEvidence: ordered by (created_at, id). */
  listEvidenceForEvaluation(
    tenantId: string,
    candidateId: string,
    environmentFingerprint: string
  ): Promise<ValidationEvidenceRecord[]>;
  listEvidence(
    tenantId: string,
    agentId: string,
    candidateId: string
  ): Promise<ValidationEvidenceRecord[]>;
}
