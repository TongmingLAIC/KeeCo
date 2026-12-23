import { assetLocalization } from '@keeco/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  WorkflowAuthoringService,
  WorkflowDraftRecord,
  WorkflowLifecycleService,
  WorkflowRecord
} from '@keeco/agent-platform';
import { z } from 'zod';

type Actor = { tenantId: string; userId: string };
export interface WorkflowCatalogOptions {
  service?: WorkflowAuthoringService;
  lifecycle?: WorkflowLifecycleService;
  resolveActor(request: FastifyRequest): Actor | null | Promise<Actor | null>;
  /** Verified live resource members of the same account, never client-selected scopes. */
  resolveActors?(request: FastifyRequest): Promise<Actor[]>;
  canManage(actor: Actor): Promise<boolean>;
  canUse?(actor: Actor): Promise<boolean>;
}

const querySchema = z
  .object({
    tid: z.string().optional(),
    cursor: z.string().min(1).max(1024).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).default(50)
  })
  .strict();
const cursorSchema = z
  .object({ version: z.literal(1), beforeId: z.string().min(1).max(256) })
  .strict();

export async function workflowPublication(
  lifecycle: WorkflowLifecycleService,
  workflow: WorkflowRecord
) {
  const releases = await lifecycle.listReleases(workflow.tenantId, workflow.id);
  releases.sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id)
  );
  for (const release of releases) {
    if (!(await lifecycle.getRevocationForRelease(workflow.tenantId, release.id))) {
      return {
        releaseStatus: release.channel,
        latestRelease: {
          id: release.id,
          channel: release.channel,
          createdAt: release.createdAt.toISOString(),
          releaseNotes: release.releaseNotes
        }
      };
    }
  }
  return {
    releaseStatus: releases.length ? ('revoked' as const) : ('not_released' as const),
    latestRelease: null
  };
}

export function workflowGraphSummary(draft: WorkflowDraftRecord) {
  const kinds = new Map<string, number>();
  for (const { kind } of draft.spec.graph.nodes) kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  return {
    nodeCount: draft.spec.graph.nodes.length,
    kinds: [...kinds].map(([kind, count]) => ({ kind, count }))
  };
}

/** Read projection only. Publication is not installation or execution permission. */
export function registerWorkflowCatalogRoutes(
  app: FastifyInstance,
  options: WorkflowCatalogOptions
) {
  app.get('/api/self/v1/workflows', async (request, reply) => {
    const actor = await options.resolveActor(request);
    if (!actor)
      return reply
        .code(401)
        .send({ error: { code: 'authentication_required', message: '请先登录。' } });
    if (!options.service || !options.lifecycle)
      return reply.code(501).send({
        error: { code: 'host_capability_unavailable', message: '此宿主尚未装配工作流目录。' }
      });
    let query: z.infer<typeof querySchema>;
    let beforeId: string | undefined;
    try {
      query = querySchema.parse(request.query);
      if (query.cursor)
        beforeId = cursorSchema.parse(
          JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'))
        ).beforeId;
    } catch {
      return reply.code(400).send({
        error: { code: 'workflow_catalog_query_invalid', message: '工作流目录分页参数无效。' }
      });
    }
    // Resolve access on every page. A cursor never conveys membership or permission.
    const actors = options.resolveActors ? await options.resolveActors(request) : [actor];
    const found = new Map<string, { workflow: WorkflowRecord; actor: Actor; canUse: boolean }>();
    for (const resourceActor of actors) {
      const canManage = await options.canManage(resourceActor);
      const canUse = options.canUse ? await options.canUse(resourceActor) : true;
      const resources = await options.service.listWorkflows(resourceActor.tenantId, {
        limit: query.pageSize + 1,
        order: 'id',
        ...(beforeId ? { beforeId } : {}),
        ...(!canManage ? { createdBy: resourceActor.userId } : {})
      });
      for (const workflow of resources) {
        // If legacy membership data has several subjects in one tenant,
        // retain the actual author for the installability projection.
        if (!found.has(workflow.id) || resourceActor.userId === workflow.createdBy)
          found.set(workflow.id, { workflow, actor: resourceActor, canUse });
      }
    }
    const rows = [...found.values()].sort((left, right) =>
      right.workflow.id.localeCompare(left.workflow.id)
    );
    const page = rows.slice(0, query.pageSize);
    const data = [];
    for (const { workflow, actor: resourceActor, canUse } of page) {
      const draft = await options.service.getDraft(workflow.tenantId, workflow.id);
      const publication = await workflowPublication(options.lifecycle, workflow);
      data.push({
        id: workflow.id,
        ...assetLocalization(draft.spec.metadata),
        name: workflow.name,
        tags: draft.spec.metadata.tags,
        version: workflow.version,
        createdBy: workflow.createdBy,
        updatedBy: workflow.updatedBy,
        updatedAt: workflow.updatedAt.toISOString(),
        ...publication,
        installable:
          canUse &&
          workflow.createdBy === resourceActor.userId &&
          publication.latestRelease !== null,
        graph: workflowGraphSummary(draft)
      });
    }
    const last = page.at(-1);
    const nextCursor =
      rows.length > query.pageSize && last
        ? Buffer.from(JSON.stringify({ version: 1, beforeId: last.workflow.id })).toString(
            'base64url'
          )
        : null;
    return { data, nextCursor };
  });
}
