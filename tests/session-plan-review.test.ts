import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  type SessionExecutionPort,
  type SessionActorRef,
  type SessionInputRecord
} from '@keeco/session';
import { promptOfRecord } from '../packages/plugins/src/modules/sessions/service/src/service.js';
import {
  turnRootOf,
  turnTaskModeOf
} from '../packages/plugins/src/modules/sessions/service/src/plan-review.js';

async function planning() {
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
  const actor: SessionActorRef = { type: 'human', id: newEntityId(), authorityCeiling: scope };
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const submitted: Parameters<SessionExecutionPort['submitRun']>[0][] = [];
  let preflightHook: (() => Promise<void>) | undefined;
  let refused = false;
  const execution: SessionExecutionPort = {
    preflight: async () => {
      await preflightHook?.();
      return refused ? { ok: false, reason: 'permission_changed' } : { ok: true };
    },
    submitRun: async (input) => {
      submitted.push(input);
      return { outcome: 'created', runId: newEntityId() };
    },
    cancelRun: async () => true,
    runStatus: async () => ({
      status: 'succeeded',
      sessionId: submitted[0]!.sessionId,
      sourceInputSeq: 1,
      output: '修改 answer 为 42，保留导出名，再运行验证。'
    })
  };
  let service = new SessionService({ store, admission, execution });
  const credential = () => service.createDraft(scope.tenantId, actor);
  const first = await service.submit(scope, actor, {
    submissionToken: (await credential()).submissionToken,
    kind: 'advance',
    text: '修正答案',
    executionOptions: { taskMode: 'plan' }
  });
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error('planning input failed');
  await admission.markInputEvidence(
    scope,
    first.sessionId,
    first.inputId,
    'applied',
    {},
    new Date()
  );
  await admission.markInputEvidence(
    scope,
    first.sessionId,
    first.inputId,
    'processed',
    {},
    new Date()
  );
  core.runs.observe((await store.getSession(scope, first.sessionId))!.mainRunId!, 'succeeded');
  const plan = await service.planForReview(scope, actor, first.sessionId);
  expect(plan).not.toBeNull();
  const approve = async () => ({
    submissionToken: (await credential()).submissionToken,
    sessionId: first.sessionId,
    kind: 'advance' as const,
    text: '按此方案执行',
    executionOptions: { taskMode: 'execute' as const },
    reviewedPlan: plan!.reference
  });
  return {
    scope,
    actor,
    store,
    admission,
    core,
    submitted,
    first,
    plan: plan!,
    credential,
    approve,
    get service() {
      return service;
    },
    restart() {
      service = new SessionService({ store, admission, execution });
    },
    hook(value: () => Promise<void>) {
      preflightHook = value;
    },
    deny() {
      refused = true;
    }
  };
}

it('reviews persisted authority after restart, rejects forged versions and replays one execution', async () => {
  const h = await planning();
  h.restart();
  expect(await h.service.planForReview(h.scope, h.actor, h.first.sessionId)).toEqual(h.plan);
  const request = await h.approve();
  expect(
    await h.service.submit(h.scope, h.actor, {
      ...request,
      reviewedPlan: { ...request.reviewedPlan, digest: '0'.repeat(64) }
    })
  ).toMatchObject({ ok: false, code: 'plan_review_stale' });
  expect(
    await h.admission.draftIsLive(h.scope.tenantId, h.actor.id, request.submissionToken, new Date())
  ).toBe(true);
  const result = await h.service.submit(h.scope, h.actor, request);
  expect(result.ok).toBe(true);
  expect(await h.service.submit(h.scope, h.actor, request)).toMatchObject({
    ok: true,
    replayed: true
  });
  expect(h.submitted).toHaveLength(2);
  expect(h.submitted[1]!.prompt).toContain(h.plan.markdown);
  expect(h.submitted[1]!.actor.authorityCeiling).toMatchObject({
    executionOptions: { taskMode: 'execute' },
    reviewedPlan: h.plan
  });
  if (!result.ok) throw new Error('not accepted');
  const input = await h.admission.getInput(h.scope, result.sessionId, result.inputId);
  expect(promptOfRecord(input!)).toBe(h.submitted[1]!.prompt);
  expect(await h.service.planForReview(h.scope, h.actor, h.first.sessionId)).toBeNull();
});

