import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  backupSchema,
  boardError,
  commandSchema,
  entityId,
  type WhiteboardService
} from '@keeco/plugins/whiteboard';

export function mountWhiteboards(
  app: FastifyInstance,
  resolve: (
    request: FastifyRequest
  ) => WhiteboardService | undefined | Promise<WhiteboardService | undefined>,
  account: (request: FastifyRequest) => string | undefined,
  authorizeSession: (request: FastifyRequest, sessionId: string) => Promise<void>,
  share?: (
    request: FastifyRequest,
    id: string,
    input: { version: number; ids: string[]; sessionId?: string }
  ) => Promise<unknown>,
  unavailable: (label: string) => Error = (label: string) => boardError(503, label + '暂不可用。')
) {
  const actor = (request: FastifyRequest) => {
    const ownerId = account(request);
    if (!ownerId) throw boardError(401, '本机会话已失效。');
    return { ownerId, source: 'human' as const };
  };
  const service = async (request: FastifyRequest) => {
    const s = await resolve(request);
    if (!s) throw unavailable('白板插件');
    return s;
  };
  const origin = (request: FastifyRequest) => {
    let valid = false;
    try {
      valid =
        Boolean(request.headers.origin) &&
        new URL(request.headers.origin!).origin ===
          new URL(`${request.protocol}://${request.host}`).origin;
    } catch {
      /* invalid origin */
    }
    if (!valid) throw boardError(403, '需要有效应用来源。');
  };
  app.get('/api/v1/whiteboards/capabilities', async (request) => {
    actor(request);
    return { available: Boolean((await resolve(request))?.lifecycle.active) };
  });
  app.get('/api/v1/whiteboards', async (request) => {
    const owner = actor(request);
    return (await service(request)).list(owner);
  });
  app.get('/api/v1/whiteboards/page', async (request) => {
    const input = z
      .strictObject({
        limit: z.coerce.number().int().min(1).max(200).optional(),
        cursor: z.string().max(100).optional()
      })
      .safeParse(request.query);
    if (!input.success) throw boardError(400, '白板分页参数无效。');
    const owner = actor(request);
    return (await service(request)).listPage(owner, {
      ...(input.data.limit === undefined ? {} : { limit: input.data.limit }),
      ...(input.data.cursor === undefined ? {} : { cursor: input.data.cursor })
    });
  });
  app.post('/api/v1/whiteboards/import', { bodyLimit: 12_000_000 }, async (request) => {
    origin(request);
    const owner = actor(request);
    const backup = backupSchema.safeParse(request.body);
    if (!backup.success) throw boardError(400, '白板备份格式无效。');
    return (await service(request)).create(owner, backup.data.title, backup.data.objects);
  });
  app.post('/api/v1/whiteboards', async (request) => {
    origin(request);
    const input = z
      .strictObject({ title: z.string().trim().min(1).max(160) })
      .safeParse(request.body);
    if (!input.success) throw boardError(400, '白板名称无效。');
    const owner = actor(request);
    return (await service(request)).create(owner, input.data.title);
  });
  app.get<{ Params: { id: string } }>('/api/v1/whiteboards/:id', async (request) => {
    const owner = actor(request);
    return (await service(request)).read(owner, request.params.id);
  });
  const selected = z.strictObject({
    version: z.number().int().positive(),
    ids: z.array(entityId).max(2000),
    sessionId: entityId.optional()
  });
  app.post<{ Params: { id: string } }>('/api/v1/whiteboards/:id/export', async (request) => {
    origin(request);
    const input = selected.parse(request.body);
    const owner = actor(request);
    return (await service(request)).selection(
      owner,
      request.params.id,
      input.version,
      input.ids,
      'whiteboard.export',
      async (board) => board
    );
  });
  app.post<{ Params: { id: string } }>('/api/v1/whiteboards/:id/share', async (request, reply) => {
    origin(request);
    actor(request);
    const input = selected.parse(request.body);
    if (input.sessionId) await authorizeSession(request, input.sessionId);
    if (!share) throw boardError(503, '当前宿主暂不支持白板图片分享。');
    try {
      await service(request);
      return await share(request, request.params.id, {
        version: input.version,
        ids: input.ids,
        ...(input.sessionId ? { sessionId: input.sessionId } : {})
      });
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'whiteboard_lifecycle_unavailable'
      )
        return reply.code(503).send({
          error: {
            code: 'WHITEBOARD_UNAVAILABLE',
            message: '白板插件暂不可用，请在插件设置中重试。',
            requestId: request.id
          }
        });
      throw error;
    }
  });
  app.post<{ Params: { id: string } }>(
    '/api/v1/whiteboards/:id',
    { bodyLimit: 3_000_000 },
    async (request) => {
      origin(request);
      const owner = actor(request);
      const command = commandSchema.safeParse(request.body);
      if (!command.success) throw boardError(400, '白板操作参数无效。');
      if (command.data.action === 'scope') await authorizeSession(request, command.data.sessionId);
      return (await service(request)).command(owner, request.params.id, command.data);
    }
  );
}
