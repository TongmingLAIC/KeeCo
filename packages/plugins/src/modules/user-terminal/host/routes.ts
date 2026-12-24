import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  terminalCreateSchema,
  terminalTargetSchema,
  terminalOperationSchema
} from '@keeco/contracts';
import { UserTerminalError, type UserTerminalService, type TerminalActor } from '../index.js';

/** Only cookie-authenticated human local accounts; never bearer/model execution routes. */
export function registerUserTerminalRoutes(
  app: FastifyInstance,
  service: () => UserTerminalService | undefined,
  actorFor: (request: FastifyRequest) => TerminalActor | null
) {
  const actor = (request: FastifyRequest): TerminalActor => {
    const current = actorFor(request);
    if (!current?.ownerId)
      throw Object.assign(new Error('Local owner required'), { statusCode: 401 });
    return current;
  };
  const use =
    (
      run: (
        request: FastifyRequest,
        user: TerminalActor,
        terminals: UserTerminalService
      ) => Promise<unknown>
    ) =>
    async (request: FastifyRequest, reply: import('fastify').FastifyReply) => {
      reply.header('cache-control', 'no-store');
      try {
        const user = actor(request);
        const terminals = service();
        if (!terminals)
          throw new UserTerminalError('terminal_unavailable', '当前环境未提供本机终端。', 503);
        return await run(request, user, terminals);
      } catch (error) {
        if (!(error instanceof UserTerminalError) && !(error instanceof z.ZodError))
          request.log.error({ err: error }, 'User terminal operation failed');
        const status =
          error instanceof UserTerminalError
            ? error.status
            : error instanceof z.ZodError
              ? 400
              : 403;
        return reply.code(status).send({
          error: {
            code: error instanceof UserTerminalError ? error.code : 'terminal_request_refused',
            message:
              error instanceof UserTerminalError
                ? error.message
                : '终端操作未完成，请检查资源权限或宿主状态。'
          }
        });
      }
    };
  app.get(
    '/api/v1/user-terminals/environment',
    use((req, user, terminals) =>
      terminals.environment(user, terminalTargetSchema.parse(req.query))
    )
  );
  app.get(
    '/api/v1/user-terminals',
    use((req, user, terminals) => terminals.list(user, terminalTargetSchema.parse(req.query)))
  );
  app.post(
    '/api/v1/user-terminals',
    { bodyLimit: 16384 },
    use((req, user, terminals) => terminals.create(user, terminalCreateSchema.parse(req.body)))
  );
  app.post(
    '/api/v1/user-terminals/:id',
    { bodyLimit: 100000 },
    use((req, user, terminals) =>
      terminals.operate(
        user,
        z.uuid().parse((req.params as { id: string }).id),
        terminalOperationSchema.parse(req.body)
      )
    )
  );
}