it('fences a newer human instruction admitted during preflight without consuming the approval', async () => {
  const h = await planning();
  const request = await h.approve();
  h.hook(async () => {
    const result = await h.service.submit(h.scope, h.actor, {
      submissionToken: (await h.credential()).submissionToken,
      sessionId: h.first.sessionId,
      kind: 'context',
      text: '目标变了，先不要修改答案。'
    });
    expect(result.ok).toBe(true);
  });
  expect(await h.service.submit(h.scope, h.actor, request)).toMatchObject({
    ok: false,
    code: 'plan_review_stale'
  });
  expect(h.submitted).toHaveLength(1);
  expect(
    await h.admission.draftIsLive(h.scope.tenantId, h.actor.id, request.submissionToken, new Date())
  ).toBe(true);
});

it('keeps a reviewed proposal valid when only the conversation title changes', async () => {
  const h = await planning();
  const request = await h.approve();
  const session = await h.store.getSession(h.scope, h.first.sessionId);
  expect(
    await h.store.renameSession(
      h.scope,
      h.first.sessionId,
      '修正项目答案',
      session!.revision,
      new Date(),
      'auto'
    )
  ).toMatchObject({ outcome: 'renamed' });
  expect(await h.service.planForReview(h.scope, h.actor, h.first.sessionId)).toEqual(h.plan);
  expect(await h.service.submit(h.scope, h.actor, request)).toMatchObject({ ok: true });
  expect(h.submitted).toHaveLength(2);
  expect(h.submitted[1]!.prompt).toContain(h.plan.markdown);
});

it('does not grant resource permission or expose a proposal to a different actor', async () => {
  const h = await planning();
  expect(
    await h.service.planForReview(h.scope, { ...h.actor, id: newEntityId() }, h.first.sessionId)
  ).toBeNull();
  const request = await h.approve();
  h.deny();
  expect(await h.service.submit(h.scope, h.actor, request)).toMatchObject({
    ok: false,
    code: 'model_admission_refused'
  });
  expect(h.submitted).toHaveLength(1);
  expect(
    await h.admission.draftIsLive(h.scope.tenantId, h.actor.id, request.submissionToken, new Date())
  ).toBe(true);
});

type RunRow = NonNullable<Awaited<ReturnType<NonNullable<SessionExecutionPort['runStatus']>>>>;
type Body = Parameters<SessionService['submit']>[2];

const PLAN = '修改 answer 为 42，保留导出名，再运行验证。';

async function turns() {
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
  const actor: SessionActorRef = { type: 'human', id: newEntityId(), authorityCeiling: scope };
  const now = new Date('2026-02-03T08:00:00.000Z');
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const runs = new Map<string, RunRow>();
  const submitted: Parameters<SessionExecutionPort['submitRun']>[0][] = [];
  const service = new SessionService({
    store,
    admission,
    now: () => now,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async (input) => {
        submitted.push(input);
        return { outcome: 'created', runId: newEntityId() };
      },
      cancelRun: async () => true,
      runStatus: async (_tenantId, runId) => runs.get(runId) ?? null
    }
  });
  const runOf = (input: SessionInputRecord) =>
    (input.claim as { claimedByRun: string }).claimedByRun;
  const send = async (who: SessionActorRef, body: Body) => {
    const result = await service.submit(scope, who, body);
    if (!result.ok) throw new Error(result.message);
    return (await admission.getInput(scope, result.sessionId, result.inputId))!;
  };
  const human = async (text: string, body: Partial<Body> = {}) => {
    const { submissionToken } = await service.createDraft(scope.tenantId, actor);
    return send(actor, { kind: 'advance', ...body, submissionToken, text });
  };
  const processed = async (input: SessionInputRecord) => {
    for (const step of ['applied', 'processed'] as const)
      await admission.markInputEvidence(scope, input.sessionId, input.id, step, {}, now);
  };
  const start = async (text: string, body: Partial<Body> = {}) => {
    const input = await human(text, body);
    const runId = runOf(input);
    runs.set(runId, {
      status: 'running',
      sessionId: input.sessionId,
      sourceInputSeq: input.inputSeq,
      answeringInputSeq: input.inputSeq
    });
    return input;
  };
  const finish = async (input: SessionInputRecord, output: string) => {
    const runId = runOf(input);
    core.runs.observe(runId, 'succeeded');
    runs.set(runId, {
      status: 'succeeded',
      sessionId: input.sessionId,
      sourceInputSeq: input.inputSeq,
      answeringInputSeq: input.inputSeq,
      output
    });
    await processed(input);
  };
  const carry = async (first: SessionInputRecord) =>
    send(
      {
        type: 'service',
        id: 'delegation',
        authorityCeiling: {
          ...scope,
          onBehalfOf: { userId: actor.id },
          continuationRunId: runOf(first)
        }
      },
      {
        submissionToken: `carry:${first.id}`,
        sessionId: first.sessionId,
        kind: 'advance',
        text: '继续'
      }
    );
  return {
    scope,
    actor,
    admission,
    runs,
    submitted,
    service,
    runOf,
    human,
    processed,
    start,
    finish,
    carry
  };
}

