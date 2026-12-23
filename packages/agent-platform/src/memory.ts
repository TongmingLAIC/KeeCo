import { personalDataOwnerId } from '@keeco/identity/portable';
import { readServiceLicenseChain } from './service-license-delegation.js';
import {
  assertServiceLicenseBinding,
  assertServiceLicenseReplacement,
  validateServiceLicense,
  validateServiceLicenseRevocation,
  type AgentServiceLicense,
  type AgentServiceLicenseRevocation
} from './service-license.js';
import { candidateWithValidatedSource, validateCandidateSourceCommit } from './candidate-source.js';
import {
  draftWithValidatedSource,
  initialDraftSourceEvidence,
  preserveDraftSource,
  agentDerivationSourceSchema,
  type AgentDerivationSource,
  type DraftConstructionSource
} from './source-evidence.js';
import {
  validateAgentCreationCommit,
  readAgentCreationEvidence,
  type AgentCreationEvidence
} from './creation-evidence.js';
import {
  assertWorkflowInstallationChange,
  workflowInstallationLimit,
  type WorkflowInstallationRecord,
  type WorkflowInstallationListOptions
} from './workflow-installation.js';
import {
  existingAdmissionRevision,
  prepareAdmissionCommit,
  type AdmissionCommit
} from './admission-commit.js';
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
import {
  isTerminalConstructionStatus,
  newCandidateArtifactBinding,
  validConstructionTransition
} from './construction.js';
import type { InstallationDesiredConfigurationRecord } from './installation-configuration.js';
import type {
  AdmissionDecisionRecord,
  AgentCandidateRecord,
  AgentInstallationRecord,
  AgentReleaseRecord,
  AgentReleaseRevocationRecord
} from './lifecycle.js';
import {
  compileNativeBuild,
  verifyNativeCandidate,
  type NativeBuildCommand,
  type NativeBuildResult
} from './native-build.js';
import {
  nativeConstructionRecords,
  replayNativeConstruction,
  type NativeConstructionCommand,
  type NativeConstructionResult
} from './native-construction.js';
import type {
  PluginDefinitionRecord,
  PluginProviderRevisionRecord,
  PluginResolutionRecord,
  WorkflowPluginResolutionRecord
} from './plugin-resolution.js';
import type {
  AgentDeletionCounts,
  AgentDeletionSummary,
  AgentPlatformStore,
  AuthoringListOptions,
  WorkflowListOptions
} from './store.js';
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
import { AgentPlatformError } from './types.js';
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
 * In-memory store: single-process/dev adapter honoring the same contract as
 * the PG adapter — atomic create trio, CAS on saves, append-only revisions.
 */
export class InMemoryAgentPlatformStore implements AgentPlatformStore {
  private readonly serviceLicenses = new Map<string, AgentServiceLicense>();
  private readonly serviceLicenseRevocations = new Map<string, AgentServiceLicenseRevocation>();
  private assertLicenseParentsCurrent(records: readonly AgentServiceLicense[]) {
    const now = Date.now();
    for (const record of records.slice(1)) {
      const key = this.key(record.scope.tenantId, record.id);
      if (
        this.serviceLicenses.get(key)?.contentDigest !== record.contentDigest ||
        this.serviceLicenseRevocations.has(key) ||
        Date.parse(record.terms.validFrom) > now ||
        (record.terms.expiresAt !== null && Date.parse(record.terms.expiresAt) <= now)
      )
        throw new AgentPlatformError(
          'agent_service_license_forbidden',
          'License ancestor changed before commit'
        );
    }
  }
  async insertServiceLicense(raw: AgentServiceLicense): Promise<AgentServiceLicense> {
    const record = validateServiceLicense(raw);
    if (record.supersedes)
      throw new AgentPlatformError(
        'agent_service_license_invalid',
        'Replacement requires an atomic receipt'
      );
    assertServiceLicenseBinding(
      record,
      await this.getCandidate(record.scope.tenantId, record.candidateId),
      await this.getCreationEvidence(record.scope.tenantId, record.agentId)
    );
    const chain = record.parent
      ? await readServiceLicenseChain(this, record, new Date(), {
          checkLeafTime: false,
          checkLeafReplacement: false,
          allowLeafRevoked: true
        })
      : null;
    // No await between uniqueness checks and mutation.
    if (chain) this.assertLicenseParentsCurrent(chain.licenses);
    for (const existing of this.serviceLicenses.values()) {
      if (
        existing.scope.tenantId === record.scope.tenantId &&
        existing.idempotencyKey === record.idempotencyKey
      ) {
        if (existing.commandDigest !== record.commandDigest)
          throw new AgentPlatformError(
            'agent_service_license_conflict',
            'License idempotency conflict'
          );
        return validateServiceLicense(existing);
      }
    }
    if (this.serviceLicenses.has(this.key(record.scope.tenantId, record.id)))
      throw new AgentPlatformError('agent_service_license_conflict', 'License already exists');
    this.serviceLicenses.set(this.key(record.scope.tenantId, record.id), structuredClone(record));
    return record;
  }
  getServiceLicense(tenantId: string, id: string): Promise<AgentServiceLicense | null> {
    const record = this.serviceLicenses.get(this.key(tenantId, id));
    if (record && (record.id !== id || record.scope.tenantId !== tenantId))
      throw new AgentPlatformError('agent_service_license_invalid', 'License index mismatch');
    return Promise.resolve(record ? validateServiceLicense(record) : null);
  }
  async replaceServiceLicense(
    raw: AgentServiceLicense,
    rawRevocation: AgentServiceLicenseRevocation
  ): Promise<AgentServiceLicense> {
    const record = validateServiceLicense(raw);
    const revocation = validateServiceLicenseRevocation(rawRevocation);
    assertServiceLicenseBinding(
      record,
      await this.getCandidate(record.scope.tenantId, record.candidateId),
      await this.getCreationEvidence(record.scope.tenantId, record.agentId)
    );
    const chain = record.parent
      ? await readServiceLicenseChain(this, record, new Date(), {
          checkLeafTime: false,
          checkLeafReplacement: false,
          allowLeafRevoked: true
        })
      : null;
    // All predecessor/uniqueness checks and both mutations below are synchronous.
    if (chain) this.assertLicenseParentsCurrent(chain.licenses);
    const old =
      this.serviceLicenses.get(this.key(record.scope.tenantId, revocation.licenseId)) ?? null;
    assertServiceLicenseReplacement(old, record, revocation);
    const revokedKey = this.key(record.scope.tenantId, revocation.licenseId);
    const priorRevocation = this.serviceLicenseRevocations.get(revokedKey);
    const existing = [...this.serviceLicenses.values()].find(
      (r) =>
        r.scope.tenantId === record.scope.tenantId && r.idempotencyKey === record.idempotencyKey
    );
    if (existing) {
      if (existing.commandDigest !== record.commandDigest)
        throw new AgentPlatformError(
          'agent_service_license_conflict',
          'License idempotency conflict'
        );
      assertServiceLicenseReplacement(old, existing, priorRevocation ?? null);
      return validateServiceLicense(existing);
    }
    if (priorRevocation || this.serviceLicenses.has(this.key(record.scope.tenantId, record.id)))
      throw new AgentPlatformError(
        'agent_service_license_conflict',
        'License was already revoked or replaced'
      );
    this.serviceLicenses.set(this.key(record.scope.tenantId, record.id), structuredClone(record));
    this.serviceLicenseRevocations.set(revokedKey, structuredClone(revocation));
    return record;
  }
  findServiceLicenseByKey(tenantId: string, key: string): Promise<AgentServiceLicense | null> {
    const record = [...this.serviceLicenses.values()].find(
      (r) => r.scope.tenantId === tenantId && r.idempotencyKey === key
    );
    return Promise.resolve(record ? validateServiceLicense(record) : null);
  }
  insertServiceLicenseRevocation(
    raw: AgentServiceLicenseRevocation
  ): Promise<AgentServiceLicenseRevocation> {
    const record = validateServiceLicenseRevocation(raw);
    if (record.replacement)
      throw new AgentPlatformError(
        'agent_service_license_invalid',
        'Replacement requires an atomic receipt'
      );
    const license = this.serviceLicenses.get(this.key(record.scope.tenantId, record.licenseId));
    if (
      !license ||
      validateServiceLicense(license).contentDigest !== record.licenseDigest ||
      license.scope.userId !== record.scope.userId
    )
      throw new AgentPlatformError(
        'agent_service_license_invalid',
        'Revocation does not bind the license'
      );
    const key = this.key(record.scope.tenantId, record.licenseId);
    const previous = this.serviceLicenseRevocations.get(key);
    if (previous) return Promise.resolve(validateServiceLicenseRevocation(previous));
    this.serviceLicenseRevocations.set(key, structuredClone(record));
    return Promise.resolve(record);
  }
  getServiceLicenseRevocation(
    tenantId: string,
    licenseId: string
  ): Promise<AgentServiceLicenseRevocation | null> {
    const record = this.serviceLicenseRevocations.get(this.key(tenantId, licenseId));
    if (record && (record.licenseId !== licenseId || record.scope.tenantId !== tenantId))
      throw new AgentPlatformError('agent_service_license_invalid', 'Revocation index mismatch');
    return Promise.resolve(record ? validateServiceLicenseRevocation(record) : null);
  }
  private readonly agents = new Map<string, AgentRecord>();
  private readonly creationEvidence = new Map<string, AgentCreationEvidence>();
  private readonly drafts = new Map<string, AgentDraftRecord>();
  private readonly editors = new Map<string, DraftEditorDocumentRecord>();
  private readonly revisions = new Map<string, AgentRevisionRecord>();

  private key(tenantId: string, id: string): string {
    return `${tenantId}${id}`;
  }

