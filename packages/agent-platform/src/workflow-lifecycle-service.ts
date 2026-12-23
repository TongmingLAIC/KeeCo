import { migratePresentation } from '@keeco/contracts';

import {
  admissionOutcomeFromEvidence,
  mintRuntimeRevision,
  newWorkflowCandidateId,
  newWorkflowDecisionId,
  newWorkflowEvidenceId,
  newWorkflowReleaseId,
  newWorkflowRevocationId,
  newWorkflowSnapshotId,
  normalizeWorkflowReasonCodes,
  workflowAdmissionStatusOf,
  workflowCandidateDigest,
  workflowDecisionDigest,
  workflowEvidenceDigest,
  workflowReleaseDigest,
  SPEC_CANONICAL_SUITE,
  type WorkflowAdmissionDecisionRecord,
  type WorkflowAuthoringSnapshotRecord,
  type WorkflowCandidateRecord,
  type WorkflowProductionReleaseRecord,
  type WorkflowReleaseRevocationRecord,
  type WorkflowRuntimeRevisionRecord,
  type WorkflowValidationEvidenceRecord,
  type WorkflowValidationFinding,
  type WorkflowValidationResult
} from './workflow-lifecycle.js';
import {
  canonicalizeWorkflowSpec,
  fingerprintWorkflowSpec,
  parseWorkflowSpec,
  validateWorkflowSpec
} from './workflow-spec.js';
import { editorViewDigest, newRevisionId } from './authoring.js';
import type { ReleaseChannel } from './lifecycle.js';
import type { AgentPlatformStore } from './store.js';
import { AgentPlatformError, type WorkflowRevisionRecord } from './types.js';
import { assertProviderGate } from './plugin-resolution.js';

/**
 * Workflow production chain service. Chain: draft (P12c batch
 * 1) → authoring snapshot (behavior+view pin) → candidate (canonical digest,
 * suites from spec evaluationPolicy) → validation evidence (append-only,
 * content-addressed; the `spec-canonical` suite is really executed here,
 * everything else is operator-attested) → admission decision (outcome
 * computed from evidence, digest-chained, revocation supersedes approval) →
 * revision minted into workflow_revisions on approval → release (idempotent)
 * minting deployment + runtime + composition pins → revocation tombstone.
 */
