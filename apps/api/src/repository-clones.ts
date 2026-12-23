import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  repositoryCloneRequestSchema,
  repositoryProjectCloneRequestSchema,
  repositoryConnectionSchema,
  repositoryCloneRecoverSchema,
  projectIdSchema
} from '@keeco/contracts';
import {
  ConnectionError,
  ConnectorInvokeError,
  type ConnectionOperations
} from '@keeco/connections';
import { ProjectError, type ProjectActor } from '@keeco/session';
import type { LocalRepositoryClones } from '@keeco/plugins/composition/libraries/workspace/repositories';
import { z } from 'zod';

/** Mounted only with an actual host owner; the host chooses the destination contract. */
export function registerRepositoryCloneRoutes(
  app: FastifyInstance,
  connections: ConnectionOperations,
  clones: Pick<LocalRepositoryClones, 'list' | 'get' | 'cancel'> &
    Partial<Pick<LocalRepositoryClones, 'reviewRecovery' | 'recover'>>,
  mode: 'local' | 'project' = 'local'
) {
  const actor = (request: FastifyRequest, write = false): ProjectActor => {
    const user = request.sessionPrincipal?.user;
    const owner =
      mode === 'local'
        ? request.localActor
        : user
          ? { tenantId: user.tenantId, userId: user.id }
          : undefined;
    if (
      !owner ||
      (write &&
        (mode === 'local' || request.headers.origin !== undefined) &&
        request.headers.origin !== `${request.protocol}://${request.host}`)
    )
      throw new ProjectError('project_denied', '当前无法操作此仓库克隆任务。');
    return owner;
  };
  const use =
    (action: (request: FastifyRequest) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: import('fastify').FastifyReply) => {
      reply.header('cache-control', 'private, no-store');
      try {
        return await action(request);
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply.code(400).send({
            error: {
              code: 'repository_clone_invalid',
              message: '请检查仓库、名称和保存位置。'
            }
          });
        if (error instanceof ProjectError)
          return reply
            .code(
              error.code === 'project_conflict' ? 409 : error.code === 'project_denied' ? 403 : 503
            )
            .send({ error: { code: error.code, message: error.message } });
        if (error instanceof ConnectionError || error instanceof ConnectorInvokeError)
          return reply
            .code(
              error.code === 'connector_scope_insufficient' ||
                error.code === 'connector_unauthorized' ||
                error.code === 'repository_access_denied'
                ? 403
                : 409
            )
            .send({ error: { code: error.code, message: error.message } });
        return reply.code(503).send({
          error: {
            code: 'repository_clone_unavailable',
            message: '无法确认克隆结果，请先查看任务状态并核对已有项目。'
          }
        });
      }
    };
  app.get(
    '/api/v1/repository-clones',
    use(async (request) => ({ clones: await clones.list(actor(request)) }))
  );
  app.get(
    '/api/v1/repository-clones/:id',
    use(async (request) => ({
      clone: await clones.get(
        actor(request),
        z.object({ id: projectIdSchema }).parse(request.params).id
      )
    }))
  );
  app.post(
    '/api/v1/repository-clones/:id/cancel',
    use(async (request) => ({
      clone: await clones.cancel(
        actor(request, true),
        z.object({ id: projectIdSchema }).parse(request.params).id
      )
    }))
  );
  app.post(
    '/api/v1/repository-clones',
    use(async (request) => {
      const owner = actor(request, true);
      const operation = mode === 'local' ? 'clone' : 'clone-project';
      const { provider, connectionId, ...input } = repositoryConnectionSchema
        .extend(
          mode === 'local'
            ? repositoryCloneRequestSchema.shape
            : repositoryProjectCloneRequestSchema.shape
        )
        .strict()
        .parse(request.body);
      return connections.invoke(
        owner.tenantId,
        owner.userId,
        { connectorId: provider, connectionId, operations: [operation] },
        operation,
        'name' in input
          ? {
              owner: input.owner,
              repo: input.repo,
              projectName: input.name,
              commandKey: input.commandKey
            }
          : input
      );
    })
  );
  if (mode === 'project' || (clones.reviewRecovery && clones.recover)) {
    for (const action of ['recovery-review', 'recover'] as const) {
      app.post(
        `/api/v1/repository-clones/:id/${action}`,
        use(async (request) => {
          const owner = actor(request, true);
          const { id } = z.object({ id: projectIdSchema }).parse(request.params);
          const input =
            action === 'recover'
              ? repositoryCloneRecoverSchema.omit({ jobId: true }).parse(request.body)
              : z.strictObject({}).parse(request.body);
          const job = await clones.get(owner, id);
          const operation = action === 'recover' ? 'recover-clone' : 'review-clone-recovery';
          return connections.invoke(
            owner.tenantId,
            owner.userId,
            { connectorId: job.provider, connectionId: job.connectionId, operations: [operation] },
            operation,
            { ...input, jobId: id }
          );
        })
      );
    }
  }
}
