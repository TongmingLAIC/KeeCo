import { migratePresentation } from '@keeco/contracts';

import { candidateWithSource } from './candidate-source.js';
import {
  admissionStatusOf,
  authorityDigest,
  buildAdmissionDecision,
  decisionLive,
  newCandidateId,
  newDecisionId,
  newInstallationId,
  newReleaseId,
  newRevocationId,
  releaseDigest,
  type AdmissionDecisionRecord,
  type AdmissionOutcome,
  type AgentCandidateRecord,
  type AgentInstallationRecord,
  type AgentReleaseRecord,
  type AgentReleaseRevocationRecord,
  type ReleaseAudience,
  type ReleaseChannel
} from './lifecycle.js';
import { canonicalizeSpec, type AgentSpec } from './spec.js';
import type { AgentPlatformStore } from './store.js';
import {
  AgentPlatformError,
  type AgentDraftRecord,
  type AgentRecord,
  type AgentRevisionRecord
} from './types.js';
import { newRevisionId } from './authoring.js';
import {
  NATIVE_ARTIFACT_DEPENDENCY,
  readNativeGraphPlan,
  verifyNativeCandidate
} from './native-build.js';
import { isGraphAgentSpec } from './graph-definition/index.js';
import { verifyAdmissionProof } from './admission-proof.js';

function releaseVisibleTo(release: AgentReleaseRecord, userId: string | null) {
  return release.audience !== 'personal' || release.createdBy === userId;
}

function requirePersonalReleaseOwner(release: AgentReleaseRecord, userId: string | null) {
  if (!releaseVisibleTo(release, userId))
    throw new AgentPlatformError(
      'agent_admission_forbidden',
      '当前身份无法使用这个智能体的个人配置。'
    );
}

/**
 * Admission / release lifecycle service. Chain: draft →
 * candidate (canonical, suites declared) → attested decisions (append-only,
 * revocation supersedes approval) → revision minted WITH candidate/decision
 * provenance on approval → release (channel, idempotent) → revocation
 * (idempotent tombstone) → installation (release pin, CAS). P02/P05 consume
 * ONLY `resolvePublishedConfig` — no execution path may build a runtime
 * configuration from an agentId alone.
 */
export class AgentLifecycleService {
  constructor(
    private readonly store: AgentPlatformStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  private async draftOf(tenantId: string, agentId: string): Promise<AgentDraftRecord> {
    const agent = await this.store.getAgent(tenantId, agentId);
    if (!agent) throw new AgentPlatformError('agent_not_found', 'agent not found');
    const draft = await this.store.getDraft(tenantId, agentId);
    if (!draft) throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
    return draft;
  }

  /** Mint a candidate from the current draft; same digest replays idempotently. */
  async createCandidate(input: {
    tenantId: string;
    agentId: string;
    requiredSuites: readonly string[];
    actor: string;
  }): Promise<{ candidate: AgentCandidateRecord; replayed: boolean }> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const suites = input.requiredSuites.map((suite) => suite.trim()).filter((s) => s !== '');
    if (suites.length === 0)
      throw new AgentPlatformError('agent_invalid', 'at least one validation suite is required');
    const draft = await this.draftOf(input.tenantId, input.agentId);
    let canonical;
    try {
      canonical = canonicalizeSpec(draft.spec);
    } catch {
      throw new AgentPlatformError(
        'agent_spec_not_valid',
        'draft spec has validation errors; resolve them before creating a candidate'
      );
    }
    const candidateDigest = authorityDigest(canonical.digest);
    const candidate: AgentCandidateRecord = candidateWithSource(
      {
        id: newCandidateId(),
        tenantId: input.tenantId,
        agentId: input.agentId,
        canonicalSpec: structuredClone(draft.spec),
        behaviorDigest: canonical.digest,
        candidateDigest,
        compilerVersion: canonical.compilerVersion,
        requiredSuites: suites,
        createdBy: input.actor.trim(),
        createdAt: this.now()
      },
      draft
    );
    const existing = await this.store.findCandidateByDigest(
      input.tenantId,
      input.agentId,
      candidate.candidateDigest
    );
    if (existing) return { candidate: existing, replayed: true };
    await this.store.insertCandidate(candidate, draft.version);
    return { candidate, replayed: false };
  }

