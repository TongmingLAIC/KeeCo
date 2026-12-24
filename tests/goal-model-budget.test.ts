import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { runSubmitSchema } from '@keeco/contracts';
import { MemoryBudgetReservations } from '@keeco/quota';
import {
  createProviderModelClient,
  type InvocationContext,
  type ModelClient,
  type RunRecord
} from '@keeco/agent-runtime';
import { withGoalModelBudget, createGoalModelBudgetResolver } from '@keeco/execution-plane';
import type { AuthorizedNativeBinding } from '@keeco/model-gateway';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  SessionGoalContinuation
} from '@keeco/session';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
const invocation = (runId = newEntityId()): InvocationContext => ({
  runId,
  callId: newEntityId(),
  attemptId: newEntityId(),
  generation: 1,
  bindingDigest: null,
  principal: {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    subjectId: 'owner',
    subjectKind: 'user',
    source: 'automation'
  },
  modelIdentifier: 'fixture',
  modelCatalogId: null,
  modelSemanticDigest: null,
  agentReleaseId: null,
  tool: null
});
const binding = {
  model: { contextLength: 40, maxOutputTokens: 20 },
  provider: {},
  route: { protocol: 'openai.chat' }
} as unknown as AuthorizedNativeBinding;
const request = (context = invocation()) => ({
  invocation: context,
  transcript: [{ role: 'user' as const, content: 'Read the project' }],
  tools: [],
  stream: false
});
const usage = { promptTokens: 30, completionTokens: 10, totalTokens: 40 };
const grant = { tenantId: 'tenant', goalId: newEntityId(), maxTokens: 100 };

async function upstream(withUsage = true) {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'checked' }, finish_reason: 'stop' }],
          ...(withUsage
            ? { usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } }
            : {})
        })
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('test server missing');
  const client = createProviderModelClient({
    protocol: 'openai.chat',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: 'fixture',
    apiKey: 'isolated-fixture'
  });
  return { client, bodies };
}

