import { requestAccountTodos } from '@keeco/plugins/todos/remote';
import {
  accountResourceRoute,
  requestAccountResource,
  type AccountResourceRouteContext
} from '@keeco/plugins/enterprise-link/flow';
import { mobileAccountTodoSchema } from '@keeco/contracts';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { OutboundCredentialPort, AccountConnections } from '@keeco/identity';

/** The trusted local host owns the remote address and credential. The UI can
 * select only an existing connection and an explicitly supported resource-use operation. */
export function registerLocalAccountResources(
  app: FastifyInstance,
  deps: {
    requireActive(): void;
    links: AccountConnections;
    credentials: OutboundCredentialPort;
    actor(request: FastifyRequest): { ownerId?: string } | null;
    fetchImpl?: typeof fetch;
  }
) {
  app.post('/api/v1/account/resources/todos', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (request.headers.origin !== `${request.protocol}://${request.host}`)
      return reply.code(403).send();
    const body = mobileAccountTodoSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ error: { code: 'todo_invalid', message: '待办请求无效。' } });
    deps.requireActive();
    const result = await requestAccountTodos(
      { ...deps, owner: async () => deps.actor(request)?.ownerId ?? null },
      body.data
    );
    if (
      result &&
      typeof result === 'object' &&
      'ok' in result &&
      result.ok === false &&
      'status' in result
    )
      return reply.code(Number(result.status)).send({ error: result });
    return result;
  });
  mountHostRoutes(app, [accountResourceRoute], {
    context(request): AccountResourceRouteContext {
      const owner = async () => deps.actor(request)?.ownerId ?? null;
      if (!deps.actor(request)?.ownerId)
        throw new RouteError(401, 'unauthenticated', '没有有效会话');
      deps.requireActive();
      return { request: (command) => requestAccountResource({ ...deps, owner }, command) };
    },
    invalid: () => new RouteError(400, 'invalid_resource_request', '资源请求格式无效。'),
    failure(error) {
      throw error;
    },
    refusal: (error) => ({ error: { code: error.code, message: error.message } })
  });
}