  createAgent(
    agent: AgentRecord,
    draft: AgentDraftRecord,
    editor: DraftEditorDocumentRecord,
    creation?: AgentCreationEvidence,
    upstream?: AgentDerivationSource
  ): Promise<void> {
    const key = this.key(agent.tenantId, agent.id);
    if (this.agents.has(key))
      return Promise.reject(new AgentPlatformError('agent_invalid', 'agent id already exists'));
    if (
      agent.idempotencyKey !== null &&
      [...this.agents.values()].some(
        (entry) =>
          entry.tenantId === agent.tenantId && entry.idempotencyKey === agent.idempotencyKey
      )
    )
      throw new AgentPlatformError('agent_idempotency_conflict', 'Creation key already exists');
    const evidence = creation ? validateAgentCreationCommit(agent, draft, editor, creation) : null;
    if (evidence && [...this.creationEvidence.values()].some((entry) => entry.id === evidence.id))
      throw new AgentPlatformError(
        'agent_creation_evidence_invalid',
        'Creation evidence id already exists'
      );
    const reference = upstream ? agentDerivationSourceSchema.parse(upstream) : undefined;
    const source = reference
      ? this.candidates.get(this.key(agent.tenantId, reference.id))
      : undefined;
    if (reference && (!source || source.candidateDigest !== reference.digest))
      throw new AgentPlatformError(
        'agent_source_evidence_invalid',
        'Upstream candidate changed or is missing'
      );
    if (source) candidateWithValidatedSource(source);
    const storedDraft = {
      ...structuredClone(draft),
      sourceEvidence: initialDraftSourceEvidence(draft, evidence, source)
    };
    this.agents.set(key, structuredClone(agent));
    this.drafts.set(this.key(draft.tenantId, draft.agentId), storedDraft);
    this.editors.set(this.key(editor.tenantId, editor.agentId), structuredClone(editor));
    if (evidence) this.creationEvidence.set(key, evidence);
    return Promise.resolve();
  }

  getCreationEvidence(tenantId: string, agentId: string): Promise<AgentCreationEvidence | null> {
    const evidence = this.creationEvidence.get(this.key(tenantId, agentId));
    return Promise.resolve(
      evidence ? readAgentCreationEvidence(evidence, tenantId, agentId) : null
    );
  }

  getAgent(tenantId: string, id: string): Promise<AgentRecord | null> {
    return Promise.resolve(structuredClone(this.agents.get(this.key(tenantId, id)) ?? null));
  }

  findAgentByIdempotencyKey(tenantId: string, key: string): Promise<AgentRecord | null> {
    for (const agent of this.agents.values()) {
      if (agent.tenantId === tenantId && agent.idempotencyKey === key)
        return Promise.resolve(structuredClone(agent));
    }
    return Promise.resolve(null);
  }

