import { draftModelCatalogIds, type DraftModelCatalog } from './draft-model-catalog.js';
import { workflowGraphSummary, workflowPublication } from './workflow-catalog.js';
import { assetLocalization } from '@keeco/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AgentPlatformError,
  isDebugRevisionExpired,
  type AgentRecord,
  type EditorDocument,
  type WorkflowAdmissionDecisionRecord,
  type WorkflowAuthoringService,
  type WorkflowAuthoringSnapshotRecord,
  type WorkflowCandidateRecord,
  type WorkflowDebugService,
  type WorkflowDebugRuntimeRevisionRecord,
  type WorkflowDebugTrigger,
  type WorkflowDraftRecord,
  type WorkflowEditorDocumentRecord,
  type WorkflowLifecycleService,
  type WorkflowProductionReleaseRecord,
  type WorkflowRecord,
  type WorkflowReleaseRevocationRecord,
  type WorkflowRevisionRecord,
  type WorkflowRuntimeRevisionRecord,
  type WorkflowValidationEvidenceRecord,
  type WorkflowAuthorizationModeController
} from '@keeco/agent-platform';

/**
 * Workflow authoring + production REST surface (P12c batches 2, 4 and 5).
 * Paths/methods/body shapes follow the legacy frontend contract
 * (`workflow.ts` + the agent-side `bound-workflow` pair in
 * `agentLifecycle.ts`): queries are GET with `?workflowId=`, mutations are
 * POST. Session-guarded and tenant-scoped. Digests and CAS versions
 * round-trip verbatim so the editor can optimistic-lock.
 *
 * Deliberately out of scope (legacy endpoints not yet served):
 * the build surface (construction-runs).
 * Those arrive with the workflow build batch.
 */

export interface WorkflowRouteActor {
  readonly tenantId: string;
  readonly userId: string;
  /** Interim P01 role mapping (catalog-admin role set) for operator-only
   *  mutations such as the platform authorization mode. */
  readonly admin: boolean;
}

export interface WorkflowRouteOptions {
  modelPins?: DraftModelCatalog;
  service: WorkflowAuthoringService;
  lifecycle: WorkflowLifecycleService;
  debug: WorkflowDebugService;
  authorizationMode: WorkflowAuthorizationModeController;
  listApprovers?: (actor: WorkflowRouteActor) => Promise<WorkflowApprover[]>;
  /** Must prove admission before enqueueing. An absent executor refuses execution. */
  executions?: WorkflowDebugExecutionPort;
  /** Per-workflow execution tallies for the list view. Absent leaves `usage`
   *  unset, which the client renders as "尚未接入". */
  usage?: (
    tenantId: string,
    workflowIds: readonly string[]
  ) => Promise<Map<string, { total: number; failed: number; active: number }>>;
  ownerOnly?: boolean;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => WorkflowRouteActor | Promise<WorkflowRouteActor>;
}

export interface WorkflowApprover {
  id: string;
  email: string;
  displayName: string;
}

export interface WorkflowDebugExecutionPort {
  create(input: {
    actor: WorkflowRouteActor;
    revision: WorkflowDebugRuntimeRevisionRecord;
    trigger: WorkflowDebugTrigger;
    payload: unknown;
    deliveryKey?: string;
  }): Promise<{ executionId: string; created: boolean }>;
}

const ERROR_STATUS: Record<string, number> = {
  workflow_not_found: 404,
  workflow_draft_not_found: 404,
  workflow_editor_document_not_found: 404,
  workflow_revision_not_found: 404,
  workflow_snapshot_not_found: 404,
  workflow_debug_revision_not_found: 404,
  workflow_debug_revision_expired: 422,
  workflow_debug_trigger_not_admissible: 422,
  workflow_candidate_not_found: 404,
  workflow_decision_not_found: 404,
  workflow_release_not_found: 404,
  workflow_runtime_revision_not_found: 404,
  agent_not_found: 404,
  agent_invalid: 400,
  workflow_import_invalid: 400,
  workflow_authorization_mode_invalid: 400,
  agent_version_conflict: 409,
  agent_idempotency_conflict: 409,
  agent_spec_not_valid: 422,
  agent_approval_required: 422,
  agent_approval_revoked: 422,
  agent_release_revoked: 409,
  plugin_resolution_binding_conflict: 409
};

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): boolean {
  if (!(error instanceof AgentPlatformError)) return false;
  fail(reply, request, ERROR_STATUS[error.code] ?? 500, error.code, error.message);
  return true;
}