  async getCandidate(tenantId: string, id: string): Promise<AgentCandidateRecord> {
    const candidate = await this.store.getCandidate(tenantId, id);
    if (!candidate)
      throw new AgentPlatformError('agent_candidate_not_found', 'candidate not found');
    return candidate;
  }

  listCandidates(tenantId: string, agentId: string): Promise<AgentCandidateRecord[]> {
    return this.store.listCandidates(tenantId, agentId);
  }

  /**
   * Record an attested decision. An approval mints the immutable revision
   * with candidate/decision provenance in the same transaction (the legacy chain
   * requires exactly this provenance before any release can exist).
   */
  async recordDecision(input: {
    tenantId: string;
    candidateId: string;
    outcome: AdmissionOutcome;
    evidenceSetDigest: string;
    waiverSetDigest: string;
    policyRevision: string;
    reasonCodes?: readonly string[];
    attestationKeyId: string;
    attestation: string;
    supersedesDecisionId?: string;
    actor: string;
  }): Promise<{ decision: AdmissionDecisionRecord; revision: AgentRevisionRecord | null }> {
    const candidate = await this.getCandidate(input.tenantId, input.candidateId);
    let supersedes: AdmissionDecisionRecord | null = null;
    if (input.supersedesDecisionId !== undefined) {
      supersedes = await this.store.getDecision(input.tenantId, input.supersedesDecisionId);
      if (!supersedes)
        throw new AgentPlatformError('agent_decision_not_found', 'superseded decision not found');
    }
    const decision = buildAdmissionDecision({
      id: newDecisionId(),
      candidate,
      outcome: input.outcome,
      evidenceSetDigest: input.evidenceSetDigest,
      waiverSetDigest: input.waiverSetDigest,
      policyRevision: input.policyRevision,
      reasonCodes: input.reasonCodes ?? [],
      attestationKeyId: input.attestationKeyId,
      attestation: input.attestation,
      supersedes,
      actor: input.actor,
      now: this.now()
    });
    return this.store.commitAdmissionDecision(decision, newRevisionId());
  }

  /** Current effective admission state of a candidate. */
  async admissionStatus(
    tenantId: string,
    candidateId: string
  ): Promise<'pending' | 'approved' | 'denied' | 'revoked'> {
    const candidate = await this.getCandidate(tenantId, candidateId);
    const decisions = await this.store.listDecisionsForCandidate(tenantId, candidateId);
    const status = admissionStatusOf(decisions);
    if (status !== 'approved') return status;
    for (const decision of decisions) {
      if (!decisionLive(decisions, decision.id, candidate)) continue;
      try {
        await verifyAdmissionProof(this.store, candidate, decision);
        return 'approved';
      } catch (error) {
        if (!(error instanceof AgentPlatformError) || error.code !== 'agent_approval_unverified')
          throw error;
      }
    }
    return 'pending';
  }

  /**
   * Publish requires an admission-minted revision that is not revoked.
   * T7 audience axis (0225): `audience` defaults to 'store' (the explicit
   * share act); 'personal' is minted only by activateForPersonalUse. The two
   * audiences are separate rows under the widened unique key with independent
   * revocation lifecycles.
   */
  async publishRelease(input: {
    tenantId: string;
    agentId: string;
    revisionId: string;
    channel: ReleaseChannel;
    audience?: ReleaseAudience;
    releaseNotes?: string;
    i18n?: import('@keeco/contracts').AssetI18n | undefined;
    rolloutConstraints?: readonly string[];
    actor: string;
  }): Promise<{ release: AgentReleaseRecord; replayed: boolean }> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const revision = await this.store.getRevision(input.tenantId, input.revisionId);
    if (!revision || revision.agentId !== input.agentId)
      throw new AgentPlatformError('agent_revision_not_found', 'revision not found');
    if (revision.decisionId === null || revision.candidateId === null)
      throw new AgentPlatformError(
        'agent_approval_required',
        'revision was not minted by an admission approval'
      );
    if (!(await this.revisionApprovalLive(revision)))
      throw new AgentPlatformError(
        'agent_approval_revoked',
        'the specific approving decision is not live'
      );

