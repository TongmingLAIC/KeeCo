import {
  debugPlanDigest,
  debugRevisionDigest,
  debugTriggersOf,
  newWorkflowDebugRevisionId,
  WORKFLOW_DEBUG_TTL_MS,
  type WorkflowDebugRuntimeRevisionRecord
} from './workflow-debug.js';
import {
  newWorkflowSnapshotId,
  type WorkflowAuthoringSnapshotRecord
} from './workflow-lifecycle.js';
import { canonicalizeWorkflowSpec, parseWorkflowSpec, type WorkflowSpec } from './workflow-spec.js';
import { editorViewDigest, emptyEditorDocument } from './authoring.js';
import type { AgentPlatformStore } from './store.js';
import { AgentPlatformError } from './types.js';
import { workflowPluginClosure } from './workflow-lifecycle-service.js';

/**
 * Workflow debug compile service. Legacy endpoints:
 * `POST …/debug-snapshots` mints a purpose='debug' snapshot of the current
 * draft; `POST …/debug-snapshots/runtime-revisions` compiles the pinned
 * snapshot into a debug runtime revision (real digests, 24h TTL, manual/http
 * triggers). Compile binds to the snapshot's pinned spec — a draft that moved
 * on after snapshotting does not leak into the compile. Triggering a debug
 * execution needs the P05 executor and is not served here.
 */
export class WorkflowDebugService {
  constructor(
    private readonly store: AgentPlatformStore,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Mint (or replay) a debug snapshot of the current draft + editor view. */
  async createDebugSnapshot(input: {
    tenantId: string;
    workflowId: string;
    actor: string;
  }): Promise<{ snapshot: WorkflowAuthoringSnapshotRecord; created: boolean }> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const workflow = await this.store.getWorkflow(input.tenantId, input.workflowId);
    if (!workflow) throw new AgentPlatformError('workflow_not_found', 'workflow not found');
    const draft = await this.store.getWorkflowDraft(input.tenantId, input.workflowId);
    if (!draft) throw new AgentPlatformError('workflow_draft_not_found', 'draft not found');
    let canonical;
    try {
      canonical = canonicalizeWorkflowSpec(draft.spec);
    } catch {
      throw new AgentPlatformError(
        'agent_spec_not_valid',
        'draft spec has validation errors; resolve them before snapshotting'
      );
    }
    const editor = await this.store.getWorkflowEditorDocument(input.tenantId, input.workflowId);
    const viewDigest = editor ? editor.viewDigest : editorViewDigest(emptyEditorDocument());

    const existing = await this.store.findWorkflowSnapshot(
      input.tenantId,
      input.workflowId,
      'debug',
      canonical.digest,
      viewDigest
    );
    if (existing) return { snapshot: existing, created: false };
    const snapshot: WorkflowAuthoringSnapshotRecord = {
      id: newWorkflowSnapshotId(),
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      purpose: 'debug',
      behaviorDigest: canonical.digest,
      viewDigest,
      canonicalSpec: structuredClone(draft.spec),
      createdBy: input.actor.trim(),
      createdAt: this.now()
    };
    await this.store.insertWorkflowSnapshot(snapshot);
    return { snapshot, created: true };
  }

  /**
   * Compile a debug runtime revision from a pinned snapshot. Idempotent by
   * revision digest: recompiling an unchanged snapshot replays the same row.
   */
  async compileDebugRuntimeRevision(input: {
    tenantId: string;
    workflowId: string;
    snapshotId: string;
    environmentId?: string;
    candidateId?: string;
    actor: string;
  }): Promise<{ revision: WorkflowDebugRuntimeRevisionRecord; created: boolean }> {
    if (input.actor.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const workflow = await this.store.getWorkflow(input.tenantId, input.workflowId);
    if (!workflow) throw new AgentPlatformError('workflow_not_found', 'workflow not found');
    const snapshot = await this.store.getWorkflowSnapshot(input.tenantId, input.snapshotId);
    if (!snapshot || snapshot.workflowId !== input.workflowId)
      throw new AgentPlatformError('workflow_snapshot_not_found', 'snapshot not found');
    if (snapshot.canonicalSpec === undefined || snapshot.canonicalSpec === null)
      throw new AgentPlatformError(
        'agent_version_conflict',
        'snapshot predates spec pinning; create a fresh snapshot before compiling'
      );
    const spec = snapshot.canonicalSpec as WorkflowSpec;
    const candidateId = input.candidateId?.trim() || undefined;
    let pluginResolutionDigests: string[] = [];
    if (spec.pluginBindings.length > 0 || candidateId) {
      const candidate = candidateId
        ? await this.store.getWorkflowCandidate(input.tenantId, candidateId)
        : null;
      if (
        !candidate ||
        candidate.workflowId !== input.workflowId ||
        candidate.behaviorDigest !== snapshot.behaviorDigest ||
        canonicalizeWorkflowSpec(parseWorkflowSpec(candidate.canonicalSpec)).digest !==
          snapshot.behaviorDigest
      )
        throw new AgentPlatformError(
          'agent_version_conflict',
          'Debug plugins require a candidate matching the pinned snapshot.'
        );
      const closure = await workflowPluginClosure(this.store, candidate);
      if (closure.reasonCode)
        throw new AgentPlatformError('plugin_resolution_binding_conflict', closure.reasonCode);
      pluginResolutionDigests = closure.digests;
    }
    const triggers = debugTriggersOf(spec);
    const environmentId = input.environmentId?.trim() ?? '';
    const planDigest = debugPlanDigest(snapshot.behaviorDigest, triggers);
    const revisionDigest = debugRevisionDigest({
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      snapshotId: snapshot.id,
      behaviorDigest: snapshot.behaviorDigest,
      planDigest,
      environmentId,
      ...(candidateId ? { candidateId, pluginResolutionDigests } : {})
    });
    const existing = await this.store.findWorkflowDebugRevisionByDigest(
      input.tenantId,
      revisionDigest
    );
    if (existing) return { revision: existing, created: false };
    const createdAt = this.now();
    const revision: WorkflowDebugRuntimeRevisionRecord = {
      id: newWorkflowDebugRevisionId(),
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      snapshotId: snapshot.id,
      behaviorDigest: snapshot.behaviorDigest,
      revisionDigest,
      planDigest,
      triggers,
      environmentId,
      ...(candidateId ? { candidateId, pluginResolutionDigests } : {}),
      createdBy: input.actor.trim(),
      createdAt,
      expiresAt: new Date(createdAt.getTime() + WORKFLOW_DEBUG_TTL_MS)
    };
    await this.store.insertWorkflowDebugRevision(revision);
    return { revision, created: true };
  }

  async getDebugRuntimeRevision(
    tenantId: string,
    id: string
  ): Promise<WorkflowDebugRuntimeRevisionRecord> {
    const revision = await this.store.getWorkflowDebugRevision(tenantId, id);
    if (!revision)
      throw new AgentPlatformError(
        'workflow_runtime_revision_not_found',
        'debug runtime revision not found'
      );
    return revision;
  }
}
