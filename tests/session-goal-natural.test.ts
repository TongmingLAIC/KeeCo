import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { SessionGoalCompletionEvidence } from '@keeco/contracts';
import {
  AgentRunService,
  buildExecutionBinding,
  historyContentDigest,
  InMemoryRunStore
} from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '../packages/execution-plane/src/session-run-port.js';
import type { RunFacts } from '@keeco/execution-plane';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionGoalContinuation,
  SessionService,
  type SessionDelegationRecord,
  type SessionExecutionPort,
  type SessionInputRecord
} from '@keeco/session';
import {
  reconcileSessionGoalCompletion,
  type GoalSettleOutcome
} from '../packages/execution-plane/src/session-goal-completion.js';
import { SessionTaskHandoff } from '../packages/execution-plane/src/session-task-handoff.js';

type Body = Parameters<SessionService['submit']>[2];
type Sent = Parameters<SessionExecutionPort['submitRun']>[0];
type RunRow = NonNullable<Awaited<ReturnType<NonNullable<SessionExecutionPort['runStatus']>>>>;
type Work = {
  tool: string;
  id?: string;
  value: unknown;
  outcome?: 'succeeded' | 'failed';
  verification?: 'verified' | 'incomplete' | 'unknown';
  observation?: string;
};
type RoundShape = {
  work?: Work | false;
  question?: boolean;
  handoff?: Record<string, unknown>;
  finish?: Record<string, unknown> | false;
  facts?: Partial<RunFacts>;
  live?: boolean;
};
type Turn = {
  sessionId: string;
  input: SessionInputRecord;
  run: RunFacts;
  outcome?: GoalSettleOutcome;
};

const OBJECTIVE = '完成登录页并通过自测';
const START = new Date('2026-02-03T08:00:00.000Z');
const AT = '2026-02-03T08:00:01.000Z';
const LATER = '2026-02-03T08:00:02.000Z';
const PLAN = '修改 answer 为 42，保留导出名，再运行验证。';
const RESULT = { exitCode: 0, stdout: 'checks passed' };
const EVIDENCE: SessionGoalCompletionEvidence[] = [
  {
    callId: 'tool:check',
    tool: 'project.process.run',
    resultDigest: historyContentDigest(JSON.stringify(RESULT))
  }
];
const REPORT = {
  objective: OBJECTIVE,
  summary: '实现并检查通过。',
  criteria: [{ requirement: '实现并通过检查', callIds: ['check'] }]
};
const CLAIM = {
  work: { tool: 'project.process.run', id: 'tool:check', value: RESULT },
  finish: {
    status: 'completed',
    summary: '完成',
    goalCompletion: { report: REPORT, evidence: EVIDENCE }
  }
} satisfies RoundShape;
const FAILED = {
  facts: { status: 'failed' as const, failure: { code: 'model_error', message: '模型不可用' } }
} satisfies RoundShape;
const PROPOSAL = {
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
  const clock = { now: START };
  const advance = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  const runs = new Map<string, RunRow>();
  const sent: Sent[] = [];
  const delegations: SessionDelegationRecord[] = [];
  const service = new SessionService({
    store,
    admission,
    now: () => clock.now,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async (input) => {
        sent.push(input);
        return { outcome: 'created', runId: newEntityId() };
      },
      cancelRun: async () => true,
      runStatus: async (_tenantId, runId) => runs.get(runId) ?? null
    }
  });
  const engine = new SessionGoalContinuation({
    store,
    goals: store,
    sessions: service,
    now: () => clock.now
  });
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
  const call = (
    runId: string,
    tool: string,
    value: unknown,
    id = `${tool}:${newEntityId()}`,
    at = AT,
    work?: Work
  ) => ({
    runId,
    attemptId: 'attempt',
    kind: 'tool' as const,
    callId: id,
    providerOrTool: tool,
    dispatchState: 'completed' as const,
    receiptRecordedAt: at,
    receipt: {
      outcome: work?.outcome ?? ('succeeded' as const),
      result: {
        value,
        ...(work?.observation ? { observation: work.observation } : {}),
        ...(work?.verification ? { verification: { outcome: work.verification } } : {})
      }
    }
  });
  const facts = (input: SessionInputRecord, shape: RoundShape = {}): RunFacts => {
    const runId = (input.claim as { claimedByRun: string }).claimedByRun;
    const work =
      shape.work === undefined
        ? { tool: 'project.file.read', value: { text: 'const timeout = 30' } }
        : shape.work;
    const finish =
      shape.finish === undefined
        ? { status: 'idle', ...(shape.handoff ? { handoff: shape.handoff } : {}) }
        : shape.finish;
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
        ...(work ? [call(runId, work.tool, work.value, work.id, AT, work)] : []),
        ...(shape.question
          ? [
              call(runId, 'session.question', {
                questionId: newEntityId(),
                text: '会话存储用哪一种？',
                awaitingHuman: true
              })
            ]
          : []),
        ...(finish ? [call(runId, 'agent.finish', finish, undefined, LATER)] : [])
      ],
      ...shape.facts
    };
  };
  const processed = async (input: SessionInputRecord) => {
    for (const step of ['applied', 'processed'] as const)
      await admission.markInputEvidence(scope, input.sessionId, input.id, step, {}, clock.now);
  };
  const settle = (sessionId: string, run: RunFacts) =>
    reconcileSessionGoalCompletion({
      store,
      goals: store,
      admission,
      delegations: { listDelegations: async () => delegations },
      scope,
      sessionId,
      run,
      now: clock.now
    });
  const finish = async (turn: Turn): Promise<GoalSettleOutcome> => {
    core.runs.observe(turn.run.runId, turn.run.status);
    runs.set(turn.run.runId, {
      status: turn.run.status,
      sessionId: turn.sessionId,
      sourceInputSeq: turn.input.inputSeq,
      answeringInputSeq: turn.input.inputSeq,
      principalId: actor.id,
      output: turn.run.output,
      failure: turn.run.failure
    });
    const outcome = await settle(turn.sessionId, turn.run);
    await processed(turn.input);
    return outcome;
  };
  const turn = async (
    text: string,
    body: Partial<Body> = {},
    shape: RoundShape = {}
  ): Promise<Turn> => {
    const receipt = await send(text, body);
    const sessionId = receipt.sessionId;
    const input = (await admission.getInput(scope, sessionId, receipt.inputId))!;
    const pending: Turn = { sessionId, input, run: facts(input, shape) };
    if (shape.live) return pending;
    return { ...pending, outcome: await finish(pending) };
  };
  const launch = async (objective: string, body: Partial<Body> = {}) => {
    const note = await send(objective, { ...body, kind: 'context' });
    const source = { inputId: note.inputId, inputSeq: note.inputSeq };
    const goal = await engine.launchGoal(scope, actor, note.sessionId, source, objective, {
      plugins: [],
      connectors: [],
      attachmentVersionIds: [],
      executionOptions: { ...body.executionOptions, taskMode: 'execute' }
    });
    return { sessionId: note.sessionId, goalId: goal.id, goal, source };
  };
  const woke = async (sessionId: string, goalId: string, shape: RoundShape = {}): Promise<Turn> => {
    expect(await engine.wakeDue()).toEqual([{ goalId, outcome: 'woken' }]);
    const input = (await admission.listInputs(scope, sessionId)).at(-1)!;
    expect(input.actorId).toBe('goal-continuation');
    return { sessionId, input, run: facts(input, shape) };
  };
  const round = async (sessionId: string, goalId: string, shape: RoundShape = {}) =>
    finish(await woke(sessionId, goalId, shape));
  const goalOf = async (sessionId: string, goalId: string) =>
    (await store.getGoal(scope, sessionId, goalId))!;
  const inputs = (sessionId: string) => admission.listInputs(scope, sessionId);
  const events = async (sessionId: string, type: string) =>
    (await store.listEvents(scope, sessionId, { limit: 1000 })).events.filter(
      (event) => event.type === type
    );
  const handoff = (turn: Turn) =>
    new SessionTaskHandoff({ store, admission, service }).reconcile(
      scope,
      turn.sessionId,
      turn.run,
      clock.now
    );
  const prompt = () => sent.at(-1)!.prompt;
  const resume = async (sessionId: string, goalId: string) => {
    const goal = await goalOf(sessionId, goalId);
    return engine.controlGoal(scope, actor, sessionId, goalId, {
      expectedRevision: goal.revision,
      status: 'active'
    });
  };
  return {
    scope,
    actor,
    clock,
    advance,
    store,
    admission,
    service,
    engine,
    sent,
    delegations,
    send,
    facts,
    settle,
    finish,
    turn,
    launch,
    woke,
    round,
    goalOf,
    inputs,
    events,
    handoff,
    prompt,
    resume
  };
}

