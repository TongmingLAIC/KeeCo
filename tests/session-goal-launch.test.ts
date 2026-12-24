import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  SessionGoalContinuation
} from '@keeco/session';
import type { SessionExecutionPort } from '@keeco/session';
import type { SessionGoalExecution } from '@keeco/contracts';

async function fixture() {
  const core = createMemorySessionCore(),
    store = new InMemorySessionStore(core),
    admission = new InMemorySessionAdmission(core);
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() },
    actor = { type: 'human' as const, id: newEntityId() };
  let clock = Date.now();
  const now = () => new Date(clock);
  const preflight = vi.fn<SessionExecutionPort['preflight']>(async () => ({ ok: true }));
  const submitRun = vi.fn(async () => ({ outcome: 'created' as const, runId: newEntityId() }));
  const sessions = new SessionService({
    store,
    admission,
    now,
    execution: { preflight, submitRun, cancelRun: async () => true }
  });
  const engine = new SessionGoalContinuation({ store, goals: store, sessions, now });
  const draft = await sessions.createDraft(scope.tenantId, actor);
  const context = await sessions.submit(scope, actor, {
    submissionToken: draft.submissionToken,
    kind: 'context',
    text: '检查并修复项目'
  });
  if (!context.ok) throw Error(context.message);
  const execution: SessionGoalExecution = {
    plugins: [],
    connectors: [],
    attachmentVersionIds: [],
    modelId: 'selected-model',
    executionOptions: { taskMode: 'execute', approvalMode: 'always_ask' },
    skills: [{ skillId: 'skill', revisionId: 'revision' }]
  };
  const request = {
    goalId: newEntityId(),
    actor,
    objective: '检查并修复项目',
    stopEpoch: 0,
    now: now(),
    nextWake: now(),
    quota: { maxWakes: 3, maxTokens: 100000 },
    continuationPolicy: { intervalMs: 1000 },
    execution,
    sourceInput: { inputId: context.inputId, inputSeq: context.inputSeq }
  };
  return {
    scope,
    actor,
    store,
    admission,
    sessions,
    engine,
    context,
    request,
    preflight,
    submitRun,
    advance: () => {
      clock += 1001;
    }
  };
}
it('starts no run before goal creation and reauthorizes the retained selection at the first wake', async () => {
  const f = await fixture();
  expect(f.preflight).not.toHaveBeenCalled();
  expect(f.submitRun).not.toHaveBeenCalled();
  const goal = await f.engine.createGoal(f.scope, f.context.sessionId, f.request);
  f.request.execution.modelId = 'later-composer-selection';
  expect(
    (await f.store.getGoal(f.scope, f.context.sessionId, goal.id))?.authorization?.execution
      ?.modelId
  ).toBe('selected-model');
  expect(await f.engine.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'woken' }]);
  expect(f.preflight).toHaveBeenCalledWith(
    expect.objectContaining({
      modelId: 'selected-model',
      executionOptions: { taskMode: 'execute', approvalMode: 'always_ask' },
      skills: [{ skillId: 'skill', revisionId: 'revision' }],
      actor: expect.objectContaining({ type: 'service', id: 'goal-continuation' })
    })
  );
  expect(f.submitRun).toHaveBeenCalledTimes(1);
  const inputs = await f.admission.listInputs(f.scope, f.context.sessionId);
  expect(inputs).toHaveLength(2);
  expect(inputs[1]?.authorityCeiling).toMatchObject({ goalContinuation: { goalId: goal.id } });
});
it.each([
  ['Compare both PDFs page by page', 2, 'all'],
  ['Compare pages of both PDFs one by one.', 2, 'all'],
  ['逐页比对甲乙，结果无需发送。', 2, 'all'],
  ['核对第二页', 1, [2]],
  ['核对第十一页', 1, [11]],
  ['Read page 3', 1, [3]],
  ['Review page 3. The second file is for reference only.', 2, undefined],
  ['全文翻译第一份，另一份仅供参考', 2, undefined],
  ['分析两份文件的观点', 2, undefined]
] as const)('retains only unambiguous scope at launch: %s', async (objective, count, pages) => {
  const f = await fixture();
  const attachmentVersionIds = Array.from({ length: count }, () => newEntityId());
  const goal = await f.engine.launchGoal(
    f.scope,
    f.actor,
    f.context.sessionId,
    f.request.sourceInput,
    objective,
    {
      ...f.request.execution,
      attachmentVersionIds
    }
  );
  const expected = pages
    ? attachmentVersionIds.map((attachmentId) => ({ attachmentId, pages }))
    : undefined;
  expect(goal.authorization?.acceptance?.attachments).toEqual(expected);
  await f.engine.wakeDue();
  const wake = (await f.admission.listInputs(f.scope, f.context.sessionId))[1]!;
  expect(wake.attachmentVersionIds).toEqual(attachmentVersionIds);
  expect(JSON.stringify(wake.content)).toContain(objective);
  if (expected)
    for (const id of attachmentVersionIds) expect(JSON.stringify(wake.content)).toContain(id);
});

