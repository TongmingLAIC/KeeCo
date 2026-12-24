import { draftModelCatalogIds, type DraftModelCatalog } from './draft-model-catalog.js';
import {} from '@keeco/contracts';
import { assetLocalization } from '@keeco/contracts';
import type { Principal } from '@keeco/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AgentPlatformError,
  type AgentAuthoringService,
  type AgentDraftRecord,
  type AgentRecord,
  type AgentRevisionRecord,
  type DraftEditorDocumentRecord,
  type EditorDocument
} from '@keeco/agent-platform';

/**
 * Agent authoring REST surface. Path/method/body shapes follow
 * the legacy frontend contract (`agentLifecycle.ts`): queries are GET with
 * `?agentId=`, mutations are POST (…/update, …/pin). Session-guarded and
 * tenant-scoped — authoring is a member capability, no admin role. Digests
 * and CAS versions round-trip verbatim so the editor can optimistic-lock.
 */

export interface AgentPlatformActor {
  readonly tenantId: string;
  readonly userId: string;
}

export interface AgentPlatformRouteOptions {
  localFiles?: import('./local-resource-directory.js').LocalResourceView;
  modelPins?: DraftModelCatalog;
  service: AgentAuthoringService;
  publicationStatuses?: (
    tenantId: string,
    agentIds: string[]
  ) => Promise<ReadonlyMap<string, { releaseStatus: string; publishedAt: string }>>;
  resolveActor: (request: FastifyRequest) => AgentPlatformActor | Promise<AgentPlatformActor>;
  /** Host-resolved identity; never read a principal or ownership claim from the body. */
  creationPrincipalOf?: (request: FastifyRequest) => Principal | null | Promise<Principal | null>;
}