describe('a natural goal', () => {
  it.each(['same', 'twice', 'another goal', 'another session', 'another failure'] as const)(
    'recovers the visible plan only after truncation of the previous goal round (%s)',
    async (source) => {
      const f = await fixture();
      const { scope, store, admission } = f;
      const { sessionId, goalId } = await f.launch(OBJECTIVE);
      const failure = {
        code: source === 'another failure' ? 'provider_timeout' : 'provider_truncated',
        message: 'private provider detail'
      };
      const first = await f.woke(sessionId, goalId, {
        facts: { status: 'failed', failure },
        finish: false
      });
      await f.finish(first);
      const runId = first.run.runId;
      let prior = first;
      if (source === 'twice') {
        f.advance(15000);
        prior = await f.woke(sessionId, goalId, {
          facts: { status: 'failed', failure },
          finish: false
        });
        await f.finish(prior);
      }
      const callId = newEntityId();
      await store.appendEvents(scope, sessionId, [
        {
          eventId: callId,
          itemId: callId,
          type: 'call.updated',
          source: { kind: 'run', id: runId, eventId: callId },
          actor: { type: 'service', id: 'run-projection' },
          payload: {
            runId,
            callId,
            kind: 'tool',
            tool: 'agent.plan',
            sourceInputSeq: first.input.inputSeq
          },
          occurredAt: f.clock.now
        }
      ]);
      const binding = buildExecutionBinding({
        principal: {
          ...scope,
          subject: { kind: 'user', id: f.actor.id },
          source: 'automation',
          delegatedBy: null
        },
        agent: null,
        model: null,
        tools: [],
        skills: [],
        budget: { maxCalls: 5, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: 'execution-binding-compiler/v1'
      });
      const runStore = new InMemoryRunStore();
      const sections =
        source === 'twice'
          ? [
              {
                role: 'notice' as const,
                inputId: null,
                runId,
                text: JSON.stringify({ historicalPlan: { runId } })
              }
            ]
          : [];
      vi.spyOn(runStore, 'getRun').mockResolvedValue({
        ...scope,
        id: prior.run.runId,
        authority: 'test',
        idempotencyKey: prior.input.id,
        idempotencyDigest: historyContentDigest(OBJECTIVE),
        binding,
        budget: binding.budget,
        output: null,
        usage: { callsCreated: 1, attemptsCreated: 1 },
        leaseGeneration: 1,
        barrier: { active: false, reason: null, targetCheckpointId: null },
        driverState: null,
        driverVersion: 1,
        createdAt: f.clock.now,
        updatedAt: f.clock.now,
        status: 'failed',
        failure,
        input: {
          prompt: OBJECTIVE,
          tools: [],
          principal: binding.principal,
          sessionContext: {
            digest: historyContentDigest(JSON.stringify(sections)),
            sessionId: source === 'another session' ? newEntityId() : sessionId,
            policyRevision: (await store.getSession(scope, sessionId))!.policyRevision,
            sourceInputSeq: 1,
            answeringInputSeq: prior.input.inputSeq,
            sections,
            goalContinuation: {
              goalId: source === 'another goal' ? newEntityId() : goalId,
              wake: source === 'twice' ? 2 : 1
            }
          }
        }
      });
      const runs = new AgentRunService({
        store: runStore,
        targets: [],
        authority: 'test',
        scope,
        workerId: 'test'
      });
      const submit = vi.spyOn(runs, 'submit').mockResolvedValue({
        outcome: 'refused',
        reason: 'model_unavailable',
        message: 'capture only'
      });
      const execution = createAgentRunSessionExecutionPort({
        recordedResults: recordedResultFacts,
        runs,
        runStore,
        workspaceId: scope.workspaceId,
        nativeTools: [],
        session: { store, admission },
        messages: {
          reconcile: async () => {},
          getMessage: async () => null,
          getCall: async () => ({
            tool: 'agent.plan',
            outcome: 'succeeded',
            result: { value: { steps: [{ text: PLAN, status: 'in_progress' }] } }
          })
        }
      });
      const now = () => f.clock.now;
      const sessions = new SessionService({
        store,
        admission,
        now,
        execution: {
          ...execution,
          preflight: async () => ({ ok: true, executionBinding: binding })
        }
      });
      f.advance(source === 'twice' ? 60_000 : 15_000);
      await new SessionGoalContinuation({ store, goals: store, sessions, now }).wakeDue();
      const snapshot = submit.mock.calls[0]?.[1]?.sessionContext;
      expect(snapshot?.goalContinuation).toEqual({ goalId, wake: source === 'twice' ? 3 : 2 });
      expect(snapshot?.continuationRunId).toBeUndefined();
      const text = snapshot!.sections.map((s) => s.text).join('\n');
      const recovered = source === 'same' || source === 'twice';
      expect(text.includes(PLAN)).toBe(recovered);
      expect(text.includes('上一轮输出达到长度上限')).toBe(recovered);
      expect(text).not.toContain(failure.message);
    }
  );
  it.each(['ask', 'plan'] as const)(
    'runs in execute mode while the person works in %s mode, and budgets nothing',
    async (mode) => {
      const f = await fixture();
      const standing = await f.turn('怎么看日志', { executionOptions: { taskMode: mode } });
      expect(await f.service.turnTaskMode(f.scope, standing.input)).toBe(mode);
      const { sessionId, goalId, source } = await f.launch(OBJECTIVE, {
        sessionId: standing.sessionId,
        executionOptions: { taskMode: mode, approvalMode: 'on_demand' }
      });
      expect(await f.store.listGoals(f.scope, sessionId)).toEqual([
        expect.objectContaining({
          id: goalId,
          objective: OBJECTIVE,
          status: 'active',
          quota: null,
          continuationPolicy: null,
          stopEpoch: 0,
          nextWake: f.clock.now,
          authorization: expect.objectContaining({
            principalId: f.actor.id,
            sourceInputSeq: source.inputSeq,
            executionOptions: { approvalMode: 'on_demand', taskMode: 'execute' }
          })
        })
      ]);
      expect(await f.events(sessionId, 'goal.created')).toMatchObject([
        { payload: { goalId, objective: OBJECTIVE, status: 'active' } }
      ]);
      const first = await f.woke(sessionId, goalId);
      expect(first.input.authorityCeiling).toMatchObject({
        executionOptions: { approvalMode: 'on_demand', taskMode: 'execute' },
        goalContinuation: { goalId, wake: 1 },
        onBehalfOf: { userId: f.actor.id, source: 'automation' }
      });
      expect(await f.service.turnTaskMode(f.scope, first.input)).toBe('execute');
      expect(await f.finish(first)).toEqual({ rearmed: true });
      expect(f.prompt()).toContain(`[goal continuation 1] ${OBJECTIVE}`);
    }
  );

  it('refuses a pacing plan that has no quota to pace', async () => {
    const f = await fixture();
    const { sessionId } = await f.turn('先看一眼项目');
    await expect(
      f.engine.createGoal(f.scope, sessionId, {
        actor: f.actor,
        goalId: newEntityId(),
        objective: OBJECTIVE,
        now: f.clock.now,
        nextWake: f.clock.now,
        stopEpoch: 0,
        quota: null,
        continuationPolicy: { maxWakes: 3, intervalMs: 60_000 }
      })
    ).rejects.toMatchObject({
      code: 'goal_authorization_required',
      message: '续行计划需要明确的续行配额。'
    });
    expect(await f.store.listGoals(f.scope, sessionId)).toEqual([]);
    expect(await f.events(sessionId, 'goal.created')).toEqual([]);
  });

  it('ends the previous goal of the same person, and a retried launch finds the same one', async () => {
    const f = await fixture();
    const first = await f.launch('完成登录页');
    await f.round(first.sessionId, first.goalId);
    const second = await f.launch('并通过自测', { sessionId: first.sessionId });
    expect(await f.goalOf(first.sessionId, first.goalId)).toMatchObject({
      status: 'stopped',
      attention: null,
      nextWake: null
    });
    expect(await f.events(first.sessionId, 'goal.stopped')).toMatchObject([
      { payload: { goalId: first.goalId, status: 'stopped', reason: 'replaced' } }
    ]);
    expect(await f.store.listGoals(f.scope, first.sessionId)).toMatchObject([
      { id: first.goalId, status: 'stopped' },
      { id: second.goalId, status: 'active' }
    ]);
    const again = await f.engine.launchGoal(
      f.scope,
      f.actor,
      second.sessionId,
      second.source,
      second.goal.objective
    );
    expect(again.id).toBe(second.goalId);
    expect(await f.store.listGoals(f.scope, first.sessionId)).toHaveLength(2);
    expect(await f.engine.wakeDue()).toEqual([{ goalId: second.goalId, outcome: 'woken' }]);
    expect(f.prompt()).toContain('[goal continuation 1] 并通过自测');
  });

  it('created without execution options, keeps the ones its creator last sent with a turn', async () => {
    const f = await fixture();
    const options = { approvalMode: 'on_demand', thinkingEffort: 'high' } as const;
    const standing = await f.turn(
      '修复登录超时',
      { executionOptions: { taskMode: 'execute', ...options } },
      { handoff: PROPOSAL }
    );
    expect(await f.handoff(standing)).toBe('queued');
    const input = (await f.inputs(standing.sessionId)).at(-1)!;
    expect(input.actorId).toBe('task-handoff');
    await f.finish({
      sessionId: standing.sessionId,
      input,
      run: f.facts(input, { facts: { runRole: 'continuation', output: PLAN } })
    });
    await f.send('补充：超时时间在配置文件里', { sessionId: standing.sessionId, kind: 'context' });
    const goal = await f.engine.createGoal(f.scope, standing.sessionId, {
      actor: f.actor,
      goalId: newEntityId(),
      objective: OBJECTIVE,
      now: f.clock.now,
      nextWake: f.clock.now,
      stopEpoch: 0,
      quota: null,
      continuationPolicy: null
    });
    expect(goal.authorization).toMatchObject({
      executionOptions: { ...options, taskMode: 'execute' }
    });
    const first = await f.woke(standing.sessionId, goal.id);
    expect(first.input.authorityCeiling).toMatchObject({
      executionOptions: { ...options, taskMode: 'execute' }
    });
  });
});

describe('a round of a natural goal', () => {
  it('has no wake cap, and each round settles once', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const rounds: Turn[] = [];
    for (let wake = 1; wake <= 5; wake++) {
      const round = await f.woke(sessionId, goalId);
      rounds.push(round);
      if (wake === 1) {
        expect(await f.goalOf(sessionId, goalId)).toMatchObject({
          status: 'active',
          nextWake: new Date(f.clock.now.getTime() + 300_000)
        });
        expect(await f.engine.wakeDue()).toEqual([]);
      }
      expect(await f.finish(round)).toEqual({ rearmed: true });
      expect(f.prompt()).toContain(`[goal continuation ${wake}] ${OBJECTIVE}`);
    }
    const goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({ status: 'active', nextWake: f.clock.now, quota: null });
    expect(goal.attention ?? null).toBeNull();
    expect(goal.authorization?.round).toEqual({
      wake: 5,
      outcome: 'continued',
      runId: rounds.at(-1)!.run.runId,
      streak: 5,
      at: f.clock.now.toISOString()
    });
    expect(await f.events(sessionId, 'goal.woken')).toMatchObject(
      [1, 2, 3, 4, 5].map((wake) => ({ payload: { goalId, wake } }))
    );
    expect(await f.settle(sessionId, rounds.at(-1)!.run)).toEqual({ rearmed: false });
    expect(await f.goalOf(sessionId, goalId)).toMatchObject({
      revision: goal.revision,
      updatedAt: goal.updatedAt
    });
  });

  it('requires explicit resume after an operation with an unknown outcome', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    await f.round(sessionId, goalId, {
      facts: {
        status: 'failed',
        failure: { code: 'unknown_side_effect', message: '操作结果未确认' }
      }
    });
    expect(await f.goalOf(sessionId, goalId)).toMatchObject({
      status: 'paused',
      nextWake: null,
      authorization: { round: { wake: 1, outcome: 'interrupted' } }
    });
    await f.turn('上一步发生了什么？', { sessionId });
    f.advance(300_000);
    expect(await f.engine.wakeDue()).toEqual([]);
    await f.resume(sessionId, goalId);
    await f.round(sessionId, goalId);
    expect(f.prompt()).toContain(`[goal continuation 2] ${OBJECTIVE}`);
  });

  it('retries a failed round with backoff, and pauses after three failures until the person continues it', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const start = f.clock.now;
    expect(await f.round(sessionId, goalId, FAILED)).toEqual({ rearmed: false });
    let goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'active',
      authorization: { round: { wake: 1, outcome: 'failed', streak: 1 } }
    });
    expect(goal.attention ?? null).toBeNull();
    expect(goal.nextWake).toEqual(new Date(start.getTime() + 15_000));
    expect(await f.engine.wakeDue()).toEqual([]);

    f.advance(15_000);
    await f.round(sessionId, goalId, FAILED);
    goal = await f.goalOf(sessionId, goalId);
    expect(goal.authorization?.round).toMatchObject({ wake: 2, outcome: 'failed', streak: 2 });
    expect(goal.status).toBe('active');
    expect(goal.nextWake).toEqual(new Date(start.getTime() + 75_000));

    f.advance(60_000);
    await f.round(sessionId, goalId, FAILED);
    goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'paused',
      nextWake: null,
      authorization: { round: { wake: 3, outcome: 'failed', streak: 3 } },
      attention: {
        kind: 'execution_failed',
        reason: 'model_unavailable',
        occurredAt: f.clock.now.toISOString()
      }
    });
    expect(await f.engine.wakeDue()).toEqual([]);

    const resumed = await f.resume(sessionId, goalId);
    expect(resumed).toMatchObject({ status: 'active', attention: null, nextWake: f.clock.now });
    expect(resumed.authorization?.round).toBeUndefined();
    await f.round(sessionId, goalId);
    expect(f.prompt()).toContain(`[goal continuation 4] ${OBJECTIVE}`);
  });

  it('pauses when failed and stalled rounds alternate without any progress between them', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const wait = async () => {
      const { nextWake } = await f.goalOf(sessionId, goalId);
      f.advance(Math.max(0, nextWake!.getTime() - f.clock.now.getTime()));
    };
    await f.round(sessionId, goalId, FAILED);
    await wait();
    await f.round(sessionId, goalId);
    await f.round(sessionId, goalId, FAILED);
    await wait();
    await f.round(sessionId, goalId, { work: false });
    expect((await f.goalOf(sessionId, goalId)).status).toBe('active');
    await f.round(sessionId, goalId, FAILED);
    expect(await f.goalOf(sessionId, goalId)).toMatchObject({
      status: 'paused',
      nextWake: null,
      authorization: { round: { wake: 5, outcome: 'failed', streak: 1 } },
      attention: { kind: 'execution_failed', reason: 'model_unavailable' }
    });
  });

  it('completes only after the work an earlier round delegated has settled, checking less and less often', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const first = await f.woke(sessionId, goalId);
    const task = {
      id: newEntityId(),
      parentRunId: first.run.runId,
      childRunId: newEntityId(),
      state: 'dispatched'
    } as SessionDelegationRecord;
    const unrelated = { ...task, id: newEntityId(), parentRunId: newEntityId() };
    f.delegations.push(task, unrelated);
    await f.finish(first);
    const waits = [];
    for (let i = 0; i < 6; i++) {
      await f.round(sessionId, goalId, CLAIM);
      const goal = await f.goalOf(sessionId, goalId);
      expect(goal.status).toBe('active');
      waits.push(goal.nextWake!.getTime() - f.clock.now.getTime());
      f.advance(waits.at(-1)!);
    }
    expect(waits).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000]);
    f.delegations[0] = { ...task, state: 'settled' };
    await f.round(sessionId, goalId, CLAIM);
    expect((await f.goalOf(sessionId, goalId)).status).toBe('complete');
  });

  it('pauses after two rounds without progress, and an explicit continue starts the guard afresh', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    expect(await f.round(sessionId, goalId, { work: false })).toEqual({ rearmed: true });
    let goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'active',
      authorization: { round: { wake: 1, outcome: 'stalled', streak: 1 } }
    });
    expect(await f.round(sessionId, goalId, { work: false })).toEqual({ rearmed: false });
    goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'paused',
      nextWake: null,
      authorization: { round: { wake: 2, outcome: 'stalled', streak: 2 } },
      attention: { kind: 'blocked', reason: 'no_progress' }
    });
    expect(await f.engine.wakeDue()).toEqual([]);
    await f.resume(sessionId, goalId);
    await f.round(sessionId, goalId, { work: false });
    goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'active',
      authorization: { round: { wake: 3, outcome: 'stalled', streak: 1 } }
    });
    expect(f.prompt()).toContain(`[goal continuation 3] ${OBJECTIVE}`);
  });

  it('counts a read once across rounds even when requests alternate, until the person continues', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const read = async (version: string) => {
      const work = {
        tool: 'project.file.read',
        value: { text: 'private file content', version },
        observation: version.repeat(64)
      };
      await f.round(sessionId, goalId, { work });
      return f.goalOf(sessionId, goalId);
    };
    expect((await read('a')).authorization?.round?.outcome).toBe('continued');
    expect((await read('a')).authorization?.round?.outcome).toBe('stalled');
    const changed = await read('b');
    expect(changed.authorization?.round?.outcome).toBe('continued');
    expect(JSON.stringify(changed.authorization?.round)).not.toContain('private file content');
    expect((await read('a')).authorization?.round?.outcome).toBe('stalled');
    expect(await read('b')).toMatchObject({
      status: 'paused',
      attention: { reason: 'no_progress' }
    });
    await f.resume(sessionId, goalId);
    expect((await read('b')).authorization?.round?.outcome).toBe('continued');
  });

  it('does not reuse observations across new user instructions', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const work = { tool: 'project.file.read', value: { text: 'x' }, observation: 'a'.repeat(64) };
    await f.round(sessionId, goalId, { work });
    await f.turn('按刚刚确认的范围再核对一次', { sessionId });
    await f.round(sessionId, goalId, { work });
    expect((await f.goalOf(sessionId, goalId)).authorization?.round?.outcome).toBe('continued');
  });

  it('counts confirmed work but not failed dispatches, failed results or unproven effects', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const work = async (work: Work) => {
      await f.round(sessionId, goalId, { work });
      return (await f.goalOf(sessionId, goalId)).authorization?.round?.outcome;
    };
    const update = {
      tool: 'todos.update',
      value: { todos: [{ id: newEntityId(), completed: true }] }
    };
    expect(await work({ ...update, outcome: 'failed' })).toBe('stalled');
    expect(await work({ ...update, verification: 'verified' })).toBe('continued');
    expect(await work({ ...update, verification: 'incomplete' })).toBe('stalled');
    expect(await work({ ...update, verification: 'verified' })).toBe('continued');
    expect(await work({ ...update, verification: 'unknown' })).toBe('stalled');
    const failedCheck = { status: 'completed', result: { exitCode: 1 } };
    expect(await work({ tool: 'project.process.run', value: failedCheck })).toBe('stalled');
    expect((await f.goalOf(sessionId, goalId)).status).toBe('paused');
  });

  it('tracks a read plan by its returned result, not each new child run', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const plan = async (status: string) => {
      const value = {
        status,
        childRunId: newEntityId(),
        ...(status === 'succeeded'
          ? { result: RESULT, resultDigest: historyContentDigest(JSON.stringify(RESULT)) }
          : {})
      };
      await f.round(sessionId, goalId, { work: { tool: 'agent.executePlan', value } });
      return (await f.goalOf(sessionId, goalId)).authorization?.round?.outcome;
    };
    expect(await plan('succeeded')).toBe('continued');
    expect(await plan('succeeded')).toBe('stalled');
    expect(await plan('failed')).toBe('stalled');
  });

  it('waits for the answer to a question a round asked', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    expect(await f.round(sessionId, goalId, { question: true })).toEqual({ rearmed: false });
    let goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'paused',
      nextWake: null,
      authorization: { round: { wake: 1, outcome: 'asked' } },
      attention: { kind: 'blocked', reason: 'awaiting_answer' }
    });
    expect(await f.engine.wakeDue()).toEqual([]);
    const answer = await f.turn('会话存储用 SQLite', { sessionId });
    expect(answer.outcome).toEqual({ rearmed: true });
    goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({ status: 'active', attention: null, nextWake: f.clock.now });
    expect(goal.authorization?.round).toMatchObject({ wake: 1, outcome: 'asked' });
    await f.round(sessionId, goalId);
    expect(f.prompt()).toContain(`[goal continuation 2] ${OBJECTIVE}`);
  });

  it('waits for a decision when a round reports that it is blocked', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    await f.round(sessionId, goalId, {
      finish: { status: 'blocked', summary: '需要确认是否删除旧表' }
    });
    const goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'paused',
      nextWake: null,
      authorization: { round: { wake: 1, outcome: 'blocked' } },
      attention: { kind: 'blocked', reason: 'needs_user' }
    });
    expect(await f.engine.wakeDue()).toEqual([]);
    const decision = await f.turn('保留旧表，只加字段', { sessionId });
    expect(decision.outcome).toEqual({ rearmed: true });
    expect(await f.goalOf(sessionId, goalId)).toMatchObject({
      status: 'active',
      attention: null,
      nextWake: f.clock.now
    });
  });

  it('pauses when its round is canceled, such as by a stop, until the person continues it', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    expect(await f.round(sessionId, goalId, { facts: { status: 'canceled' } })).toEqual({
      rearmed: false
    });
    const goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'paused',
      nextWake: null,
      authorization: { round: { wake: 1, outcome: 'interrupted', streak: 1 } }
    });
    expect(goal.attention ?? null).toBeNull();
    expect(await f.engine.wakeDue()).toEqual([]);
    await f.resume(sessionId, goalId);
    await f.round(sessionId, goalId);
    expect(f.prompt()).toContain(`[goal continuation 2] ${OBJECTIVE}`);
  });

  it('completes on a report the receipts support, and keeps working on one they contradict', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const done = await f.woke(sessionId, goalId, CLAIM);
    expect(await f.finish(done)).toEqual({ rearmed: false });
    const goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'complete',
      nextWake: null,
      attention: null,
      completion: {
        kind: 'agent_reported',
        runId: done.run.runId,
        inputId: done.input.id,
        finishCallId: done.run.nativeCalls?.at(-1)?.callId,
        objectiveDigest: historyContentDigest(OBJECTIVE),
        report: REPORT,
        evidence: EVIDENCE
      }
    });
    expect(goal.authorization?.round).toBeUndefined();
    expect(await f.events(sessionId, 'goal.updated')).toMatchObject([
      { payload: { goalId, status: 'complete' } }
    ]);
    expect(await f.engine.wakeDue()).toEqual([]);
    expect(f.sent).toHaveLength(1);

    const lying = await fixture();
    const other = await lying.launch(OBJECTIVE);
    const forged = {
      ...CLAIM,
      finish: {
        ...CLAIM.finish,
        goalCompletion: {
          report: REPORT,
          evidence: [{ ...EVIDENCE[0]!, resultDigest: '0'.repeat(64) }]
        }
      }
    } satisfies RoundShape;
    expect(await lying.round(other.sessionId, other.goalId, forged)).toEqual({ rearmed: true });
    const doubted = await lying.goalOf(other.sessionId, other.goalId);
    expect(doubted).toMatchObject({
      status: 'active',
      authorization: { round: { wake: 1, outcome: 'stalled', streak: 1 } }
    });
    expect(doubted.completion ?? null).toBeNull();
  });

  it('judges a completion claim again when the person added something during the round', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const round = await f.woke(sessionId, goalId, CLAIM);
    await f.send('补充：不要动迁移脚本', { sessionId, kind: 'context' });
    expect(await f.finish(round)).toEqual({ rearmed: true });
    const goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'active',
      authorization: { round: { wake: 1, outcome: 'continued', streak: 1 } }
    });
    expect(goal.completion ?? null).toBeNull();
    await f.round(sessionId, goalId);
    expect(f.prompt()).toContain(`[goal continuation 2] ${OBJECTIVE}`);
  });
});

