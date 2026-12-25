import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { parseLeadingSessionCommand } from '@keeco/contracts';
import type { SessionCommandDefinition } from '@keeco/contracts';
import { createSessionCommands } from '@keeco/plugins/session-commands';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  SessionGoalContinuation,
  type SessionExecutionPort,
  type SessionActorRef
} from '@keeco/session';

async function shippedCommands(): Promise<SessionCommandDefinition[]> {
  const host = await createSessionCommands();
  const definitions = host.registry.list();
  await host.dispose();
  return definitions;
}

const shipped = await shippedCommands();
const local: Pick<SessionCommandDefinition, 'id' | 'command' | 'action'> = {
  id: 'docs',
  command: '/docs',
  action: { type: 'permission' }
};

describe('leading session command parser', () => {
  it('resolves an enabled command only at the start of the text and hands over the rest as its argument', () => {
    const commands = [...shipped, local];
    expect(parseLeadingSessionCommand('/ask 怎么看日志', commands)).toEqual({
      type: 'task-mode',
      mode: 'ask',
      argument: '怎么看日志'
    });
    expect(parseLeadingSessionCommand('  /plan\n梳理登录流程  ', commands)).toEqual({
      type: 'task-mode',
      mode: 'plan',
      argument: '梳理登录流程'
    });
    expect(parseLeadingSessionCommand('/execute', commands)).toEqual({
      type: 'task-mode',
      mode: 'execute',
      argument: ''
    });
    expect(parseLeadingSessionCommand('/docs 打开手册', commands)).toEqual({
      type: 'local',
      command: 'docs',
      argument: '打开手册'
    });
    expect(parseLeadingSessionCommand('/compact', commands)).toEqual({
      type: 'local',
      command: 'compact',
      argument: ''
    });
  });

  it('treats a goal control verb as a control only when it is the whole argument', () => {
    for (const control of ['pause', 'resume', 'clear']) {
      expect(parseLeadingSessionCommand(`/goal ${control}`, shipped)).toEqual({
        type: 'goal',
        control,
        argument: control
      });
    }
    for (const argument of ['完成登录页并通过自测', 'pause for now', '']) {
      expect(parseLeadingSessionCommand(`/goal ${argument}`, shipped)).toEqual({
        type: 'goal',
        control: null,
        argument
      });
    }
  });

  it('leaves prose, paths and unknown or disabled names untouched', () => {
    const commands = [...shipped, local];
    for (const text of [
      '/plan做X',
      '/ASK 怎么看日志',
      '/askx 怎么看日志',
      '/unknown 怎么看日志',
      '/docs/a/b',
      '/usr/bin/env node',
      '请 /plan 梳理登录流程',
      '先读一下\n/plan 梳理登录流程',
      '问题不是命令'
    ])
      expect(parseLeadingSessionCommand(text, commands), text).toBeNull();
    expect(parseLeadingSessionCommand('/plan 梳理登录流程', [])).toBeNull();
    expect(parseLeadingSessionCommand('/plan 梳理登录流程', [local])).toBeNull();
  });
});

type Body = Parameters<SessionService['submit']>[2];
type Sent = Parameters<SessionExecutionPort['submitRun']>[0];
type Receipt = Extract<Awaited<ReturnType<SessionService['submit']>>, { ok: true }>;

async function routing(
  options: {
    commands?: readonly SessionCommandDefinition[] | null;
    goals?: false;
  } = {}
) {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
  const actor: SessionActorRef = { type: 'human', id: newEntityId(), authorityCeiling: scope };
  const clock = new Date('2026-02-03T08:00:00.000Z');
  const preflight = vi.fn<SessionExecutionPort['preflight']>(async () => ({ ok: true }));
  const submitted: Sent[] = [];
  const leadingCommands = vi.fn(async () => options.commands ?? shipped);
  const sessions = new SessionService({
    store,
    admission,
    now: () => clock,
    execution: {
      preflight,
      submitRun: async (input) => {
        submitted.push(input);
        return { outcome: 'created', runId: newEntityId() };
      },
      cancelRun: async () => true
    },
    ...(options.commands === null ? {} : { leadingCommands })
  });
  const engine =
    options.goals === false
      ? undefined
      : new SessionGoalContinuation({
          store,
          goals: store,
          sessions,
          now: () => clock
        });
  const credential = async () =>
    (await sessions.createDraft(scope.tenantId, actor)).submissionToken;
  const send = (body: Body) => sessions.submit(scope, actor, body);
  const text = async (
    value: string,
    extra: Omit<Body, 'submissionToken' | 'text' | 'kind'> & { kind?: Body['kind'] } = {}
  ) => send({ kind: 'advance', ...extra, submissionToken: await credential(), text: value });
  return {
    scope,
    actor,
    clock,
    store,
    admission,
    sessions,
    engine,
    preflight,
    leadingCommands,
    submitted,
    credential,
    send,
    text,
    live: (token: string) => admission.draftIsLive(scope.tenantId, actor.id, token, clock),
    input: async (receipt: Receipt) =>
      (await admission.getInput(scope, receipt.sessionId, receipt.inputId))!
  };
}