describe('the turn an input belongs to', () => {
  it('reviews the plan a carried turn wrote for the request that opened the turn', async () => {
    const f = await turns();
    const first = await f.start('修正答案', { executionOptions: { taskMode: 'plan' } });
    await f.finish(first, '');
    const carried = await f.carry(first);
    await f.finish(carried, PLAN);
    expect(await f.service.turnTaskMode(f.scope, carried)).toBe('plan');
    const plan = await f.service.planForReview(f.scope, f.actor, first.sessionId);
    expect(plan).toMatchObject({
      objective: '修正答案',
      markdown: PLAN,
      reference: { sourceInputId: first.id, runId: f.runOf(carried) }
    });
    const { submissionToken } = await f.service.createDraft(f.scope.tenantId, f.actor);
    expect(
      await f.service.submit(f.scope, f.actor, {
        submissionToken,
        sessionId: first.sessionId,
        kind: 'advance',
        text: '按此方案执行',
        executionOptions: { taskMode: 'execute' },
        reviewedPlan: plan!.reference
      })
    ).toMatchObject({ ok: true });
    expect(f.submitted.at(-1)!.prompt).toContain(PLAN);
  });

  it('keeps a carried turn out of review when the run that opened the turn is unknown', async () => {
    const f = await turns();
    const first = await f.start('修正答案', { executionOptions: { taskMode: 'plan' } });
    await f.finish(first, '');
    const carried = await f.carry(first);
    await f.finish(carried, PLAN);
    f.runs.delete(f.runOf(first));
    expect(await f.service.turnTaskMode(f.scope, carried)).toBeUndefined();
    expect(await f.service.planForReview(f.scope, f.actor, first.sessionId)).toBeNull();
  });

  it('reads a steered plan turn from the run the steer was delivered to', async () => {
    const f = await turns();
    const first = await f.start('修正答案', { executionOptions: { taskMode: 'plan' } });
    const steer = await f.human('顺带看一下重试', {
      sessionId: first.sessionId,
      kind: 'steer',
      targetRunId: f.runOf(first)
    });
    expect(steer).toMatchObject({ kind: 'steer', status: 'runtime_received' });
    expect(await f.service.turnTaskMode(f.scope, steer)).toBe('plan');
    expect(await f.service.turnTaskMode(f.scope, steer, steer.inputSeq)).toBeUndefined();
    await f.finish(first, PLAN);
    await f.processed(steer);
    expect(await f.service.planForReview(f.scope, f.actor, first.sessionId)).toMatchObject({
      objective: '修正答案',
      markdown: PLAN,
      reference: { sourceInputId: first.id, runId: f.runOf(first) }
    });
  });

  it('walks to the input that opened the turn and stops at its bounds', async () => {
    const f = await turns();
    const first = await f.start('修正答案', { executionOptions: { taskMode: 'plan' } });
    const steer = await f.human('顺带看一下重试', {
      sessionId: first.sessionId,
      kind: 'steer',
      targetRunId: f.runOf(first)
    });
    const own = { ...first, actorType: 'service' as const, actorId: 'task-handoff' };
    const blind = { admission: f.admission, execution: {} };
    expect(await turnRootOf(blind, f.scope, own)).toBe(own);
    expect(await turnTaskModeOf(blind, f.scope, own)).toBe('plan');
    expect(await turnRootOf(blind, f.scope, steer)).toBeNull();
    expect(await turnTaskModeOf(blind, f.scope, steer)).toBeUndefined();

    const answering = (patch: Partial<RunRow>) => ({
      admission: f.admission,
      execution: {
        runStatus: async () => ({ status: 'succeeded', sessionId: first.sessionId, ...patch })
      }
    });
    expect(await turnRootOf(answering({ answeringInputSeq: 1 }), f.scope, steer)).toMatchObject({
      inputSeq: 1
    });
    expect(
      await turnRootOf(
        answering({ answeringInputSeq: 1, sessionId: newEntityId() }),
        f.scope,
        steer
      )
    ).toBeNull();
    expect(await turnRootOf(answering({ answeringInputSeq: 2 }), f.scope, steer)).toBeNull();
  });
});
