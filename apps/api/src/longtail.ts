import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** Legacy grant and org import endpoints, plus protocol verification status. */
export interface LongtailRouteOptions {
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

export function registerLongtailRoutes(app: FastifyInstance, options: LongtailRouteOptions): void {
  const { resolveActor } = options;

  const requireActor = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: '请先登录。' }
      });
      return null;
    }
    return actor;
  };

  const unavailable = (reply: FastifyReply) =>
    reply.code(501).send({
      error: {
        code: 'business_operation_not_implemented',
        message: '当前部署未提供此功能，请在支持该功能的环境中操作。'
      }
    });

  // ==================== org import ====================
  app.get('/api/v1/org/import/template', async (request, reply) => {
    await requireActor(request, reply);
    if (reply.sent) return reply;
    return reply
      .header('content-type', 'text/csv')
      .send('department_name,parent_department,email,display_name,role\n');
  });

  app.post('/api/v1/org/import/preview', async (request, reply) => {
    const actor = await requireActor(request, reply);
    if (!actor) return reply;
    return unavailable(reply);
  });

  app.post('/api/v1/org/import/apply', async (request, reply) => {
    const actor = await requireActor(request, reply);
    if (!actor) return reply;
    return unavailable(reply);
  });
}
