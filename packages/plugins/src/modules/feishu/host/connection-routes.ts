import { PluginUnavailableError } from '../../../libraries/unavailable.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  calendarCallbackPage,
  type FeishuAuth
} from '../capabilities/collaboration.integration.js';
import { feishuDomainOperations } from '../capabilities/collaboration.integration.js';
const fail = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });
const personalScopes = new Set([
  'offline_access',
  'calendar:calendar:read',
  'calendar:calendar.event:read',
  'calendar:calendar.event:update',
  'calendar:calendar.event:delete',
  'calendar:calendar:readonly',
  'calendar:calendar',
  ...feishuDomainOperations
    .filter((operation) => !operation.appOnly)
    .map((operation) => operation.scope)
]);
const command = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('configure'),
    clientId: z.string(),
    clientSecret: z.string()
  }),
  z
    .strictObject({
      action: z.literal('authorize'),
      connectionId: z.string().uuidv7().optional(),
      requestedScopes: z
        .array(z.string().refine((scope) => personalScopes.has(scope)))
        .max(personalScopes.size)
        .optional()
    })
    .refine((v) => !v.requestedScopes?.length || !!v.connectionId),
  z.strictObject({ action: z.literal('cancel') }),
  z.strictObject({ action: z.literal('disconnect'), connectionId: z.string().uuidv7() })
]);
export function mountFeishuConnection(
  app: FastifyInstance,
  resolve: (request?: FastifyRequest) => FeishuAuth | undefined | Promise<FeishuAuth | undefined>,
  accountFor: (request: FastifyRequest) => string | undefined
) {
  const connection = async (request?: FastifyRequest) => {
    const current = await resolve(request);
    if (!current) throw new PluginUnavailableError('飞书');
    return current;
  };
  const account = (request: FastifyRequest) => {
    const id = accountFor(request);
    if (!id) throw fail(401, '需要有效账号。');
    return id;
  };
  app.get('/api/v1/connectors/feishu', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const id = account(request);
    return (await connection(request)).status(id);
  });
  app.get('/api/v1/connectors/feishu/calendars', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const input = z.object({ connectionId: z.string().uuidv7() }).safeParse(request.query);
    if (!input.success) throw fail(400, '请选择飞书连接。');
    const id = account(request);
    return (await connection(request)).calendars(id, input.data.connectionId);
  });
  app.post('/api/v1/connectors/feishu', { logLevel: 'silent' }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    let sameOrigin = false;
    try {
      const origin = new URL(request.headers.origin ?? '');
      sameOrigin =
        origin.host === request.headers.host && ['http:', 'https:'].includes(origin.protocol);
    } catch {
      // Missing or malformed Origin is not mutation authority.
    }
    if (!sameOrigin) throw fail(403, '需要有效应用来源。');
    const id = account(request),
      parsed = command.safeParse(request.body);
    if (!parsed.success) throw fail(400, '飞书连接参数无效。');
    const input = parsed.data;
    const service = await connection(request);
    switch (input.action) {
      case 'configure':
        await service.configure(id, {
          clientId: input.clientId,
          clientSecret: input.clientSecret
        });
        return { configured: true };
      case 'authorize':
        return service.beginWeb(id, input.connectionId, input.requestedScopes);
      case 'cancel':
        await service.cancel(id);
        return { cancelled: true };
      case 'disconnect':
        await service.disconnect(id, input.connectionId);
        return { disconnected: true };
    }
  });
  // Keep the already published redirect URI; its state and token exchange belong to the connector.
  app.get(
    '/integrations/meeting-agenda/feishu/callback',
    { logLevel: 'silent' },
    async (request, reply) => {
      let success = false;
      try {
        await (await connection()).complete(request.query);
        success = true;
      } catch {
        // Never reflect authorization codes or upstream error payloads into HTML/logs.
      }
      const page = calendarCallbackPage('feishu', success);
      return reply
        .code(success ? 200 : 400)
        .headers({
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'content-security-policy': page.csp,
          'x-content-type-options': 'nosniff'
        })
        .type('text/html')
        .send(page.html);
    }
  );
}