describe('a turn of the person while a natural goal waits', () => {
  it('holds the goal while a plan awaits review, and resumes it after the reviewed execution', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const plan = await f.turn(
      '梳理登录超时的处理链路',
      { sessionId, executionOptions: { taskMode: 'plan' } },
      { facts: { output: PLAN } }
    );
    expect(plan.outcome).toEqual({ rearmed: false });
    let goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'paused',
      nextWake: null,
      attention: { kind: 'blocked', reason: 'plan_review' }
    });
    expect(await f.engine.wakeDue()).toEqual([]);
    const review = await f.service.planForReview(f.scope, f.actor, sessionId);
    expect(review).toMatchObject({
      objective: '梳理登录超时的处理链路',
      markdown: PLAN,
      reference: { sourceInputId: plan.input.id, runId: plan.run.runId }
    });

    const again = await f.turn(
      '换一种思路再梳理',
      { sessionId, executionOptions: { taskMode: 'plan' } },
      { facts: { output: '只改 answer。' } }
    );
    expect(again.outcome).toEqual({ rearmed: false });
    expect(await f.goalOf(sessionId, goalId)).toMatchObject({
      revision: goal.revision,
      status: 'paused',
      attention: { kind: 'blocked', reason: 'plan_review' }
    });

    const latest = await f.service.planForReview(f.scope, f.actor, sessionId);
    const reviewed = await f.turn('按此方案执行', {
      sessionId,
      executionOptions: { taskMode: 'execute' },
      reviewedPlan: latest!.reference
    });
    expect(reviewed.outcome).toEqual({ rearmed: true });
    expect(f.prompt()).toContain('只改 answer。');
    goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({ status: 'active', attention: null, nextWake: f.clock.now });
    await f.round(sessionId, goalId);
    expect(f.prompt()).toContain(`[goal continuation 1] ${OBJECTIVE}`);
  });

  it('is neither held nor released by a plan turn that failed', async () => {
    const running = await fixture();
    const open = await running.launch(OBJECTIVE);
    const first = await running.turn(
      '梳理登录超时的处理链路',
      { sessionId: open.sessionId, executionOptions: { taskMode: 'plan' } },
      FAILED
    );
    expect(first.outcome).toEqual({ rearmed: false });
    expect(await running.goalOf(open.sessionId, open.goalId)).toMatchObject({
      status: 'active',
      nextWake: running.clock.now
    });
    await running.round(open.sessionId, open.goalId);
    expect(running.prompt()).toContain(`[goal continuation 1] ${OBJECTIVE}`);

    const held = await fixture();
    const waiting = await held.launch(OBJECTIVE);
    await held.turn(
      '梳理登录超时的处理链路',
      { sessionId: waiting.sessionId, executionOptions: { taskMode: 'plan' } },
      { facts: { output: PLAN } }
    );
    const goal = await held.goalOf(waiting.sessionId, waiting.goalId);
    expect(goal).toMatchObject({
      status: 'paused',
      attention: { kind: 'blocked', reason: 'plan_review' }
    });
    const retry = await held.turn(
      '换一种思路再梳理',
      { sessionId: waiting.sessionId, executionOptions: { taskMode: 'plan' } },
      FAILED
    );
    expect(retry.outcome).toEqual({ rearmed: false });
    expect(await held.goalOf(waiting.sessionId, waiting.goalId)).toMatchObject({
      revision: goal.revision,
      status: 'paused',
      nextWake: null,
      attention: { kind: 'blocked', reason: 'plan_review' }
    });
    expect(await held.engine.wakeDue()).toEqual([]);
  });

  it('waits while the person must answer a question their own turn asked', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const asked = await f.turn('看看项目', { sessionId }, { question: true });
    expect(asked.outcome).toEqual({ rearmed: false });
    let goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'paused',
      nextWake: null,
      attention: { kind: 'blocked', reason: 'awaiting_answer' }
    });
    expect(await f.engine.wakeDue()).toEqual([]);
    const answer = await f.turn('先只读，不要改', { sessionId });
    expect(answer.outcome).toEqual({ rearmed: true });
    goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({ status: 'active', attention: null, nextWake: f.clock.now });
  });

  it('waits for a turn of the person that is still running, then starts once it settles', async () => {
    const f = await fixture();
    const busy = await f.turn('先看一眼项目', {}, { live: true });
    const { sessionId, goalId } = await f.launch(OBJECTIVE, { sessionId: busy.sessionId });
    expect(await f.engine.wakeDue()).toEqual([{ goalId, outcome: 'waiting_for_idle' }]);
    let goal = await f.goalOf(sessionId, goalId);
    expect(goal.status).toBe('active');
    expect(goal.nextWake).toEqual(new Date(f.clock.now.getTime() + 30_000));
    expect(await f.engine.wakeDue()).toEqual([]);
    expect(f.sent).toHaveLength(1);
    expect(await f.finish(busy)).toEqual({ rearmed: true });
    goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({ status: 'active', nextWake: f.clock.now });
    await f.round(sessionId, goalId);
    expect(f.prompt()).toContain(`[goal continuation 1] ${OBJECTIVE}`);
  });

  it('holds the goal for a plan the assistant proposed, until the person reviewed it', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const first = await f.turn('修复登录超时', { sessionId }, { handoff: PROPOSAL });
    expect(await f.handoff(first)).toBe('queued');
    const input = (await f.inputs(sessionId)).at(-1)!;
    expect(input.actorId).toBe('task-handoff');
    const plan: Turn = {
      sessionId,
      input,
      run: f.facts(input, { facts: { runRole: 'continuation', output: PLAN } })
    };
    expect(await f.finish(plan)).toEqual({ rearmed: false });
    const goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({
      status: 'paused',
      nextWake: null,
      attention: { kind: 'blocked', reason: 'plan_review' }
    });
    expect(await f.engine.wakeDue()).toEqual([]);
    const review = await f.service.planForReview(f.scope, f.actor, sessionId);
    expect(review).toMatchObject({
      objective: PROPOSAL.task,
      markdown: PLAN,
      reference: { sourceInputId: input.id, runId: plan.run.runId }
    });
    const reviewed = await f.turn('按此方案执行', {
      sessionId,
      executionOptions: { taskMode: 'execute' },
      reviewedPlan: review!.reference
    });
    expect(reviewed.outcome).toEqual({ rearmed: true });
    expect(await f.goalOf(sessionId, goalId)).toMatchObject({
      status: 'active',
      attention: null,
      nextWake: f.clock.now
    });
    await f.round(sessionId, goalId);
    expect(f.prompt()).toContain(`[goal continuation 1] ${OBJECTIVE}`);
  });
});

