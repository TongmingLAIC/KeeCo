import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { TencentMeetingConnection } from '../index.js';
const fail = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('authorize') }),
  z.strictObject({ action: z.literal('cancel') }),
  z.strictObject({ action: z.literal('disconnect'), connectionId: z.string().uuidv7() }),
  z.strictObject({
    action: z.literal('connect-calendar'),
    username: z.string().max(512),
    password: z.string().max(1024),
    connectionId: z.string().uuidv7().optional()
  }),
  z.strictObject({ action: z.literal('disconnect-calendar'), connectionId: z.string().uuidv7() })
]);
export function mountTencentMeetingConnection(
  app: FastifyInstance,
  resolve: () => TencentMeetingConnection | undefined,
  accountFor: (request: FastifyRequest) => string | undefined
) {
  const connection = () => {
    const value = resolve();
    if (!value) throw fail(503, '腾讯会议连接暂不可用。');
    return value;
  };
  const account = (request: FastifyRequest) => {
    const value = accountFor(request);
    if (!value) throw fail(401, '需要有效账号。');
    return value;
  };
  const path = '/api/v1/connectors/tencent-meeting';
  app.get(path, (request, reply) => {
    reply.header('cache-control', 'no-store');
    return connection().cli.status(account(request));
  });
  app.get(`${path}/calendar`, (request, reply) => {
    reply.header('cache-control', 'no-store');
    return connection().calendar.status(account(request));
  });
  app.get(`${path}/calendar/calendars`, (request, reply) => {
    reply.header('cache-control', 'no-store');
    const input = z.object({ connectionId: z.string().uuidv7() }).safeParse(request.query);
    if (!input.success) throw fail(400, '请选择日历连接。');
    return connection().calendar.calendars(account(request), input.data.connectionId);
  });
  app.post(path, { logLevel: 'silent' }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    let sameOrigin = false;
    try {
      sameOrigin =
        new URL(request.headers.origin ?? '').origin ===
        new URL(`${request.protocol}://${request.host}`).origin;
    } catch {
      /* Missing or malformed origin is not mutation authority. */
    }
    if (!sameOrigin) throw fail(403, '需要有效应用来源。');
    const id = account(request),
      parsed = command.safeParse(request.body);
    if (!parsed.success) throw fail(400, '腾讯会议连接参数无效。');
    const input = parsed.data,
      current = connection();
    switch (input.action) {
      case 'authorize':
        return current.cli.begin(id);
      case 'cancel':
        return current.cli.cancel(id);
      case 'disconnect':
        await current.cli.disconnect(id, input.connectionId);
        return { disconnected: true };
      case 'connect-calendar':
        return current.calendar.connect(
          id,
          { username: input.username, password: input.password },
          input.connectionId
        );
      case 'disconnect-calendar':
        await current.calendar.disconnect(id, input.connectionId);
        return { disconnected: true };
    }
  });
}
