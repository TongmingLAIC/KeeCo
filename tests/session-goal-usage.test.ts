import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { MemoryBudgetReservations } from '@keeco/quota';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionService,
  SessionGoalContinuation
} from '@keeco/session';
import { registerSessionGoalRoutes } from '../apps/api/src/session-goals.js';

it('reads goal usage only after membership checks and reports a failed ledger read as unavailable', async () => {
  const core = createMemorySessionCore(),
    store = new InMemorySessionStore(core),
    admission = new InMemorySessionAdmission(core);
  const tenantId = newEntityId(),
    userId = newEntityId(),
    sessionId = newEntityId(),
    workspaceId = newEntityId();
  const actor = { type: 'human' as const, id: userId };
  const scope = { tenantId, workspaceId };
  await store.createSession({
    ...scope,
    sessionId,
    ownerType: 'human',
    ownerId: userId,
    title: 'Budget',
    now: new Date()
  });
  const sessions = new SessionService({
    store,
    admission,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async () => ({ outcome: 'created', runId: newEntityId() }),
      cancelRun: async () => true
    }
  });
  const goals = new SessionGoalContinuation({ store, goals: store, sessions });
  const goal = await goals.createGoal(scope, sessionId, {
    goalId: newEntityId(),
    actor,
    objective: 'Verify the project',
    stopEpoch: 0,
    quota: { maxWakes: 3, maxTokens: 100 },
    now: new Date()
  });
  const ledger = new MemoryBudgetReservations();
  const input = {
    tenantId,
    bucket: `goal:${goal.id}:tokens`,
    limit: 100,
    amount: 60,
    windowMs: null
  };
  const receipt = newEntityId();
  await ledger.reserve({ ...input, id: receipt });
  await ledger.settle(receipt, 40);
  await ledger.reserve({ ...input, id: newEntityId() });
  const usage = vi.spyOn(ledger, 'usage');
  let principal: { tenantId: string; userId: string } | null = null;
  const app = Fastify();
  registerSessionGoalRoutes(app, {
    goals,
    admission,
    workspaceId,
    budgetReservations: ledger,
    resolveActor: () => principal,
    kick: () => {}
  });
  try {
    const url = `/api/v1/sessions/${sessionId}/goals`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    principal = { tenantId, userId: newEntityId() };
    expect((await app.inject({ url })).statusCode).toBe(404);
    expect(usage).not.toHaveBeenCalled();
    principal = { tenantId, userId };
    const result = await app.inject({ url });
    expect(result.statusCode).toBe(200);
    expect(result.json().goals[0].tokenUsage).toEqual({
      status: 'available',
      charged: 40,
      reserved: 60,
      remaining: 0
    });
    usage.mockRejectedValueOnce(Error('database unavailable'));
    expect((await app.inject({ url })).json().goals[0].tokenUsage).toEqual({
      status: 'unavailable'
    });
    // No write or reservation is caused by a read failure or refresh.
    expect(await ledger.usage(tenantId, input.bucket)).toEqual({ charged: 40, reserved: 60 });
    const { submissionToken } = await sessions.createDraft(tenantId, actor);
    const quota = { maxWakes: 2, modelSpend: { currency: 'USD', maxMicros: 1000 } };
    const payload = { creationToken: submissionToken, objective: 'Run checks', quota };
    const created = await app.inject({ method: 'POST', url, payload });
    expect(created.statusCode, created.body).toBe(201);
    const { goal: limited } = created.json();
    expect(limited.quota).toMatchObject(quota);
    const changed = await app.inject({
      method: 'POST',
      url,
      payload: { ...payload, quota: { maxWakes: 2 } }
    });
    expect(changed.statusCode).toBe(409);
    expect((await store.getGoal(scope, sessionId, limited.id))?.quota).toMatchObject(quota);
  } finally {
    await app.close();
  }
});