    const audience = input.audience ?? 'store';
    if (audience === 'personal') {
      const creation = await this.store.getCreationEvidence(input.tenantId, input.agentId);
      const owner =
        creation?.scope.userId ??
        (await this.store.getAgent(input.tenantId, input.agentId))?.createdBy;
      if (owner !== input.actor)
        throw new AgentPlatformError(
          'agent_admission_forbidden',
          '只有本人可以启用这个智能体的个人配置。'
        );
    }
    const base = {
      id: newReleaseId(),
      tenantId: input.tenantId,
      agentId: input.agentId,
      revisionId: revision.id,
      revisionDigest: revision.revisionDigest,
      channel: input.channel,
      audience,
      ...migratePresentation(
        {
          releaseNotes: input.releaseNotes ?? '',
          i18n: input.i18n ?? { defaultLocale: 'zh-CN', translations: {} }
        },
        ['releaseNotes']
      ),
      rolloutConstraints: (input.rolloutConstraints ?? []).map((c) => c.trim()),
      createdBy: input.actor.trim(),
      createdAt: this.now()
    };
    const release: AgentReleaseRecord = { ...base, releaseDigest: releaseDigest(base) };
    const inserted = await this.store.insertRelease(release);
    if (inserted) return { release: inserted, replayed: false };
    const existing = (await this.store.listReleases(input.tenantId, input.agentId)).find(
      (r) => r.revisionId === revision.id && r.channel === input.channel && r.audience === audience
    );
    if (!existing) throw new AgentPlatformError('agent_invalid', 'release replay lookup failed');
    if (await this.store.getRevocationForRelease(input.tenantId, existing.id))
      throw new AgentPlatformError('agent_release_revoked', '此版本已撤销，请生成新版本后发布。');
    return { release: existing, replayed: true };
  }

  /** Revoke a release; revoking twice returns the original revocation. */
  async revokeRelease(input: {
    tenantId: string;
    agentId?: string;
    releaseId: string;
    reasonCode: string;
    actor: string;
    authorizeStoreRelease?: (agentId: string) => Promise<boolean>;
    authorizeRelease?: (agentId: string) => Promise<void>;
  }): Promise<{ revocation: AgentReleaseRevocationRecord; replayed: boolean }> {
    const release = await this.store.getRelease(input.tenantId, input.releaseId);
    if (!release || (input.agentId !== undefined && release.agentId !== input.agentId))
      throw new AgentPlatformError('agent_release_not_found', 'release not found');
    await input.authorizeRelease?.(release.agentId);
    requirePersonalReleaseOwner(release, input.actor);
    if (
      release.audience === 'store' &&
      input.authorizeStoreRelease &&
      !(await input.authorizeStoreRelease(release.agentId))
    )
      throw new AgentPlatformError('agent_admission_forbidden', '没有智能体发布管理权限。');
    const reasonCode = input.reasonCode.trim();
    if (reasonCode === '' || reasonCode.length > 128)
      throw new AgentPlatformError('agent_invalid', 'reasonCode is required (≤128 chars)');
    const revocation: AgentReleaseRevocationRecord = {
      id: newRevocationId(),
      tenantId: release.tenantId,
      agentId: release.agentId,
      releaseId: release.id,
      reasonCode,
      createdBy: input.actor.trim(),
      createdAt: this.now()
    };
    const inserted = await this.store.insertRevocation(revocation);
    if (inserted) return { revocation: inserted, replayed: false };
    const existing = await this.store.getRevocationForRelease(input.tenantId, input.releaseId);
    if (!existing) throw new AgentPlatformError('agent_invalid', 'revocation replay lookup failed');
    return { revocation: existing, replayed: true };
  }

  listReleases(tenantId: string, agentId: string): Promise<AgentReleaseRecord[]> {
    return this.store.listReleases(tenantId, agentId);
  }

  async listReleaseHistory(tenantId: string, agentId: string, actor: string) {
    const releases = (await this.listReleases(tenantId, agentId)).filter((release) =>
      releaseVisibleTo(release, actor)
    );
    return Promise.all(
      releases.map(async (release) => ({
        release,
        revocation: await this.store.getRevocationForRelease(tenantId, release.id)
      }))
    );
  }

  /** Install pins a non-revoked release; reinstall moves the pin under CAS. */
  async install(input: {
    tenantId: string;
    agentId: string;
    releaseId: string;
    actor: string;
    expectedInstallationVersion?: number;
  }): Promise<AgentInstallationRecord> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const release = await this.store.getRelease(input.tenantId, input.releaseId);
    if (!release || release.agentId !== input.agentId)
      throw new AgentPlatformError('agent_release_not_found', 'release not found');
    requirePersonalReleaseOwner(release, input.actor);
    const revoked = await this.store.getRevocationForRelease(input.tenantId, release.id);
    if (revoked)
      throw new AgentPlatformError('agent_release_revoked', 'cannot install a revoked release');
    // The approval behind the release must still be live — a revoked
    // admission closes installs exactly like it closes execution (legacy
    // ExecutionAuthority semantics).
    const revision = await this.store.getRevision(input.tenantId, release.revisionId);
    if (!revision || revision.candidateId === null || revision.decisionId === null)
      throw new AgentPlatformError('agent_approval_required', 'release lacks admission provenance');
    if (revision.agentId !== release.agentId || revision.revisionDigest !== release.revisionDigest)
      throw new AgentPlatformError('agent_binding_drift', 'release revision mismatch');
    if (!(await this.revisionApprovalLive(revision)))
      throw new AgentPlatformError(
        'agent_approval_revoked',
        'the admission behind this release is not live'
      );
    const now = this.now();
    const current = await this.store.getInstallation(input.tenantId, input.agentId);
    if (current && current.releaseId !== release.id) {
      const previous = await this.store.getRelease(input.tenantId, current.releaseId);
      if (previous) requirePersonalReleaseOwner(previous, input.actor);
    }
    if (
      input.expectedInstallationVersion !== undefined &&
      current?.version !== input.expectedInstallationVersion
    )
      throw new AgentPlatformError('agent_version_conflict', 'installation changed since review');
    if (!current) {
      const installation: AgentInstallationRecord = {
        id: newInstallationId(),
        tenantId: input.tenantId,
        agentId: input.agentId,
        releaseId: release.id,
        status: 'installed',
        version: 1,
        installedBy: input.actor.trim(),
        createdAt: now,
        updatedAt: now,
        uninstalledAt: null
      };
      await this.store.saveInstallation(installation, null);
      return installation;
    }
    const next: AgentInstallationRecord = {
      ...current,
      releaseId: release.id,
      status: 'installed',
      version: current.version + 1,
      installedBy: input.actor.trim(),
      updatedAt: now,
      uninstalledAt: null
    };
    await this.store.saveInstallation(next, current.version);
    return next;
  }

  async uninstall(input: {
    tenantId: string;
    agentId: string;
    actor: string;
  }): Promise<AgentInstallationRecord> {
    const current = await this.store.getInstallation(input.tenantId, input.agentId);
    if (!current || current.status === 'uninstalled')
      throw new AgentPlatformError('agent_installation_not_found', 'installation not found');
    const release = await this.store.getRelease(input.tenantId, current.releaseId);
    if (release) requirePersonalReleaseOwner(release, input.actor);
    const next: AgentInstallationRecord = {
      ...current,
      status: 'uninstalled',
      version: current.version + 1,
      updatedAt: this.now(),
      uninstalledAt: this.now()
    };
    await this.store.saveInstallation(next, current.version);
    return next;
  }

  listInstallations(tenantId: string): Promise<AgentInstallationRecord[]> {
    return this.store.listInstallations(tenantId);
  }

  /**
   * T7 用于会话 / 更新使用配置: establish (or move) the caller's OWN formal
   * configuration from an admission-minted revision in one action — a private
   * `audience:'personal'` release on the stable channel plus the installation
   * pin. The composite is idempotent, not one store transaction: the release
   * insert is unique on (revision, channel, audience) and the install is a CAS
   * move, so a crash between the two converges on retry (release replays, pin
   * moves). It never creates a store listing — sharing requires the explicit
   * publishRelease act — and in-flight runs keep their sealed bindings because
   * execution resolves through the installation pin only for NEW submissions.
   */
  async activateForPersonalUse(input: {
    tenantId: string;
    agentId: string;
    revisionId: string;
    actor: string;
    expectedInstallationVersion?: number;
  }): Promise<{
    release: AgentReleaseRecord;
    installation: AgentInstallationRecord;
    replayed: boolean;
  }> {
    const { release } = await this.publishRelease({
      tenantId: input.tenantId,
      agentId: input.agentId,
      revisionId: input.revisionId,
      channel: 'stable',
      audience: 'personal',
      actor: input.actor
    });
    // Re-activating the same revision must not burn an installation version:
    // the pin already targets this release, so the composite reports a full
    // replay instead of performing a CAS move against itself.
    const current = await this.store.getInstallation(input.tenantId, input.agentId);
    if (current && current.status === 'installed' && current.releaseId === release.id) {
      return { release, installation: current, replayed: true };
    }
    const installation = await this.install({
      tenantId: input.tenantId,
      agentId: input.agentId,
      releaseId: release.id,
      actor: input.actor,
      ...(input.expectedInstallationVersion !== undefined
        ? { expectedInstallationVersion: input.expectedInstallationVersion }
        : {})
    });
    return { release, installation, replayed: false };
  }

  /**
   * T7 instant A2A deactivation (0226): flips the live agent-level switch.
   * Idempotent — re-asserting the current state returns the row unchanged
   * without a version bump, so polling clients cannot burn CAS versions.
   */
  async setA2ADisabled(input: {
    tenantId: string;
    agentId: string;
    disabled: boolean;
    actor: string;
  }): Promise<AgentRecord> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const agent = await this.store.getAgent(input.tenantId, input.agentId);
    if (!agent) throw new AgentPlatformError('agent_not_found', 'agent not found');
    if (agent.a2aDisabled === input.disabled) return agent;
    const next: AgentRecord = {
      ...agent,
      a2aDisabled: input.disabled,
      version: agent.version + 1,
      updatedBy: input.actor.trim(),
      updatedAt: this.now()
    };
    await this.store.saveAgent(next, agent.version);
    return next;
  }

  /**
   * Live A2A exposure gate. Missing agent → true: the A2A surface must fail
   * closed when it cannot establish that exposure is allowed (deleted agent,
   * wrong tenant).
   */
  async isA2ADisabled(tenantId: string, agentId: string): Promise<boolean> {
    const agent = await this.store.getAgent(tenantId, agentId);
    return agent ? agent.a2aDisabled : true;
  }

  /**
   * The ONLY published-configuration authority for P02/P05: resolves the
   * latest non-revoked release (optionally channel-scoped) to its immutable
   * revision + canonical spec. Revoked approvals and revoked releases fail
   * closed — nothing here ever falls back to a draft.
   */
  async resolvePublishedConfig(input: {
    tenantId: string;
    agentId: string;
    channel?: ReleaseChannel;
    personalUseBy?: string;
  }): Promise<{
    release: AgentReleaseRecord;
    revision: AgentRevisionRecord;
    canonicalSpec: AgentSpec;
  }> {
    const releases = await this.store.listReleases(input.tenantId, input.agentId);
    for (const release of releases) {
      if (input.personalUseBy !== undefined && !releaseVisibleTo(release, input.personalUseBy))
        continue;
      if (input.channel !== undefined && release.channel !== input.channel) continue;
      const revoked = await this.store.getRevocationForRelease(input.tenantId, release.id);
      if (revoked) continue;
      const revision = await this.store.getRevision(input.tenantId, release.revisionId);
      if (
        !revision ||
        revision.agentId !== release.agentId ||
        revision.revisionDigest !== release.revisionDigest
      )
        continue;
      if (!(await this.revisionApprovalLive(revision))) continue;
      return { release, revision, canonicalSpec: revision.canonicalSpec };
    }
    throw new AgentPlatformError(
      'agent_release_not_found',
      'no live published release for this agent'
    );
  }

  private async revisionApprovalLive(revision: AgentRevisionRecord): Promise<boolean> {
    if (revision.candidateId === null || revision.decisionId === null) return false;
    const candidate = await this.store.getCandidate(revision.tenantId, revision.candidateId);
    if (
      !candidate ||
      candidate.agentId !== revision.agentId ||
      candidate.behaviorDigest !== revision.behaviorDigest ||
      candidate.candidateDigest !== revision.revisionDigest
    )
      return false;
    const decisions = await this.store.listDecisionsForCandidate(revision.tenantId, candidate.id);
    if (!decisionLive(decisions, revision.decisionId, candidate)) return false;
    await verifyAdmissionProof(
      this.store,
      candidate,
      decisions.find((row) => row.id === revision.decisionId)!
    );
    return true;
  }

  /**
   * E01 installed-agent execution resolution — the pin-honoring counterpart of
   * resolvePublishedConfig: installation.releaseId decides which release is
   * executed, NEVER the latest live one. Proves the whole chain with mutual
   * digest verification:
   * installation (installed) → pinned release (id + digest + not revoked) →
   * revision (digests + provenance) → candidate (digests) → the SPECIFIC
   * approving decision (alive, not superseded by any revocation — a newer
   * approval of the same candidate cannot revive a revoked one's revision).
   *
   * Loop-only callers reject graph semantics. Graph-capable callers opt in
   * after retaining the same publication proof; their runtime must compile
   * and execute the sealed graph rather than falling back to the agent loop.
   */
  async resolveInstalledConfig(input: {
    tenantId: string;
    agentId: string;
    /** Authenticated consumers supply the acting user, or null for a non-user principal. */
    personalUseBy?: string | null;
    allowGraph?: boolean;
    retainedReleaseId?: string;
  }): Promise<{
    installation: AgentInstallationRecord;
    release: AgentReleaseRecord;
    revision: AgentRevisionRecord;
    candidate: AgentCandidateRecord;
    decision: AdmissionDecisionRecord;
    canonicalSpec: AgentSpec;
  }> {
    const { tenantId, agentId } = input;
    const installation = await this.store.getInstallation(tenantId, agentId);
    if (!installation || installation.agentId !== agentId)
      throw new AgentPlatformError(
        'agent_installation_not_found',
        'no installation for this agent; an agent executes only through an installed release pin'
      );
    if (installation.status !== 'installed')
      throw new AgentPlatformError(
        'agent_installation_uninstalled',
        'the agent installation is uninstalled; execution is refused'
      );
    let config = await this.resolveReleaseConfig({ ...input, releaseId: installation.releaseId });
    if (input.personalUseBy !== undefined)
      requirePersonalReleaseOwner(config.release, input.personalUseBy);
    if (
      input.retainedReleaseId &&
      input.retainedReleaseId !== installation.releaseId &&
      'capabilityPolicy' in config.canonicalSpec &&
      config.canonicalSpec.capabilityPolicy === 'session'
    ) {
      const retained = await this.resolveReleaseConfig({
        ...input,
        releaseId: input.retainedReleaseId
      });
      if (
        'capabilityPolicy' in retained.canonicalSpec &&
        retained.canonicalSpec.capabilityPolicy === 'session'
      ) {
        if (input.personalUseBy !== undefined)
          requirePersonalReleaseOwner(retained.release, input.personalUseBy);
        config = retained;
      }
    }
    return { installation, ...config };
  }

  /** Exact publication proof for trusted installation consumers. This grants
   * neither installation admission nor execution permission. Consumers must
   * separately retain their original installation and resource authority. */
  async resolveReleaseConfig(input: {
    tenantId: string;
    agentId: string;
    releaseId: string;
    allowGraph?: boolean;
  }): Promise<{
    release: AgentReleaseRecord;
    revision: AgentRevisionRecord;
    candidate: AgentCandidateRecord;
    decision: AdmissionDecisionRecord;
    canonicalSpec: AgentSpec;
  }> {
    const { tenantId, agentId } = input;
    const release = await this.store.getRelease(tenantId, input.releaseId);
    if (!release || release.agentId !== agentId)
      throw new AgentPlatformError(
        'agent_binding_drift',
        'the exact release pin no longer resolves to this agent'
      );
    if (await this.store.getRevocationForRelease(tenantId, release.id))
      throw new AgentPlatformError('agent_release_revoked', 'the installed release was revoked');
    const revision = await this.store.getRevision(tenantId, release.revisionId);
    if (!revision || revision.agentId !== agentId)
      throw new AgentPlatformError('agent_binding_drift', 'release revision mismatch');
    if (revision.revisionDigest !== release.revisionDigest)
      throw new AgentPlatformError('agent_binding_drift', 'release/revision digest mismatch');
    if (revision.candidateId === null || revision.decisionId === null)
      throw new AgentPlatformError(
        'agent_approval_required',
        'revision lacks admission provenance; it can never execute'
      );
    const candidate = await this.store.getCandidate(tenantId, revision.candidateId);
    if (!candidate || candidate.agentId !== agentId)
      throw new AgentPlatformError('agent_binding_drift', 'revision candidate mismatch');
    if (
      candidate.behaviorDigest !== revision.behaviorDigest ||
      candidate.candidateDigest !== revision.revisionDigest
    )
      throw new AgentPlatformError('agent_binding_drift', 'candidate/revision digest mismatch');
    const decisions = await this.store.listDecisionsForCandidate(tenantId, candidate.id);
    const decision = decisions.find((row) => row.id === revision.decisionId);
    if (!decision || !decisionLive(decisions, decision.id, candidate))
      throw new AgentPlatformError(
        'agent_approval_revoked',
        'the specific approval behind this revision is no longer live; a later approval of the same candidate does not revive it'
      );
    await verifyAdmissionProof(this.store, candidate, decision);
    const artifact = await this.store.getCandidateArtifactRevision(tenantId, candidate.id);
    if (
      artifact?.sourceKind === 'native' ||
      candidate.canonicalSpec.dependencyRequirements.some(
        (dep) => dep.id === NATIVE_ARTIFACT_DEPENDENCY
      )
    ) {
      if (!artifact)
        throw new AgentPlatformError('native_artifact_invalid', 'native artifact is missing');
      if (input.allowGraph && isGraphAgentSpec(candidate.canonicalSpec)) {
        readNativeGraphPlan(candidate, artifact);
      } else {
        verifyNativeCandidate(candidate, artifact, true);
      }
    }
    if (
      candidate.canonicalSpec.graph.nodes.length > 0 &&
      (!input.allowGraph || !isGraphAgentSpec(candidate.canonicalSpec))
    )
      throw new AgentPlatformError(
        'agent_graph_unsupported',
        'this spec declares graph execution semantics the runtime does not implement yet; refusing instead of ignoring the graph'
      );
    return {
      release,
      revision,
      candidate,
      decision,
      canonicalSpec: revision.canonicalSpec
    };
  }
}