export class WorkflowLifecycleService {
  constructor(
    private readonly store: AgentPlatformStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  private async requireWorkflow(tenantId: string, workflowId: string) {
    const workflow = await this.store.getWorkflow(tenantId, workflowId);
    if (!workflow) throw new AgentPlatformError('workflow_not_found', 'workflow not found');
    return workflow;
  }

  /**
   * Mint a production candidate from the current draft (legacy
   * `POST /candidates?workflowId=`). Required suites come from the spec's
   * evaluationPolicy; when the spec declares none, the really-executable
   * `spec-canonical` suite is required. Same digest replays idempotently.
   */
  async createCandidate(input: { tenantId: string; workflowId: string; actor: string }): Promise<{
    snapshot: WorkflowAuthoringSnapshotRecord;
    candidate: WorkflowCandidateRecord;
    created: boolean;
  }> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    await this.requireWorkflow(input.tenantId, input.workflowId);
    const draft = await this.store.getWorkflowDraft(input.tenantId, input.workflowId);
    if (!draft) throw new AgentPlatformError('workflow_draft_not_found', 'draft not found');
    let canonical;
    try {
      canonical = canonicalizeWorkflowSpec(draft.spec);
    } catch {
      throw new AgentPlatformError(
        'agent_spec_not_valid',
        'draft spec has validation errors; resolve them before creating a candidate'
      );
    }
    const editor = await this.store.getWorkflowEditorDocument(input.tenantId, input.workflowId);
    const viewDigest = editor
      ? editor.viewDigest
      : editorViewDigest({
          nodeViews: [],
          viewport: { x: 0, y: 0, zoom: 1 },
          collapsedGroupIds: [],
          nodeGroups: [],
          selectedElementIds: [],
          panel: { activePanel: '', leftCollapsed: false, rightCollapsed: false }
        });

    // Snapshot pins (behavior, view) per purpose; replay hits the same row.
    let snapshot = await this.store.findWorkflowSnapshot(
      input.tenantId,
      input.workflowId,
      'admission',
      canonical.digest,
      viewDigest
    );
    if (!snapshot) {
      snapshot = {
        id: newWorkflowSnapshotId(),
        tenantId: input.tenantId,
        workflowId: input.workflowId,
        purpose: 'admission',
        behaviorDigest: canonical.digest,
        viewDigest,
        canonicalSpec: structuredClone(draft.spec),
        createdBy: input.actor.trim(),
        createdAt: this.now()
      };
      await this.store.insertWorkflowSnapshot(snapshot);
    }

    const candidateDigest = workflowCandidateDigest(canonical.digest, snapshot);
    const existing = await this.store.findWorkflowCandidateByDigest(
      input.tenantId,
      input.workflowId,
      candidateDigest
    );
    if (existing) return { snapshot, candidate: existing, created: false };

    const declared = draft.spec.evaluationPolicy.requiredSuites
      .map((suite) => suite.trim())
      .filter((suite) => suite !== '');
    const candidate: WorkflowCandidateRecord = {
      id: newWorkflowCandidateId(),
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      snapshotId: snapshot.id,
      canonicalSpec: structuredClone(draft.spec),
      behaviorDigest: canonical.digest,
      candidateDigest,
      compilerVersion: canonical.compilerVersion,
      schemaVersion: 'workflow-candidate.tlaic.io/v1',
      requiredSuites: declared.length > 0 ? declared : [SPEC_CANONICAL_SUITE],
      createdBy: input.actor.trim(),
      createdAt: this.now()
    };
    await this.store.insertWorkflowCandidate(candidate);
    return { snapshot, candidate, created: true };
  }

  async getCandidate(tenantId: string, id: string): Promise<WorkflowCandidateRecord> {
    const candidate = await this.store.getWorkflowCandidate(tenantId, id);
    if (!candidate)
      throw new AgentPlatformError('workflow_candidate_not_found', 'candidate not found');
    return candidate;
  }

  /**
   * Record validation evidence for a candidate. Without a body suite, runs
   * the real structural suite (`spec-canonical`: validateWorkflowSpec over
   * the candidate's canonical spec). Operator-attested suites are recorded
   * verbatim — the platform never fabricates suite executions. Evidence is
   * content-addressed: identical evidence replays without a duplicate row.
   * Returns the full evidence list for the candidate (legacy response shape).
   */
  async recordValidation(input: {
    tenantId: string;
    workflowId: string;
    candidateId: string;
    actor: string;
    suite?: string;
    result?: WorkflowValidationResult;
    reasonCodes?: readonly string[];
    findings?: readonly WorkflowValidationFinding[];
  }): Promise<WorkflowValidationEvidenceRecord[]> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const candidate = await this.getCandidate(input.tenantId, input.candidateId);
    if (candidate.workflowId !== input.workflowId)
      throw new AgentPlatformError('workflow_candidate_not_found', 'candidate not found');

    let suite: string;
    let result: WorkflowValidationResult;
    let reasonCodes: string[];
    let findings: readonly WorkflowValidationFinding[];
    if (input.suite === undefined) {
      // Really executed: structural canonical validation.
      suite = SPEC_CANONICAL_SUITE;
      const issues = validateWorkflowSpec(
        candidate.canonicalSpec as Parameters<typeof validateWorkflowSpec>[0]
      );
      const errors = issues.filter((issue) => issue.severity === 'error');
      result = errors.length === 0 ? 'passed' : 'failed';
      reasonCodes = errors.map((issue) => issue.code);
      findings = errors.map((issue) => ({
        code: issue.code,
        path: issue.path,
        expected: 'valid',
        actual: 'invalid',
        message: issue.message
      }));
    } else {
      suite = input.suite.trim();
      if (suite === '' || suite.length > 128)
        throw new AgentPlatformError('agent_invalid', 'suite is required (≤128 chars)');
      if (
        input.result === undefined ||
        !['passed', 'failed', 'inconclusive'].includes(input.result)
      )
        throw new AgentPlatformError('agent_invalid', 'result must be passed/failed/inconclusive');
      result = input.result;
      reasonCodes = normalizeWorkflowReasonCodes(input.reasonCodes ?? []);
      findings = input.findings ?? [];
    }

