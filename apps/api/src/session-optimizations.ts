import { evidenceView } from '@keeco/evaluation';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  budgetSchema,
  optimizationView,
  optimizationBenchmarkReceipts,
  OptimizationError,
  type OptimizationActor
} from '@keeco/optimization-runtime';
import { suiteInputSchema } from '@keeco/skills';
import type { createPersonalOptimizationServices } from '@keeco/execution-plane';
const userMessages: Record<string, string> = {
  optimization_isolated_executor_required:
    '此资源使用的工具、参数或执行方式暂不支持隔离评测，请选择内联技能或基础智能体。',
  optimization_model_required: '请先在当前会话选择可用模型。',
  optimization_unpublished_changes: '智能体有未发布修改，请先处理这些修改后再优化。',
  optimization_baseline_changed: '资源已有新版本，请基于新版本重新开始优化。',
  optimization_version_conflict: '卡片已更新，请刷新后重试。',
  optimization_review_changed: '待采用的候选已变化，请重新查看卡片。',
  optimization_review_expired: '确认已过期或任务已停止。',
  optimization_not_ready: '请先完成资源、用例和预算设置。',
  optimization_suite_unavailable: '这组评测用例不可用，请重新选择。',
  optimization_invalid_request: '设置格式有误，请检查资源、用例和预算。',
  optimization_human_decision_ambiguous: '有多个待处理交互，请使用对应卡片确认。',
  optimization_adoption_outcome_unknown: '采用结果仍待核对，已保留记录，不会重复发布。'
};

export function registerSessionOptimizationRoutes(
  app: FastifyInstance,
  options: {
    host: ReturnType<typeof createPersonalOptimizationServices>;
    resolveActor(request: FastifyRequest): { tenantId: string; userId: string } | null;
    hasOtherInteraction(actor: OptimizationActor): Promise<boolean>;
  }
) {
  const { host } = options;
  const actorOf = (req: FastifyRequest) => {
    const actor = options.resolveActor(req);
    if (!actor) throw new OptimizationError('optimization_unauthorized');
    return {
      ...actor,
      sessionId: z.object({ sessionId: z.string().uuid() }).parse(req.params).sessionId
    };
  };
  const idOf = (req: FastifyRequest) =>
    z.object({ jobId: z.string().uuid() }).parse(req.params).jobId;
  const run = async (reply: import('fastify').FastifyReply, fn: () => Promise<unknown>) => {
    try {
      return await fn();
    } catch (error) {
      const code =
        error instanceof OptimizationError
          ? error.code
          : error instanceof z.ZodError
            ? 'optimization_invalid_request'
            : 'optimization_operation_failed';
      return reply
        .code(
          code === 'optimization_unauthorized'
            ? 401
            : ['optimization_not_found', 'optimization_session_unavailable'].includes(code)
              ? 404
              : 409
        )
        .send({
          error: {
            code,
            message: userMessages[code] ?? '操作未完成，请刷新卡片或检查资源权限后重试。'
          }
        });
    }
  };
  const base = '/api/v1/sessions/:sessionId/optimizations';
  app.get(base, (req, reply) =>
    run(reply, async () => ({
      optimizations: (await host.service.list(actorOf(req))).map(optimizationView)
    }))
  );
  app.get(`${base}/:jobId/evidence/:evidenceId`, (req, reply) =>
    run(reply, async () => {
      reply.header('cache-control', 'no-store');
      const evidenceId = z.object({ evidenceId: z.string().uuid() }).parse(req.params).evidenceId;
      const job = await host.service.get(actorOf(req), idOf(req));
      const evidence = optimizationBenchmarkReceipts(job).find(
        (r) => r.evidence.id === evidenceId
      )?.evidence;
      if (!evidence || !job.suite?.benchmark) throw new OptimizationError('optimization_not_found');
      return { evidence: evidenceView(job.suite.benchmark, evidence) };
    })
  );
  app.get(`${base}/catalog`, (req, reply) => run(reply, () => host.catalog(actorOf(req))));
  app.post(`${base}/suites`, (req, reply) =>
    run(reply, () => host.createSuite(actorOf(req), suiteInputSchema.parse(req.body)))
  );
  app.post(`${base}/:jobId/configure`, (req, reply) =>
    run(reply, async () => {
      const input = z
        .strictObject({
          expectedVersion: z.number().int().nonnegative(),
          targetId: z.string().uuid(),
          suiteId: z.string().uuid(),
          budget: budgetSchema
        })
        .parse(req.body);
      return {
        optimization: optimizationView(
          await host.service.configure(actorOf(req), idOf(req), input.expectedVersion, input)
        )
      };
    })
  );
  const active = new Map<Promise<unknown>, AbortController>();
  app.addHook('onClose', async () => {
    for (const controller of active.values()) controller.abort();
    await Promise.allSettled([...active.keys()]);
  });
  app.post(`${base}/:jobId/run`, (req, reply) =>
    run(reply, async () => {
      const actor = actorOf(req),
        id = idOf(req);
      await host.authorize(actor);
      const input = z
        .strictObject({ expectedVersion: z.number().int().nonnegative() })
        .parse(req.body);
      const job = await host.service.get(actor, id);
      if (job.version !== input.expectedVersion || job.state !== 'ready')
        throw new OptimizationError('optimization_not_ready');
      const controller = new AbortController();
      const pending = host.service.run(actor, id, input.expectedVersion, controller.signal);
      active.set(pending, controller);
      void pending.finally(() => active.delete(pending)).catch(() => {});
      return reply.code(202).send({ accepted: true });
    })
  );
  app.post(`${base}/:jobId/cancel`, (req, reply) =>
    run(reply, async () => ({
      optimization: optimizationView(await host.service.cancel(actorOf(req), idOf(req)))
    }))
  );
  app.post(`${base}/:jobId/decision`, (req, reply) =>
    run(reply, async () => {
      const actor = actorOf(req),
        id = idOf(req);
      await host.authorize(actor);
      const input = z
        .strictObject({
          reviewId: z.string().uuid(),
          digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
          decision: z.enum(['adopt', 'keep']),
          text: z.string().max(100).optional()
        })
        .parse(req.body);
      if (input.text !== undefined) {
        const value = input.text.trim().replace(/[。！!]+$/, '');
        const expected =
          input.decision === 'adopt'
            ? ['确认采用优化', '采用优化结果']
            : ['保留原版本', '不采用优化'];
        if (!expected.includes(value) || (await options.hasOtherInteraction(actor)))
          throw new OptimizationError('optimization_human_decision_ambiguous');
        const pending = (await host.service.list(actor)).filter(
          (j) => j.state === 'reviewing' || j.state === 'adopting'
        );
        if (pending.length !== 1 || pending[0]?.id !== id)
          throw new OptimizationError('optimization_human_decision_ambiguous');
      }
      return {
        optimization: optimizationView(
          await host.service.decide(actor, id, {
            reviewId: input.reviewId,
            digest: input.digest,
            decision: input.decision,
            ...(input.text === undefined
              ? { source: 'button' as const }
              : { source: 'human_input' as const, text: input.text })
          })
        )
      };
    })
  );
}
