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
    sweepBaseMs?: number;
    sweepMaxMs?: number;
  }
): void {
  const { decisions } = options;
  const baseMs = options.sweepBaseMs ?? 2000;
  const maxMs = options.sweepMaxMs ?? 30_000;
  if (
    !Number.isInteger(baseMs) ||
    baseMs < 10 ||
    baseMs > 86_400_000 ||
    !Number.isInteger(maxMs) ||
    maxMs < baseMs ||
    maxMs > 86_400_000
  ) {
    throw new Error('Invalid human decision sweep intervals');
  }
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
  let running = false;
  let closed = false;
  let pass: Promise<unknown> | undefined = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt: number | undefined;
  let delayMs = baseMs;
  let overdueRetries = 0;
  let wakeRequested = false;
  let wakeVersion = 0;
  const scheduleDelay = (ms: number) => {
    if (closed) return;
    const bounded = Math.max(0, Math.ceil(ms));
    const targetAt = Date.now() + bounded;
    if (timer && scheduledAt !== undefined && scheduledAt <= targetAt) return;
    if (timer) clearTimeout(timer);
    scheduledAt = targetAt;
    timer = setTimeout(() => {
      timer = undefined;
      scheduledAt = undefined;
      sweep();
    }, bounded);
    timer.unref();
  };
  const requestFastRetry = () => {
    if (closed) return;
    wakeVersion += 1;
    delayMs = baseMs;
    if (running) {
      wakeRequested = true;
      return;
    }
    scheduleDelay(baseMs);
  };
  const wake = (runId: string) => {
    void options.wake(runId).then(
      (outcome) => {
        if (outcome === 'unrouted') requestFastRetry();
      },
      (error) => {
        app.log.warn(error, 'human decision wake will retry');
        requestFastRetry();
      }
    );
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
  const sweep = () => {
    if (running || closed) return;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
      scheduledAt = undefined;
    }
    running = true;
    const epoch = wakeVersion;
    let routedCount = 0;
    let failed = false;
    let sweepImmediately = false;
    const currentPass = (async () => {
      try {
        const ready = await decisions.readyRunIds();
        for (const runId of ready) {
          if (closed) break;
          try {
            const outcome = await options.wake(runId);
            if (outcome !== 'unrouted') routedCount += 1;
          } catch (error) {
            failed = true;
            app.log.warn(error, 'human decision wake will retry');
          }
        }
      } catch (error) {
        failed = true;
        app.log.warn(error, 'human decision recovery will retry');
      }
      if (closed) return;
      if (wakeRequested) {
        wakeRequested = false;
        delayMs = baseMs;
        overdueRetries = 0;
        sweepImmediately = true;
        return;
      }
      if (routedCount > 0 && !failed) {
        delayMs = baseMs;
        overdueRetries = 0;
        scheduleDelay(baseMs);
        return;
      }
      const next = delayMs;
      delayMs = Math.min(maxMs, delayMs * 2);
      const expiryAt = await decisions.nextExpiryAt?.().catch(() => null);
      if (closed) return;
      if (wakeRequested || wakeVersion !== epoch) {
        wakeRequested = false;
        delayMs = baseMs;
        overdueRetries = 0;
        sweepImmediately = true;
        return;
      }
      if (expiryAt != null) {
        const remaining = expiryAt - Date.now();
        if (remaining <= 0) {
          if (overdueRetries === 0) {
            overdueRetries = 1;
            scheduleDelay(Math.min(next, baseMs, 100));
          } else {
            scheduleDelay(next);
          }
          return;
        }
        overdueRetries = 0;
        scheduleDelay(Math.min(next, Math.max(10, remaining)));
        return;
      }
      overdueRetries = 0;
      scheduleDelay(next);
    })().finally(() => {
      if (pass === currentPass) {
        pass = undefined;
        running = false;
      }
      if (!closed && (sweepImmediately || wakeRequested)) {
        wakeRequested = false;
        delayMs = baseMs;
        overdueRetries = 0;
        sweep();
      }
    });
    pass = currentPass;
  };
  scheduleDelay(baseMs);
  app.addHook('onReady', async () => {
    delayMs = baseMs;
    sweep();
  });
  app.addHook('onClose', async () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
      scheduledAt = undefined;
    }
    await pass;
  });
}