describe('goal model token reservations', () => {
  it('bounds actual HTTP requests, settles provider usage and refuses the next wire without replenishing over time', async () => {
    const f = await upstream();
    let clock = 0;
    const reservations = new MemoryBudgetReservations(() => clock);
    const exhausted = vi.fn(async () => {});
    const client = withGoalModelBudget(f.client, binding, {
      resolve: async () => ({ ...grant, exhausted }),
      reservations
    });
    expect((await client.generate(request())).usage).toEqual(usage);
    await client.generate(request());
    clock += 366 * 86_400_000;
    await reservations.collectExpired();
    await expect(client.generate(request())).rejects.toMatchObject({
      code: 'goal_token_budget_exhausted'
    });
    expect(f.bodies).toHaveLength(2);
    expect(f.bodies.every((body) => body.max_tokens === 20)).toBe(true);
    expect(exhausted).toHaveBeenCalledTimes(1);
  });

  it('keeps missing usage reserved instead of silently billing zero', async () => {
    const f = await upstream(false);
    const reservations = new MemoryBudgetReservations();
    const client = withGoalModelBudget(f.client, binding, {
      resolve: async () => grant,
      reservations
    });
    await client.generate(request());
    await expect(client.generate(request())).rejects.toMatchObject({
      code: 'goal_token_budget_exhausted'
    });
    expect(f.bodies).toHaveLength(1);
    expect((await reservations.pending()).map((row) => row.amount)).toEqual([60]);
  });

  it('funds every inference retry, retaining prior attempts whose usage is unknown', async () => {
    const reservations = new MemoryBudgetReservations();
    const inner: ModelClient = {
      id: 'two-wires',
      generate: async (req) => {
        await req.beforeInferenceDispatch!(req);
        await req.beforeInferenceDispatch!(req);
        return {
          content: 'done',
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
        };
      }
    };
    const client = withGoalModelBudget(inner, binding, {
      resolve: async () => ({ ...grant, maxTokens: 120 }),
      reservations
    });
    await client.generate(request());
    expect((await reservations.pending()).map((row) => row.amount)).toEqual([60]);
    await expect(client.generate(request())).rejects.toMatchObject({
      code: 'goal_token_budget_exhausted'
    });
  });

  it('serializes concurrent reservations from different runs under one goal', async () => {
    const reservations = new MemoryBudgetReservations();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let wires = 0;
    const inner: ModelClient = {
      id: 'concurrent',
      generate: async (req) => {
        await req.beforeInferenceDispatch!(req);
        wires++;
        await gate;
        return { content: 'ok', toolCalls: [], usage };
      }
    };
    const client = withGoalModelBudget(inner, binding, {
      resolve: async () => grant,
      reservations
    });
    const results = Promise.allSettled([client.generate(request()), client.generate(request())]);
    try {
      await vi.waitFor(() => expect(wires).toBe(1));
    } finally {
      release();
    }
    expect((await results).filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('does not reserve before authorization succeeds and does not invent capacity', async () => {
    const reservations = new MemoryBudgetReservations();
    const inner: ModelClient = {
      id: 'guarded',
      generate: async (req) => {
        await req.beforeInferenceDispatch!(req);
        return { content: 'ok', toolCalls: [], usage };
      }
    };
    const client = withGoalModelBudget(inner, binding, {
      resolve: async () => grant,
      reservations
    });
    await expect(
      client.generate({
        ...request(),
        beforeInferenceDispatch: async () => {
          throw Error('authorization changed');
        }
      })
    ).rejects.toThrow('authorization changed');
    expect(await reservations.pending()).toEqual([]);
    await expect(
      withGoalModelBudget(
        inner,
        { ...binding, model: { ...binding.model, contextLength: null } },
        { resolve: async () => grant, reservations }
      ).generate(request())
    ).rejects.toMatchObject({ code: 'goal_token_budget_unverifiable' });
  });

  it('rejects fractional capacity even when its sum would be an integer', async () => {
    const f = await upstream();
    const reservations = new MemoryBudgetReservations();
    const client = withGoalModelBudget(
      f.client,
      { model: { contextLength: 40.5, maxOutputTokens: 19.5 } },
      {
        resolve: async () => grant,
        reservations
      }
    );
    await expect(client.generate(request())).rejects.toMatchObject({
      code: 'goal_token_budget_unverifiable'
    });
    expect(f.bodies).toHaveLength(0);
    expect(await reservations.pending()).toEqual([]);
  });

  it('keeps invalid or unsettled provider usage conservative', async () => {
    const reservations = new MemoryBudgetReservations();
    const client = withGoalModelBudget(
      {
        id: 'invalid-usage',
        generate: async (req) => {
          await req.beforeInferenceDispatch!(req);
          return { content: 'ok', toolCalls: [], usage: { ...usage, totalTokens: -1 } };
        }
      },
      binding,
      { resolve: async () => grant, reservations }
    );
    await expect(client.generate(request())).rejects.toMatchObject({
      code: 'goal_token_budget_usage_invalid'
    });
    expect((await reservations.pending())[0]?.amount).toBe(60);
  });
});

it.each(['tokens', 'spend'] as const)(
  'shares accepted goal %s across children, stops the goal on exhaustion and ignores ordinary user text',
  checkAcceptedGoalBudget
);

async function checkAcceptedGoalBudget(limit: 'tokens' | 'spend') {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const runId = newEntityId(),
    sessionId = newEntityId();
  const actor = { type: 'human' as const, id: 'owner' };
  const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
  await store.createSession({
    ...scope,
    sessionId,
    ownerType: 'human',
    ownerId: actor.id,
    title: 'Goal',
    now: new Date()
  });
  const service = new SessionService({
    store,
    admission,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async () => ({ outcome: 'created', runId }),
      cancelRun: async () => true
    }
  });
  const engine = new SessionGoalContinuation({ store, goals: store, sessions: service });
  const modelSpend = { currency: 'USD', maxMicros: 1000 };
  const limits = limit === 'tokens' ? { maxTokens: 100 } : { modelSpend };
  const goal = await engine.createGoal(scope, sessionId, {
    goalId: newEntityId(),
    actor,
    objective: 'Finish coding',
    stopEpoch: 0,
    quota: { maxWakes: 10, ...limits },
    continuationPolicy: { intervalMs: 1000 },
    nextWake: new Date(0),
    now: new Date()
  });
  expect(await engine.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'woken' }]);
  const [input] = await admission.listInputs(scope, sessionId);
  const run = {
    id: runId,
    ...scope,
    binding: null,
    input: { sessionContext: { sessionId, answeringInputSeq: input!.inputSeq } }
  } as unknown as RunRecord;
  const childId = newEntityId();
  const child = {
    ...run,
    id: childId,
    input: {
      ...run.input,
      sessionContext: {
        ...run.input.sessionContext!,
        answeringInputSeq: undefined,
        parentRunId: runId
      }
    }
  } as unknown as RunRecord;
  const runs = new Map([
    [runId, run],
    [childId, child]
  ]);
  const resolve = createGoalModelBudgetResolver({
    runs: { getRun: async (id) => runs.get(id) ?? null },
    admission,
    goals: store
  });
  const childGrant = await resolve(invocation(childId));
  expect(childGrant).toMatchObject({ goalId: goal.id, ...limits });
  await expect(resolve({ ...invocation(runId), sessionId: newEntityId() })).rejects.toMatchObject({
    code: 'goal_token_budget_invalid'
  });
  await expect(resolve({ ...invocation(runId), bindingDigest: 'changed' })).rejects.toMatchObject({
    code: 'goal_token_budget_invalid'
  });
  const boundRun = {
    ...run,
    binding: { closureDigest: 'retained', principal: { subject: { id: 'owner', kind: 'user' } } }
  } as unknown as RunRecord;
  runs.set(runId, boundRun);
  await expect(
    resolve({
      ...invocation(runId),
      bindingDigest: 'retained',
      principal: { ...invocation().principal, subjectId: 'another-owner' }
    })
  ).rejects.toMatchObject({ code: 'goal_token_budget_invalid' });
  expect(
    await resolve({ ...invocation(runId), sessionId, bindingDigest: 'retained' })
  ).toMatchObject({ goalId: goal.id });
  runs.set(runId, run);
  if (limit === 'tokens') {
    const f = await upstream();
    const client = withGoalModelBudget(f.client, binding, {
      resolve,
      reservations: new MemoryBudgetReservations()
    });
    await client.generate(request(invocation(runId)));
    await client.generate(request(invocation(childId)));
    await expect(client.generate(request(invocation(runId)))).rejects.toMatchObject({
      code: 'goal_token_budget_exhausted'
    });
  } else {
    await childGrant!.exhausted!('spend');
  }
  expect((await store.getGoal(scope, sessionId, goal.id))?.status).toBe('budget_exhausted');
  expect(
    (await store.listEvents(scope, sessionId, {})).events.find((e) => e.type === 'goal.stopped')
      ?.payload
  ).toMatchObject({ reason: `quota_model_${limit}`, ...limits });
  const token = await service.createDraft(scope.tenantId, actor);
  const human = await service.submit(scope, actor, {
    sessionId,
    submissionToken: token.submissionToken,
    kind: 'queue',
    content: { text: 'hello', goalId: goal.id }
  });
  if (!human.ok) throw Error(human.message);
  run.input.sessionContext!.answeringInputSeq = human.inputSeq;
  expect(await resolve(invocation(runId))).toBeNull();
  await expect(
    resolve({ ...invocation(childId), principal: { ...invocation().principal, tenantId: 'other' } })
  ).rejects.toMatchObject({ code: 'goal_token_budget_invalid' });
}