/** P14/F06 runtime admission codes (WorkflowAuthorityError) → HTTP status. */
const DEBUG_ADMISSION_STATUS: Record<string, number> = {
  workflow_runtime_unavailable: 503,
  workflow_execution_idempotency_conflict: 409,
  agent_installation_not_found: 404,
  agent_release_revoked: 409,
  agent_graph_unsupported: 422,
  workflow_node_kind_unsupported: 422,
  model_dependency_unavailable: 422,
  workflow_input_invalid: 422,
  workflow_node_input_invalid: 422,
  workflow_node_output_invalid: 422,
  workflow_admission_failed: 500
};

/** Legacy projection: the row name is authoritative (Rename owns it, CAS-guarded);
 *  description/tags still come from the current draft metadata. */
function toWorkflowView(workflow: WorkflowRecord, draft: WorkflowDraftRecord | null) {
  return {
    id: workflow.id,
    ...assetLocalization(draft?.spec.metadata),
    name: workflow.name,

    ...(draft && draft.spec.metadata.tags.length > 0 ? { tags: draft.spec.metadata.tags } : {}),
    version: workflow.version,
    createdBy: workflow.createdBy,
    updatedBy: workflow.updatedBy,
    updatedAt: workflow.updatedAt.toISOString()
  };
}

function toDraftView(draft: WorkflowDraftRecord) {
  return {
    id: draft.id,
    workflowId: draft.workflowId,
    spec: draft.spec,
    digest: draft.digest,
    version: draft.version
  };
}

function toEditorView(editor: WorkflowEditorDocumentRecord) {
  return {
    id: editor.id,
    workflowId: editor.workflowId,
    draftId: editor.draftId,
    document: editor.document,
    viewDigest: editor.viewDigest,
    viewVersion: editor.viewVersion
  };
}

function toRevisionView(revision: WorkflowRevisionRecord) {
  return {
    id: revision.id,
    workflowId: revision.workflowId,
    // Legacy production-revision shape carries `digest`; keep both aliases.
    digest: revision.revisionDigest,
    behaviorDigest: revision.behaviorDigest,
    revisionDigest: revision.revisionDigest,
    candidateId: revision.candidateId,
    decisionId: revision.decisionId,
    createdBy: revision.createdBy,
    createdAt: revision.createdAt.toISOString()
  };
}

function toSnapshotView(snapshot: WorkflowAuthoringSnapshotRecord) {
  return {
    id: snapshot.id,
    workflowId: snapshot.workflowId,
    purpose: snapshot.purpose,
    behaviorDigest: snapshot.behaviorDigest,
    viewDigest: snapshot.viewDigest
  };
}

function toCandidateView(candidate: WorkflowCandidateRecord) {
  return {
    id: candidate.id,
    workflowId: candidate.workflowId,
    workflowAuthoringSnapshotId: candidate.snapshotId,
    candidateDigest: candidate.candidateDigest,
    compilerVersion: candidate.compilerVersion,
    schemaVersion: candidate.schemaVersion,
    requiredSuites: candidate.requiredSuites,
    createdBy: candidate.createdBy,
    createdAt: candidate.createdAt.toISOString()
  };
}

