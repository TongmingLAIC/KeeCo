import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionService,
  SessionRunProjection,
  SessionContextService,
  createMemorySessionCore
} from '@keeco/session';
import { createSessionAutoCompaction } from '../packages/execution-plane/src/session-auto-compaction.js';
import { sessionCompactionEvents } from '../packages/execution-plane/src/context-compaction-progress.js';
import { createRequestedSessionCompaction } from '../apps/api/src/session-context-compaction.js';

async function fixture(
  overrides: Partial<Parameters<typeof createRequestedSessionCompaction>[0]> = {}
) {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const tenantId = newEntityId(),
    userId = newEntityId(),
    workspaceId = newEntityId(),
    runId = newEntityId();
  const scope = { tenantId };
  const actor = { type: 'human' as const, id: userId, authorityCeiling: { tenantId, workspaceId } };
  const service = new SessionService({
    store,
    admission,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async () => ({ outcome: 'created', runId }),
      cancelRun: async () => true
    }
  });
  const draft = await service.createDraft(tenantId, actor);
  const accepted = await service.submit({ tenantId, workspaceId }, actor, {
    submissionToken: draft.submissionToken,
    text: '保留项目约束、文件路径和未完成任务。'.repeat(40),
    kind: 'advance'
  });
  if (!accepted.ok) throw new Error('fixture admission failed');
  const sessionId = accepted.sessionId;
  const output = '测试失败；文件 /project/main.ts 尚待修改；没有发布。'.repeat(40);
  core.runs.observe(runId, 'succeeded');
  await new SessionRunProjection({ store, admission }).projectRunSettlement(
    scope,
    sessionId,
    { runId, runRole: 'root', status: 'succeeded', output },
    new Date()
  );
  const context = new SessionContextService({
    recordedResults: recordedResultFacts,
    store,
    admission,
    runs: { getRun: async () => ({ runId, output }) }
  });
  const call = vi.fn(async () => ({
    content: '保留项目约束；/project/main.ts 待修改，测试失败，未发布。',
    modelFingerprint: 'current'
  }));
  const request = createRequestedSessionCompaction({
    store,
    admission,
    context,
    workspaceId,
    compact: createSessionAutoCompaction(
      call,
      async () => null,
      undefined,
      undefined,
      sessionCompactionEvents(store)
    ),
    ...overrides
  });
  const input = {
    tenantId,
    userId,
    sessionId,
    modelId: 'selected-model',
    signal: new AbortController().signal
  };
  const events = async () =>
    (await store.listEvents(scope, sessionId, { afterSeq: -1, limit: 1000 })).events;
  return {
    request,
    input,
    events,
    call,
    store,
    scope,
    sessionId,
    context,
    admission,
    service,
    actor,
    workspaceId
  };
}