it('shares a submitted lifetime limit across subagents and explicit continuations only', async () => {
  const root = newEntityId(),
    child = newEntityId(),
    continuation = newEntityId(),
    later = newEntityId();
  const sessionId = newEntityId();
  const submission = runSubmitSchema.parse({
    idempotencyKey: 'root-limit',
    prompt: 'Review',
    budget: { maxModelTokens: 100 }
  });
  const run = (id: string, ancestry: object, ownerId = 'local-owner') =>
    ({
      id,
      tenantId: 'tenant',
      workspaceId: 'workspace',
      binding: null,
      input: {
        sessionContext: { sessionId, ...ancestry },
        principal: { subject: { kind: 'user', id: 'owner' }, localOwnerAuthentication: { ownerId } }
      },
      budget: id === root ? submission.budget : {}
    }) as unknown as RunRecord;
  const runs = new Map([
    [root, run(root, {})],
    [child, run(child, { parentRunId: root })],
    [continuation, run(continuation, { continuationRunId: child })],
    [later, run(later, {})]
  ]);
  const core = createMemorySessionCore();
  const resolve = createGoalModelBudgetResolver({
    runs: { getRun: async (id) => runs.get(id) ?? null },
    admission: new InMemorySessionAdmission(core),
    goals: new InMemorySessionStore(core)
  });
  const reservations = new MemoryBudgetReservations();
  const f = await upstream();
  const client = withGoalModelBudget(f.client, binding, { resolve, reservations });
  await client.generate(request(invocation(root)));
  await client.generate(request(invocation(child)));
  await expect(client.generate(request(invocation(continuation)))).rejects.toMatchObject({
    code: 'run_token_budget_exhausted'
  });
  expect(await reservations.usage('tenant', `run:${root}:tokens`)).toEqual({
    charged: 80,
    reserved: 0
  });
  expect(await resolve(invocation(later))).toBeNull();
  runs.set(child, run(child, { parentRunId: root }, 'other-owner'));
  await expect(resolve(invocation(continuation))).rejects.toMatchObject({
    code: 'goal_token_budget_invalid'
  });
  runs.set(child, run(child, { parentRunId: root, sessionId: 'other-session' }));
  await expect(resolve(invocation(continuation))).rejects.toMatchObject({
    code: 'goal_token_budget_invalid'
  });
  runs.set(child, run(child, { parentRunId: root }));
  runs.get(root)!.input.principal = {
    subject: { kind: 'user', id: 'owner' },
    accountAuthentication: { accountId: 'local-owner' }
  } as unknown as NonNullable<RunRecord['input']['principal']>;
  await expect(resolve(invocation(continuation))).rejects.toMatchObject({
    code: 'goal_token_budget_invalid'
  });
  expect(f.bodies).toHaveLength(2);
});