function toEvidenceView(evidence: WorkflowValidationEvidenceRecord) {
  return {
    id: evidence.id,
    workflowId: evidence.workflowId,
    candidateId: evidence.candidateId,
    candidateDigest: evidence.candidateDigest,
    suite: evidence.suite,
    result: evidence.result,
    reasonCodes: evidence.reasonCodes,
    findings: evidence.findings,
    evidenceDigest: evidence.evidenceDigest,
    createdAt: evidence.createdAt.toISOString()
  };
}

function toDecisionView(decision: WorkflowAdmissionDecisionRecord) {
  return {
    id: decision.id,
    workflowId: decision.workflowId,
    candidateId: decision.candidateId,
    candidateDigest: decision.candidateDigest,
    outcome: decision.outcome,
    reasonCodes: decision.reasonCodes,
    decisionDigest: decision.decisionDigest,
    ...(decision.supersedesDecisionId
      ? { supersedesDecisionId: decision.supersedesDecisionId }
      : {}),
    createdAt: decision.createdAt.toISOString()
  };
}

function toReleaseView(
  release: WorkflowProductionReleaseRecord,
  revocation: WorkflowReleaseRevocationRecord | null
) {
  return {
    id: release.id,
    workflowId: release.workflowId,
    revisionId: release.revisionId,
    revisionDigest: release.revisionDigest,
    channel: release.channel,
    releaseNotes: release.releaseNotes,
    i18n: release.i18n,
    rolloutConstraints: release.rolloutConstraints,
    createdBy: release.createdBy,
    createdAt: release.createdAt.toISOString(),
    revoked: revocation !== null,
    ...(revocation
      ? {
          revocationId: revocation.id,
          revocationReasonCode: revocation.reasonCode,
          revokedBy: revocation.createdBy,
          revokedAt: revocation.createdAt.toISOString()
        }
      : {})
  };
}

function toRuntimeRevisionView(revision: WorkflowRuntimeRevisionRecord) {
  return {
    id: revision.id,
    workflowId: revision.workflowId,
    workflowReleaseId: revision.releaseId,
    workflowRevisionId: revision.revisionId,
    workflowRevisionDigest: revision.revisionDigest,
    deploymentRevisionId: revision.deploymentRevisionId,
    deploymentRevisionDigest: revision.deploymentRevisionDigest,
    workflowPlanDigest: revision.planDigest,
    pluginResolutionDigests: revision.pluginResolutionDigests,
    revisionDigest: revision.runtimeRevisionDigest,
    createdAt: revision.createdAt.toISOString()
  };
}

function toPublicationView(
  release: WorkflowProductionReleaseRecord,
  runtimeRevision: WorkflowRuntimeRevisionRecord
) {
  return {
    release: toReleaseView(release, null),
    deploymentRevision: {
      id: runtimeRevision.deploymentRevisionId,
      workflowId: runtimeRevision.workflowId,
      workflowReleaseId: runtimeRevision.releaseId,
      workflowRevisionId: runtimeRevision.revisionId,
      workflowRevisionDigest: runtimeRevision.revisionDigest,
      workflowPlanDigest: runtimeRevision.planDigest,
      revisionDigest: runtimeRevision.deploymentRevisionDigest
    },
    runtimeRevision: toRuntimeRevisionView(runtimeRevision),
    runtimeCompositionRevisionId: runtimeRevision.compositionRevisionId,
    runtimeCompositionRevisionDigest: runtimeRevision.compositionRevisionDigest
  };
}

function toAgentView(agent: AgentRecord) {
  return {
    id: agent.id,
    name: agent.name,
    ...(agent.boundWorkflowId ? { boundWorkflowId: agent.boundWorkflowId } : {}),
    version: agent.version,
    createdBy: agent.createdBy,
    updatedBy: agent.updatedBy
  };
}

function workflowIdOf(request: FastifyRequest): string {
  const query = request.query as Record<string, string | undefined>;
  const workflowId = query['workflowId']?.trim();
  if (!workflowId) throw new AgentPlatformError('agent_invalid', 'workflowId query is required');
  return workflowId;
}