describe('stopping the session', () => {
  it('pauses natural goals and leaves budgeted ones alone', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const later = new Date(f.clock.now.getTime() + 60_000);
    const budgeted = await f.engine.createGoal(f.scope, sessionId, {
      actor: f.actor,
      goalId: newEntityId(),
      objective: '另一项有上限的续行',
      now: f.clock.now,
      nextWake: later,
      stopEpoch: 0,
      quota: { maxWakes: 2 }
    });
    await f.engine.pauseForStop(f.scope, sessionId);
    expect(await f.goalOf(sessionId, goalId)).toMatchObject({
      status: 'paused',
      attention: null,
      nextWake: null
    });
    expect(await f.goalOf(sessionId, budgeted.id)).toMatchObject({
      status: 'active',
      nextWake: later
    });
    expect(await f.engine.wakeDue()).toEqual([]);
    const resumed = await f.resume(sessionId, goalId);
    expect(resumed).toMatchObject({ status: 'active', nextWake: f.clock.now });
  });

  it('waits through a session pause for an explicit continue', async () => {
    const f = await fixture();
    const { sessionId, goalId } = await f.launch(OBJECTIVE);
    const before = (await f.store.getSession(f.scope, sessionId))!;
    expect(
      await f.store.bumpStopEpoch(f.scope, sessionId, before.stopEpoch, f.clock.now, true)
    ).toMatchObject({ outcome: 'bumped' });
    expect(await f.engine.wakeDue()).toEqual([{ goalId, outcome: 'skipped_lifecycle' }]);
    const goal = await f.goalOf(sessionId, goalId);
    expect(goal).toMatchObject({ status: 'paused', attention: null, nextWake: null });
    await expect(
      f.engine.controlGoal(f.scope, f.actor, sessionId, goalId, {
        expectedRevision: goal.revision,
        status: 'active'
      })
    ).rejects.toMatchObject({
      code: 'goal_authorization_required',
      message: '会话已暂停，请先继续会话。'
    });
    const paused = (await f.store.getSession(f.scope, sessionId))!;
    expect(
      await f.store.bumpStopEpoch(f.scope, sessionId, paused.stopEpoch, f.clock.now, false)
    ).toMatchObject({ outcome: 'bumped' });
    expect(await f.engine.wakeDue()).toEqual([]);
    const resumed = await f.resume(sessionId, goalId);
    expect(resumed).toMatchObject({
      status: 'active',
      nextWake: f.clock.now,
      stopEpoch: paused.stopEpoch + 1
    });
    await f.round(sessionId, goalId);
    expect(f.prompt()).toContain(`[goal continuation 1] ${OBJECTIVE}`);
  });
});