it('atomically shares inference count across children and leaves one request to the root', async () => {
  const root = newEntityId(),
    child = newEntityId();
  const runs = new Map(
    [root, child].map((id) => [
      id,
      {
        id,
        tenantId: 'tenant',
        workspaceId: 'workspace',
        binding: null,
        input: {
          sessionContext: { sessionId: 'session', ...(id === child ? { parentRunId: root } : {}) }
        },
        budget: id === root ? { maxModelCalls: 3 } : {}
      } as unknown as RunRecord
    ])
  );
  const core = createMemorySessionCore();
  const resolve = createGoalModelBudgetResolver({
    runs: { getRun: async (id) => runs.get(id) ?? null },
    admission: new InMemorySessionAdmission(core),
    goals: new InMemorySessionStore(core)
  });
  const reservations = new MemoryBudgetReservations();
  const f = await upstream();
  const client = withGoalModelBudget(f.client, binding, { resolve, reservations });
  await client.generate(request(invocation(root)));
  const attempts = await Promise.allSettled(
    [1, 2].map(() => client.generate(request(invocation(child))))
  );
  expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  await client.generate(request(invocation(root)));
  await expect(client.generate(request(invocation(root)))).rejects.toMatchObject({
    code: 'run_model_calls_exhausted'
  });
  expect(await reservations.usage('tenant', `run:${root}:calls`)).toEqual({
    charged: 3,
    reserved: 0
  });
  expect(f.bodies).toHaveLength(3);
});

it('counts calls again from a retry the user starts but keeps the token limit of the task', async () => {
  const root = newEntityId(),
    retry = newEntityId(),
    resumed = newEntityId();
  const budget = { maxModelCalls: 1, maxModelTokens: 1000 };
  const run = (id: string, ancestry: object) =>
    ({
      id,
      tenantId: 'tenant',
      workspaceId: 'workspace',
      binding: null,
      input: { sessionContext: { sessionId: 'session', ...ancestry } },
      budget
    }) as unknown as RunRecord;
  const runs = new Map([
    [root, run(root, {})],
    [retry, run(retry, { continuationRunId: root, answeringInputSeq: 2 })],
    [resumed, run(resumed, { continuationRunId: root, answeringInputSeq: 3 })]
  ]);
  const inputs = [
    { inputSeq: 2, actorType: 'human', authorityCeiling: { recoveryRunId: root } },
    { inputSeq: 3, actorType: 'service', authorityCeiling: { recoveryRunId: root } }
  ];
  const resolve = createGoalModelBudgetResolver({
    runs: { getRun: async (id) => runs.get(id) ?? null },
    admission: {
      listInputs: async (_scope: unknown, _session: string, query: { afterSeq?: number }) =>
        inputs.filter((input) => input.inputSeq === query.afterSeq! + 1)
    } as never,
    goals: new InMemorySessionStore(createMemorySessionCore())
  });
  const reservations = new MemoryBudgetReservations();
  const f = await upstream();
  const client = withGoalModelBudget(f.client, binding, { resolve, reservations });
  await client.generate(request(invocation(root)));
  const refused = { code: 'run_model_calls_exhausted' };
  await expect(client.generate(request(invocation(resumed)))).rejects.toMatchObject(refused);
  await client.generate(request(invocation(retry)));
  await expect(client.generate(request(invocation(retry)))).rejects.toMatchObject(refused);
  expect(await reservations.usage('tenant', `run:${root}:tokens`)).toEqual({
    charged: 80,
    reserved: 0
  });
});

it('does not retain a run reservation when the concurrent goal ceiling refuses dispatch', async () => {
  const f = await upstream();
  const reservations = new MemoryBudgetReservations();
  const root = { runId: newEntityId(), maxModelTokens: 100 };
  const client = withGoalModelBudget(f.client, binding, {
    resolve: async () => ({ ...grant, maxTokens: 59, root }),
    reservations
  });
  await expect(client.generate(request())).rejects.toMatchObject({
    code: 'goal_token_budget_exhausted'
  });
  expect(await reservations.usage('tenant', `run:${root.runId}:tokens`)).toEqual({
    charged: 0,
    reserved: 0
  });
  expect(f.bodies).toHaveLength(0);
});