    const base = {
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      suite,
      result,
      reasonCodes,
      findings,
      createdBy: input.actor.trim()
    };
    const evidence: WorkflowValidationEvidenceRecord = {
      ...base,
      id: newWorkflowEvidenceId(),
      evidenceDigest: workflowEvidenceDigest(base),
      createdAt: this.now()
    };
    await this.store.insertWorkflowEvidence(evidence);
    return this.store.listWorkflowEvidence(input.tenantId, candidate.id);
  }

  listValidationEvidence(
    tenantId: string,
    candidateId: string
  ): Promise<WorkflowValidationEvidenceRecord[]> {
    return this.store.listWorkflowEvidence(tenantId, candidateId);
  }

  async getDecision(tenantId: string, id: string): Promise<WorkflowAdmissionDecisionRecord> {
    const decision = await this.store.getWorkflowDecision(tenantId, id);
    if (!decision)
      throw new AgentPlatformError('workflow_decision_not_found', 'decision not found');
    return decision;
  }

  /**
   * Admission controller (legacy `POST …/admission-decisions?candidateId=`):
   * computes the outcome from recorded evidence and appends the digest-chained
   * decision. An approval mints the immutable revision into workflow_revisions
   * with candidate/decision provenance. Identical outcomes replay to the
   * existing decision row.
   */
  async admitCandidate(input: {
    tenantId: string;
    workflowId: string;
    candidateId: string;
    actor: string;
  }): Promise<{
    decision: WorkflowAdmissionDecisionRecord;
    revision: WorkflowRevisionRecord | null;
  }> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const candidate = await this.getCandidate(input.tenantId, input.candidateId);
    if (candidate.workflowId !== input.workflowId)
      throw new AgentPlatformError('workflow_candidate_not_found', 'candidate not found');
    const status = workflowAdmissionStatusOf(
      await this.store.listWorkflowDecisionsForCandidate(input.tenantId, candidate.id)
    );
    if (status === 'approved')
      throw new AgentPlatformError(
        'agent_invalid',
        'candidate already approved; revoke the decision before re-admitting'
      );
    const evidence = await this.store.listWorkflowEvidence(input.tenantId, candidate.id);
    // Definition compatibility is not runtime conformance: every spec shape —
    // including graph specs, which the workflow lane executes — is
    // judged by attestations and the plugin closure. The fail-closed point for
    // a graph this backend cannot execute is the port's per-node
    // workflow_node_kind_unsupported guard before a run starts, not admission.
    const pluginClosure = await workflowPluginClosure(this.store, candidate);
    const { outcome, reasonCodes } = pluginClosure.reasonCode
      ? { outcome: 'denied' as const, reasonCodes: [pluginClosure.reasonCode] }
      : admissionOutcomeFromEvidence(candidate.requiredSuites, evidence);
    const base = {
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      outcome,
      reasonCodes,
      supersedesDecisionId: null,
      createdBy: input.actor.trim()
    };
    const decision: WorkflowAdmissionDecisionRecord = {
      ...base,
      id: newWorkflowDecisionId(),
      decisionDigest: workflowDecisionDigest(base, null),
      createdAt: this.now()
    };
    const prior = await this.store.listWorkflowDecisionsForCandidate(input.tenantId, candidate.id);
    const replayed = prior.find((row) => row.decisionDigest === decision.decisionDigest);
    if (replayed) {
      const revision = await this.revisionForDecision(input.tenantId, replayed);
      return { decision: replayed, revision };
    }
    await this.store.insertWorkflowDecision(decision);

    let revision: WorkflowRevisionRecord | null = null;
    if (decision.outcome === 'approved') {
      revision = await this.mintRevision(candidate, decision);
    }
    return { decision, revision };
  }

  /** Revoke an approved decision (legacy `…/admission-decisions/revocations`). */
  async revokeAdmission(input: {
    tenantId: string;
    workflowId: string;
    candidateId: string;
    decisionId: string;
    reasonCodes: readonly string[];
    actor: string;
  }): Promise<WorkflowAdmissionDecisionRecord> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const candidate = await this.getCandidate(input.tenantId, input.candidateId);
    if (candidate.workflowId !== input.workflowId)
      throw new AgentPlatformError('workflow_candidate_not_found', 'candidate not found');
    const supersedes = await this.store.getWorkflowDecision(input.tenantId, input.decisionId);
    if (!supersedes || supersedes.candidateId !== candidate.id)
      throw new AgentPlatformError('workflow_decision_not_found', 'decision not found');
    if (supersedes.outcome !== 'approved')
      throw new AgentPlatformError(
        'agent_approval_required',
        'revocation must supersede an approved decision'
      );
    const reasonCodes = normalizeWorkflowReasonCodes(input.reasonCodes);
    if (reasonCodes.length === 0)
      throw new AgentPlatformError('agent_invalid', 'at least one reason code is required');
    const base = {
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      outcome: 'revoked' as const,
      reasonCodes,
      supersedesDecisionId: supersedes.id,
      createdBy: input.actor.trim()
    };
    const decision: WorkflowAdmissionDecisionRecord = {
      ...base,
      id: newWorkflowDecisionId(),
      decisionDigest: workflowDecisionDigest(base, supersedes),
      createdAt: this.now()
    };
    const prior = await this.store.listWorkflowDecisionsForCandidate(input.tenantId, candidate.id);
    const replayed = prior.find((row) => row.decisionDigest === decision.decisionDigest);
    if (replayed) return replayed;
    await this.store.insertWorkflowDecision(decision);
    return decision;
  }

  private async mintRevision(
    candidate: WorkflowCandidateRecord,
    decision: WorkflowAdmissionDecisionRecord
  ): Promise<WorkflowRevisionRecord> {
    const revision: WorkflowRevisionRecord = {
      id: newRevisionId(),
      tenantId: candidate.tenantId,
      workflowId: candidate.workflowId,
      canonicalSpec: structuredClone(candidate.canonicalSpec) as never,
      behaviorDigest: candidate.behaviorDigest,
      revisionDigest: candidate.candidateDigest,
      candidateId: candidate.id,
      decisionId: decision.id,
      createdBy: decision.createdBy,
      createdAt: this.now()
    };
    const prior = await this.store.listWorkflowRevisions(candidate.tenantId, candidate.workflowId, {
      limit: 200
    });
    const duplicate = prior.find((row) => row.revisionDigest === revision.revisionDigest);
    if (duplicate) return duplicate;
    await this.store.insertWorkflowRevision(revision);
    return revision;
  }

  private async revisionForDecision(
    tenantId: string,
    decision: WorkflowAdmissionDecisionRecord
  ): Promise<WorkflowRevisionRecord | null> {
    if (decision.outcome !== 'approved') return null;
    const revisions = await this.store.listWorkflowRevisions(tenantId, decision.workflowId, {
      limit: 200
    });
    return revisions.find((row) => row.revisionDigest === decision.candidateDigest) ?? null;
  }

  /** Current effective admission state of a candidate. */
  async admissionStatus(
    tenantId: string,
    candidateId: string
  ): Promise<'pending' | 'approved' | 'denied' | 'revoked'> {
    await this.getCandidate(tenantId, candidateId);
    return workflowAdmissionStatusOf(
      await this.store.listWorkflowDecisionsForCandidate(tenantId, candidateId)
    );
  }

  /**
   * Publish a release (legacy `POST …/releases`): requires an admission-minted
   * revision whose approval is still live; mints the release plus the
   * deployment/runtime/composition pins atomically. Publish replays by
   * (workflow, revision, channel) uniqueness.
   */
  async publishRelease(input: {
    tenantId: string;
    workflowId: string;
    revisionId: string;
    channel: ReleaseChannel;
    releaseNotes?: string;
    i18n?: import('@keeco/contracts').AssetI18n | undefined;
    rolloutConstraints?: readonly string[];
    environmentId: string;
    executionMode?: 'auto' | 'sandbox' | 'platform' | 'external';
    providerId?: string;
    externalRouteRef?: string;
    actor: string;
  }): Promise<{
    release: WorkflowProductionReleaseRecord;
    runtimeRevision: WorkflowRuntimeRevisionRecord;
    replayed: boolean;
  }> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const environmentId = input.environmentId.trim();
    if (environmentId === '' || environmentId.length > 256)
      throw new AgentPlatformError('agent_invalid', 'environmentId is required (≤256 chars)');
    const revision = await this.store.getWorkflowRevision(input.tenantId, input.revisionId);
    if (!revision || revision.workflowId !== input.workflowId)
      throw new AgentPlatformError('workflow_revision_not_found', 'revision not found');
    if (revision.decisionId === null || revision.candidateId === null)
      throw new AgentPlatformError(
        'agent_approval_required',
        'revision was not minted by an admission approval'
      );
    const status = await this.admissionStatus(input.tenantId, revision.candidateId);
    if (status === 'revoked')
      throw new AgentPlatformError('agent_approval_revoked', 'the approving decision was revoked');
    if (status !== 'approved')
      throw new AgentPlatformError('agent_approval_required', 'candidate is not approved');
    const candidate = await this.getCandidate(input.tenantId, revision.candidateId);
    const pluginClosure = await workflowPluginClosure(this.store, candidate);
    if (pluginClosure.reasonCode)
      throw new AgentPlatformError(
        'plugin_resolution_binding_conflict',
        'Workflow plugin provider closure is no longer available.'
      );

    const base = {
      id: newWorkflowReleaseId(),
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      revisionId: revision.id,
      revisionDigest: revision.revisionDigest,
      channel: input.channel,
      ...migratePresentation(
        {
          releaseNotes: input.releaseNotes ?? '',
          i18n: input.i18n ?? { defaultLocale: 'zh-CN', translations: {} }
        },
        ['releaseNotes']
      ),
      rolloutConstraints: (input.rolloutConstraints ?? []).map((c) => c.trim()),
      environmentId,
      executionMode: input.executionMode ?? null,
      providerId: input.providerId?.trim() || null,
      externalRouteRef: input.externalRouteRef?.trim() || null,
      createdBy: input.actor.trim(),
      createdAt: this.now()
    };
    const release: WorkflowProductionReleaseRecord = {
      ...base,
      releaseDigest: workflowReleaseDigest(base)
    };
    const planDigest = fingerprintWorkflowSpec(
      revision.canonicalSpec as Parameters<typeof fingerprintWorkflowSpec>[0]
    ).digest;
    const runtimeRevision = mintRuntimeRevision({
      tenantId: input.tenantId,
      release,
      planDigest,
      pluginResolutionDigests: pluginClosure.digests,
      now: this.now()
    });
    const result = await this.store.commitWorkflowPublication(release, runtimeRevision);
    if (result.replayed && (await this.getRevocationForRelease(input.tenantId, result.release.id)))
      throw new AgentPlatformError('agent_release_revoked', '此版本已撤销，请生成新版本后发布。');
    return result;
  }

  /** Revoke a release; revoking twice returns the original revocation. */
  async revokeRelease(input: {
    tenantId: string;
    workflowId: string;
    releaseId: string;
    reasonCode: string;
    actor: string;
  }): Promise<{ revocation: WorkflowReleaseRevocationRecord; replayed: boolean }> {
    const release = await this.store.getWorkflowRelease(input.tenantId, input.releaseId);
    if (!release || release.workflowId !== input.workflowId)
      throw new AgentPlatformError('workflow_release_not_found', 'release not found');
    const reasonCode = input.reasonCode.trim();
    if (reasonCode === '' || reasonCode.length > 128)
      throw new AgentPlatformError('agent_invalid', 'reasonCode is required (≤128 chars)');
    const revocation: WorkflowReleaseRevocationRecord = {
      id: newWorkflowRevocationId(),
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      releaseId: release.id,
      reasonCode,
      createdBy: input.actor.trim(),
      createdAt: this.now()
    };
    const inserted = await this.store.insertWorkflowReleaseRevocation(revocation);
    if (inserted) return { revocation: inserted, replayed: false };
    const existing = await this.store.getWorkflowReleaseRevocationForRelease(
      input.tenantId,
      input.releaseId
    );
    if (!existing) throw new AgentPlatformError('agent_invalid', 'revocation replay lookup failed');
    return { revocation: existing, replayed: true };
  }

  listReleases(tenantId: string, workflowId: string): Promise<WorkflowProductionReleaseRecord[]> {
    return this.store.listWorkflowReleases(tenantId, workflowId);
  }

  getRevocationForRelease(
    tenantId: string,
    releaseId: string
  ): Promise<WorkflowReleaseRevocationRecord | null> {
    return this.store.getWorkflowReleaseRevocationForRelease(tenantId, releaseId);
  }

  getRuntimeRevisionForRelease(tenantId: string, releaseId: string) {
    return this.store.getWorkflowRuntimeRevisionForRelease(tenantId, releaseId);
  }

  async getRuntimeRevision(tenantId: string, id: string): Promise<WorkflowRuntimeRevisionRecord> {
    const revision = await this.store.getWorkflowRuntimeRevision(tenantId, id);
    if (!revision)
      throw new AgentPlatformError(
        'workflow_runtime_revision_not_found',
        'runtime revision not found'
      );
    return revision;
  }
}