  listAgents(tenantId: string, options: AuthoringListOptions = {}): Promise<AgentRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = [...this.agents.values()]
      .filter(
        (agent) =>
          agent.tenantId === tenantId &&
          (!options.createdBy || agent.createdBy === options.createdBy) &&
          (!options.beforeId || agent.id < options.beforeId)
      )
      .sort((a, b) =>
        options.order === 'id'
          ? b.id.localeCompare(a.id)
          : b.updatedAt.getTime() - a.updatedAt.getTime() || b.id.localeCompare(a.id)
      )
      .slice(0, limit);
    return Promise.resolve(structuredClone(rows));
  }

  previewAgentDeletion(tenantId: string, agentId: string): Promise<AgentDeletionCounts> {
    return Promise.resolve(this.deletionCounts(tenantId, agentId));
  }

  deleteAgent(
    tenantId: string,
    agentId: string,
    input: { actor: string; reasonCode: string }
  ): Promise<AgentDeletionSummary> {
    if (input.actor.trim() === '' || input.reasonCode.trim() === '')
      return Promise.reject(
        new AgentPlatformError('agent_invalid', 'actor and reason are required')
      );
    const key = this.key(tenantId, agentId);
    if (!this.agents.has(key)) {
      return Promise.resolve({
        releases: 0,
        installations: 0,
        candidates: 0,
        constructionRuns: 0,
        revisions: 0,
        revokedReleases: 0,
        uninstalledInstallations: 0
      });
    }
    const counts = this.deletionCounts(tenantId, agentId);
    const runIds = new Set(
      [...this.constructionRuns.values()]
        .filter((run) => run.tenantId === tenantId && run.agentId === agentId)
        .map((run) => run.id)
    );
    const installationIds = new Set(
      [...this.installations.values()]
        .filter((row) => row.tenantId === tenantId && row.agentId === agentId)
        .map((row) => row.id)
    );
    const revokedReleases = [...this.releases.values()].filter(
      (release) =>
        release.tenantId === tenantId &&
        release.agentId === agentId &&
        ![...this.revocations.values()].some(
          (revocation) => revocation.tenantId === tenantId && revocation.releaseId === release.id
        )
    ).length;
    const uninstalledInstallations = [...this.installations.values()].filter(
      (row) => row.tenantId === tenantId && row.agentId === agentId && row.status === 'installed'
    ).length;
    const removeOwned = <T extends { tenantId: string; agentId?: string }>(
      map: Map<string, T>,
      owned: (row: T) => boolean = (row) => row.tenantId === tenantId && row.agentId === agentId
    ) => {
      for (const [entryKey, row] of map) if (owned(row)) map.delete(entryKey);
    };
    removeOwned(
      this.installationConfigurations,
      (row) => row.tenantId === tenantId && installationIds.has(row.installationId)
    );
    removeOwned(this.evidence);
    removeOwned(this.pluginResolutions);
    removeOwned(this.candidateConfigurations);
    removeOwned(
      this.constructionSteps,
      (step) => step.tenantId === tenantId && runIds.has(step.runId)
    );
    for (const [entryKey, row] of this.constructionOutputs)
      if (row.output.tenantId === tenantId && runIds.has(row.output.runId))
        this.constructionOutputs.delete(entryKey);
    removeOwned(this.constructionInputs);
    removeOwned(this.candidateSources);
    removeOwned(this.constructionArtifacts);
    removeOwned(this.candidateArtifacts);
    removeOwned(this.artifactRevisions);
    removeOwned(this.sourceSnapshots);
    removeOwned(this.constructionRuns);
    removeOwned(this.decisions);
    removeOwned(this.revocations);
    removeOwned(this.releases);
    removeOwned(this.installations);
    removeOwned(this.agentSnapshots);
    removeOwned(this.candidates);
    removeOwned(this.revisions);
    for (const [entryKey, row] of this.serviceLicenses)
      if (row.scope.tenantId === tenantId && 'agentId' in row && row.agentId === agentId)
        this.serviceLicenses.delete(entryKey);
    for (const [entryKey, row] of this.serviceLicenseRevocations)
      if (row.scope.tenantId === tenantId && 'agentId' in row && row.agentId === agentId)
        this.serviceLicenseRevocations.delete(entryKey);
    this.runtimePackageDrafts.delete(key);
    this.drafts.delete(key);
    this.editors.delete(key);
    this.creationEvidence.delete(key);
    this.agents.delete(key);
    return Promise.resolve({ ...counts, revokedReleases, uninstalledInstallations });
  }

  private deletionCounts(tenantId: string, agentId: string): AgentDeletionCounts {
    const owned = <T extends { tenantId: string; agentId: string }>(rows: Iterable<T>) =>
      [...rows].filter((row) => row.tenantId === tenantId && row.agentId === agentId).length;
    return {
      releases: owned(this.releases.values()),
      installations: owned(this.installations.values()),
      candidates: owned(this.candidates.values()),
      constructionRuns: owned(this.constructionRuns.values()),
      revisions: owned(this.revisions.values())
    };
  }

  getDraft(tenantId: string, agentId: string): Promise<AgentDraftRecord | null> {
    const draft = this.drafts.get(this.key(tenantId, agentId));
    return Promise.resolve(draft ? draftWithValidatedSource(draft) : null);
  }

  saveDraft(
    draft: AgentDraftRecord,
    expectedVersion: number,
    source?: DraftConstructionSource
  ): Promise<void> {
    const key = this.key(draft.tenantId, draft.agentId);
    const current = this.drafts.get(key);
    if (!current)
      return Promise.reject(new AgentPlatformError('agent_draft_not_found', 'draft not found'));
    if (current.version !== expectedVersion)
      return Promise.reject(
        new AgentPlatformError(
          'agent_version_conflict',
          `expected draft version ${expectedVersion}, current is ${current.version}`
        )
      );
    const run = source
      ? this.constructionRuns.get(this.key(draft.tenantId, source.runId))
      : undefined;
    const input = source
      ? this.constructionInputs.get(this.key(draft.tenantId, source.runId))
      : undefined;
    if (source && (!run || !input))
      throw new AgentPlatformError(
        'agent_source_evidence_invalid',
        'Construction source is missing'
      );
    const stored = preserveDraftSource(
      current,
      draft,
      source && run && input ? { reference: source, run, input } : undefined
    );
    this.drafts.set(key, stored);
    return Promise.resolve();
  }

  saveDraftWithAgent(
    draft: AgentDraftRecord,
    expectedDraftVersion: number,
    agent: AgentRecord,
    expectedAgentVersion: number
  ): Promise<void> {
    const draftKey = this.key(draft.tenantId, draft.agentId);
    const agentKey = this.key(agent.tenantId, agent.id);
    // Validate both CAS preconditions before either mutation lands — the
    // same all-or-nothing guarantee the PG transaction provides.
    const currentDraft = this.drafts.get(draftKey);
    if (!currentDraft)
      return Promise.reject(new AgentPlatformError('agent_draft_not_found', 'draft not found'));
    if (currentDraft.version !== expectedDraftVersion)
      return Promise.reject(
        new AgentPlatformError(
          'agent_version_conflict',
          `expected draft version ${expectedDraftVersion}, current is ${currentDraft.version}`
        )
      );
    const currentAgent = this.agents.get(agentKey);
    if (!currentAgent)
      return Promise.reject(new AgentPlatformError('agent_not_found', 'agent not found'));
    if (currentAgent.version !== expectedAgentVersion)
      return Promise.reject(
        new AgentPlatformError(
          'agent_version_conflict',
          `expected agent version ${expectedAgentVersion}, current is ${currentAgent.version}`
        )
      );
    const stored = preserveDraftSource(currentDraft, draft);
    this.drafts.set(draftKey, stored);
    this.agents.set(agentKey, structuredClone(agent));
    return Promise.resolve();
  }

  getEditorDocument(tenantId: string, agentId: string): Promise<DraftEditorDocumentRecord | null> {
    return Promise.resolve(structuredClone(this.editors.get(this.key(tenantId, agentId)) ?? null));
  }

  saveEditorDocument(
    document: DraftEditorDocumentRecord,
    expectedViewVersion: number
  ): Promise<void> {
    const key = this.key(document.tenantId, document.agentId);
    const current = this.editors.get(key);
    if (!current)
      return Promise.reject(
        new AgentPlatformError('agent_editor_document_not_found', 'editor document not found')
      );
    if (current.viewVersion !== expectedViewVersion)
      return Promise.reject(
        new AgentPlatformError(
          'agent_version_conflict',
          `expected view version ${expectedViewVersion}, current is ${current.viewVersion}`
        )
      );
    this.editors.set(key, structuredClone(document));
    return Promise.resolve();
  }

  insertRevision(revision: AgentRevisionRecord): Promise<void> {
    const key = this.key(revision.tenantId, revision.id);
    if (this.revisions.has(key))
      return Promise.reject(new AgentPlatformError('agent_invalid', 'revision id already exists'));
    this.revisions.set(key, structuredClone(revision));
    return Promise.resolve();
  }

  getRevision(tenantId: string, id: string): Promise<AgentRevisionRecord | null> {
    return Promise.resolve(structuredClone(this.revisions.get(this.key(tenantId, id)) ?? null));
  }

  listRevisions(
    tenantId: string,
    agentId: string,
    options: { limit?: number } = {}
  ): Promise<AgentRevisionRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = [...this.revisions.values()]
      .filter((revision) => revision.tenantId === tenantId && revision.agentId === agentId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
    return Promise.resolve(structuredClone(rows));
  }

  private readonly candidates = new Map<string, AgentCandidateRecord>();
  private readonly decisions = new Map<string, AdmissionDecisionRecord>();
  private readonly releases = new Map<string, AgentReleaseRecord>();
  private readonly revocations = new Map<string, AgentReleaseRevocationRecord>();
  private readonly installations = new Map<string, AgentInstallationRecord>();

  async commitNativeBuild(command: NativeBuildCommand): Promise<NativeBuildResult> {
    const prepared = this.prepareNativeBuild(command);
    this.saveNativeBuild(command, prepared);
    return structuredClone(prepared.result);
  }

  private prepareNativeBuild(command: NativeBuildCommand) {
    const storedDraft = this.drafts.get(this.key(command.tenantId, command.agentId));
    if (!storedDraft) throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
    const draft = draftWithValidatedSource(storedDraft);
    const built = compileNativeBuild(draft, command);
    const artifact =
      [...this.artifactRevisions.values()].find(
        (row) =>
          row.tenantId === command.tenantId && row.revisionDigest === built.artifact.revisionDigest
      ) ?? built.artifact;
    const existing = [...this.candidates.values()].find(
      (row) =>
        row.tenantId === command.tenantId &&
        row.agentId === command.agentId &&
        row.candidateDigest === built.candidate.candidateDigest
    );
    const candidate = existing ?? built.candidate;
    verifyNativeCandidate(candidate, artifact);
    const binding = newCandidateArtifactBinding(candidate, artifact, command.now);
    const oldBinding = this.candidateArtifacts.get(this.key(command.tenantId, candidate.id));
    if (
      oldBinding &&
      (oldBinding.artifactRevisionId !== artifact.id ||
        oldBinding.artifactRevisionDigest !== artifact.revisionDigest)
    )
      throw new AgentPlatformError(
        'native_artifact_invalid',
        'candidate artifact binding conflicts'
      );
    const result = structuredClone({ candidate, artifact, replayed: existing !== undefined });
    const savedBinding = structuredClone(oldBinding ?? binding);
    return { result, binding: savedBinding, draft };
  }

  private saveNativeBuild(
    command: NativeBuildCommand,
    prepared: ReturnType<InMemoryAgentPlatformStore['prepareNativeBuild']>
  ): void {
    const { artifact, candidate } = prepared.result;
    this.artifactRevisions.set(this.key(command.tenantId, artifact.id), artifact);
    this.candidates.set(this.key(command.tenantId, candidate.id), candidate);
    this.candidateArtifacts.set(this.key(command.tenantId, candidate.id), prepared.binding);
  }

  async commitNativeConstruction(
    command: NativeConstructionCommand
  ): Promise<NativeConstructionResult> {
    const prior = [...this.constructionRuns.values()].find(
      (row) => row.tenantId === command.tenantId && row.idempotencyKey === command.idempotencyKey
    );
    if (prior) return structuredClone(replayNativeConstruction(prior, command));
    const prepared = this.prepareNativeBuild(command);
    const records = nativeConstructionRecords(prepared.draft, prepared.result, command);
    const snapshot =
      [...this.sourceSnapshots.values()].find(
        (row) =>
          row.tenantId === command.tenantId &&
          row.agentId === command.agentId &&
          row.provenanceDigest === records.snapshot.provenanceDigest &&
          row.contentDigest === records.snapshot.contentDigest
      ) ?? records.snapshot;
    const run = { ...records.run, sourceSnapshotId: snapshot.id };
    const { candidate, artifact } = prepared.result;
    const saved = structuredClone({
      run,
      snapshot,
      input: records.input,
      step: records.step,
      sourceBinding: {
        tenantId: command.tenantId,
        agentId: command.agentId,
        runId: run.id,
        candidateId: candidate.id,
        sourceSnapshotId: snapshot.id,
        createdAt: command.now
      },
      artifactBinding: {
        tenantId: command.tenantId,
        agentId: command.agentId,
        runId: run.id,
        buildRequestDigest: artifact.buildRequestDigest,
        artifactRevisionId: artifact.id,
        artifactRevisionDigest: artifact.revisionDigest,
        createdAt: command.now
      }
    });
    // All checks/clones precede mutations; there are no awaits in this commit.
    this.saveNativeBuild(command, prepared);
    const key = this.key(command.tenantId, run.id);
    this.constructionRuns.set(key, saved.run);
    this.constructionInputs.set(key, saved.input);
    this.sourceSnapshots.set(this.key(command.tenantId, snapshot.id), saved.snapshot);
    this.candidateSources.set(key, saved.sourceBinding);
    this.constructionArtifacts.set(key, saved.artifactBinding);
    this.constructionSteps.set(this.key(command.tenantId, saved.step.id), saved.step);
    return { run, replayed: false };
  }

  insertCandidate(candidate: AgentCandidateRecord, expectedDraftVersion?: number): Promise<void> {
    if (this.candidates.has(this.key(candidate.tenantId, candidate.id)))
      throw new AgentPlatformError('agent_invalid', 'Candidate already exists');
    if (expectedDraftVersion !== undefined) {
      const draft = this.drafts.get(this.key(candidate.tenantId, candidate.agentId));
      if (!draft || draft.version !== expectedDraftVersion)
        throw new AgentPlatformError('agent_version_conflict', 'Candidate source draft changed');
      validateCandidateSourceCommit(candidate, draft);
    } else if (candidate.sourceEvidence !== undefined) {
      throw new AgentPlatformError(
        'agent_source_evidence_invalid',
        'Candidate source requires a draft commit'
      );
    }
    this.candidates.set(
      this.key(candidate.tenantId, candidate.id),
      candidateWithValidatedSource(candidate)
    );
    return Promise.resolve();
  }

  getCandidate(tenantId: string, id: string): Promise<AgentCandidateRecord | null> {
    const candidate = this.candidates.get(this.key(tenantId, id));
    return Promise.resolve(candidate ? candidateWithValidatedSource(candidate) : null);
  }

  findCandidateByDigest(
    tenantId: string,
    agentId: string,
    candidateDigest: string
  ): Promise<AgentCandidateRecord | null> {
    for (const candidate of this.candidates.values()) {
      if (
        candidate.tenantId === tenantId &&
        candidate.agentId === agentId &&
        candidate.candidateDigest === candidateDigest
      )
        return Promise.resolve(candidateWithValidatedSource(candidate));
    }
    return Promise.resolve(null);
  }

  listCandidates(tenantId: string, agentId: string): Promise<AgentCandidateRecord[]> {
    const rows = [...this.candidates.values()]
      .filter((candidate) => candidate.tenantId === tenantId && candidate.agentId === agentId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return Promise.resolve(rows.map(candidateWithValidatedSource));
  }

  async commitAdmissionDecision(
    input: AdmissionDecisionRecord,
    revisionId: string
  ): Promise<AdmissionCommit> {
    const candidate = this.candidates.get(this.key(input.tenantId, input.candidateId));
    if (!candidate)
      throw new AgentPlatformError('agent_candidate_not_found', 'candidate not found');
    candidateWithValidatedSource(candidate);
    const prior = [...this.decisions.values()].filter(
      (row) => row.tenantId === input.tenantId && row.candidateId === input.candidateId
    );
    const prepared = prepareAdmissionCommit(candidate, input, prior, revisionId);
    const { decision } = prepared;
    let revision = prepared.revision;
    if (
      prepared.insertDecision &&
      [...this.decisions.values()].some((row) => row.id === decision.id)
    )
      throw new AgentPlatformError('agent_invalid', 'decision id already exists');
    if (revision) {
      const existing = [...this.revisions.values()].find(
        (row) => row.tenantId === input.tenantId && row.decisionId === decision.id
      );
      if (existing) revision = existingAdmissionRevision(revision, existing);
      else if ([...this.revisions.values()].some((row) => row.id === revision!.id))
        throw new AgentPlatformError('agent_invalid', 'revision id already exists');
    }
    // No awaits or overridable insert calls: validate and clone everything
    // before publishing either map mutation to another operation.
    const result = structuredClone({ decision, revision });
    const saved = structuredClone(result);
    this.decisions.set(this.key(decision.tenantId, decision.id), saved.decision);
    if (saved.revision)
      this.revisions.set(this.key(saved.revision.tenantId, saved.revision.id), saved.revision);
    return result;
  }

  insertDecision(decision: AdmissionDecisionRecord): Promise<void> {
    this.decisions.set(this.key(decision.tenantId, decision.id), structuredClone(decision));
    return Promise.resolve();
  }

  getDecision(tenantId: string, id: string): Promise<AdmissionDecisionRecord | null> {
    return Promise.resolve(structuredClone(this.decisions.get(this.key(tenantId, id)) ?? null));
  }

  listDecisionsForCandidate(
    tenantId: string,
    candidateId: string
  ): Promise<AdmissionDecisionRecord[]> {
    const rows = [...this.decisions.values()]
      .filter((decision) => decision.tenantId === tenantId && decision.candidateId === candidateId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return Promise.resolve(structuredClone(rows));
  }

  insertRelease(release: AgentReleaseRecord): Promise<AgentReleaseRecord | null> {
    for (const existing of this.releases.values()) {
      if (
        existing.tenantId === release.tenantId &&
        existing.agentId === release.agentId &&
        existing.revisionId === release.revisionId &&
        existing.channel === release.channel &&
        existing.audience === release.audience
      )
        return Promise.resolve(null);
    }
    this.releases.set(this.key(release.tenantId, release.id), structuredClone(release));
    return Promise.resolve(structuredClone(release));
  }

  getRelease(tenantId: string, id: string): Promise<AgentReleaseRecord | null> {
    return Promise.resolve(structuredClone(this.releases.get(this.key(tenantId, id)) ?? null));
  }

  listReleases(tenantId: string, agentId: string): Promise<AgentReleaseRecord[]> {
    const rows = [...this.releases.values()]
      .filter((release) => release.tenantId === tenantId && release.agentId === agentId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return Promise.resolve(structuredClone(rows));
  }

  insertRevocation(
    revocation: AgentReleaseRevocationRecord
  ): Promise<AgentReleaseRevocationRecord | null> {
    for (const existing of this.revocations.values()) {
      if (existing.releaseId === revocation.releaseId) return Promise.resolve(null);
    }
    this.revocations.set(this.key(revocation.tenantId, revocation.id), structuredClone(revocation));
    return Promise.resolve(structuredClone(revocation));
  }

  getRevocationForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<AgentReleaseRevocationRecord | null> {
    for (const revocation of this.revocations.values()) {
      if (revocation.tenantId === tenantId && revocation.releaseId === releaseId)
        return Promise.resolve(structuredClone(revocation));
    }
    return Promise.resolve(null);
  }

  saveInstallation(
    installation: AgentInstallationRecord,
    expectedVersion: number | null
  ): Promise<void> {
    const key = this.key(installation.tenantId, installation.agentId);
    const current = this.installations.get(key);
    if (expectedVersion === null) {
      if (current)
        return Promise.reject(
          new AgentPlatformError('agent_invalid', 'installation already exists')
        );
    } else {
      if (!current)
        return Promise.reject(
          new AgentPlatformError('agent_installation_not_found', 'installation not found')
        );
      if (current.version !== expectedVersion)
        return Promise.reject(
          new AgentPlatformError(
            'agent_version_conflict',
            `expected installation version ${expectedVersion}, current is ${current.version}`
          )
        );
    }
    this.installations.set(key, structuredClone(installation));
    return Promise.resolve();
  }

  getInstallation(tenantId: string, agentId: string): Promise<AgentInstallationRecord | null> {
    return Promise.resolve(
      structuredClone(this.installations.get(this.key(tenantId, agentId)) ?? null)
    );
  }

  getInstallationById(
    tenantId: string,
    installationId: string
  ): Promise<AgentInstallationRecord | null> {
    // The primary map is keyed by (tenant, agent); installation ids are
    // unique per tenant, so a scan is the honest lookup here.
    const found = [...this.installations.values()].find(
      (installation) => installation.tenantId === tenantId && installation.id === installationId
    );
    return Promise.resolve(structuredClone(found ?? null));
  }

  listInstallations(tenantId: string): Promise<AgentInstallationRecord[]> {
    const rows = [...this.installations.values()]
      .filter((installation) => installation.tenantId === tenantId)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    return Promise.resolve(structuredClone(rows));
  }

  saveAgent(agent: AgentRecord, expectedVersion: number): Promise<void> {
    const key = this.key(agent.tenantId, agent.id);
    const current = this.agents.get(key);
    if (!current)
      return Promise.reject(new AgentPlatformError('agent_not_found', 'agent not found'));
    if (current.version !== expectedVersion)
      return Promise.reject(
        new AgentPlatformError(
          'agent_version_conflict',
          `expected agent version ${expectedVersion}, current is ${current.version}`
        )
      );
    this.agents.set(key, structuredClone(agent));
    return Promise.resolve();
  }

  private readonly workflows = new Map<string, WorkflowRecord>();
  private readonly workflowDrafts = new Map<string, WorkflowDraftRecord>();
  private readonly workflowEditors = new Map<string, WorkflowEditorDocumentRecord>();
  private readonly workflowRevisions = new Map<string, WorkflowRevisionRecord>();
  private readonly workflowSnapshots = new Map<string, WorkflowAuthoringSnapshotRecord>();
  private readonly workflowCandidates = new Map<string, WorkflowCandidateRecord>();
  private readonly workflowEvidence = new Map<string, WorkflowValidationEvidenceRecord>();
  private readonly workflowDecisions = new Map<string, WorkflowAdmissionDecisionRecord>();
  private readonly workflowReleases = new Map<string, WorkflowProductionReleaseRecord>();
  private readonly workflowInstallations = new Map<string, WorkflowInstallationRecord>();
  private readonly workflowRevocations = new Map<string, WorkflowReleaseRevocationRecord>();
  private readonly workflowRuntimeRevisions = new Map<string, WorkflowRuntimeRevisionRecord>();
  private readonly workflowDebugRevisions = new Map<string, WorkflowDebugRuntimeRevisionRecord>();

  createWorkflow(
    workflow: WorkflowRecord,
    draft: WorkflowDraftRecord,
    editor: WorkflowEditorDocumentRecord
  ): Promise<void> {
    const key = this.key(workflow.tenantId, workflow.id);
    if (this.workflows.has(key))
      return Promise.reject(new AgentPlatformError('agent_invalid', 'workflow id already exists'));
    this.workflows.set(key, structuredClone(workflow));
    this.workflowDrafts.set(this.key(draft.tenantId, draft.workflowId), structuredClone(draft));
    this.workflowEditors.set(this.key(editor.tenantId, editor.workflowId), structuredClone(editor));
    return Promise.resolve();
  }

  getWorkflow(tenantId: string, id: string): Promise<WorkflowRecord | null> {
    return Promise.resolve(structuredClone(this.workflows.get(this.key(tenantId, id)) ?? null));
  }

  findWorkflowByIdempotencyKey(tenantId: string, key: string): Promise<WorkflowRecord | null> {
    for (const workflow of this.workflows.values()) {
      if (workflow.tenantId === tenantId && workflow.idempotencyKey === key)
        return Promise.resolve(structuredClone(workflow));
    }
    return Promise.resolve(null);
  }

  listWorkflows(tenantId: string, options: WorkflowListOptions = {}): Promise<WorkflowRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = [...this.workflows.values()]
      .filter(
        (workflow) =>
          workflow.tenantId === tenantId &&
          (!options.createdBy || workflow.createdBy === options.createdBy) &&
          (!options.beforeId || workflow.id < options.beforeId)
      )
      .sort((a, b) =>
        options.order === 'id'
          ? b.id.localeCompare(a.id)
          : b.updatedAt.getTime() - a.updatedAt.getTime() || b.id.localeCompare(a.id)
      )
      .slice(0, limit);
    return Promise.resolve(structuredClone(rows));
  }

  saveWorkflow(workflow: WorkflowRecord, expectedVersion: number): Promise<void> {
    const key = this.key(workflow.tenantId, workflow.id);
    const current = this.workflows.get(key);
    if (!current)
      return Promise.reject(new AgentPlatformError('workflow_not_found', 'workflow not found'));
    if (current.version !== expectedVersion)
      return Promise.reject(
        new AgentPlatformError(
          'agent_version_conflict',
          `expected workflow version ${expectedVersion}, current is ${current.version}`
        )
      );
    this.workflows.set(key, structuredClone(workflow));
    return Promise.resolve();
  }

  getWorkflowDraft(tenantId: string, workflowId: string): Promise<WorkflowDraftRecord | null> {
    return Promise.resolve(
      structuredClone(this.workflowDrafts.get(this.key(tenantId, workflowId)) ?? null)
    );
  }

  saveWorkflowDraft(draft: WorkflowDraftRecord, expectedVersion: number): Promise<void> {
    const key = this.key(draft.tenantId, draft.workflowId);
    const current = this.workflowDrafts.get(key);
    if (!current)
      return Promise.reject(
        new AgentPlatformError('workflow_draft_not_found', 'workflow draft not found')
      );
    if (current.version !== expectedVersion)
      return Promise.reject(
        new AgentPlatformError(
          'agent_version_conflict',
          `expected draft version ${expectedVersion}, current is ${current.version}`
        )
      );
    this.workflowDrafts.set(key, structuredClone(draft));
    return Promise.resolve();
  }

  getWorkflowEditorDocument(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowEditorDocumentRecord | null> {
    return Promise.resolve(
      structuredClone(this.workflowEditors.get(this.key(tenantId, workflowId)) ?? null)
    );
  }

  saveWorkflowEditorDocument(
    document: WorkflowEditorDocumentRecord,
    expectedViewVersion: number
  ): Promise<void> {
    const key = this.key(document.tenantId, document.workflowId);
    const current = this.workflowEditors.get(key);
    if (!current)
      return Promise.reject(
        new AgentPlatformError(
          'workflow_editor_document_not_found',
          'workflow editor document not found'
        )
      );
    if (current.viewVersion !== expectedViewVersion)
      return Promise.reject(
        new AgentPlatformError(
          'agent_version_conflict',
          `expected view version ${expectedViewVersion}, current is ${current.viewVersion}`
        )
      );
    this.workflowEditors.set(key, structuredClone(document));
    return Promise.resolve();
  }

  insertWorkflowRevision(revision: WorkflowRevisionRecord): Promise<void> {
    const key = this.key(revision.tenantId, revision.id);
    if (this.workflowRevisions.has(key))
      return Promise.reject(
        new AgentPlatformError('agent_invalid', 'workflow revision id already exists')
      );
    this.workflowRevisions.set(key, structuredClone(revision));
    return Promise.resolve();
  }

  getWorkflowRevision(tenantId: string, id: string): Promise<WorkflowRevisionRecord | null> {
    return Promise.resolve(
      structuredClone(this.workflowRevisions.get(this.key(tenantId, id)) ?? null)
    );
  }

  listWorkflowRevisions(
    tenantId: string,
    workflowId: string,
    options: { limit?: number } = {}
  ): Promise<WorkflowRevisionRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = [...this.workflowRevisions.values()]
      .filter((revision) => revision.tenantId === tenantId && revision.workflowId === workflowId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
    return Promise.resolve(structuredClone(rows));
  }

  // P12c batch 4: workflow production chain.

  insertWorkflowSnapshot(snapshot: WorkflowAuthoringSnapshotRecord): Promise<void> {
    const key = this.key(snapshot.tenantId, snapshot.id);
    if (this.workflowSnapshots.has(key))
      return Promise.reject(
        new AgentPlatformError('agent_invalid', 'workflow snapshot id already exists')
      );
    this.workflowSnapshots.set(key, structuredClone(snapshot));
    return Promise.resolve();
  }

  findWorkflowSnapshot(
    tenantId: string,
    workflowId: string,
    purpose: string,
    behaviorDigest: string,
    viewDigest: string
  ): Promise<WorkflowAuthoringSnapshotRecord | null> {
    const found = [...this.workflowSnapshots.values()].find(
      (snapshot) =>
        snapshot.tenantId === tenantId &&
        snapshot.workflowId === workflowId &&
        snapshot.purpose === purpose &&
        snapshot.behaviorDigest === behaviorDigest &&
        snapshot.viewDigest === viewDigest
    );
    return Promise.resolve(structuredClone(found ?? null));
  }

  getWorkflowSnapshot(
    tenantId: string,
    id: string
  ): Promise<WorkflowAuthoringSnapshotRecord | null> {
    return Promise.resolve(
      structuredClone(this.workflowSnapshots.get(this.key(tenantId, id)) ?? null)
    );
  }

  // P19 batch 26: agent authoring snapshots (the legacy agent debug compile
  // plane was retired in the 2026-10 cycle).

  private readonly agentSnapshots = new Map<string, AgentAuthoringSnapshotRecord>();

  insertAgentSnapshot(snapshot: AgentAuthoringSnapshotRecord): Promise<void> {
    this.agentSnapshots.set(this.key(snapshot.tenantId, snapshot.id), structuredClone(snapshot));
    return Promise.resolve();
  }

  getAgentSnapshot(tenantId: string, id: string): Promise<AgentAuthoringSnapshotRecord | null> {
    return Promise.resolve(
      structuredClone(this.agentSnapshots.get(this.key(tenantId, id)) ?? null)
    );
  }

  async purgeExpiredDebugSnapshots(input: {
    tenantId: string;
    now: Date;
    admissionWindowMs: number;
    isReferenced: (snapshotId: string) => Promise<boolean>;
    limit?: number;
  }): Promise<number> {
    const cutoff = input.now.getTime() - input.admissionWindowMs;
    const candidates = [...this.agentSnapshots.entries()]
      .filter(
        ([_key, row]) =>
          row.tenantId === input.tenantId &&
          row.purpose === 'debug' &&
          row.createdAt.getTime() < cutoff
      )
      .sort((a, b) => a[1].createdAt.getTime() - b[1].createdAt.getTime())
      .slice(0, Math.max(1, input.limit ?? 100));
    let purged = 0;
    for (const [key, row] of candidates) {
      if (await input.isReferenced(row.id)) continue;
      this.agentSnapshots.delete(key);
      purged += 1;
    }
    return purged;
  }

  insertWorkflowCandidate(candidate: WorkflowCandidateRecord): Promise<void> {
    const key = this.key(candidate.tenantId, candidate.id);
    if (this.workflowCandidates.has(key))
      return Promise.reject(
        new AgentPlatformError('agent_invalid', 'workflow candidate id already exists')
      );
    this.workflowCandidates.set(key, structuredClone(candidate));
    return Promise.resolve();
  }

  findWorkflowCandidateByDigest(
    tenantId: string,
    workflowId: string,
    candidateDigest: string
  ): Promise<WorkflowCandidateRecord | null> {
    const found = [...this.workflowCandidates.values()].find(
      (candidate) =>
        candidate.tenantId === tenantId &&
        candidate.workflowId === workflowId &&
        candidate.candidateDigest === candidateDigest
    );
    return Promise.resolve(structuredClone(found ?? null));
  }

  getWorkflowCandidate(tenantId: string, id: string): Promise<WorkflowCandidateRecord | null> {
    return Promise.resolve(
      structuredClone(this.workflowCandidates.get(this.key(tenantId, id)) ?? null)
    );
  }

  listWorkflowCandidates(tenantId: string, workflowId: string): Promise<WorkflowCandidateRecord[]> {
    const rows = [...this.workflowCandidates.values()]
      .filter((candidate) => candidate.tenantId === tenantId && candidate.workflowId === workflowId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return Promise.resolve(structuredClone(rows));
  }

  insertWorkflowEvidence(
    evidence: WorkflowValidationEvidenceRecord
  ): Promise<WorkflowValidationEvidenceRecord | null> {
    const duplicate = [...this.workflowEvidence.values()].find(
      (row) => row.tenantId === evidence.tenantId && row.evidenceDigest === evidence.evidenceDigest
    );
    if (duplicate) return Promise.resolve(null);
    this.workflowEvidence.set(this.key(evidence.tenantId, evidence.id), structuredClone(evidence));
    return Promise.resolve(structuredClone(evidence));
  }

  listWorkflowEvidence(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowValidationEvidenceRecord[]> {
    const rows = [...this.workflowEvidence.values()]
      .filter((row) => row.tenantId === tenantId && row.candidateId === candidateId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return Promise.resolve(structuredClone(rows));
  }

  insertWorkflowDecision(decision: WorkflowAdmissionDecisionRecord): Promise<void> {
    const duplicate = [...this.workflowDecisions.values()].find(
      (row) => row.tenantId === decision.tenantId && row.decisionDigest === decision.decisionDigest
    );
    if (duplicate)
      return Promise.reject(
        new AgentPlatformError('agent_invalid', 'workflow decision digest already exists')
      );
    this.workflowDecisions.set(this.key(decision.tenantId, decision.id), structuredClone(decision));
    return Promise.resolve();
  }

  getWorkflowDecision(
    tenantId: string,
    id: string
  ): Promise<WorkflowAdmissionDecisionRecord | null> {
    return Promise.resolve(
      structuredClone(this.workflowDecisions.get(this.key(tenantId, id)) ?? null)
    );
  }

  listWorkflowDecisionsForCandidate(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowAdmissionDecisionRecord[]> {
    const rows = [...this.workflowDecisions.values()]
      .filter((row) => row.tenantId === tenantId && row.candidateId === candidateId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return Promise.resolve(structuredClone(rows));
  }

  commitWorkflowPublication(
    release: WorkflowProductionReleaseRecord,
    runtimeRevision: WorkflowRuntimeRevisionRecord
  ): Promise<{
    release: WorkflowProductionReleaseRecord;
    runtimeRevision: WorkflowRuntimeRevisionRecord;
    replayed: boolean;
  }> {
    if (
      runtimeRevision.tenantId !== release.tenantId ||
      runtimeRevision.workflowId !== release.workflowId ||
      runtimeRevision.releaseId !== release.id ||
      runtimeRevision.revisionId !== release.revisionId ||
      runtimeRevision.revisionDigest !== release.revisionDigest
    )
      return Promise.reject(new AgentPlatformError('agent_invalid', 'publication pins mismatch'));
    const duplicate = [...this.workflowReleases.values()].find(
      (row) =>
        row.tenantId === release.tenantId &&
        row.workflowId === release.workflowId &&
        row.revisionId === release.revisionId &&
        row.channel === release.channel
    );
    if (duplicate) {
      const prior = [...this.workflowRuntimeRevisions.values()].find(
        (row) => row.tenantId === release.tenantId && row.releaseId === duplicate.id
      );
      if (!prior)
        return Promise.reject(
          new AgentPlatformError(
            'workflow_runtime_revision_not_found',
            'runtime revision missing for replayed release'
          )
        );
      return Promise.resolve({
        release: structuredClone(duplicate),
        runtimeRevision: structuredClone(prior),
        replayed: true
      });
    }
    const key = this.key(runtimeRevision.tenantId, runtimeRevision.id);
    if (
      this.workflowRuntimeRevisions.has(key) ||
      [...this.workflowRuntimeRevisions.values()].some(
        (row) => row.tenantId === release.tenantId && row.releaseId === release.id
      )
    )
      return Promise.reject(
        new AgentPlatformError('agent_invalid', 'workflow runtime revision already exists')
      );
    this.workflowReleases.set(this.key(release.tenantId, release.id), structuredClone(release));
    this.workflowRuntimeRevisions.set(key, structuredClone(runtimeRevision));
    return Promise.resolve({
      release: structuredClone(release),
      runtimeRevision: structuredClone(runtimeRevision),
      replayed: false
    });
  }

  getWorkflowInstallation(
    accountId: string,
    id: string
  ): Promise<WorkflowInstallationRecord | null> {
    const row = this.workflowInstallations.get(id);
    return Promise.resolve(
      row && personalDataOwnerId(row) === accountId ? structuredClone(row) : null
    );
  }
  listWorkflowInstallations(
    accountId: string,
    options: WorkflowInstallationListOptions = {}
  ): Promise<WorkflowInstallationRecord[]> {
    const limit = workflowInstallationLimit(options);
    return Promise.resolve(
      structuredClone(
        [...this.workflowInstallations.values()]
          .filter(
            (row) =>
              personalDataOwnerId(row) === accountId &&
              (options.includeRemoved || row.status === 'installed') &&
              (!options.beforeId || row.id < options.beforeId)
          )
          .sort((a, b) => b.id.localeCompare(a.id))
          .slice(0, limit)
      )
    );
  }
  async putWorkflowInstallation(
    row: WorkflowInstallationRecord,
    expectedVersion: number | null
  ): Promise<void> {
    const previous =
      [...this.workflowInstallations.values()].find(
        (value) =>
          value.ownerId === row.ownerId &&
          value.accountId === row.accountId &&
          value.workflowId === row.workflowId
      ) ?? null;
    assertWorkflowInstallationChange(previous, row, expectedVersion);
    const collision = this.workflowInstallations.get(row.id);
    if (collision && collision !== previous)
      throw new AgentPlatformError(
        'workflow_installation_conflict',
        'Installation identity already exists'
      );
    this.workflowInstallations.set(row.id, structuredClone(row));
    return Promise.resolve();
  }

  getWorkflowRelease(
    tenantId: string,
    id: string
  ): Promise<WorkflowProductionReleaseRecord | null> {
    return Promise.resolve(
      structuredClone(this.workflowReleases.get(this.key(tenantId, id)) ?? null)
    );
  }

  listWorkflowReleases(
    tenantId: string,
    workflowId: string
  ): Promise<WorkflowProductionReleaseRecord[]> {
    const rows = [...this.workflowReleases.values()]
      .filter((row) => row.tenantId === tenantId && row.workflowId === workflowId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return Promise.resolve(structuredClone(rows));
  }

  insertWorkflowReleaseRevocation(
    revocation: WorkflowReleaseRevocationRecord
  ): Promise<WorkflowReleaseRevocationRecord | null> {
    const duplicate = [...this.workflowRevocations.values()].find(
      (row) => row.releaseId === revocation.releaseId
    );
    if (duplicate) return Promise.resolve(null);
    this.workflowRevocations.set(
      this.key(revocation.tenantId, revocation.id),
      structuredClone(revocation)
    );
    return Promise.resolve(structuredClone(revocation));
  }

  getWorkflowReleaseRevocationForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<WorkflowReleaseRevocationRecord | null> {
    const found = [...this.workflowRevocations.values()].find(
      (row) => row.tenantId === tenantId && row.releaseId === releaseId
    );
    return Promise.resolve(structuredClone(found ?? null));
  }

  getWorkflowRuntimeRevision(
    tenantId: string,
    id: string
  ): Promise<WorkflowRuntimeRevisionRecord | null> {
    return Promise.resolve(
      structuredClone(this.workflowRuntimeRevisions.get(this.key(tenantId, id)) ?? null)
    );
  }

  getWorkflowRuntimeRevisionForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<WorkflowRuntimeRevisionRecord | null> {
    const found = [...this.workflowRuntimeRevisions.values()].find(
      (row) => row.tenantId === tenantId && row.releaseId === releaseId
    );
    return Promise.resolve(structuredClone(found ?? null));
  }

  // P12c batch 5: workflow debug compile records.

  insertWorkflowDebugRevision(
    revision: WorkflowDebugRuntimeRevisionRecord
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null> {
    const duplicate = [...this.workflowDebugRevisions.values()].find(
      (row) => row.tenantId === revision.tenantId && row.revisionDigest === revision.revisionDigest
    );
    if (duplicate) return Promise.resolve(null);
    this.workflowDebugRevisions.set(
      this.key(revision.tenantId, revision.id),
      structuredClone(revision)
    );
    return Promise.resolve(structuredClone(revision));
  }

  getWorkflowDebugRevision(
    tenantId: string,
    id: string
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null> {
    return Promise.resolve(
      structuredClone(this.workflowDebugRevisions.get(this.key(tenantId, id)) ?? null)
    );
  }

  findWorkflowDebugRevisionByDigest(
    tenantId: string,
    revisionDigest: string
  ): Promise<WorkflowDebugRuntimeRevisionRecord | null> {
    const found = [...this.workflowDebugRevisions.values()].find(
      (row) => row.tenantId === tenantId && row.revisionDigest === revisionDigest
    );
    return Promise.resolve(structuredClone(found ?? null));
  }

  // P12c batch 6 (b-1): construction build plane.

  private readonly constructionRuns = new Map<string, ConstructionRun>();
  private readonly constructionInputs = new Map<string, ConstructionInput>();
  private readonly constructionOutputs = new Map<string, ConstructionConversionPersistence>();
  private readonly constructionSteps = new Map<string, ConstructionStepEvidence>();
  private readonly sourceSnapshots = new Map<string, SourceSnapshot>();
  private readonly candidateSources = new Map<string, CandidateSourceBinding>();
  private readonly artifactRevisions = new Map<string, ArtifactRevision>();
  private readonly constructionArtifacts = new Map<string, ConstructionArtifactBinding>();
  private readonly candidateArtifacts = new Map<string, CandidateArtifactBinding>();

  insertConstructionRun(run: ConstructionRun): Promise<void> {
    if (this.constructionRuns.has(this.key(run.tenantId, run.id)))
      throw new AgentPlatformError('construction_invalid', 'Construction run already exists');
    this.constructionRuns.set(this.key(run.tenantId, run.id), structuredClone(run));
    return Promise.resolve();
  }

  getConstructionRun(tenantId: string, id: string): Promise<ConstructionRun | null> {
    return Promise.resolve(
      structuredClone(this.constructionRuns.get(this.key(tenantId, id)) ?? null)
    );
  }

  findConstructionRunByIdempotencyKey(
    tenantId: string,
    key: string
  ): Promise<ConstructionRun | null> {
    const found = [...this.constructionRuns.values()].find(
      (run) => run.tenantId === tenantId && run.idempotencyKey === key
    );
    return Promise.resolve(structuredClone(found ?? null));
  }

  listConstructionRuns(
    tenantId: string,
    agentId: string,
    options: { sourceKind?: SourceKind; limit?: number } = {}
  ): Promise<ConstructionRunSummary[]> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const rows = [...this.constructionRuns.values()]
      .filter((run) => run.tenantId === tenantId && run.agentId === agentId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((run) => {
        const input = this.constructionInputs.get(this.key(tenantId, run.id));
        return { run, sourceKind: input?.source.kind ?? ('native' as SourceKind) };
      })
      .filter(
        (entry) => options.sourceKind === undefined || entry.sourceKind === options.sourceKind
      )
      .slice(0, limit);
    return Promise.resolve(structuredClone(rows));
  }

  private fencedRun(tenantId: string, runId: string, fenceToken: number): ConstructionRun {
    const key = this.key(tenantId, runId);
    const run = this.constructionRuns.get(key);
    if (!run) throw new AgentPlatformError('construction_not_found', 'construction run not found');
    if (run.fenceToken !== fenceToken) {
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction execution fence has changed'
      );
    }
    return run;
  }

  beginConstructionRun(tenantId: string, runId: string, now: Date): Promise<ConstructionRun> {
    const key = this.key(tenantId, runId);
    const run = this.constructionRuns.get(key);
    if (!run) throw new AgentPlatformError('construction_not_found', 'construction run not found');
    if (isTerminalConstructionStatus(run.status)) {
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction status cannot be executed'
      );
    }
    const next: ConstructionRun = {
      ...run,
      attemptCount: run.attemptCount + 1,
      fenceToken: run.fenceToken + 1,
      version: run.version + 1,
      updatedAt: now
    };
    this.constructionRuns.set(key, next);
    return Promise.resolve(structuredClone(next));
  }

  advanceConstructionRun(command: AdvanceConstructionCommand): Promise<ConstructionRun> {
    const run = this.fencedRun(command.tenantId, command.runId, command.fenceToken);
    if (
      run.status !== command.fromStatus ||
      !validConstructionTransition(run.status, command.toStatus) ||
      (command.toStatus === 'candidate_ready' && (command.candidateId ?? '').trim() === '')
    ) {
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction advance precondition failed'
      );
    }
    const next: ConstructionRun = {
      ...run,
      status: command.toStatus,
      candidateId:
        command.toStatus === 'candidate_ready' ? (command.candidateId ?? null) : run.candidateId,
      version: run.version + 1,
      updatedAt: command.now
    };
    this.constructionRuns.set(this.key(command.tenantId, command.runId), next);
    return Promise.resolve(structuredClone(next));
  }

  completeConstructionRun(command: CompleteConstructionCommand): Promise<ConstructionRun> {
    const run = this.fencedRun(command.tenantId, command.runId, command.fenceToken);
    if (
      !isTerminalConstructionStatus(command.status) ||
      (command.status === 'succeeded' && (command.candidateId ?? run.candidateId) === null)
    ) {
      throw new AgentPlatformError(
        'construction_execution_conflict',
        'construction completion precondition failed'
      );
    }
    const next: ConstructionRun = {
      ...run,
      status: command.status,
      lastErrorCode: command.errorCode ?? run.lastErrorCode,
      candidateId: command.candidateId ?? run.candidateId,
      sourceSnapshotId: command.sourceSnapshotId ?? run.sourceSnapshotId,
      version: run.version + 1,
      updatedAt: command.now
    };
    this.constructionRuns.set(this.key(command.tenantId, command.runId), next);
    return Promise.resolve(structuredClone(next));
  }

  releaseConstructionForRetry(command: RetryConstructionCommand): Promise<ConstructionRun> {
    const run = this.fencedRun(command.tenantId, command.runId, command.fenceToken);
    const next: ConstructionRun = {
      ...run,
      nextAttemptAt: new Date(command.now.getTime() + command.retryDelayMs),
      lastErrorCode: command.errorCode,
      version: run.version + 1,
      updatedAt: command.now
    };
    this.constructionRuns.set(this.key(command.tenantId, command.runId), next);
    return Promise.resolve(structuredClone(next));
  }

  insertConstructionInput(input: ConstructionInput): Promise<void> {
    if (this.constructionInputs.has(this.key(input.tenantId, input.runId)))
      throw new AgentPlatformError('construction_invalid', 'Construction input already exists');
    this.constructionInputs.set(this.key(input.tenantId, input.runId), structuredClone(input));
    return Promise.resolve();
  }

  getConstructionInput(tenantId: string, runId: string): Promise<ConstructionInput | null> {
    return Promise.resolve(
      structuredClone(this.constructionInputs.get(this.key(tenantId, runId)) ?? null)
    );
  }

  persistConstructionConversion(persistence: ConstructionConversionPersistence): Promise<void> {
    this.constructionOutputs.set(
      this.key(persistence.output.tenantId, persistence.output.runId),
      structuredClone(persistence)
    );
    return Promise.resolve();
  }

  getConstructionConversion(
    tenantId: string,
    runId: string
  ): Promise<ConstructionConversionPersistence | null> {
    return Promise.resolve(
      structuredClone(this.constructionOutputs.get(this.key(tenantId, runId)) ?? null)
    );
  }

  appendConstructionStep(step: ConstructionStepEvidence): Promise<void> {
    this.constructionSteps.set(this.key(step.tenantId, step.id), structuredClone(step));
    return Promise.resolve();
  }

  listConstructionSteps(tenantId: string, runId: string): Promise<ConstructionStepEvidence[]> {
    const rows = [...this.constructionSteps.values()]
      .filter((step) => step.tenantId === tenantId && step.runId === runId)
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    return Promise.resolve(structuredClone(rows));
  }

  createOrGetSourceSnapshot(
    snapshot: SourceSnapshot
  ): Promise<{ snapshot: SourceSnapshot; created: boolean }> {
    const existing = [...this.sourceSnapshots.values()].find(
      (row) =>
        row.tenantId === snapshot.tenantId &&
        row.agentId === snapshot.agentId &&
        row.provenanceDigest === snapshot.provenanceDigest &&
        row.contentDigest === snapshot.contentDigest
    );
    if (existing) return Promise.resolve({ snapshot: structuredClone(existing), created: false });
    this.sourceSnapshots.set(this.key(snapshot.tenantId, snapshot.id), structuredClone(snapshot));
    return Promise.resolve({ snapshot: structuredClone(snapshot), created: true });
  }

  insertCandidateSourceBinding(binding: CandidateSourceBinding): Promise<void> {
    this.candidateSources.set(this.key(binding.tenantId, binding.runId), structuredClone(binding));
    return Promise.resolve();
  }

  getCandidateSourceBindingByRun(
    tenantId: string,
    runId: string
  ): Promise<CandidateSourceBinding | null> {
    return Promise.resolve(
      structuredClone(this.candidateSources.get(this.key(tenantId, runId)) ?? null)
    );
  }

  createOrGetArtifactRevision(
    revision: ArtifactRevision
  ): Promise<{ revision: ArtifactRevision; created: boolean }> {
    const existing = [...this.artifactRevisions.values()].find(
      (row) => row.tenantId === revision.tenantId && row.revisionDigest === revision.revisionDigest
    );
    if (existing) return Promise.resolve({ revision: structuredClone(existing), created: false });
    this.artifactRevisions.set(this.key(revision.tenantId, revision.id), structuredClone(revision));
    return Promise.resolve({ revision: structuredClone(revision), created: true });
  }

  insertConstructionArtifactBinding(binding: ConstructionArtifactBinding): Promise<void> {
    this.constructionArtifacts.set(
      this.key(binding.tenantId, binding.runId),
      structuredClone(binding)
    );
    return Promise.resolve();
  }

  getArtifactRevisionForConstruction(
    tenantId: string,
    runId: string
  ): Promise<ArtifactRevision | null> {
    const binding = this.constructionArtifacts.get(this.key(tenantId, runId));
    if (!binding) return Promise.resolve(null);
    return Promise.resolve(
      structuredClone(
        this.artifactRevisions.get(this.key(tenantId, binding.artifactRevisionId)) ?? null
      )
    );
  }

  insertCandidateArtifactBinding(binding: CandidateArtifactBinding): Promise<void> {
    this.candidateArtifacts.set(
      this.key(binding.tenantId, binding.candidateId),
      structuredClone(binding)
    );
    return Promise.resolve();
  }

  // P12c batch 6 (b-3a): runtime package drafts.
  // Opaque historical snapshot data only; retired OCI drafts have no read/write service.
  private readonly runtimePackageDrafts = new Map<string, unknown>();

  // P12c batch 6 (b-4b): plugin resolution plane.
  private readonly pluginDefinitions = new Map<string, PluginDefinitionRecord>();
  private readonly pluginProviders = new Map<string, PluginProviderRevisionRecord>();
  private readonly pluginResolutions = new Map<string, PluginResolutionRecord>();
  private readonly workflowPluginResolutions = new Map<string, WorkflowPluginResolutionRecord>();

  createOrGetPluginDefinition(
    definition: PluginDefinitionRecord
  ): Promise<{ definition: PluginDefinitionRecord; created: boolean }> {
    for (const existing of this.pluginDefinitions.values()) {
      if (existing.revisionDigest === definition.revisionDigest)
        return Promise.resolve({ definition: structuredClone(existing), created: false });
    }
    this.pluginDefinitions.set(definition.id, structuredClone(definition));
    return Promise.resolve({ definition: structuredClone(definition), created: true });
  }

  getPluginDefinitionByDigest(digest: string): Promise<PluginDefinitionRecord | null> {
    for (const existing of this.pluginDefinitions.values()) {
      if (existing.revisionDigest === digest) return Promise.resolve(structuredClone(existing));
    }
    return Promise.resolve(null);
  }

  createOrGetPluginProviderRevision(
    provider: PluginProviderRevisionRecord
  ): Promise<{ provider: PluginProviderRevisionRecord; created: boolean }> {
    for (const existing of this.pluginProviders.values()) {
      if (
        existing.tenantId === provider.tenantId &&
        existing.revisionDigest === provider.revisionDigest
      )
        return Promise.resolve({ provider: structuredClone(existing), created: false });
    }
    this.pluginProviders.set(this.key(provider.tenantId, provider.id), structuredClone(provider));
    return Promise.resolve({ provider: structuredClone(provider), created: true });
  }

  getPluginProviderRevision(
    tenantId: string,
    id: string
  ): Promise<PluginProviderRevisionRecord | null> {
    return Promise.resolve(
      structuredClone(this.pluginProviders.get(this.key(tenantId, id)) ?? null)
    );
  }

  createOrGetPluginResolution(
    resolution: PluginResolutionRecord
  ): Promise<{ resolution: PluginResolutionRecord; created: boolean }> {
    for (const existing of this.pluginResolutions.values()) {
      if (
        existing.tenantId === resolution.tenantId &&
        existing.candidateId === resolution.candidateId &&
        existing.bindingId === resolution.bindingId
      )
        return Promise.resolve({ resolution: structuredClone(existing), created: false });
    }
    this.pluginResolutions.set(
      this.key(resolution.tenantId, resolution.id),
      structuredClone(resolution)
    );
    return Promise.resolve({ resolution: structuredClone(resolution), created: true });
  }

  async createOrGetPluginResolutionsBatch(
    resolutions: readonly PluginResolutionRecord[]
  ): Promise<PluginResolutionRecord[]> {
    if (resolutions.length === 0) return Promise.resolve([]);
    const { tenantId, candidateId } = resolutions[0]!;
    const requested = new Map<string, PluginResolutionRecord>();
    const ids = new Set<string>();
    for (const resolution of resolutions) {
      if (
        resolution.tenantId !== tenantId ||
        resolution.candidateId !== candidateId ||
        requested.has(resolution.bindingId) ||
        ids.has(resolution.id)
      )
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Candidate plugin resolution set is inconsistent.'
        );
      requested.set(resolution.bindingId, resolution);
      ids.add(resolution.id);
    }
    const existing = [...this.pluginResolutions.values()].filter(
      (resolution) => resolution.tenantId === tenantId && resolution.candidateId === candidateId
    );
    if (existing.length > 0) {
      if (
        existing.length !== requested.size ||
        existing.some(
          (resolution) =>
            requested.get(resolution.bindingId)?.resolutionDigest !== resolution.resolutionDigest
        )
      )
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Candidate plugin resolution set conflicts with stored content.'
        );
      return Promise.resolve(
        structuredClone(existing.sort((a, b) => a.bindingId.localeCompare(b.bindingId)))
      );
    }
    if (
      resolutions.some((resolution) =>
        this.pluginResolutions.has(this.key(tenantId, resolution.id))
      )
    )
      throw new AgentPlatformError(
        'plugin_resolution_binding_conflict',
        'Candidate plugin resolution ID conflicts with stored content.'
      );
    for (const resolution of resolutions)
      this.pluginResolutions.set(
        this.key(resolution.tenantId, resolution.id),
        structuredClone(resolution)
      );
    return Promise.resolve(
      structuredClone([...resolutions].sort((a, b) => a.bindingId.localeCompare(b.bindingId)))
    );
  }

  listPluginResolutions(tenantId: string, candidateId: string): Promise<PluginResolutionRecord[]> {
    const rows = [...this.pluginResolutions.values()]
      .filter(
        (resolution) => resolution.tenantId === tenantId && resolution.candidateId === candidateId
      )
      .sort((a, b) => {
        if (a.bindingId !== b.bindingId) return a.bindingId < b.bindingId ? -1 : 1;
        if (a.providerRevisionId !== b.providerRevisionId)
          return a.providerRevisionId < b.providerRevisionId ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    return Promise.resolve(structuredClone(rows));
  }

  async createOrGetWorkflowPluginResolutionsBatch(
    resolutions: readonly WorkflowPluginResolutionRecord[]
  ): Promise<WorkflowPluginResolutionRecord[]> {
    if (resolutions.length === 0) return Promise.resolve([]);
    const { tenantId, candidateId, workflowId, candidateDigest } = resolutions[0]!;
    const requested = new Map<string, WorkflowPluginResolutionRecord>();
    const ids = new Set<string>();
    for (const resolution of resolutions) {
      if (
        resolution.tenantId !== tenantId ||
        resolution.candidateId !== candidateId ||
        resolution.workflowId !== workflowId ||
        resolution.candidateDigest !== candidateDigest ||
        requested.has(resolution.bindingId) ||
        ids.has(resolution.id)
      )
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Workflow candidate plugin resolution set is inconsistent.'
        );
      requested.set(resolution.bindingId, resolution);
      ids.add(resolution.id);
    }
    const candidate = this.workflowCandidates.get(this.key(tenantId, candidateId));
    if (
      !candidate ||
      candidate.workflowId !== workflowId ||
      candidate.candidateDigest !== candidateDigest
    )
      throw new AgentPlatformError(
        'plugin_resolution_binding_conflict',
        'Workflow plugin resolution candidate identity is invalid.'
      );
    const existing = [...this.workflowPluginResolutions.values()].filter(
      (resolution) => resolution.tenantId === tenantId && resolution.candidateId === candidateId
    );
    if (existing.length > 0) {
      if (
        existing.length !== requested.size ||
        existing.some(
          (resolution) =>
            requested.get(resolution.bindingId)?.resolutionDigest !== resolution.resolutionDigest
        )
      )
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Workflow candidate plugin resolution set conflicts with stored content.'
        );
      return Promise.resolve(
        structuredClone(existing.sort((a, b) => a.bindingId.localeCompare(b.bindingId)))
      );
    }
    if (
      resolutions.some((resolution) =>
        this.workflowPluginResolutions.has(this.key(tenantId, resolution.id))
      )
    )
      throw new AgentPlatformError(
        'plugin_resolution_binding_conflict',
        'Workflow candidate plugin resolution ID conflicts with stored content.'
      );
    for (const resolution of resolutions)
      this.workflowPluginResolutions.set(
        this.key(resolution.tenantId, resolution.id),
        structuredClone(resolution)
      );
    return Promise.resolve(
      structuredClone([...resolutions].sort((a, b) => a.bindingId.localeCompare(b.bindingId)))
    );
  }

  listWorkflowPluginResolutions(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowPluginResolutionRecord[]> {
    const rows = [...this.workflowPluginResolutions.values()]
      .filter(
        (resolution) => resolution.tenantId === tenantId && resolution.candidateId === candidateId
      )
      .sort((a, b) => a.bindingId.localeCompare(b.bindingId));
    return Promise.resolve(structuredClone(rows));
  }

  // P12c batch 6 (b-4c): candidate configuration resolutions.
  private readonly candidateConfigurations = new Map<
    string,
    CandidateConfigurationResolutionRecord
  >();

  createOrGetCandidateConfigurationResolution(
    resolution: CandidateConfigurationResolutionRecord
  ): Promise<{ resolution: CandidateConfigurationResolutionRecord; created: boolean }> {
    const key = this.key(resolution.tenantId, resolution.candidateId);
    const existing = this.candidateConfigurations.get(key);
    if (existing) return Promise.resolve({ resolution: structuredClone(existing), created: false });
    this.candidateConfigurations.set(key, structuredClone(resolution));
    return Promise.resolve({ resolution: structuredClone(resolution), created: true });
  }

  getCandidateConfigurationResolution(
    tenantId: string,
    candidateId: string
  ): Promise<CandidateConfigurationResolutionRecord | null> {
    return Promise.resolve(
      structuredClone(this.candidateConfigurations.get(this.key(tenantId, candidateId)) ?? null)
    );
  }

  getCandidateArtifactRevision(
    tenantId: string,
    candidateId: string
  ): Promise<ArtifactRevision | null> {
    const binding = this.candidateArtifacts.get(this.key(tenantId, candidateId));
    if (!binding) return Promise.resolve(null);
    return Promise.resolve(
      structuredClone(
        this.artifactRevisions.get(this.key(tenantId, binding.artifactRevisionId)) ?? null
      )
    );
  }

  // P12c batch 6 (b-4e): installation desired configurations.
  private readonly installationConfigurations = new Map<
    string,
    InstallationDesiredConfigurationRecord
  >();

  private installationConfigurationKey(
    tenantId: string,
    installationId: string,
    environmentId: string
  ): string {
    return `${tenantId}${installationId}${environmentId}`;
  }

  getInstallationConfiguration(
    tenantId: string,
    installationId: string,
    environmentId: string
  ): Promise<InstallationDesiredConfigurationRecord | null> {
    return Promise.resolve(
      structuredClone(
        this.installationConfigurations.get(
          this.installationConfigurationKey(tenantId, installationId, environmentId)
        ) ?? null
      )
    );
  }

  putInstallationConfiguration(
    desired: InstallationDesiredConfigurationRecord,
    expectedGeneration: number
  ): Promise<void> {
    const key = this.installationConfigurationKey(
      desired.tenantId,
      desired.installationId,
      desired.environmentId
    );
    const current = this.installationConfigurations.get(key);
    const currentGeneration = current?.generation ?? 0;
    if (currentGeneration !== expectedGeneration || desired.generation !== expectedGeneration + 1)
      return Promise.reject(
        new AgentPlatformError(
          'installation_configuration_generation_conflict',
          `expected generation ${expectedGeneration}, current is ${currentGeneration}`
        )
      );
    this.installationConfigurations.set(key, structuredClone(desired));
    return Promise.resolve();
  }

  // P12c batch 6 (b-4d): validation evidence plane.
  private readonly evidence = new Map<string, ValidationEvidenceRecord>();

  createOrGetEvidence(
    evidence: ValidationEvidenceRecord
  ): Promise<{ evidence: ValidationEvidenceRecord; created: boolean }> {
    for (const existing of this.evidence.values()) {
      if (
        existing.tenantId === evidence.tenantId &&
        existing.candidateId === evidence.candidateId &&
        existing.evidenceDigest === evidence.evidenceDigest
      )
        return Promise.resolve({ evidence: structuredClone(existing), created: false });
    }
    this.evidence.set(this.key(evidence.tenantId, evidence.id), structuredClone(evidence));
    return Promise.resolve({ evidence: structuredClone(evidence), created: true });
  }

  findEvidenceByDigest(
    tenantId: string,
    candidateId: string,
    evidenceDigest: string
  ): Promise<ValidationEvidenceRecord | null> {
    for (const existing of this.evidence.values()) {
      if (
        existing.tenantId === tenantId &&
        existing.candidateId === candidateId &&
        existing.evidenceDigest === evidenceDigest
      )
        return Promise.resolve(structuredClone(existing));
    }
    return Promise.resolve(null);
  }

  listEvidenceForEvaluation(
    tenantId: string,
    candidateId: string,
    environmentFingerprint: string
  ): Promise<ValidationEvidenceRecord[]> {
    return Promise.resolve(
      structuredClone(
        [...this.evidence.values()]
          .filter(
            (row) =>
              row.tenantId === tenantId &&
              row.candidateId === candidateId &&
              row.environmentFingerprint === environmentFingerprint
          )
          .sort((a, b) => a.suite.localeCompare(b.suite) || a.id.localeCompare(b.id))
          .slice(0, 65)
      )
    );
  }

  listEvidence(
    tenantId: string,
    agentId: string,
    candidateId: string
  ): Promise<ValidationEvidenceRecord[]> {
    const rows = [...this.evidence.values()]
      .filter(
        (entry) =>
          entry.tenantId === tenantId &&
          entry.agentId === agentId &&
          entry.candidateId === candidateId
      )
      .sort((a, b) => {
        const byTime = a.createdAt.getTime() - b.createdAt.getTime();
        if (byTime !== 0) return byTime;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    return Promise.resolve(structuredClone(rows));
  }

  /** Complete domain state, used only by durable storage adapters under a transaction fence. */
  snapshot(): Record<string, ReadonlyMap<string, unknown>> {
    return {
      agents: this.agents,
      creationEvidence: this.creationEvidence,
      serviceLicenses: this.serviceLicenses,
      serviceLicenseRevocations: this.serviceLicenseRevocations,
      drafts: this.drafts,
      editors: this.editors,
      revisions: this.revisions,
      candidates: this.candidates,
      decisions: this.decisions,
      releases: this.releases,
      revocations: this.revocations,
      installations: this.installations,
      workflows: this.workflows,
      workflowDrafts: this.workflowDrafts,
      workflowEditors: this.workflowEditors,
      workflowRevisions: this.workflowRevisions,
      workflowSnapshots: this.workflowSnapshots,
      workflowCandidates: this.workflowCandidates,
      workflowEvidence: this.workflowEvidence,
      workflowDecisions: this.workflowDecisions,
      workflowReleases: this.workflowReleases,
      workflowInstallations: this.workflowInstallations,
      workflowRevocations: this.workflowRevocations,
      workflowRuntimeRevisions: this.workflowRuntimeRevisions,
      workflowDebugRevisions: this.workflowDebugRevisions,
      agentSnapshots: this.agentSnapshots,
      constructionRuns: this.constructionRuns,
      constructionInputs: this.constructionInputs,
      constructionOutputs: this.constructionOutputs,
      constructionSteps: this.constructionSteps,
      sourceSnapshots: this.sourceSnapshots,
      candidateSources: this.candidateSources,
      artifactRevisions: this.artifactRevisions,
      constructionArtifacts: this.constructionArtifacts,
      candidateArtifacts: this.candidateArtifacts,
      runtimePackageDrafts: this.runtimePackageDrafts,
      pluginDefinitions: this.pluginDefinitions,
      pluginProviders: this.pluginProviders,
      pluginResolutions: this.pluginResolutions,
      workflowPluginResolutions: this.workflowPluginResolutions,
      candidateConfigurations: this.candidateConfigurations,
      installationConfigurations: this.installationConfigurations,
      evidence: this.evidence
    };
  }
  restore(snapshot: Record<string, ReadonlyMap<string, unknown>>): void {
    const restore = <T>(name: string, target: Map<string, T>) => {
      const rows = snapshot[name];
      if (rows === undefined) return;
      if (!(rows instanceof Map)) throw new Error('Invalid Agent platform state');
      target.clear();
      for (const [key, value] of rows) {
        if (typeof key !== 'string') throw new Error('Invalid Agent platform state key');
        target.set(key, structuredClone(value) as T);
      }
    };
    restore('agents', this.agents);
    restore('creationEvidence', this.creationEvidence);
    restore('serviceLicenses', this.serviceLicenses);
    restore('serviceLicenseRevocations', this.serviceLicenseRevocations);
    restore('drafts', this.drafts);
    restore('editors', this.editors);
    restore('revisions', this.revisions);
    restore('candidates', this.candidates);
    restore('decisions', this.decisions);
    restore('releases', this.releases);
    restore('revocations', this.revocations);
    restore('installations', this.installations);
    restore('workflows', this.workflows);
    restore('workflowDrafts', this.workflowDrafts);
    restore('workflowEditors', this.workflowEditors);
    restore('workflowRevisions', this.workflowRevisions);
    restore('workflowSnapshots', this.workflowSnapshots);
    restore('workflowCandidates', this.workflowCandidates);
    restore('workflowEvidence', this.workflowEvidence);
    restore('workflowDecisions', this.workflowDecisions);
    restore('workflowReleases', this.workflowReleases);
    restore('workflowInstallations', this.workflowInstallations);
    restore('workflowRevocations', this.workflowRevocations);
    restore('workflowRuntimeRevisions', this.workflowRuntimeRevisions);
    restore('workflowDebugRevisions', this.workflowDebugRevisions);
    restore('agentSnapshots', this.agentSnapshots);
    restore('constructionRuns', this.constructionRuns);
    restore('constructionInputs', this.constructionInputs);
    restore('constructionOutputs', this.constructionOutputs);
    restore('constructionSteps', this.constructionSteps);
    restore('sourceSnapshots', this.sourceSnapshots);
    restore('candidateSources', this.candidateSources);
    restore('artifactRevisions', this.artifactRevisions);
    restore('constructionArtifacts', this.constructionArtifacts);
    restore('candidateArtifacts', this.candidateArtifacts);
    restore('runtimePackageDrafts', this.runtimePackageDrafts);
    restore('pluginDefinitions', this.pluginDefinitions);
    restore('pluginProviders', this.pluginProviders);
    restore('pluginResolutions', this.pluginResolutions);
    restore('workflowPluginResolutions', this.workflowPluginResolutions);
    restore('candidateConfigurations', this.candidateConfigurations);
    restore('installationConfigurations', this.installationConfigurations);
    restore('evidence', this.evidence);
  }
}
