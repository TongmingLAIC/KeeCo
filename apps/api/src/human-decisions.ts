import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SqliteHumanDecisions, HumanDecisionActor } from '@keeco/plugin-platform';
import { z } from 'zod';

/** Browser commands carry only the saved digest and choice; identity always comes from auth. */
export function registerHumanDecisionRoutes(
  app: FastifyInstance,
  options: {
    decisions: SqliteHumanDecisions;
    actorOf(
      request: FastifyRequest
    ): HumanDecisionActor | null | Promise<HumanDecisionActor | null>;
    wake(runId: string): Promise<unknown>;
  }
): void {
  const { decisions } = options;
  const actor = async (request: FastifyRequest) => {
    const value = await options.actorOf(request);
    if (!value) throw new Error('decision_authentication_required');
    return value;
  };
  const fail = (reply: FastifyReply, error: unknown) => {
    const code =
      error instanceof Error && error.message.startsWith('decision_')
        ? error.message
        : 'decision_unavailable';
    const status =
      code === 'decision_authentication_required'
        ? 401
        : code === 'decision_not_found' || code === 'decision_owner_unavailable'
          ? 404
          : code === 'decision_unavailable'
            ? 503
            : 409;
    return reply.code(status).send({
      error: {
        code,
        message:
          code === 'decision_input_changed'
            ? '任务输入已更新，这项决策已失效。请查看当前任务。'
            : '这项决策的状态或权限已变化，请刷新后重试。'
      }
    });
  };
  const base = '/api/v1/sessions/:sessionId/human-decisions';
  app.get(base, async (request, reply) => {
    try {
      const { sessionId } = request.params as { sessionId: string };
      const identity = await actor(request);
      const items = await decisions.list(sessionId, identity);
      return {
        items,
        automatic: await decisions.automaticHistory(sessionId, identity),
        preferences: await decisions.preferences(sessionId)
      };
    } catch (error) {
      return fail(reply, error);
    }
  });
  const wake = (runId: string) => {
    void options
      .wake(runId)
      .catch((error) => app.log.warn(error, 'human decision wake will retry'));
  };
  app.post(`${base}/:decisionId/answer`, async (request, reply) => {
    const parsed = z
      .strictObject({
        digest: z.string().regex(/^[a-f0-9]{64}$/),
        choice: z.string().min(1).max(32)
      })
      .safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: { code: 'decision_invalid_request', message: '请选择当前决策提供的选项。' }
      });
    try {
      const { sessionId, decisionId } = request.params as { sessionId: string; decisionId: string };
      const result = await decisions.answer(
        sessionId,
        decisionId,
        await actor(request),
        parsed.data
      );
      wake(result.runId); // Durable answer is the outbox. Failed/duplicate wakes are replayable.
      return { accepted: true, duplicate: result.duplicate };
    } catch (error) {
      return fail(reply, error);
    }
  });
  let running = false;
  let closed = false;
  let pass: Promise<void> = Promise.resolve();
  const sweep = () => {
    if (running || closed) return;
    running = true;
    pass = (async () => {
      for (const runId of await decisions.readyRunIds()) {
        if (closed) break;
        try {
          await options.wake(runId);
        } catch (error) {
          app.log.warn(error, 'human decision wake will retry');
        }
      }
    })()
      .catch((error) => app.log.warn(error, 'human decision recovery will retry'))
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(sweep, 2000);
  timer.unref();
  app.addHook('onReady', async () => {
    sweep();
  });
  app.addHook('onClose', async () => {
    closed = true;
    clearInterval(timer);
    await pass;
  });
}