const ERROR_STATUS: Record<string, number> = {
  agent_creation_identity_invalid: 403,
  agent_creation_evidence_invalid: 409,
  agent_source_evidence_invalid: 409,
  agent_derivation_forbidden: 403,
  agent_not_found: 404,
  agent_draft_not_found: 404,
  agent_editor_document_not_found: 404,
  agent_revision_not_found: 404,
  workflow_not_found: 404,
  agent_invalid: 400,
  agent_version_conflict: 409,
  agent_idempotency_conflict: 409,
  agent_name_conflict: 409,
  agent_spec_not_valid: 422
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

/** Legacy projection: name/description come from the current draft metadata. */
function toAgentView(agent: AgentRecord, draft: AgentDraftRecord | null) {
  return {
    id: agent.id,
    name: agent.name,
    ...assetLocalization(draft?.spec.metadata),

    ...(agent.boundWorkflowId ? { boundWorkflowId: agent.boundWorkflowId } : {}),
    ...(agent.avatarRef ? { avatarRef: agent.avatarRef } : {}),
    // T7 runtime A2A switch — always present (false is meaningful), unlike
    // the optional identity fields above.
    a2aEnabled: !agent.a2aDisabled,
    version: agent.version,
    createdBy: agent.createdBy,
    updatedBy: agent.updatedBy
  };
}

function toDraftView(draft: AgentDraftRecord) {
  return {
    id: draft.id,
    agentId: draft.agentId,
    spec: draft.spec,
    digest: draft.digest,
    version: draft.version
  };
}

function toEditorView(editor: DraftEditorDocumentRecord) {
  return {
    id: editor.id,
    agentId: editor.agentId,
    draftId: editor.draftId,
    document: editor.document,
    viewDigest: editor.viewDigest,
    viewVersion: editor.viewVersion
  };
}

function toRevisionView(revision: AgentRevisionRecord) {
  return {
    id: revision.id,
    agentId: revision.agentId,
    behaviorDigest: revision.behaviorDigest,
    revisionDigest: revision.revisionDigest,
    candidateId: revision.candidateId,
    decisionId: revision.decisionId,
    createdBy: revision.createdBy,
    createdAt: revision.createdAt.toISOString()
  };
}

function agentIdOf(request: FastifyRequest): string {
  const query = request.query as Record<string, string | undefined>;
  const agentId = query['agentId']?.trim();
  if (!agentId) throw new AgentPlatformError('agent_invalid', 'agentId query is required');
  return agentId;
}

export function registerAgentPlatformRoutes(
  app: FastifyInstance,
  options: AgentPlatformRouteOptions
): void {
  const { service, resolveActor } = options;
  const assertLocalDraft = async (who: AgentPlatformActor, agentId: string) => {
    const disk = (await options.localFiles?.(who))?.get(agentId);
    if (disk && (disk.state === 'missing' || disk.state === 'invalid'))
      throw new AgentPlatformError('agent_draft_not_found', '本机智能体草稿文件不可用。');
  };

  app.get('/api/v1/agents', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as { mine?: string; beforeId?: string };
    if (
      query.beforeId !== undefined &&
      (query.mine !== 'true' ||
        typeof query.beforeId !== 'string' ||
        !query.beforeId.length ||
        query.beforeId.length > 256)
    )
      return fail(reply, request, 400, 'agent_invalid', 'Invalid authored agent cursor');
    const files = await options.localFiles?.(who);
    const agents = (
      await service.listAgents(
        who.tenantId,
        query.mine === 'true'
          ? {
              createdBy: who.userId,
              order: 'id',
              limit: 100,
              ...(query.beforeId ? { beforeId: query.beforeId } : {})
            }
          : { limit: 200 }
      )
    ).filter((agent) => !files?.has(agent.id) || files.get(agent.id)?.state === 'available');
    const publication = await options.publicationStatuses?.(
      who.tenantId,
      agents.map(({ id }) => id)
    );
    const views = [];
    for (const agent of agents) {
      const draft = await service.getDraft(who.tenantId, agent.id).catch(() => null);
      const disk = files?.get(agent.id);
      views.push({
        ...toAgentView(agent, draft),
        ...publication?.get(agent.id),
        ...(disk ? { localPath: disk.path } : {})
      });
    }
    return views;
  });

  app.post('/api/v1/agents', async (request, reply) => {
    const who = await resolveActor(request);
    const principal = await options.creationPrincipalOf?.(request);
    if (options.creationPrincipalOf && !principal)
      return fail(
        reply,
        request,
        503,
        'agent_creation_identity_unavailable',
        'Creation identity is unavailable'
      );
    const body = (request.body ?? {}) as {
      name?: import('@keeco/contracts').AssetText;
      i18n?: import('@keeco/contracts').AssetI18n;
      spec?: unknown;
      idempotencyKey?: string;
      boundWorkflowId?: string | null;
      avatarRef?: string | null;
      sourceCandidate?: { id: string; digest: string };
    };
    try {
      const { agent, replayed } = await service.createAgent(
        {
          tenantId: who.tenantId,
          name: body.name ?? '',
          ...(body.i18n !== undefined ? { i18n: body.i18n } : {}),
          actor: who.userId,
          ...(body.spec !== undefined ? { spec: body.spec } : {}),
          ...(body.idempotencyKey !== undefined ? { idempotencyKey: body.idempotencyKey } : {}),
          ...(body.boundWorkflowId !== undefined ? { boundWorkflowId: body.boundWorkflowId } : {}),
          ...(body.avatarRef !== undefined ? { avatarRef: body.avatarRef } : {}),
          ...(body.sourceCandidate !== undefined ? { sourceCandidate: body.sourceCandidate } : {})
        },
        principal ?? undefined
      );
      const draft = await service.getDraft(who.tenantId, agent.id).catch(() => null);
      return reply.code(replayed ? 200 : 201).send(toAgentView(agent, draft));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/deletion-preview', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      return await service.previewDeletion(who.tenantId, agentIdOf(request));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.delete('/api/v1/agents', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    try {
      const agentId = agentIdOf(request);
      const preview = await service.previewDeletion(who.tenantId, agentId);
      if (query['confirm'] !== 'true')
        return fail(
          reply,
          request,
          409,
          'agent_deletion_confirmation_required',
          `Deleting this agent removes ${preview.releases} release(s) and ${preview.installations} installation(s); resend with confirm=true`
        );
      const summary = await service.deleteAgent({
        tenantId: who.tenantId,
        agentId,
        actor: who.userId,
        reasonCode: 'agent_deleted'
      });
      return { deleted: true, agentId, ...summary };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/detail', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const agentId = agentIdOf(request);
      const agent = await service.getAgent(who.tenantId, agentId);
      const draft = await service.getDraft(who.tenantId, agentId).catch(() => null);
      return toAgentView(agent, draft);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/draft', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const agentId = agentIdOf(request);
      await assertLocalDraft(who, agentId);
      const draft = await service.getDraft(who.tenantId, agentId);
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

  app.post('/api/v1/agents/draft/update', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as {
      expectedVersion?: number;
      spec?: unknown;
      boundWorkflowId?: string | null;
      avatarRef?: string | null;
    };
    try {
      if (typeof body.expectedVersion !== 'number')
        throw new AgentPlatformError('agent_invalid', 'expectedVersion is required');
      const agentId = agentIdOf(request);
      await assertLocalDraft(who, agentId);
      const draft = await service.updateDraft({
        tenantId: who.tenantId,
        agentId,
        expectedVersion: body.expectedVersion,
        spec: body.spec,
        actor: who.userId,
        ...(body.boundWorkflowId !== undefined ? { boundWorkflowId: body.boundWorkflowId } : {}),
        ...(body.avatarRef !== undefined ? { avatarRef: body.avatarRef } : {})
      });
      // T1: the saved agent view rides along so the studio can reset its
      // pending binding/avatar state from the authoritative row.
      const agent = await service.getAgent(who.tenantId, draft.agentId);
      return { ...toDraftView(draft), agent: toAgentView(agent, draft) };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/draft/editor-document', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      return toEditorView(await service.getEditorDocument(who.tenantId, agentIdOf(request)));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agents/draft/editor-document/update', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { expectedVersion?: number; document?: EditorDocument };
    try {
      if (typeof body.expectedVersion !== 'number' || body.document === undefined)
        throw new AgentPlatformError('agent_invalid', 'expectedVersion and document are required');
      const editor = await service.updateEditorDocument({
        tenantId: who.tenantId,
        agentId: agentIdOf(request),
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

  app.get('/api/v1/agents/draft/validation', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const issues = await service.validateDraft(who.tenantId, agentIdOf(request));
      return { issues };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/revisions', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const agentId = agentIdOf(request);
      await service.getAgent(who.tenantId, agentId);
      const revisions = await service.listRevisions(who.tenantId, agentId, { limit: 200 });
      return revisions.map(toRevisionView);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/revisions/detail', async (request, reply) => {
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

  app.post('/api/v1/agents/revisions/pin', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { agentId?: string };
    try {
      const agentId = body.agentId?.trim();
      if (!agentId) throw new AgentPlatformError('agent_invalid', 'agentId is required');
      const revision = await service.pinRevision({
        tenantId: who.tenantId,
        agentId,
        actor: who.userId
      });
      return reply.code(201).send(toRevisionView(revision));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });
}