it('binds idempotent creation to the exact settings and rejects forged or foreign source references', async () => {
  const f = await fixture();
  const created = await f.engine.createGoal(f.scope, f.context.sessionId, f.request);
  expect((await f.engine.createGoal(f.scope, f.context.sessionId, f.request)).id).toBe(created.id);
  await expect(
    f.engine.createGoal(f.scope, f.context.sessionId, {
      ...f.request,
      acceptance: { purpose: 'observation', attachments: [] }
    })
  ).rejects.toMatchObject({ code: 'goal_revision_conflict' });
  await expect(
    f.engine.createGoal(f.scope, f.context.sessionId, {
      ...f.request,
      execution: { ...f.request.execution, modelId: 'other' }
    })
  ).rejects.toMatchObject({ code: 'goal_revision_conflict' });
  await expect(
    f.engine.createGoal(f.scope, f.context.sessionId, {
      ...f.request,
      goalId: newEntityId(),
      sourceInput: { ...f.request.sourceInput, inputId: newEntityId() }
    })
  ).rejects.toMatchObject({ code: 'goal_revision_conflict' });
  const other = { type: 'human' as const, id: newEntityId() };
  await f.store.addMembership({
    ...f.scope,
    sessionId: f.context.sessionId,
    principalType: 'human',
    principalId: other.id,
    role: 'owner',
    historyGrant: true,
    now: new Date()
  });
  await expect(
    f.engine.createGoal(f.scope, f.context.sessionId, {
      ...f.request,
      actor: other,
      goalId: newEntityId()
    })
  ).rejects.toMatchObject({ code: 'goal_revision_conflict' });
  expect(f.submitRun).not.toHaveBeenCalled();
});
it('retains funding and options after a refused wake without accepting an input or consuming a wake', async () => {
  const f = await fixture();
  const goal = await f.engine.createGoal(f.scope, f.context.sessionId, f.request);
  f.preflight.mockResolvedValueOnce({ ok: false, reason: 'model_not_authorized' } as never);
  expect((await f.engine.wakeDue())[0]?.outcome).toBe('submit_refused');
  expect(await f.admission.listInputs(f.scope, f.context.sessionId)).toHaveLength(1);
  expect(f.submitRun).not.toHaveBeenCalled();
  f.advance();
  expect(await f.engine.wakeDue()).toEqual([]);
  const paused = (await f.store.getGoal(f.scope, f.context.sessionId, goal.id))!;
  expect(paused).toMatchObject({
    status: 'paused',
    nextWake: null,
    attention: { reason: 'model_unavailable' }
  });
  await f.engine.controlGoal(f.scope, f.actor, f.context.sessionId, goal.id, {
    expectedRevision: paused.revision,
    status: 'active'
  });
  expect((await f.engine.wakeDue())[0]?.outcome).toBe('woken');
  expect(f.preflight.mock.calls[1]?.[0]).toMatchObject({ modelId: 'selected-model' });
  const inputs = await f.admission.listInputs(f.scope, f.context.sessionId);
  expect(inputs[1]?.authorityCeiling).toMatchObject({
    goalContinuation: { goalId: goal.id, wake: 1 }
  });
});

it('retains exact plugin selections through durable goal storage and the actual wake submission', async () => {
  const f = await fixture();
  const pin = {
    installationId: newEntityId(),
    controlVersion: 3,
    operations: ['read']
  };
  f.request.execution.plugins = [structuredClone(pin)];
  const goal = await f.engine.createGoal(f.scope, f.context.sessionId, f.request);
  f.request.execution.plugins[0]!.operations = ['write'];
  expect(
    (await f.store.getGoal(f.scope, f.context.sessionId, goal.id))?.authorization?.execution
      ?.plugins
  ).toEqual([pin]);
  expect(await f.engine.wakeDue()).toEqual([{ goalId: goal.id, outcome: 'woken' }]);
  expect(f.preflight).toHaveBeenCalledWith(expect.objectContaining({ plugins: [pin] }));
  const inputs = await f.admission.listInputs(f.scope, f.context.sessionId);
  expect(f.submitRun).toHaveBeenCalledWith(expect.objectContaining({ inputId: inputs[1]?.id }));
});

it.each([true, false])(
  'recovers stored goals with retired Application selections (empty: %s)',
  async (empty) => {
    const f = await fixture();
    const goal = await f.engine.createGoal(f.scope, f.context.sessionId, f.request);
    const restored = structuredClone(goal);
    Object.assign(restored.authorization!.execution!, {
      applications: empty ? [] : [{ installationId: newEntityId() }]
    });
    const result = await f.engine.wakeOne(
      f.scope,
      f.context.sessionId,
      restored,
      new Date(f.request.now.getTime() + 1000)
    );
    expect(result.outcome).toBe(empty ? 'woken' : 'submit_refused');
    expect(f.submitRun).toHaveBeenCalledTimes(empty ? 1 : 0);
    if (!empty)
      expect(await f.store.getGoal(f.scope, f.context.sessionId, goal.id)).toMatchObject({
        status: 'paused',
        attention: { reason: 'capability_unavailable' }
      });
  }
);
