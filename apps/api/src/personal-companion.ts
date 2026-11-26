import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { H2hService } from '@keeco/h2h';
import { z } from 'zod';
import { CompanionError, type SessionService } from '@keeco/plugins/sessions';

export function registerPersonalCompanionRoutes(
  app: FastifyInstance,
  pool: Pool | null,
  workspaceId: string,
  sessions: SessionService,
  h2h: H2hService,
  options?: {
    actor?(request: import('fastify').FastifyRequest): { tenantId: string; userId: string } | null;
    failed?(inputId: string): Promise<boolean>;
    canStartGreeting?(
      actor: { tenantId: string; userId: string },
      request: import('fastify').FastifyRequest
    ): Promise<boolean>;
  }
) {
  const service = h2h.sessions;
  const use =
    (
      work: (
        actor: { tenantId: string; userId: string },
        request: import('fastify').FastifyRequest
      ) => Promise<unknown>
    ) =>
    async (request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
      reply.header('cache-control', 'private, no-store');
      const user = request.sessionPrincipal?.user;
      const actor =
        options?.actor?.(request) ?? (user ? { tenantId: user.tenantId, userId: user.id } : null);
      if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
      try {
        return await work(actor, request);
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply
            .code(400)
            .send({ error: { code: 'invalid_request', message: '请检查输入内容。' } });
        if (!(error instanceof CompanionError)) throw error;
        return reply.code(error.code === 'companion_denied' ? 403 : 409).send({
          error: {
            code: error.code,
            message:
              error.code === 'companion_denied'
                ? '当前账号无法访问 Kee 的私人会话。'
                : 'Kee 的私人会话状态已变化，请刷新后重试。'
          }
        });
      }
    };
  app.post(
    '/api/v1/personal-companion',
    use(async (actor) => ({ companion: await service.ensure(actor) }))
  );
  app.get(
    '/api/v1/personal-companion',
    use(async (actor) => ({
      companion: await service.read(actor),
      handoffs: await service.handoffs(actor)
    }))
  );
  app.post(
    '/api/v1/personal-companion/visit',
    use(async (actor, request) => {
      const { timeZone, retry } = z
        .strictObject({
          retry: z.boolean().optional(),
          timeZone: z
            .string()
            .max(100)
            .refine((value) => {
              try {
                new Intl.DateTimeFormat('en', { timeZone: value }).format();
                return true;
              } catch {
                return false;
              }
            })
        })
        .parse(request.body);
      const greeting = await service.visit(
        actor,
        timeZone,
        new Date(),
        retry,
        options?.canStartGreeting ? () => options.canStartGreeting!(actor, request) : undefined
      );
      if (!greeting) return { status: 'skipped' };
      const result = await sessions.submit(
        { tenantId: actor.tenantId, workspaceId },
        {
          type: 'service',
          id: greeting.sessionId,
          authorityCeiling: {
            tenantId: actor.tenantId,
            workspaceId,
            trigger: 'companion-greeting',
            greetingAfterInputSeq: greeting.afterInputSeq,
            onBehalfOf: { userId: actor.userId, source: 'http-session' },
            ...((request.sessionPrincipal?.accountAuthentication ??
            request.accountPrincipal?.authentication)
              ? {
                  accountAuthentication:
                    request.sessionPrincipal?.accountAuthentication ??
                    request.accountPrincipal?.authentication
                }
              : {})
          }
        },
        {
          sessionId: greeting.sessionId,
          submissionToken: greeting.token,
          kind: 'advance',
          content: { text: greeting.text }
        }
      );
      // An automatic visit is not a user submission. A fresh local account
      // with no model has nothing to greet with; it must not report a stale
      // conversation conflict or continually ask the user to retry it.
      if (
        !result.ok &&
        result.code === 'model_admission_refused' &&
        result.message === 'model_unavailable'
      )
        return { status: 'skipped', reason: 'model_unavailable' };
      if (!result.ok && result.code === 'session_not_writable')
        return { status: 'skipped', reason: 'conversation_changed' };
      if (!result.ok) throw new CompanionError('companion_unavailable');
      const failed = options?.failed
        ? await options.failed(result.inputId)
        : (
            await pool!.query(
              `SELECT 1 FROM session_inputs i LEFT JOIN agent_runs r
          ON r.session_id=i.session_id AND r.idempotency_key='session-input:' || i.id
          WHERE i.id=$1 AND (i.status IN ('rejected','withdrawn') OR r.status IN ('failed','canceled'))`,
              [result.inputId]
            )
          ).rowCount;
      return { status: failed ? 'failed' : 'started', inputId: result.inputId };
    })
  );
  app.post(
    '/api/v1/personal-companion/handoffs',
    use(async (actor, request) => {
      const body = z
        .strictObject({
          submissionToken: z.string().min(8).max(200),
          text: z.string().trim().min(1).max(10000)
        })
        .parse(request.body);
      const source = await service.read(actor);
      if (!source) throw new CompanionError('companion_denied');
      const result = await sessions.submit(
        { tenantId: actor.tenantId, workspaceId },
        {
          type: 'human',
          id: actor.userId,
          authorityCeiling: {
            tenantId: actor.tenantId,
            workspaceId,
            ...(request.sessionPrincipal?.accountAuthentication
              ? { accountAuthentication: request.sessionPrincipal.accountAuthentication }
              : {})
          }
        },
        { ...body, kind: 'context', content: { text: body.text } }
      );
      if (!result.ok) throw new CompanionError('companion_conflict');
      await service.link(actor, result.sessionId);
      return { sessionId: result.sessionId };
    })
  );
  // Personal conversations cannot become a shared/project-owned container through generic routes.
  app.addHook('preHandler', async (request, reply) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
    const match = /^\/api\/v1\/sessions\/([^/]+)(\/.*)?$/.exec(request.url.split('?')[0]!);
    if (!match) return;
    const suffix = match[2] ?? '';
    if (!(
      (request.method === 'PATCH' && !suffix) ||
      suffix === '/project' ||
      suffix.startsWith('/members')
    ))
      return;
    if (!(await service.isSession(decodeURIComponent(match[1]!)))) return;
    const user = request.sessionPrincipal?.user;
    const actor =
      options?.actor?.(request) ?? (user ? { tenantId: user.tenantId, userId: user.id } : null);
    if (!actor || !(await service.read(actor, decodeURIComponent(match[1]!))))
      return reply.code(404).send({ error: { code: 'session_not_found' } });
    return reply.code(409).send({
      error: {
        code: 'personal_companion_reserved',
        message: 'Kee 的私人会话不能归档、移动到项目或添加参与者。'
      }
    });
  });
  return service;
}