export async function workflowPluginClosure(
  store: AgentPlatformStore,
  candidate: WorkflowCandidateRecord
): Promise<{
  digests: string[];
  reasonCode: string | null;
}> {
  const spec = parseWorkflowSpec(candidate.canonicalSpec);
  const resolutions = await store.listWorkflowPluginResolutions(candidate.tenantId, candidate.id);
  if (resolutions.length !== spec.pluginBindings.length)
    return { digests: [], reasonCode: 'workflow_plugin_resolution_incomplete' };
  const byBinding = new Map(resolutions.map((resolution) => [resolution.bindingId, resolution]));
  const requirements = new Map(
    spec.dependencyRequirements.map((requirement) => [requirement.id, requirement])
  );
  if (byBinding.size !== resolutions.length)
    return { digests: [], reasonCode: 'workflow_plugin_resolution_invalid' };
  const digests: string[] = [];
  for (const binding of spec.pluginBindings) {
    const resolution = byBinding.get(binding.id);
    const requirement = requirements.get(binding.pluginDependencyId);
    if (
      !resolution ||
      !requirement ||
      requirement.kind !== 'plugin' ||
      resolution.tenantId !== candidate.tenantId ||
      resolution.workflowId !== candidate.workflowId ||
      resolution.candidateId !== candidate.id ||
      resolution.candidateDigest !== candidate.candidateDigest ||
      resolution.dependencyId !== requirement.id ||
      resolution.definitionRevisionDigest !== requirement.revisionDigest
    )
      return { digests: [], reasonCode: 'workflow_plugin_resolution_invalid' };
    const provider = await store.getPluginProviderRevision(
      candidate.tenantId,
      resolution.providerRevisionId
    );
    if (!provider) return { digests: [], reasonCode: 'workflow_plugin_provider_unavailable' };
    try {
      assertProviderGate(resolution, provider);
    } catch {
      return { digests: [], reasonCode: 'workflow_plugin_provider_unavailable' };
    }
    digests.push(resolution.resolutionDigest);
  }
  return { digests: digests.sort(), reasonCode: null };
}
