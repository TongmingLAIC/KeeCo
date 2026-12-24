import {
  assetLocalization,
  mergeAssetLocalization,
  localizedText,
  migrateAssetDocument
} from '@keeco/contracts';
import { isGraphAgentSpec } from './graph-definition/index.js';
import {
  preserveDraftSource,
  agentDerivationSourceSchema,
  type AgentDerivationSource
} from './source-evidence.js';
import { readCandidateSourceChain } from './candidate-source.js';
import { authorizationSnapshotDigest, authorizationRequestDigest } from '@keeco/identity';
import type { Principal } from '@keeco/contracts';
import {
  creationSubject,
  newAgentCreationEvidence,
  newAgentJobCreationEvidence,
  agentCreationJobSubjectSchema,
  agentCreationJobSourceSchema,
  type AgentCreationExecutionContext,
  type AgentCreationJobContext
} from './creation-evidence.js';
import { createHash } from 'node:crypto';
import {
  assertEditorDocument,
  assertVersion,
  editorViewDigest,
  emptyEditorDocument,
  newAgentId,
  newDraftId,
  newEditorDocumentId,
  newRevisionId,
  normalizeAvatarRef,
  parseAuthoringSpec,
  requireValues,
  validateCreateIdempotency
} from './authoring.js';
import {
  canonicalizeSpec,
  defaultAgentSpec,
  fingerprintSpec,
  isAgentSpecIdentity,
  parseAgentSpec,
  validateAgentSpec,
  type ValidationIssue
} from './spec.js';
import type {
  AgentDeletionCounts,
  AgentDeletionSummary,
  AgentPlatformStore,
  AuthoringListOptions
} from './store.js';
import {
  AgentPlatformError,
  type AgentDraftRecord,
  type AgentRecord,
  type AgentRevisionRecord,
  type DraftEditorDocumentRecord,
  type EditorDocument
} from './types.js';

/**
 * Authoring service: agent creation with legacy idempotency replay,
 * draft/editor CAS updates, spec validation, and immutable revision pins.
 * Tenant isolation is total: every lookup is (tenantId, id) and a foreign
 * tenant observes `agent_not_found`, never the row.
 */
