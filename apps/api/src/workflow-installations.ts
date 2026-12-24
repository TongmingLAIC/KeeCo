import { personalDataOwnerId } from '@keeco/identity/portable';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  AgentPlatformError,
  type WorkflowInstallationActor,
  type WorkflowInstallationService
} from '@keeco/agent-platform';
import { z } from 'zod';

const id = z.string().trim().min(1).max(256);
const params = z.strictObject({ id });
const install = z.strictObject({ workflowId: id, releaseId: id });
const version = z.number().int().positive().max(2147483646);
const update = z.strictObject({ releaseId: id, expectedVersion: version });
const remove = z.strictObject({ expectedVersion: version });
const page = z.strictObject({
  cursor: id.optional(),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  includeRemoved: z.enum(['true', 'false']).optional()
});
const status: Record<string, number> = {
  agent_invalid: 400,
  workflow_installation_not_found: 404,
  workflow_release_not_found: 404,
  workflow_runtime_revision_not_found: 404,
  workflow_installation_conflict: 409,
  workflow_installation_removed: 409,
  workflow_installation_not_authorized: 403,
  agent_release_revoked: 409,
  agent_binding_drift: 409
};

/** Account comes only from the host identity adapter. No account/tenant selection in request bodies. */
export function registerWorkflowInstallationRoutes(
  app: FastifyInstance,
  options: {
    service: WorkflowInstallationService;
    resolveActor(request: FastifyRequest): Promise<WorkflowInstallationActor | null>;
  }
) {
  const handle =
    (
      run: (
        actor: WorkflowInstallationActor,
        request: FastifyRequest,
        reply: FastifyReply
      ) => Promise<unknown>
    ) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const actor = await options.resolveActor(request);
        if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
        return await run(actor, request, reply);
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply.code(400).send({ error: { code: 'invalid_request' } });
        if (error instanceof AgentPlatformError && status[error.code])
          return reply.code(status[error.code]!).send({ error: { code: error.code } });
        throw error;
      }
    };
  app.get(
    '/api/self/v1/workflow-installations',
    handle(async (actor, request) => {
      const query = page.parse(request.query);
      const rows = await options.service.list(personalDataOwnerId(actor), {
        limit: query.pageSize + 1,
        ...(query.cursor ? { beforeId: query.cursor } : {}),
        includeRemoved: query.includeRemoved === 'true'
      });
      const data = rows.slice(0, query.pageSize);
      return { data, nextCursor: rows.length > query.pageSize ? data.at(-1)!.id : null };
    })
  );
  app.get(
    '/api/self/v1/workflow-installations/:id',
    handle((actor, request) =>
      options.service.get(personalDataOwnerId(actor), params.parse(request.params).id)
    )
  );
  app.post(
    '/api/self/v1/workflow-installations',
    handle(async (actor, request, reply) => {
      const body = install.parse(request.body);
      const row = await options.service.install(actor, body.workflowId, body.releaseId);
      return reply.code(201).send(row);
    })
  );
  app.post(
    '/api/self/v1/workflow-installations/:id/run-contract',
    handle((actor, request) =>
      options.service.runContract(
        actor,
        params.parse(request.params).id,
        remove.parse(request.body).expectedVersion
      )
    )
  );
  app.post(
    '/api/self/v1/workflow-installations/:id/update',
    handle((actor, request) => {
      const body = update.parse(request.body);
      return options.service.update(
        actor,
        params.parse(request.params).id,
        body.expectedVersion,
        body.releaseId
      );
    })
  );
  app.post(
    '/api/self/v1/workflow-installations/:id/remove',
    handle((actor, request) => {
      const body = remove.parse(request.body);
      return options.service.remove(
        personalDataOwnerId(actor),
        params.parse(request.params).id,
        body.expectedVersion
      );
    })
  );
}