function agentIdOf(request: FastifyRequest): string {
  const query = request.query as Record<string, string | undefined>;
  const agentId = query['agentId']?.trim();
  if (!agentId) throw new AgentPlatformError('agent_invalid', 'agentId query is required');
  return agentId;
}

export function registerWorkflowRoutes(app: FastifyInstance, options: WorkflowRouteOptions): void {
  const { service, lifecycle, debug, authorizationMode, resolveActor } = options;

  // A narrow authoring directory, not the administration/usage projection.
  // Decisions still recheck workspace.access and the node's declared approvers.
  app.get('/api/v1/workflows/approvers', async (request, reply) => {
    const who = await resolveActor(request);
    if (!(await options.authorize(who, 'agent.manage')))
      return fail(
        reply,
        request,
        403,
        'workflow_unauthorized',
        'Workflow management permission required'
      );
    if (!options.listApprovers)
      return fail(
        reply,
        request,
        501,
        'host_capability_unavailable',
        'Workflow approver directory is unavailable'
      );
    const rows = await options.listApprovers(who);
    const members = [];
    for (const row of rows) {
      if (await options.authorize({ tenantId: who.tenantId, userId: row.id }, 'workspace.access'))
        members.push({
          id: row.id,
          email: row.email,
          displayName: row.displayName,
          status: 'active'
        });
    }
    return { members };
  });

  const authorizationModeView = () => ({
    mode: authorizationMode.current(),
    scope: 'platform_runtime' as const,
    persistent: false
  });

  // Platform-level posture (legacy GET/POST /workflows/authorization-mode):
  // read is member-scoped; updates are operator-only and never persisted.
  app.get('/api/v1/workflows/authorization-mode', async (request) => {
    await resolveActor(request);
    return authorizationModeView();
  });

  app.post('/api/v1/workflows/authorization-mode', async (request, reply) => {
    const who = await resolveActor(request);
    if (!who.admin) {
      return fail(reply, request, 403, 'workflow_unauthorized', 'Tenant admin scope required');
    }
    const body = (request.body ?? {}) as { mode?: unknown };
    try {
      if (typeof body.mode !== 'string')
        throw new AgentPlatformError(
          'workflow_authorization_mode_invalid',
          'Workflow authorization mode must be observe or enforce.'
        );
      authorizationMode.set(body.mode);
      return authorizationModeView();
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows', async (request) => {
    const who = await resolveActor(request);
    const workflows = await service.listWorkflows(who.tenantId, {
      limit: 200,
      ...(options.ownerOnly ? { createdBy: who.userId } : {})
    });
    const usage =
      options.usage && workflows.length > 0
        ? await options.usage(
            who.tenantId,
            workflows.map((workflow) => workflow.id)
          )
        : undefined;
    const views = [];
    for (const workflow of workflows) {
      const draft = await service.getDraft(who.tenantId, workflow.id).catch(() => null);
      const publication = await workflowPublication(lifecycle, workflow);
      const workflowUsage = usage?.get(workflow.id);
      views.push({
        ...toWorkflowView(workflow, draft),
        ...publication,
        ...(draft ? { graph: workflowGraphSummary(draft) } : {}),
        ...(workflowUsage ? { usage: workflowUsage } : {})
      });
    }
    return views;
  });

  app.post('/api/v1/workflows', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as {
      name?: import('@keeco/contracts').AssetText;
      i18n?: import('@keeco/contracts').AssetI18n;
      spec?: unknown;
      idempotencyKey?: string;
    };
    try {
      const { workflow, replayed } = await service.createWorkflow({
        tenantId: who.tenantId,
        name: body.name ?? '',
        ...(body.i18n !== undefined ? { i18n: body.i18n } : {}),
        actor: who.userId,
        ...(body.spec !== undefined ? { spec: body.spec } : {}),
        ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {})
      });
      const draft = await service.getDraft(who.tenantId, workflow.id).catch(() => null);
      return reply.code(replayed ? 200 : 201).send(toWorkflowView(workflow, draft));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/workflows/imports', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as {
      name?: import('@keeco/contracts').AssetText;
      i18n?: import('@keeco/contracts').AssetI18n;
      source?: unknown;
    };
    try {
      if (typeof body.name !== 'string' || body.source === undefined)
        throw new AgentPlatformError('agent_invalid', 'name and source are required');
      const result = await service.importWorkflow({
        tenantId: who.tenantId,
        name: body.name,
        actor: who.userId,
        source: body.source
      });
      const workflow = result.workflow
        ? toWorkflowView(
            result.workflow,
            await service.getDraft(who.tenantId, result.workflow.id).catch(() => null)
          )
        : undefined;
      return reply.code(result.status === 'imported' ? 201 : 200).send({
        status: result.status,
        ...(workflow ? { workflow } : {}),
        diagnosticCodes: result.diagnosticCodes,
        resolutionItems: result.resolutionItems
      });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows/detail', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const workflowId = workflowIdOf(request);
      const workflow = await service.getWorkflow(who.tenantId, workflowId);
      const draft = await service.getDraft(who.tenantId, workflowId).catch(() => null);
      return toWorkflowView(workflow, draft);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/workflows/rename', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { expectedVersion?: number; name?: string };
    try {
      if (typeof body.expectedVersion !== 'number' || typeof body.name !== 'string')
        throw new AgentPlatformError('agent_invalid', 'expectedVersion and name are required');
      const workflow = await service.renameWorkflow({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        expectedVersion: body.expectedVersion,
        name: body.name,
        actor: who.userId
      });
      const draft = await service.getDraft(who.tenantId, workflow.id).catch(() => null);
      return toWorkflowView(workflow, draft);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows/draft', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const draft = await service.getDraft(who.tenantId, workflowIdOf(request));
      return {
        ...toDraftView(draft),
        ...(await draftModelCatalogIds(
          options.modelPins,
          who.tenantId,
          draft.spec.dependencyRequirements
        ))
      };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/workflows/draft/save', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { expectedVersion?: number; spec?: unknown };
    try {
      if (typeof body.expectedVersion !== 'number')
        throw new AgentPlatformError('agent_invalid', 'expectedVersion is required');
      const draft = await service.saveDraft({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        expectedVersion: body.expectedVersion,
        spec: body.spec,
        actor: who.userId
      });
      return toDraftView(draft);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows/editor-document', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      return toEditorView(await service.getEditorDocument(who.tenantId, workflowIdOf(request)));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/workflows/editor-document/save', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { expectedVersion?: number; document?: EditorDocument };
    try {
      if (typeof body.expectedVersion !== 'number' || body.document === undefined)
        throw new AgentPlatformError('agent_invalid', 'expectedVersion and document are required');
      const editor = await service.saveEditorDocument({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        expectedViewVersion: body.expectedVersion,
        document: body.document,
        actor: who.userId
      });
      return toEditorView(editor);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows/draft/validation', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const issues = await service.validateDraft(who.tenantId, workflowIdOf(request));
      return { issues };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows/revisions', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const workflowId = workflowIdOf(request);
      await service.getWorkflow(who.tenantId, workflowId);
      const revisions = await service.listRevisions(who.tenantId, workflowId, { limit: 200 });
      return revisions.map(toRevisionView);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows/revisions/detail', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    try {
      const revisionId = query['revisionId']?.trim();
      if (!revisionId) throw new AgentPlatformError('agent_invalid', 'revisionId is required');
      const revision = await service.getRevision(who.tenantId, revisionId);
      return { ...toRevisionView(revision), canonicalSpec: revision.canonicalSpec };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/workflows/revisions/pin', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const revision = await service.pinRevision({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        actor: who.userId
      });
      return reply.code(201).send(toRevisionView(revision));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  // Legacy agent → workflow binding pair (agentLifecycle.ts). The agent row
  // carries the pointer, but the workflow service owns the pair because a
  // bind must prove the target workflow exists inside the same tenant.
  app.post('/api/v1/agents/bound-workflow/upsert', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { workflowId?: string };
    try {
      const workflowId = body.workflowId?.trim();
      if (!workflowId) throw new AgentPlatformError('agent_invalid', 'workflowId is required');
      const agent = await service.bindWorkflow({
        tenantId: who.tenantId,
        agentId: agentIdOf(request),
        workflowId,
        actor: who.userId
      });
      return toAgentView(agent);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agents/bound-workflow/delete', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const agent = await service.unbindWorkflow({
        tenantId: who.tenantId,
        agentId: agentIdOf(request),
        actor: who.userId
      });
      return toAgentView(agent);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  // ---- P12c batch 4: workflow production chain (legacy workflow.ts) ----

  app.post('/api/v1/workflows/candidates', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const { snapshot, candidate, created } = await lifecycle.createCandidate({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        actor: who.userId
      });
      return reply.code(created ? 201 : 200).send({
        snapshot: toSnapshotView(snapshot),
        candidate: toCandidateView(candidate),
        created
      });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/workflows/candidates/validations', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    const body = (request.body ?? {}) as {
      suite?: string;
      result?: 'passed' | 'failed' | 'inconclusive';
      reasonCodes?: string[];
      findings?: {
        code: string;
        path: string;
        expected: string;
        actual: string;
        message?: string;
      }[];
    };
    try {
      const candidateId = query['candidateId']?.trim();
      if (!candidateId) throw new AgentPlatformError('agent_invalid', 'candidateId is required');
      const evidence = await lifecycle.recordValidation({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        candidateId,
        actor: who.userId,
        ...(body.suite !== undefined ? { suite: body.suite } : {}),
        ...(body.result !== undefined ? { result: body.result } : {}),
        ...(body.reasonCodes !== undefined ? { reasonCodes: body.reasonCodes } : {}),
        ...(body.findings !== undefined ? { findings: body.findings } : {})
      });
      return evidence.map(toEvidenceView);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/workflows/candidates/admission-decisions', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    try {
      const candidateId = query['candidateId']?.trim();
      if (!candidateId) throw new AgentPlatformError('agent_invalid', 'candidateId is required');
      const { decision, revision } = await lifecycle.admitCandidate({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        candidateId,
        actor: who.userId
      });
      return reply.code(201).send({
        decision: toDecisionView(decision),
        ...(revision ? { revision: toRevisionView(revision) } : {})
      });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post(
    '/api/v1/workflows/candidates/admission-decisions/revocations',
    async (request, reply) => {
      const who = await resolveActor(request);
      const query = request.query as Record<string, string | undefined>;
      const body = (request.body ?? {}) as { reasonCodes?: string[] };
      try {
        const candidateId = query['candidateId']?.trim();
        const decisionId = query['decisionId']?.trim();
        if (!candidateId || !decisionId)
          throw new AgentPlatformError('agent_invalid', 'candidateId and decisionId are required');
        const decision = await lifecycle.revokeAdmission({
          tenantId: who.tenantId,
          workflowId: workflowIdOf(request),
          candidateId,
          decisionId,
          reasonCodes: body.reasonCodes ?? [],
          actor: who.userId
        });
        return toDecisionView(decision);
      } catch (error) {
        if (sendError(error, request, reply)) return reply;
        throw error;
      }
    }
  );

  app.post('/api/v1/workflows/releases', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as {
      revisionId?: string;
      channel?: 'stable' | 'beta' | 'canary';
      releaseNotes?: string;
      i18n?: import('@keeco/contracts').AssetI18n | undefined;
      rolloutConstraints?: string[];
      environmentId?: string;
      executionMode?: 'auto' | 'sandbox' | 'platform' | 'external';
      providerId?: string;
      externalRouteRef?: string;
    };
    try {
      if (
        typeof body.revisionId !== 'string' ||
        body.channel === undefined ||
        typeof body.environmentId !== 'string'
      )
        throw new AgentPlatformError(
          'agent_invalid',
          'revisionId, channel and environmentId are required'
        );
      const { release, runtimeRevision, replayed } = await lifecycle.publishRelease({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        revisionId: body.revisionId,
        channel: body.channel,
        environmentId: body.environmentId,
        actor: who.userId,
        ...(body.i18n !== undefined ? { i18n: body.i18n } : {}),
        ...(body.releaseNotes !== undefined ? { releaseNotes: body.releaseNotes } : {}),
        ...(body.rolloutConstraints !== undefined
          ? { rolloutConstraints: body.rolloutConstraints }
          : {}),
        ...(body.executionMode !== undefined ? { executionMode: body.executionMode } : {}),
        ...(body.providerId !== undefined ? { providerId: body.providerId } : {}),
        ...(body.externalRouteRef !== undefined ? { externalRouteRef: body.externalRouteRef } : {})
      });
      return reply.code(replayed ? 200 : 201).send(toPublicationView(release, runtimeRevision));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows/releases', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const workflowId = workflowIdOf(request);
      await service.getWorkflow(who.tenantId, workflowId);
      const releases = await lifecycle.listReleases(who.tenantId, workflowId);
      const views = [];
      for (const release of releases) {
        const revocation = await lifecycle.getRevocationForRelease(who.tenantId, release.id);
        const runtime = await lifecycle.getRuntimeRevisionForRelease(who.tenantId, release.id);
        views.push({
          ...toReleaseView(release, revocation),
          ...(runtime ? { runtimeRevisionId: runtime.id } : {})
        });
      }
      return views;
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/workflows/releases/revocations', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    const body = (request.body ?? {}) as { reasonCode?: string };
    try {
      const releaseId = query['releaseId']?.trim();
      if (!releaseId) throw new AgentPlatformError('agent_invalid', 'releaseId is required');
      const { revocation } = await lifecycle.revokeRelease({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        releaseId,
        reasonCode: body.reasonCode ?? '',
        actor: who.userId
      });
      return {
        id: revocation.id,
        workflowId: revocation.workflowId,
        releaseId: revocation.releaseId,
        reasonCode: revocation.reasonCode
      };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows/runtime-revisions/detail', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    try {
      const runtimeRevisionId = query['workflowRuntimeRevisionId']?.trim();
      if (!runtimeRevisionId)
        throw new AgentPlatformError('agent_invalid', 'workflowRuntimeRevisionId is required');
      const revision = await lifecycle.getRuntimeRevision(who.tenantId, runtimeRevisionId);
      return toRuntimeRevisionView(revision);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  // ---- P12c batch 5: debug snapshots + compile (legacy workflow.ts) ----
  // Debug execution triggering (`…/debug-runtime-revisions/executions`)
  // landed in P19 batch 26 below as a real tracked-row admission.

  app.post('/api/v1/workflows/debug-snapshots', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const { snapshot, created } = await debug.createDebugSnapshot({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        actor: who.userId
      });
      return reply.code(created ? 201 : 200).send(toSnapshotView(snapshot));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/workflows/debug-snapshots/runtime-revisions', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    const body = (request.body ?? {}) as { environmentId?: string; candidateId?: string };
    try {
      const snapshotId = query['workflowAuthoringSnapshotId']?.trim();
      if (!snapshotId)
        throw new AgentPlatformError('agent_invalid', 'workflowAuthoringSnapshotId is required');
      const { revision, created } = await debug.compileDebugRuntimeRevision({
        tenantId: who.tenantId,
        workflowId: workflowIdOf(request),
        snapshotId,
        actor: who.userId,
        ...(typeof body.candidateId === 'string' ? { candidateId: body.candidateId } : {}),
        ...(body.environmentId !== undefined ? { environmentId: body.environmentId } : {})
      });
      return reply.code(created ? 201 : 200).send({
        id: revision.id,
        workflowId: revision.workflowId,
        workflowAuthoringSnapshotId: revision.snapshotId,
        behaviorDigest: revision.behaviorDigest,
        revisionDigest: revision.revisionDigest,
        workflowPlanDigest: revision.planDigest,
        triggers: revision.triggers,
        expiresAt: revision.expiresAt.toISOString()
      });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  // ---- P19 batch 26 → P14/F06: debug execution admission (legacy workflow.ts) ----
  // Admitting a debug execution verifies the revision (exists, not expired,
  // trigger admissible), seals the trigger payload into the execution row
  // (0160 `input` — the authoritative graph input the runtime loads), and
  // proves the revision executable
  // (plan compilation, fail-closed node admission, live model pins) BEFORE
  // the row exists. The row stays 'pending' until the runtime's drain claims
  // it into the run ledger. Hosts without an executor refuse the request.
  app.post('/api/v1/workflows/debug-runtime-revisions/executions', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    const body = (request.body ?? {}) as {
      triggerId?: string;
      kind?: string;
      deliveryKey?: string;
      payload?: unknown;
    };
    try {
      const workflowId = workflowIdOf(request);
      const revisionId = query['workflowDebugRuntimeRevisionId']?.trim();
      if (!revisionId)
        throw new AgentPlatformError('agent_invalid', 'workflowDebugRuntimeRevisionId is required');
      if (body.payload === undefined)
        throw new AgentPlatformError('agent_invalid', 'payload is required');
      if (
        body.deliveryKey !== undefined &&
        (typeof body.deliveryKey !== 'string' || body.deliveryKey.length > 512)
      )
        throw new AgentPlatformError(
          'agent_invalid',
          'deliveryKey must be a string of at most 512 characters'
        );
      const revision = await debug.getDebugRuntimeRevision(who.tenantId, revisionId);
      if (revision.workflowId !== workflowId)
        throw new AgentPlatformError(
          'workflow_debug_revision_not_found',
          'debug revision not found'
        );
      if (isDebugRevisionExpired(revision, new Date()))
        throw new AgentPlatformError(
          'workflow_debug_revision_expired',
          'debug runtime revision TTL has passed; recompile before triggering'
        );
      const requestedTriggerId = body.triggerId?.trim() ?? '';
      const trigger =
        requestedTriggerId === ''
          ? revision.triggers[0]!
          : revision.triggers.find((entry) => entry.triggerId === requestedTriggerId);
      if (!trigger)
        throw new AgentPlatformError(
          'workflow_debug_trigger_not_admissible',
          'trigger is not admissible for this debug runtime revision'
        );
      if (body.kind !== undefined && body.kind.trim() !== '' && body.kind.trim() !== trigger.kind)
        throw new AgentPlatformError(
          'workflow_debug_trigger_not_admissible',
          'trigger kind does not match the admissible trigger'
        );

      if (!options.executions)
        return fail(
          reply,
          request,
          501,
          'host_capability_unavailable',
          'Workflow execution is unavailable'
        );
      let execution: { executionId: string; created: boolean };
      try {
        execution = await options.executions.create({
          actor: who,
          revision,
          trigger,
          payload: body.payload,
          ...(body.deliveryKey !== undefined ? { deliveryKey: body.deliveryKey } : {})
        });
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const status = typeof code === 'string' ? DEBUG_ADMISSION_STATUS[code] : undefined;
        if (status !== undefined && typeof code === 'string')
          return fail(
            reply,
            request,
            status,
            code,
            error instanceof Error ? error.message : 'debug execution admission refused'
          );
        throw error;
      }
      return reply.code(execution.created ? 201 : 200).send({
        executionId: execution.executionId,
        workflowDebugRuntimeRevisionId: revision.id,
        runtimeRevisionDigest: revision.revisionDigest,
        workflowPlanDigest: revision.planDigest,
        created: execution.created
      });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });
}