export class AgentAuthoringService {
  private readonly displayNameLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly store: AgentPlatformStore,
    private readonly now: () => Date = () => new Date(),
    /** Host adapter to the original resource authorization. Missing adapter denies derivation. */
    private readonly authorizeDerivation?: (
      principal: Principal,
      source: AgentRecord
    ) => Promise<boolean>
  ) {}

  private async withDisplayNameLock<T>(tenantId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.displayNameLocks.get(tenantId);
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    this.displayNameLocks.set(tenantId, current);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.displayNameLocks.get(tenantId) === current) this.displayNameLocks.delete(tenantId);
    }
  }

  /**
   * Idempotent create: same key + same fingerprint replays; mismatch 409s.
   * T1: an initial workflow binding and avatar land inside the same create
   * trio, so the studio never needs a follow-up bind call that could half-
   * update a freshly created agent.
   */
  async createAgent(
    input: {
      tenantId: string;
      name: import('@keeco/contracts').AssetText;
      i18n?: import('@keeco/contracts').AssetI18n;
      actor: string;
      spec?: unknown;
      idempotencyKey?: string;
      boundWorkflowId?: string | null;
      avatarRef?: string | null;
      sourceCandidate?: AgentDerivationSource;
    },
    creationPrincipal?: Principal,
    execution?: AgentCreationExecutionContext,
    jobContext?: AgentCreationJobContext
  ): Promise<{ agent: AgentRecord; replayed: boolean }> {
    input = structuredClone(input);
    requireValues(input.tenantId, input.actor);
    // Separate trusted argument: spreading an authoring payload cannot establish a root.
    const principal = creationPrincipal ? structuredClone(creationPrincipal) : undefined;
    const parsedSource =
      input.sourceCandidate !== undefined
        ? agentDerivationSourceSchema.safeParse(input.sourceCandidate)
        : undefined;
    if (parsedSource && !parsedSource.success)
      throw new AgentPlatformError(
        'agent_source_evidence_invalid',
        'Invalid upstream candidate reference'
      );
    const source = parsedSource?.data;
    const assertDerivation = async () => {
      if (!source) return;
      await jobContext?.assertCurrent();
      const sourcePrincipal =
        principal ??
        (jobContext?.readPrincipal ? structuredClone(await jobContext.readPrincipal()) : undefined);
      if (!sourcePrincipal || !this.authorizeDerivation)
        throw new AgentPlatformError(
          'agent_derivation_forbidden',
          'Source authorization is unavailable'
        );
      if (jobOrigin) {
        const initiator =
          sourcePrincipal.kind === 'agent-run' ? sourcePrincipal.initiator : sourcePrincipal;
        const subject = creationSubject(initiator, input.tenantId, input.actor);
        if (
          sourcePrincipal.kind === 'device' ||
          sourcePrincipal.scope.tenantId !== input.tenantId ||
          sourcePrincipal.scope.userId !== input.actor ||
          subject.kind !== jobOrigin.subject.creator.kind ||
          subject.id !== jobOrigin.subject.creator.id ||
          (initiator.kind === 'local-owner' && initiator.deviceId !== jobOrigin.subject.deviceId)
        )
          throw new AgentPlatformError(
            'agent_derivation_forbidden',
            'Current source subject does not match Creator origin'
          );
      }
      const candidate = await this.store.getCandidate(input.tenantId, source.id);
      const original = candidate
        ? await this.store.getAgent(input.tenantId, candidate.agentId)
        : null;
      if (
        !candidate ||
        !original ||
        candidate.candidateDigest !== source.digest ||
        !(await this.authorizeDerivation(
          structuredClone(sourcePrincipal),
          structuredClone(original)
        ))
      )
        throw new AgentPlatformError(
          'agent_derivation_forbidden',
          'Source derivation is not authorized'
        );
      // Read immutable original references after any asynchronous authorization.
      const chain = await readCandidateSourceChain(this.store, input.tenantId, source.id);
      if (chain.candidateDigest !== source.digest)
        throw new AgentPlatformError('agent_source_evidence_invalid', 'Upstream candidate changed');
      if (chain.maxDepth >= 32 || chain.upstream.length >= 127)
        throw new AgentPlatformError(
          'agent_source_evidence_invalid',
          'Derived source exceeds traversal bounds'
        );
      // Source authorization may await another authority. Re-read the original
      // dispatch/current subject before the domain write; this is not a commit fence.
      await execution?.assertCurrent();
      if (jobContext?.readPrincipal) {
        const identityDigest = (value: Principal) =>
          authorizationRequestDigest({
            principal: value,
            action: 'agent.derive',
            resource: {
              type: 'agent',
              id: original.id,
              scope: { tenantId: input.tenantId, userId: input.actor }
            }
          });
        if (identityDigest(await jobContext.readPrincipal()) !== identityDigest(sourcePrincipal))
          throw new AgentPlatformError(
            'agent_derivation_forbidden',
            'Current source identity changed during authorization'
          );
      }
      await jobContext?.assertCurrent();
    };
    const executionEvidence = execution ? structuredClone(execution.evidence) : undefined;
    if (jobContext && (principal || execution || jobContext.purpose !== 'create'))
      throw new AgentPlatformError('agent_creation_identity_invalid', 'Ambiguous creation origin');
    const jobOrigin = jobContext
      ? {
          subject: agentCreationJobSubjectSchema.parse(jobContext.subject),
          source: agentCreationJobSourceSchema.parse(jobContext.source)
        }
      : undefined;
    if (
      jobOrigin &&
      (jobOrigin.subject.scope.tenantId !== input.tenantId ||
        jobOrigin.subject.scope.userId !== input.actor ||
        (jobOrigin.subject.creator.kind === 'local-owner' && !jobOrigin.subject.deviceId))
    )
      throw new AgentPlatformError(
        'agent_creation_identity_invalid',
        'Creator scope does not match'
      );
    if (execution && !principal)
      throw new AgentPlatformError(
        'agent_creation_identity_invalid',
        'Execution principal is required'
      );
    const creator = principal
      ? creationSubject(principal, input.tenantId, input.actor, executionEvidence)
      : (jobOrigin?.subject.creator ?? null);
    await assertDerivation();
    await execution?.assertCurrent();
    await jobContext?.assertCurrent();
    let name: string;
    try {
      name = assetLocalization({ name: input.name, i18n: input.i18n }).name;
    } catch {
      throw new AgentPlatformError('agent_invalid', 'name or i18n is invalid');
    }
    const displayName = localizedText(name).trim();
    if (displayName === '') throw new AgentPlatformError('agent_invalid', 'name is required');
    let spec =
      input.spec !== undefined
        ? parseAuthoringSpec(migrateAssetDocument(input.spec), parseAgentSpec)
        : migrateAssetDocument(defaultAgentSpec(displayName));
    spec = parseAuthoringSpec(
      {
        ...spec,
        metadata: {
          ...spec.metadata,
          ...mergeAssetLocalization(spec.metadata, { i18n: input.i18n })
        }
      },
      parseAgentSpec
    );
    if (!isAgentSpecIdentity(spec))
      throw new AgentPlatformError(
        'agent_invalid',
        `spec identity must be agent.tlaic.io/v1alpha1 / Agent`
      );
    const boundWorkflowId =
      input.boundWorkflowId === undefined
        ? isGraphAgentSpec(spec)
          ? (spec.workflowId ?? null)
          : null
        : input.boundWorkflowId?.trim() || null;
    if (isGraphAgentSpec(spec)) {
      if (boundWorkflowId) spec.workflowId = boundWorkflowId;
      else delete spec.workflowId;
    }
    const fingerprint = fingerprintSpec(spec).digest;
    const createFingerprint = source
      ? authorizationSnapshotDigest({ specification: fingerprint, sourceCandidate: source })
      : fingerprint;
    const key = input.idempotencyKey?.trim() || null;
    validateCreateIdempotency(key, key === null ? null : fingerprint);
    const replay = async (existing: AgentRecord) => {
      await execution?.assertCurrent();
      await jobContext?.assertCurrent();
      if (existing.createdBy !== input.actor)
        throw new AgentPlatformError(
          'agent_creation_identity_invalid',
          'Creation replay belongs to another actor'
        );
      const root = await this.store.getCreationEvidence(input.tenantId, existing.id);
      if (
        root?.schemaVersion === 3 &&
        (!jobOrigin ||
          JSON.stringify(root.source) !== JSON.stringify(jobOrigin.source) ||
          root.deviceId !== jobOrigin.subject.deviceId)
      )
        throw new AgentPlatformError(
          'agent_creation_identity_invalid',
          'Creator origin does not match'
        );
      if (jobOrigin && root && root.schemaVersion !== 3)
        throw new AgentPlatformError(
          'agent_creation_identity_invalid',
          'Creation has a different origin'
        );
      if (creator) {
        if (root && (root.creator.kind !== creator.kind || root.creator.id !== creator.id))
          throw new AgentPlatformError(
            'agent_creation_identity_invalid',
            'Creation replay belongs to another principal'
          );
      }
      await assertDerivation();
      if (existing.createFingerprint !== createFingerprint)
        throw new AgentPlatformError(
          'agent_idempotency_conflict',
          'idempotency key was used with a different specification'
        );
      return { agent: existing, replayed: true };
    };
    if (key !== null) {
      const existing = await this.store.findAgentByIdempotencyKey(input.tenantId, key);
      if (existing) return replay(existing);
    }

    if (boundWorkflowId !== null) {
      // Existence proof up front: a create naming a missing workflow must
      // leave nothing behind, not create an agent bound to a dangling id.
      const workflow = await this.store.getWorkflow(input.tenantId, boundWorkflowId);
      if (!workflow) throw new AgentPlatformError('workflow_not_found', 'workflow not found');
    }
    const avatarRef = normalizeAvatarRef(input.avatarRef);
    const now = this.now();
    const agent: AgentRecord = {
      id: newAgentId(),
      tenantId: input.tenantId,
      ...assetLocalization(spec.metadata),
      name,
      boundWorkflowId,
      avatarRef,
      a2aDisabled: false,
      version: 1,
      idempotencyKey: key,
      createFingerprint: key === null ? null : createFingerprint,
      createdBy: input.actor,
      updatedBy: input.actor,
      createdAt: now,
      updatedAt: now
    };
    const draft: AgentDraftRecord = {
      id: newDraftId(),
      tenantId: input.tenantId,
      agentId: agent.id,
      spec,
      digest: fingerprint,
      version: 1,
      createdBy: input.actor,
      updatedBy: input.actor,
      createdAt: now,
      updatedAt: now
    };
    const document = emptyEditorDocument();
    const editor: DraftEditorDocumentRecord = {
      id: newEditorDocumentId(),
      tenantId: input.tenantId,
      agentId: agent.id,
      draftId: draft.id,
      document,
      viewDigest: editorViewDigest(document),
      viewVersion: 1,
      createdBy: input.actor,
      updatedBy: input.actor,
      createdAt: now,
      updatedAt: now
    };
    try {
      return await this.withDisplayNameLock(input.tenantId, async () => {
        if (key !== null) {
          const existing = await this.store.findAgentByIdempotencyKey(input.tenantId, key);
          if (existing) return replay(existing);
        }
        // Creation name and draft metadata name share one tenant namespace.
        await this.assertDisplayNameAvailable(input.tenantId, displayName);
        const specDisplayName = localizedText(assetLocalization(spec.metadata).name).trim();
        if (specDisplayName && specDisplayName.toLowerCase() !== displayName.toLowerCase())
          await this.assertDisplayNameAvailable(input.tenantId, specDisplayName);
        await execution?.assertCurrent();
        await jobContext?.assertCurrent();
        await assertDerivation();
        await this.store.createAgent(
          agent,
          draft,
          editor,
          principal
            ? newAgentCreationEvidence(agent, draft, principal, executionEvidence)
            : jobOrigin
              ? newAgentJobCreationEvidence(agent, draft, jobOrigin)
              : undefined,
          source
        );
        return { agent, replayed: false };
      });
    } catch (error) {
      if (
        key !== null &&
        error instanceof AgentPlatformError &&
        error.code === 'agent_idempotency_conflict'
      ) {
        const existing = await this.store.findAgentByIdempotencyKey(input.tenantId, key);
        if (existing) return replay(existing);
      }
      throw error;
    }
  }

  async getAgent(tenantId: string, id: string): Promise<AgentRecord> {
    const agent = await this.store.getAgent(tenantId, id);
    if (!agent) throw new AgentPlatformError('agent_not_found', 'agent not found');
    return agent;
  }

  /**
   * Tenant-local display-name uniqueness. The comparison is trim +
   * case-insensitive; the agent itself is excluded for renames. Names come
   * from the live draft metadata (which the list view projects) with the
   * creation row as fallback — one name space, never a second one.
   */
  private async assertDisplayNameAvailable(
    tenantId: string,
    displayName: string,
    excludeAgentId?: string
  ): Promise<void> {
    const normalized = displayName.trim().toLowerCase();
    if (!normalized) return;
    let beforeId: string | undefined;
    for (;;) {
      const page = await this.store.listAgents(tenantId, {
        order: 'id',
        limit: 200,
        ...(beforeId ? { beforeId } : {})
      });
      if (!page.length) break;
      for (const agent of page) {
        if (agent.id === excludeAgentId) continue;
        const existing = await this.displayNameOf(tenantId, agent);
        if (existing.trim().toLowerCase() === normalized)
          throw new AgentPlatformError(
            'agent_name_conflict',
            `Agent name "${displayName.trim()}" is already used by another agent in this tenant`
          );
      }
      if (page.length < 200) break;
      beforeId = page[page.length - 1]!.id;
    }
  }

  /** Draft metadata wins over the creation row: renames live in the draft only. */
  private async displayNameOf(tenantId: string, agent: AgentRecord): Promise<string> {
    try {
      const draft = await this.store.getDraft(tenantId, agent.id);
      if (draft) return localizedText(assetLocalization(draft.spec.metadata).name).trim();
    } catch {
      // A draft that fails to localize still has the creation row name to compare.
    }
    return localizedText(agent.name).trim();
  }

  /** Authorized upstream check is the caller's job; this only reports scope-local rows. */
  async previewDeletion(tenantId: string, agentId: string): Promise<AgentDeletionCounts> {
    await this.getAgent(tenantId, agentId);
    return this.store.previewAgentDeletion(tenantId, agentId);
  }

  /**
   * Delete an agent and its owned history. Tenant-scoped: a foreign tenant
   * observes `agent_not_found` and nothing is removed.
   */
  async deleteAgent(input: {
    tenantId: string;
    agentId: string;
    actor: string;
    reasonCode?: string;
  }): Promise<AgentDeletionSummary> {
    requireValues(input.tenantId, input.agentId, input.actor);
    await this.getAgent(input.tenantId, input.agentId);
    return this.store.deleteAgent(input.tenantId, input.agentId, {
      actor: input.actor,
      reasonCode: input.reasonCode?.trim() || 'agent_deleted'
    });
  }

  /** Changes the display name only; the current name replays without a version bump. */
  async renameAgent(input: {
    tenantId: string;
    agentId: string;
    name: string;
    actor: string;
  }): Promise<AgentRecord> {
    requireValues(input.tenantId, input.agentId, input.actor);
    const name = input.name.trim();
    if (name === '') throw new AgentPlatformError('agent_invalid', 'name is required');
    const agent = await this.getAgent(input.tenantId, input.agentId);
    if (agent.name === name) return agent;
    const next: AgentRecord = {
      ...agent,
      name,
      version: agent.version + 1,
      updatedBy: input.actor,
      updatedAt: this.now()
    };
    await this.store.saveAgent(next, agent.version);
    return next;
  }

  /** Read a prior creation without replaying its write. Ownership remains with the caller. */
  findAgentByCreationKey(tenantId: string, idempotencyKey: string): Promise<AgentRecord | null> {
    return this.store.findAgentByIdempotencyKey(tenantId, idempotencyKey);
  }

  /** Historical evidence only. Callers must perform their existing resource authorization. */
  getCreationEvidence(tenantId: string, agentId: string) {
    return this.store.getCreationEvidence(tenantId, agentId);
  }

  listAgents(tenantId: string, options: AuthoringListOptions = {}): Promise<AgentRecord[]> {
    return this.store.listAgents(tenantId, options);
  }

  async getDraft(tenantId: string, agentId: string): Promise<AgentDraftRecord> {
    await this.getAgent(tenantId, agentId);
    const draft = await this.store.getDraft(tenantId, agentId);
    if (!draft) throw new AgentPlatformError('agent_draft_not_found', 'draft not found');
    return draft;
  }

  /**
   * CAS update: expectedVersion must match; digest re-fingerprinted.
   *
   * T1 unified save: optional `boundWorkflowId` / `avatarRef` carry agent
   * identity changes in the same save. `undefined` leaves a field alone,
   * `null` clears it (unbind). The server re-reads the agent row itself —
   * the client only manages the draft expectedVersion; a concurrent legacy
   * bind that bumped the agent version fails the agent CAS and rolls the
   * whole save back, never a half-updated association. Returns the saved
   * draft; callers re-read the agent for the post-save identity view.
   */
  async updateDraft(input: {
    tenantId: string;
    agentId: string;
    expectedVersion: number;
    spec: unknown;
    actor: string;
    boundWorkflowId?: string | null;
    avatarRef?: string | null;
  }): Promise<AgentDraftRecord> {
    requireValues(input.actor);
    const current = await this.getDraft(input.tenantId, input.agentId);
    assertVersion(input.expectedVersion, current.version);
    const spec = parseAuthoringSpec(migrateAssetDocument(input.spec), parseAgentSpec);
    if (!isAgentSpecIdentity(spec))
      throw new AgentPlatformError(
        'agent_invalid',
        `spec identity must be agent.tlaic.io/v1alpha1 / Agent`
      );
    let nextDisplayName: string;
    try {
      nextDisplayName = localizedText(assetLocalization(spec.metadata).name).trim();
    } catch {
      throw new AgentPlatformError('agent_invalid', 'name or i18n is invalid');
    }
    const wantsAgentUpdate = input.boundWorkflowId !== undefined || input.avatarRef !== undefined;
    const savedAgent = await this.getAgent(input.tenantId, input.agentId);
    if (isGraphAgentSpec(spec)) {
      const workflowId =
        input.boundWorkflowId === undefined ? savedAgent.boundWorkflowId : input.boundWorkflowId;
      if (workflowId) spec.workflowId = workflowId;
      else delete spec.workflowId;
    }
    let nextAgent: AgentRecord | null = null;
    let expectedAgentVersion = 0;
    if (wantsAgentUpdate) {
      const agent = await this.store.getAgent(input.tenantId, input.agentId);
      if (!agent) throw new AgentPlatformError('agent_not_found', 'agent not found');
      const boundWorkflowId =
        input.boundWorkflowId === undefined
          ? agent.boundWorkflowId
          : input.boundWorkflowId?.trim() || null;
      if (boundWorkflowId !== null && boundWorkflowId !== agent.boundWorkflowId) {
        const workflow = await this.store.getWorkflow(input.tenantId, boundWorkflowId);
        if (!workflow) throw new AgentPlatformError('workflow_not_found', 'workflow not found');
      }
      expectedAgentVersion = agent.version;
      nextAgent = {
        ...agent,
        boundWorkflowId,
        avatarRef:
          input.avatarRef === undefined ? agent.avatarRef : normalizeAvatarRef(input.avatarRef),
        version: agent.version + 1,
        updatedBy: input.actor,
        updatedAt: this.now()
      };
    }
    const next: AgentDraftRecord = {
      ...current,
      spec,
      digest: fingerprintSpec(spec).digest,
      version: current.version + 1,
      updatedBy: input.actor,
      updatedAt: this.now()
    };
    return this.withDisplayNameLock(input.tenantId, async () => {
      // Rename uniqueness: draft metadata is the list view's displayed name.
      await this.assertDisplayNameAvailable(input.tenantId, nextDisplayName, input.agentId);
      if (nextAgent)
        await this.store.saveDraftWithAgent(next, current.version, nextAgent, expectedAgentVersion);
      else await this.store.saveDraft(next, current.version);
      return preserveDraftSource(current, next);
    });
  }

  async getEditorDocument(tenantId: string, agentId: string): Promise<DraftEditorDocumentRecord> {
    await this.getAgent(tenantId, agentId);
    const editor = await this.store.getEditorDocument(tenantId, agentId);
    if (!editor)
      throw new AgentPlatformError('agent_editor_document_not_found', 'editor document not found');
    return editor;
  }

  async updateEditorDocument(input: {
    tenantId: string;
    agentId: string;
    expectedViewVersion: number;
    document: EditorDocument;
    actor: string;
  }): Promise<DraftEditorDocumentRecord> {
    requireValues(input.actor);
    const current = await this.getEditorDocument(input.tenantId, input.agentId);
    assertVersion(input.expectedViewVersion, current.viewVersion);
    assertEditorDocument(input.document);
    const document = structuredClone(input.document);
    const next: DraftEditorDocumentRecord = {
      ...current,
      document,
      viewDigest: editorViewDigest(document),
      viewVersion: current.viewVersion + 1,
      updatedBy: input.actor,
      updatedAt: this.now()
    };
    await this.store.saveEditorDocument(next, current.viewVersion);
    return next;
  }

  /** Structural validation report; drafts stay savable with errors present. */
  async validateDraft(tenantId: string, agentId: string): Promise<ValidationIssue[]> {
    const draft = await this.getDraft(tenantId, agentId);
    return validateAgentSpec(draft.spec);
  }

  /**
   * Pin an immutable authoring revision from the current draft. Requires the
   * spec to validate clean (canonical, not just fingerprinted). Revision
   * digest = sha256 over behavior digest + agent binding — the P12b admission
   * chain will extend this with candidate/decision provenance.
   */
  async pinRevision(input: {
    tenantId: string;
    agentId: string;
    actor: string;
  }): Promise<AgentRevisionRecord> {
    requireValues(input.actor);
    const draft = await this.getDraft(input.tenantId, input.agentId);
    let canonical;
    try {
      canonical = canonicalizeSpec(draft.spec);
    } catch {
      throw new AgentPlatformError(
        'agent_spec_not_valid',
        'draft spec has validation errors; resolve them before pinning a revision'
      );
    }
    const revisionDigest = `sha256:${createHash('sha256')
      .update(`${draft.agentId}:${canonical.digest}`, 'utf8')
      .digest('hex')}`;
    const existing = await this.store.listRevisions(input.tenantId, input.agentId, { limit: 200 });
    const duplicate = existing.find((revision) => revision.revisionDigest === revisionDigest);
    if (duplicate) return duplicate;
    const revision: AgentRevisionRecord = {
      id: newRevisionId(),
      tenantId: input.tenantId,
      agentId: input.agentId,
      canonicalSpec: structuredClone(draft.spec),
      behaviorDigest: canonical.digest,
      revisionDigest,
      candidateId: null,
      decisionId: null,
      createdBy: input.actor,
      createdAt: this.now()
    };
    await this.store.insertRevision(revision);
    return revision;
  }

  async getRevision(tenantId: string, id: string): Promise<AgentRevisionRecord> {
    const revision = await this.store.getRevision(tenantId, id);
    if (!revision) throw new AgentPlatformError('agent_revision_not_found', 'revision not found');
    return revision;
  }

  listRevisions(
    tenantId: string,
    agentId: string,
    options: { limit?: number } = {}
  ): Promise<AgentRevisionRecord[]> {
    return this.store.listRevisions(tenantId, agentId, options);
  }
}
