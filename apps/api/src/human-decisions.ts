import { RouteError } from '@keeco/contracts/host-route';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  humanDecisionRoutes,
  type HumanDecisionActor,
  type HumanDecisionRouteContext,
  type HumanDecisions
} from '@keeco/plugin-platform';
import { mountHostRoutes } from './host-routes.js';

/** Browser commands carry only the saved digest and choice; identity always comes from auth. */
export function registerHumanDecisionRoutes(
  app: FastifyInstance,
  options: {
    decisions: HumanDecisions;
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
  mountHostRoutes(app, humanDecisionRoutes, {
    context: (request): HumanDecisionRouteContext => ({
      actor: async () => options.actorOf(request),
      decisions,
      answered: (runId) => wake(runId)
    }),
    invalid: () => new RouteError(400, 'decision_invalid_request', '请选择当前决策提供的选项。'),
    failure(error) {
      throw error;
    },
    refusal: (error) => ({ error: { code: error.code, message: error.message } })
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