function refused(result: Awaited<ReturnType<SessionService['submit']>>) {
  if (result.ok) throw new Error('the turn was accepted');
  return result;
}

describe('top-level routing of a human turn', () => {
  it.each([
    { typed: '/ask 怎么看日志', argument: '怎么看日志', taskMode: 'ask' },
    { typed: '/execute 把答案改成 42', argument: '把答案改成 42', taskMode: 'execute' }
  ])(
    'carries $typed as the task mode of the turn and sends the argument as the prompt',
    async (row) => {
      const f = await routing();
      const result = await f.text(row.typed);
      expect(result).toMatchObject({ ok: true, disposition: 'scheduled' });
      if (!result.ok) throw new Error(result.message);
      expect(f.submitted).toHaveLength(1);
      expect(f.submitted[0]).toMatchObject({
        kind: 'advance',
        actor: {
          type: 'human',
          id: f.actor.id,
          authorityCeiling: { ...f.scope, executionOptions: { taskMode: row.taskMode } }
        }
      });
      expect(f.submitted[0]!.prompt).toContain(row.argument);
      expect(f.submitted[0]!.prompt).not.toContain(row.typed.split(' ')[0]);
      expect(f.preflight).toHaveBeenCalledWith(
        expect.objectContaining({ executionOptions: { taskMode: row.taskMode } })
      );
      const record = await f.input(result);
      expect(record).toMatchObject({
        kind: 'advance',
        actorId: f.actor.id,
        content: row.argument,
        authorityCeiling: { executionOptions: { taskMode: row.taskMode } }
      });
      expect(await f.sessions.turnTaskMode(f.scope, record)).toBe(row.taskMode);
      expect(await f.store.listGoals(f.scope, result.sessionId)).toEqual([]);
    }
  );

  it('plans the argument of /plan and keeps the other execution options of a queued turn', async () => {
    const f = await routing();
    const first = await f.text('先看一眼项目');
    expect(f.leadingCommands).not.toHaveBeenCalled();
    if (!first.ok) throw new Error(first.message);
    const typed = '/plan 梳理登录流程';
    const queued = await f.text(typed, {
      sessionId: first.sessionId,
      kind: 'queue',
      content: { text: typed },
      executionOptions: { approvalMode: 'on_demand' }
    });
    expect(f.leadingCommands).toHaveBeenCalledOnce();
    expect(queued).toMatchObject({ ok: true, disposition: 'queued' });
    if (!queued.ok) throw new Error(queued.message);
    expect(f.submitted).toHaveLength(1);
    expect(await f.input(queued)).toMatchObject({
      kind: 'queue',
      content: { text: '梳理登录流程' },
      authorityCeiling: { executionOptions: { approvalMode: 'on_demand', taskMode: 'plan' } }
    });
  });

  it('requires an argument and then consumes nothing', async () => {
    const f = await routing();
    for (const typed of ['/plan', '/ask   ', '/execute', '/goal']) {
      const submissionToken = await f.credential();
      expect(await f.send({ submissionToken, kind: 'advance', text: typed }), typed).toMatchObject({
        ok: false,
        code: 'session_command_argument_required',
        status: 422
      });
      expect(await f.live(submissionToken), typed).toBe(true);
    }
    expect(f.submitted).toHaveLength(0);
    expect(f.preflight).not.toHaveBeenCalled();
  });

  it('leaves goal controls and local commands to the composer', async () => {
    const f = await routing();
    for (const typed of [
      '/goal pause',
      '/goal resume',
      '/goal clear',
      '/compact 清理上下文',
      '/permission'
    ]) {
      const submissionToken = await f.credential();
      expect(
        refused(await f.send({ submissionToken, kind: 'advance', text: typed })),
        typed
      ).toEqual({
        ok: false,
        code: 'session_command_client_required',
        status: 422,
        message: '此命令需要在输入框中发送才能执行。'
      });
      expect(await f.live(submissionToken), typed).toBe(true);
    }
    expect(f.submitted).toHaveLength(0);
  });

  it('leaves goal text to the composer when no goal engine is mounted', async () => {
    const f = await routing({ goals: false });
    expect(refused(await f.text('/goal 完成登录页'))).toMatchObject({
      code: 'session_command_client_required',
      status: 422
    });
    expect(f.submitted).toHaveLength(0);
  });

  it('keeps a capped /goal natural and seals the model limits in its authorization', async () => {
    const f = await routing();
    const budget = { maxModelTokens: 5000, modelSpend: { currency: 'USD', maxMicros: 1000 } };
    const result = await f.text('/goal 完成登录页', { budget });
    if (!result.ok || !result.goalId) throw new Error('the goal did not start');
    expect(await f.engine!.wakeDue()).toEqual([{ goalId: result.goalId, outcome: 'woken' }]);
    expect(await f.store.getGoal(f.scope, result.sessionId, result.goalId)).toMatchObject({
      quota: null,
      authorization: { modelBudget: budget }
    });
  });

  it('starts a natural goal from /goal text: the objective is attached as context and nothing is budgeted', async () => {
    const f = await routing();
    const result = await f.text('/goal 完成登录页并通过自测', {
      modelId: 'selected-model',
      executionOptions: { approvalMode: 'on_demand' }
    });
    expect(result).toMatchObject({ ok: true, disposition: 'attached' });
    if (!result.ok || !result.goalId) throw new Error('the goal did not start');
    const goalId = result.goalId;
    expect(f.submitted).toHaveLength(0);
    expect(f.preflight).not.toHaveBeenCalled();
    expect(await f.input(result)).toMatchObject({
      kind: 'context',
      status: 'attached',
      actorType: 'human',
      actorId: f.actor.id,
      content: '完成登录页并通过自测'
    });
    const goals = await f.store.listGoals(f.scope, result.sessionId);
    expect(goals).toHaveLength(1);
    expect(goals[0]).toMatchObject({
      id: goalId,
      objective: '完成登录页并通过自测',
      status: 'active',
      quota: null,
      continuationPolicy: null,
      stopEpoch: 0,
      nextWake: f.clock,
      authorization: {
        principalId: f.actor.id,
        sourceInputSeq: result.inputSeq,
        executionOptions: { approvalMode: 'on_demand', taskMode: 'execute' },
        execution: {
          modelId: 'selected-model',
          executionOptions: { approvalMode: 'on_demand', taskMode: 'execute' }
        }
      }
    });
    expect(await f.engine!.wakeDue()).toEqual([{ goalId, outcome: 'woken' }]);
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]).toMatchObject({
      kind: 'advance',
      actor: {
        type: 'service',
        id: 'goal-continuation',
        authorityCeiling: {
          executionOptions: { approvalMode: 'on_demand', taskMode: 'execute' },
          goalContinuation: expect.objectContaining({ goalId, wake: 1 }),
          onBehalfOf: { userId: f.actor.id, source: 'automation' }
        }
      }
    });
    expect(f.submitted[0]!.prompt).toContain('[goal continuation 1] 完成登录页并通过自测');
  });

  it('waits for an idle session instead of competing with a running turn', async () => {
    const f = await routing();
    const first = await f.text('先看一眼项目');
    if (!first.ok) throw new Error(first.message);
    const result = await f.text('/goal 完成登录页', { sessionId: first.sessionId });
    if (!result.ok || !result.goalId) throw new Error('the goal did not start');
    expect(await f.engine!.wakeDue()).toEqual([
      { goalId: result.goalId, outcome: 'waiting_for_idle' }
    ]);
    const goal = await f.store.getGoal(f.scope, first.sessionId, result.goalId);
    expect(goal?.status).toBe('active');
    expect(goal?.nextWake?.getTime()).toBe(f.clock.getTime() + 30_000);
    expect(f.submitted).toHaveLength(1);
  });

  it('answers a retried /goal turn with the same receipt and goal', async () => {
    const f = await routing();
    const body = { kind: 'advance' as const, text: '/goal 完成登录页' };
    const submissionToken = await f.credential();
    const first = await f.send({ submissionToken, ...body });
    if (!first.ok || !first.goalId) throw new Error('the goal did not start');
    const again = await f.send({ submissionToken, ...body });
    expect(again).toMatchObject({ ok: true, replayed: true, goalId: first.goalId });
    expect(await f.store.listGoals(f.scope, first.sessionId)).toHaveLength(1);
    expect(await f.admission.listInputs(f.scope, first.sessionId)).toHaveLength(1);
  });

  it('keeps the objective when the launch fails and starts the goal on the retry', async () => {
    const f = await routing();
    const first = await f.text('看看项目', { kind: 'context' });
    if (!first.ok) throw new Error(first.message);
    vi.spyOn(f.engine!, 'launchGoal').mockRejectedValueOnce(new Error('storage unavailable'));
    const submissionToken = await f.credential();
    expect(
      refused(
        await f.send({
          submissionToken,
          sessionId: first.sessionId,
          kind: 'advance',
          text: '/goal 完成登录页'
        })
      )
    ).toEqual({
      ok: false,
      code: 'goal_launch_failed',
      status: 409,
      message: '任务内容已保存，但目标没有启动。请重试原提交。'
    });
    const sessionId = first.sessionId;
    expect((await f.admission.listInputs(f.scope, sessionId)).at(-1)).toMatchObject({
      kind: 'context',
      content: '完成登录页'
    });
    expect(await f.store.listGoals(f.scope, sessionId)).toEqual([]);
    const retry = await f.send({
      submissionToken,
      sessionId,
      kind: 'advance',
      text: '/goal 完成登录页'
    });
    expect(retry).toMatchObject({ ok: true, replayed: true });
    if (!retry.ok || !retry.goalId) throw new Error('the retry did not start the goal');
    expect(await f.store.listGoals(f.scope, sessionId)).toMatchObject([
      { id: retry.goalId, objective: '完成登录页' }
    ]);
    expect(await f.admission.listInputs(f.scope, sessionId)).toHaveLength(2);
  });

  it('refuses a goal whose turn carries another selection or a paused session', async () => {
    const f = await routing();
    const first = await f.text('先看一眼项目');
    if (!first.ok) throw new Error(first.message);
    expect(
      refused(
        await f.text('/goal 完成登录页', {
          sessionId: first.sessionId,
          agents: [{ agentId: newEntityId() }]
        })
      )
    ).toEqual({
      ok: false,
      code: 'session_command_incompatible_selection',
      status: 422,
      message: '目标请使用原生助手或智能体；文档修改选区和外部智能体请先单独发送。'
    });
    await f.store.bumpStopEpoch(f.scope, first.sessionId, 0, f.clock, true);
    expect(refused(await f.text('/goal 完成登录页', { sessionId: first.sessionId }))).toEqual({
      ok: false,
      code: 'goal_launch_refused',
      status: 422,
      message: '会话已暂停，请先继续会话再设置目标。'
    });
    expect(await f.store.listGoals(f.scope, first.sessionId)).toEqual([]);
  });

  it('routes nothing without an enabled command list and keeps other turns as written', async () => {
    const bare = await routing({ commands: null });
    const plain = await bare.text('/ask 怎么看日志');
    if (!plain.ok) throw new Error(plain.message);
    expect(bare.submitted[0]!.prompt).toBe('/ask 怎么看日志');
    expect(bare.submitted[0]!.actor.authorityCeiling).toEqual(bare.scope);

    const disabled = await routing({ commands: [] });
    const disabledResult = await disabled.text('/plan 梳理登录流程');
    if (!disabledResult.ok) throw new Error(disabledResult.message);
    expect(disabled.submitted[0]!.prompt).toBe('/plan 梳理登录流程');
    expect(disabled.submitted[0]!.actor.authorityCeiling).toEqual(disabled.scope);

    const f = await routing();
    const other = await f.text('/ask 怎么看日志', { content: { text: '别的内容' } });
    if (!other.ok) throw new Error(other.message);
    expect(f.submitted[0]!.prompt).toBe('/ask 怎么看日志');
    expect(await f.input(other)).toMatchObject({ content: { text: '别的内容' } });
    const note = await f.text('/ask 怎么看日志', { sessionId: other.sessionId, kind: 'context' });
    if (!note.ok) throw new Error(note.message);
    expect(await f.input(note)).toMatchObject({ kind: 'context', content: '/ask 怎么看日志' });
  });
});
