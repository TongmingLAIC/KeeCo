import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { RunFacts } from '@keeco/execution-plane';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  type SessionExecutionPort,
  type SessionInputRecord
} from '@keeco/session';
import { SessionTaskHandoff } from '../packages/execution-plane/src/session-task-handoff.js';

type Body = Parameters<SessionService['submit']>[2];
type Sent = Parameters<SessionExecutionPort['submitRun']>[0];
type TurnShape = {
  body?: Partial<Body>;
  handoff?: Record<string, unknown>;
  question?: boolean;
  facts?: Partial<RunFacts>;
  pending?: boolean;
  live?: boolean;
};

const AT = '2026-02-03T08:00:01.000Z';
const LATER = '2026-02-03T08:00:02.000Z';
const plan = {
  mode: 'plan',
  task: '梳理登录超时的处理链路并给出方案',
  reason: '涉及网关、会话与前端三处'
};

async function fixture() {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
  const actor = { type: 'human' as const, id: newEntityId(), authorityCeiling: scope };
  const now = new Date('2026-02-03T08:00:00.000Z');
  const preflight = vi.fn<SessionExecutionPort['preflight']>(async () => ({ ok: true }));
  const sent: Sent[] = [];
  const service = new SessionService({
    store,
    admission,
    now: () => now,
    execution: {
      preflight,
      submitRun: async (input) => {
        sent.push(input);
        return { outcome: 'created', runId: newEntityId() };
      },
      cancelRun: async () => true
    }
  });
  const options = { store, admission, service };
  let handoff = new SessionTaskHandoff(options);
  const send = async (text: string, body: Partial<Body> = {}) => {
    const { submissionToken } = await service.createDraft(scope.tenantId, actor);
    const result = await service.submit(scope, actor, {
      kind: 'advance',
      ...body,
      submissionToken,
      text
    });
    if (!result.ok) throw new Error(result.message);
    return result;
  };
  const call = (runId: string, tool: string, value: unknown, at = AT) => ({
    runId,
    attemptId: 'attempt',
    kind: 'tool' as const,
    callId: `${tool}:${newEntityId()}`,
    providerOrTool: tool,
    dispatchState: 'completed' as const,
    receiptRecordedAt: at,
    receipt: { outcome: 'succeeded' as const, result: { value } }
  });
  const facts = (input: SessionInputRecord, shape: TurnShape = {}): RunFacts => {
    const runId = (input.claim as { claimedByRun: string }).claimedByRun;
    return {
      runId,
      runRole: 'root',
      executionKind: 'harness',
      status: 'succeeded',
      failure: null,
      output: '好的。',
      sourceInputSeq: input.inputSeq,
      answeringInputSeq: input.inputSeq,
      principalUserId: actor.id,
      nativeCalls: [
        call(runId, 'project.file.read', { text: 'const timeout = 30' }),
        ...(shape.question
          ? [
              call(runId, 'session.question', {
                questionId: newEntityId(),
                text: '会话存储用哪一种？',
                awaitingHuman: true
              })
            ]
          : []),
        ...(shape.handoff
          ? [call(runId, 'agent.finish', { status: 'idle', handoff: shape.handoff }, LATER)]
          : [])
      ],
      ...shape.facts
    };
  };
  const processed = async (input: SessionInputRecord) => {
    for (const step of ['applied', 'processed'] as const)
      await admission.markInputEvidence(scope, input.sessionId, input.id, step, {}, now);
  };
  const turn = async (text: string, shape: TurnShape = {}) => {
    const receipt = await send(text, shape.body);
    const sessionId = receipt.sessionId;
    const input = (await admission.getInput(scope, sessionId, receipt.inputId))!;
    const run = facts(input, shape);
    if (shape.pending) return { ...receipt, sessionId, input, run };
    await processed(input);
    if (!shape.live) core.runs.observe(run.runId, run.status);
    return { ...receipt, sessionId, input, run };
  };
  const reconcile = (turn: { sessionId: string; run: RunFacts }, restarted = false) => {
    if (restarted) handoff = new SessionTaskHandoff(options);
    return handoff.reconcile(scope, turn.sessionId, turn.run, now);
  };
  const inputs = (sessionId: string) => admission.listInputs(scope, sessionId);
  const cards = async (sessionId: string) =>
    (await store.listEvents(scope, sessionId, { limit: 1000 })).events.filter(
      (event) => event.type === 'task.handoff'
    );
  return {
    scope,
    actor,
    now,
    core,
    store,
    admission,
    service,
    preflight,
    sent,
    send,
    facts,
    processed,
    turn,
    reconcile,
    inputs,
    cards
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Turn = Awaited<ReturnType<Fixture['turn']>>;

const card = (
  runId: string,
  handoff: { mode: string; task: string; reason?: string },
  inputSeq = 1
) =>
  expect.objectContaining({
    eventId: `task-handoff:${runId}`,
    type: 'task.handoff',
    source: { kind: 'session', id: expect.any(String), eventId: `task-handoff:${runId}` },
    actor: { type: 'service', id: 'task-handoff' },
    itemId: `task-handoff:${runId}`,
    payload: {
      kind: 'task-handoff',
      runId,
      inputSeq,
      mode: handoff.mode,
      task: handoff.task,
      ...(handoff.reason ? { reason: handoff.reason } : {}),
      conversation: expect.objectContaining({ kind: 'notice', runId, inputSeq })
    }
  });

describe('mode change the assistant proposes after a turn', () => {
  it("queues a proposed plan as the person's next turn and grants nothing beyond it", async () => {
    const f = await fixture();
    const first = await f.turn('修复登录超时', { handoff: plan });
    expect(await f.reconcile(first)).toBe('queued');
    expect(f.sent).toHaveLength(2);
    const ceiling = {
      ...f.scope,
      onBehalfOf: { userId: f.actor.id, source: 'automation' },
      continuationRunId: first.run.runId,
      taskHandoff: { sourceInputSeq: 1, mode: 'plan' },
      executionOptions: { taskMode: 'plan' }
    };
    const queued = (await f.inputs(first.sessionId)).at(-1)!;
    expect(queued).toMatchObject({
      kind: 'advance',
      actorType: 'service',
      actorId: 'task-handoff',
      content: {
        text: plan.task,
        handoff: { runId: first.run.runId, inputSeq: 1, mode: plan.mode, reason: plan.reason }
      }
    });
    expect(queued.authorityCeiling).toEqual({ ...ceiling, planningProjectId: null });
    expect(f.sent[1]).toMatchObject({
      kind: 'advance',
      idempotencyKey: `session-input:${queued.id}`,
      prompt: plan.task,
      actor: { type: 'service', id: 'task-handoff', authorityCeiling: ceiling }
    });
    expect(f.preflight).toHaveBeenCalledWith(
      expect.objectContaining({
        continuationRunId: first.run.runId,
        executionOptions: { taskMode: 'plan' }
      })
    );
    expect(await f.service.turnTaskMode(f.scope, queued)).toBe('plan');
    expect(await f.cards(first.sessionId)).toEqual([]);
  });

  it('settles each turn once, also after a restart', async () => {
    const f = await fixture();
    const first = await f.turn('修复登录超时', { handoff: plan });
    expect(await f.reconcile(first)).toBe('queued');
    expect(await f.reconcile(first)).toBe('none');
    expect(await f.reconcile(first, true)).toBe('none');
    expect(f.sent).toHaveLength(2);
    expect(await f.cards(first.sessionId)).toEqual([]);
  });

  it.each([
    { name: 'an execution proposal', handoff: { mode: 'execute', task: '开始修改登录超时' } },
    { name: 'a goal proposal', handoff: { mode: 'goal', task: '持续修复登录超时直到自测通过' } },
    {
      name: 'a plan proposed in an ask turn',
      handoff: plan,
      body: { executionOptions: { taskMode: 'ask' as const } }
    },
    {
      name: 'a plan proposed beside a question the person must answer',
      handoff: plan,
      question: true
    }
  ] satisfies readonly {
    name: string;
    handoff: { mode: string; task: string; reason?: string };
    body?: TurnShape['body'];
    question?: boolean;
  }[])('leaves only a card for $name', async ({ handoff, ...shape }) => {
    const f = await fixture();
    const first = await f.turn('修复登录超时', { ...shape, handoff });
    expect(await f.reconcile(first)).toBe('proposed');
    expect(f.sent).toHaveLength(1);
    expect(await f.cards(first.sessionId)).toEqual([card(first.run.runId, handoff)]);
    expect(await f.reconcile(first)).toBe('none');
    await f.reconcile(first, true);
    expect(await f.cards(first.sessionId)).toHaveLength(1);
  });

  it.each([
    {
      name: 'a paused session',
      prepare: (f: Fixture, first: Turn) =>
        f.store.bumpStopEpoch(f.scope, first.sessionId, 0, f.now, true)
    },
    { name: 'a session whose turn is still running', turn: { live: true } },
    { name: "someone else's turn", turn: { facts: { principalUserId: newEntityId() } } }
  ] satisfies readonly {
    name: string;
    turn?: TurnShape;
    prepare?: (f: Fixture, first: Turn) => Promise<unknown>;
  }[])('leaves only a card in $name', async ({ turn, prepare }) => {
    const f = await fixture();
    const first = await f.turn('修复登录超时', { handoff: plan, ...turn });
    await prepare?.(f, first);
    expect(await f.reconcile(first)).toBe('proposed');
    expect(f.sent).toHaveLength(1);
    expect(await f.cards(first.sessionId)).toEqual([card(first.run.runId, plan)]);
  });

  it('keeps the card when the plan turn is refused or cannot be recorded', async () => {
    const f = await fixture();
    const submit = vi.spyOn(f.service, 'submit');
    const first = await f.turn('修复登录超时', { handoff: plan });
    submit.mockResolvedValueOnce({
      ok: false,
      code: 'permission_denied',
      status: 403,
      message: '无权向该会话发送内容。'
    });
    expect(await f.reconcile(first)).toBe('proposed');

    const second = await f.turn('顺便统一错误提示', {
      handoff: { mode: 'plan', task: '统一登录相关的错误提示' },
      body: { sessionId: first.sessionId }
    });
    submit.mockRejectedValueOnce(new Error('storage unavailable'));
    expect(await f.reconcile(second)).toBe('proposed');
    expect(await f.cards(first.sessionId)).toEqual([
      card(first.run.runId, plan),
      card(second.run.runId, { mode: 'plan', task: '统一登录相关的错误提示' }, 2)
    ]);
    expect((await f.inputs(first.sessionId)).at(-1)!.inputSeq).toBe(2);
  });

  it.each([
    {
      name: 'a failed run',
      turn: {
        handoff: plan,
        facts: { status: 'failed', failure: { code: 'model_error', message: 'x' } }
      }
    },
    { name: 'a canceled run', turn: { handoff: plan, facts: { status: 'canceled' } } },
    { name: 'a child run', turn: { handoff: plan, facts: { runRole: 'child' } } },
    { name: 'a run that finalized without a proposal', turn: {} },
    { name: 'a proposal without a task', turn: { handoff: { mode: 'plan' } } },
    {
      name: 'a plan turn, which would propose another plan',
      turn: { handoff: plan, body: { executionOptions: { taskMode: 'plan' as const } } }
    },
    { name: 'a turn that has not finished answering', turn: { handoff: plan, pending: true } }
  ] satisfies readonly { name: string; turn: TurnShape }[])('drops $name', async ({ turn }) => {
    const f = await fixture();
    const first = await f.turn('修复登录超时', turn);
    expect(await f.reconcile(first)).toBe('none');
    expect(f.sent).toHaveLength(1);
    expect(await f.cards(first.sessionId)).toEqual([]);
  });

  it('drops a proposal the person has already moved past, and keeps one across a note', async () => {
    const moved = await fixture();
    const first = await moved.turn('修复登录超时', { handoff: plan });
    await moved.send('先别动，我换个思路', { sessionId: first.sessionId });
    expect(await moved.reconcile(first)).toBe('none');
    expect(await moved.cards(first.sessionId)).toEqual([]);

    const noted = await fixture();
    const base = await noted.turn('修复登录超时', { handoff: plan });
    await noted.send('补充：超时时间在配置文件里', { sessionId: base.sessionId, kind: 'context' });
    expect(await noted.reconcile(base)).toBe('queued');
    expect((await noted.inputs(base.sessionId)).at(-1)).toMatchObject({ actorId: 'task-handoff' });
  });

  it('drops a proposal when the session was archived', async () => {
    const f = await fixture();
    const first = await f.turn('修复登录超时', { handoff: plan });
    const session = (await f.store.getSession(f.scope, first.sessionId))!;
    expect(
      await f.store.setLifecycle(f.scope, first.sessionId, 'archived', session.revision, f.now)
    ).toMatchObject({ outcome: 'updated' });
    expect(await f.reconcile(first)).toBe('none');
    expect(f.sent).toHaveLength(1);
    expect(await f.cards(first.sessionId)).toEqual([]);
  });

  it('drops a proposal made by a turn the engine carried itself', async () => {
    const f = await fixture();
    const first = await f.turn('修复登录超时');
    const continued = await f.service.submit(
      f.scope,
      {
        type: 'service',
        id: 'delegation',
        authorityCeiling: {
          ...f.scope,
          onBehalfOf: { userId: f.actor.id },
          continuationRunId: first.run.runId
        }
      },
      {
        submissionToken: `carry:${first.run.runId}`,
        sessionId: first.sessionId,
        kind: 'advance',
        text: '继续'
      }
    );
    if (!continued.ok) throw new Error(continued.message);
    const input = (await f.inputs(first.sessionId)).at(-1)!;
    await f.processed(input);
    const run = { ...f.facts(input, { handoff: plan }), runRole: 'continuation' as const };
    f.core.runs.observe(run.runId, run.status);
    expect(await f.reconcile({ ...first, run })).toBe('none');
    expect(f.sent).toHaveLength(2);
    expect(await f.cards(first.sessionId)).toEqual([]);
  });

  it('keeps a proposal across a steer the turn adopted and drops it across one it did not', async () => {
    const adopted = await fixture();
    const first = await adopted.turn('修复登录超时', { handoff: plan, live: true });
    await adopted.send('顺带看一下重试', {
      sessionId: first.sessionId,
      kind: 'steer',
      targetRunId: first.run.runId
    });
    adopted.core.runs.observe(first.run.runId, 'succeeded');
    const steer = (await adopted.inputs(first.sessionId)).at(-1)!;
    expect(steer).toMatchObject({ kind: 'steer', status: 'runtime_received' });
    expect(
      await adopted.reconcile({ ...first, run: { ...first.run, adoptedSteerInputIds: [steer.id] } })
    ).toBe('queued');

    const ignored = await fixture();
    const base = await ignored.turn('修复登录超时', { handoff: plan, live: true });
    await ignored.send('顺带看一下重试', {
      sessionId: base.sessionId,
      kind: 'steer',
      targetRunId: base.run.runId
    });
    ignored.core.runs.observe(base.run.runId, 'succeeded');
    expect(await ignored.reconcile(base)).toBe('none');
    expect(await ignored.cards(base.sessionId)).toEqual([]);
  });
});
