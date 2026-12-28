import type { FastifyInstance } from 'fastify';

/** Check the live host prerequisites before any route can use cached service references. */
export function registerCordisAdmission(
  app: FastifyInstance,
  healthIssues: () => readonly string[]
): void {
  app.addHook('onRequest', async (_request, reply) => {
    const issues = healthIssues();
    if (!issues.length) return;
    return reply.code(503).send({
      code: 'runtime_unavailable',
      message: '运行时能力暂不可用，请稍后重试。'
    });
  });
}