describe('requested model compaction', () => {
  it('compacts a settled history with an attached Goal source input', async () => {
    const f = await fixture();
    const draft = await f.service.createDraft(f.scope.tenantId, f.actor);
    const attached = await f.service.submit({ ...f.scope, workspaceId: f.workspaceId }, f.actor, {
      sessionId: f.sessionId,
      submissionToken: draft.submissionToken,
      kind: 'context',
      text: '继续已有目标'
    });
    expect(attached.ok).toBe(true);
    expect(await f.request(f.input)).toMatchObject({ status: 'compacted' });
    expect(f.call).toHaveBeenCalledOnce();
  });
  it('checks send again after the final source snapshot await before dispatch', async () => {
    let denied = false;
    const f = await fixture({
      application: {
        async withPermissions(_principal, required, task) {
          if (denied && required.includes('sessions.send')) throw new Error('application denied');
          return task();
        }
      }
    });
    const read = f.context.buildSnapshot.bind(f.context);
    let reads = 0;
    const snapshot = vi.spyOn(f.context, 'buildSnapshot').mockImplementation(async (...args) => {
      const value = await read(...args);
      if (++reads === 2) denied = true;
      return value;
    });
    try {
      await expect(f.request(f.input)).rejects.toThrow('application denied');
      expect(f.call).not.toHaveBeenCalled();
    } finally {
      snapshot.mockRestore();
    }
  });

  // These cases test application authorization and persistence only; the
  // deterministic call above is not evidence of a real model invocation.
  it.each(['sessions.read', 'sessions.send'] as const)(
    'refuses compaction when %s is denied and permits the same request after restore',
    async (permission) => {
      let denied = true;
      const f = await fixture({
        application: {
          async withPermissions(_principal, required, task) {
            if (denied && required.includes(permission)) throw new Error('application denied');
            return task();
          }
        }
      });
      await expect(f.request(f.input)).rejects.toThrow('application denied');
      expect(f.call).not.toHaveBeenCalled();
      expect((await f.events()).some((event) => event.type === 'context.compacted')).toBe(false);
      denied = false;
      expect(await f.request(f.input)).toMatchObject({ status: 'compacted' });
    }
  );

  it('does not persist the compaction when send is revoked during the awaited operation', async () => {
    let denied = false;
    const f = await fixture({
      application: {
        async withPermissions(_principal, required, task) {
          if (denied && required.includes('sessions.send')) throw new Error('application denied');
          return task();
        }
      }
    });
    f.call.mockImplementationOnce(async () => {
      denied = true;
      return { content: '不得保存的摘要', modelFingerprint: 'current' };
    });
    await expect(f.request(f.input)).rejects.toThrow('application denied');
    expect((await f.events()).some((event) => event.type === 'context.compacted')).toBe(false);
  });

  it('uses the selected model, persists its summary and substitutes context without deleting source events', async () => {
    const f = await fixture();
    const original = await f.events();
    expect(await f.request(f.input)).toMatchObject({ status: 'compacted' });
    const recorded = await f.events();
    expect(
      recorded.filter((event) => original.some((source) => source.eventId === event.eventId))
    ).toHaveLength(original.length);
    expect(recorded.find((event) => event.type === 'context.compacted')?.payload).toMatchObject({
      automatic: true,
      modelId: 'selected-model'
    });
    expect(recorded.find((event) => event.type === 'context.compaction')?.payload).toMatchObject({
      compaction: { trigger: 'manual', phase: 'started' }
    });
    const snapshot = await f.context.buildSnapshot(f.scope, f.sessionId);
    expect(snapshot.sections.filter((section) => section.role === 'summary')).toHaveLength(1);
    expect(
      snapshot.sections.some((section) => section.role === 'input' || section.role === 'agent')
    ).toBe(false);
    expect(await f.request(f.input)).toEqual({ status: 'unchanged' });
    expect(f.call).toHaveBeenCalledOnce();
  });

  it('refuses non-owners before sending history to a model', async () => {
    const f = await fixture();
    await expect(f.request({ ...f.input, userId: newEntityId() })).rejects.toThrow('所有者');
    expect(f.call).not.toHaveBeenCalled();
  });

  it('does not persist a summary after source history changes during inference', async () => {
    const f = await fixture();
    f.call.mockImplementationOnce(async () => {
      const eventId = newEntityId();
      await f.store.appendEvents(f.scope, f.sessionId, [
        {
          eventId,
          type: 'agent.message.committed',
          actor: { type: 'service', id: 'test' },
          source: { kind: 'test', id: eventId, eventId },
          payload: { text: '新事实' },
          occurredAt: new Date()
        }
      ]);
      return { content: '已过期的摘要', modelFingerprint: 'current' };
    });
    await expect(f.request(f.input)).rejects.toThrow('已变化');
    expect((await f.events()).some((event) => event.type === 'context.compacted')).toBe(false);
  });

  it('rejects duplicate requests, cancels the provider and leaves history unchanged', async () => {
    const f = await fixture();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.call.mockImplementationOnce(async () => {
      entered();
      return new Promise(() => {});
    });
    const controller = new AbortController();
    const first = f.request({ ...f.input, signal: controller.signal });
    await started;
    await expect(f.request(f.input)).rejects.toThrow('正在压缩');
    controller.abort();
    await expect(first).rejects.toThrow();
    expect((await f.events()).some((event) => event.type === 'context.compacted')).toBe(false);
  });

  it('keeps the history intact on model failure and permits retry', async () => {
    const f = await fixture();
    f.call.mockRejectedValueOnce(new Error('provider failed'));
    await expect(f.request(f.input)).rejects.toThrow('provider failed');
    expect((await f.events()).some((event) => event.type === 'context.compacted')).toBe(false);
    expect(await f.request(f.input)).toMatchObject({ status: 'compacted' });
  });
});
