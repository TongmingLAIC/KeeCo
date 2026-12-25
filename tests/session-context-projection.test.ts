/**
 * US06 item projection + context snapshots (docs/runtime/UNIFIED-SESSION-CONTRACTS.md
 * §9/§12, UX §5): items aggregate events into semantic rows (never one row per
 * event), the fold is idempotent and rebuildable from the log alone, and the
 * context snapshot derives from authorized facts with per-section budgets and
 * honest accounting. Compaction records a summary and substitutes it INSIDE
 * the snapshot only — no fact is ever deleted.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these.
 */
import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { describe, expect, it } from 'vitest';
import { sessionHistoryProjection, sessionToolEvidence } from '@keeco/agent-protocol';
import {
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionContextService,
  SessionFork,
  SessionItemProjection,
  SessionRunProjection,
  SessionService,
  createMemorySessionCore,
  type MemorySessionCore,
  type SessionActorRef,
  type SessionExecutionPort,
  type SessionTenantScope
} from '@keeco/session';

const TENANT = 'tenant-ctx';
const WORKSPACE = 'ws-ctx';
const scope: SessionTenantScope = { tenantId: TENANT };
const actor: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};

/** Creates ledger runs without a real ledger — the loop registry is the analogue. */
class InlinePort implements SessionExecutionPort {
  private seq = 0;

  async preflight(): Promise<{ ok: true }> {
    return { ok: true };
  }

  async submitRun(_input: {
    sessionId: string;
    inputId: string;
    kind: 'advance' | 'steer' | 'queue' | 'context';
  }): Promise<{ outcome: 'created'; runId: string }> {
    this.seq += 1;
    return { outcome: 'created', runId: `run-${this.seq}` };
  }

  async cancelRun(): Promise<boolean> {
    return true;
  }
}

interface Ctx {
  core: MemorySessionCore;
  store: InMemorySessionStore;
  admission: InMemorySessionAdmission;
  service: SessionService;
  runProjection: SessionRunProjection;
  projection: SessionItemProjection;
  context: SessionContextService;
  runOutputs: Map<string, string>;
}

function ctx(): Ctx {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const service = new SessionService({ store, admission, execution: new InlinePort() });
  const runProjection = new SessionRunProjection({ store, admission });
  const projection = new SessionItemProjection({ store });
  const runOutputs = new Map<string, string>();
  const context = new SessionContextService({
    recordedResults: recordedResultFacts,
    store,
    admission,
    runs: {
      getRun: async (_tenantId, runId) =>
        runOutputs.has(runId) ? { runId, output: runOutputs.get(runId)! } : { runId, output: null }
    }
  });
  return { core, store, admission, service, runProjection, projection, context, runOutputs };
}

async function submit(c: Ctx, text: string, sessionId?: string) {
  const credential = await c.service.createDraft(TENANT, actor);
  return c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
    submissionToken: credential.submissionToken,
    text,
    ...(sessionId ? { sessionId } : {}),
    kind: 'advance'
  });
}

/** Settle one run: registry status + ledger output + the run.settled projection. */
async function settleRun(c: Ctx, sessionId: string, runId: string, output: string): Promise<void> {
  c.core.runs.observe(runId, 'succeeded');
  c.runOutputs.set(runId, output);
  await c.runProjection.projectRunSettlement(
    scope,
    sessionId,
    { runId, runRole: 'root', status: 'succeeded', output },
    new Date()
  );
}

const itemsOf = (c: Ctx, sessionId: string) => c.store.listItems(scope, sessionId, { limit: 100 });

it('keeps signed discussion history traceable without making a human correction a model prompt', async () => {
  const c = ctx();
  const first = await submit(c, '原会话任务');
  if (!first.ok) throw new Error(first.message);
  const id = first.sessionId;
  const session = await c.store.getSession(scope, id);
  const post = async (
    text: string,
    reference?: import('@keeco/contracts').SessionDiscussionReference
  ) => {
    const draft = await c.service.createDraft(TENANT, actor);
    return c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      sessionId: id,
      submissionToken: draft.submissionToken,
      kind: 'context',
      text,
      discussionPolicyRevision: session!.policyRevision,
      ...(reference ? { discussionReference: reference } : {})
    });
  };
  const question = await post('纸质校样在哪里？');
  if (!question.ok) throw new Error(question.message);
  const answer = await post('收发室登记。', { kind: 'reply', inputId: question.inputId });
  if (!answer.ok) throw new Error(answer.message);
  const correction = await post('更正，只登记了电子稿。', {
    kind: 'correction',
    inputId: answer.inputId
  });
  expect(correction.ok).toBe(true);
  expect(await post('并行过期更正', { kind: 'correction', inputId: answer.inputId })).toMatchObject(
    { ok: false, code: 'discussion_reference_changed' }
  );
  await c.projection.rebuild(scope, id);
  const items = await itemsOf(c, id);
  expect(
    items.some((item) => JSON.stringify(item.payload).includes('更正，只登记了电子稿。'))
  ).toBe(true);
  expect(
    await c.admission.listInputs(scope, id, { historyFromInputSeq: question.inputSeq + 1 })
  ).toEqual([]);
  const snapshot = await c.context.buildSnapshot(scope, id);
  expect(JSON.stringify(snapshot.sections)).not.toContain('电子稿');
  expect(JSON.stringify(snapshot.sections)).not.toContain('纸质校样');
});

describe('US06 item projection (semantic rows, idempotent fold, rebuild)', () => {
  it('keeps a meeting control operation visible without inventing user speech, including after rebuild', async () => {
    const c = ctx();
    const first = await submit(c, '真实的用户发言');
    if (!first.ok) throw new Error('submit failed');
    await settleRun(c, first.sessionId, 'run-1', '已收到');
    const organizer: SessionActorRef = {
      type: 'service',
      id: 'meeting-organizer',
      authorityCeiling: {
        ...(actor.authorityCeiling as object),
        onBehalfOf: { userId: actor.id, source: 'automation' }
      }
    };
    const request = {
      kind: 'meeting.organize',
      source: 'meeting-control',
      sessionId: first.sessionId,
      operation: 'start',
      requestedBy: { accountId: 'account', userId: actor.id }
    };
    const draft = await c.service.createDraft(TENANT, organizer);
    const operation = await c.service.submit(
      { tenantId: TENANT, workspaceId: WORKSPACE },
      organizer,
      {
        sessionId: first.sessionId,
        submissionToken: draft.submissionToken,
        kind: 'advance',
        content: request
      }
    );
    if (!operation.ok) throw new Error(operation.message);
    const input = await c.admission.getInput(scope, first.sessionId, operation.inputId);
    expect(input).toMatchObject({
      actorType: 'service',
      actorId: 'meeting-organizer',
      content: request
    });
    for (const rebuild of [false, true]) {
      if (rebuild) await c.projection.rebuild(scope, first.sessionId);
      else await c.projection.advance(scope, first.sessionId);
      const items = await itemsOf(c, first.sessionId);
      expect(items.filter((item) => item.kind === 'user_message')).toHaveLength(1);
      expect(items.find((item) => item.itemId === `input:${operation.inputId}`)).toMatchObject({
        kind: 'notice',
        payload: { origin: 'meeting-organizer', text: '会议整理已开启' }
      });
      const context = await c.context.buildSnapshot(scope, first.sessionId);
      const section = context.sections.find((section) => section.inputId === operation.inputId);
      expect(section?.role).toBe('notice');
      expect(JSON.parse(section!.text)).toEqual(request);
    }
    // User-supplied fields cannot turn an actual user message into a service notice.
    const humanDraft = await c.service.createDraft(TENANT, actor);
    const human = await c.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      sessionId: first.sessionId,
      submissionToken: humanDraft.submissionToken,
      kind: 'queue',
      content: { ...request, text: '我补充一个要求' }
    });
    if (!human.ok) throw new Error(human.message);
    await c.projection.advance(scope, first.sessionId);
    expect(
      (await itemsOf(c, first.sessionId)).find((item) => item.itemId === `input:${human.inputId}`)
        ?.kind
    ).toBe('user_message');
  });

  it('persists automatic summaries for the current admission without deleting source history', async () => {
    const c = ctx();
    const first = await submit(c, '此前目标');
    if (!first.ok) throw new Error('submit failed');
    await settleRun(c, first.sessionId, 'run-1', '此前工具和回答');
    await submit(c, '最近的问题', first.sessionId);
    await settleRun(c, first.sessionId, 'run-2', '最近的回答');
    await submit(c, '继续', first.sessionId);
    await c.projection.advance(scope, first.sessionId);
    const source = await c.context.buildSnapshot(scope, first.sessionId, { beforeInputSeq: 3 });
    const recent = source.sections.find((s) => s.text === '最近的问题')!;
    expect(recent).toBeDefined();
    const originalCount = (await c.store.listEvents(scope, first.sessionId, { limit: 1000 })).events
      .length;
    await c.context.compactAutomatically(scope, first.sessionId, {
      actor: { type: 'human', id: 'u1' },
      now: new Date(),
      throughSeq: recent.seq - 1,
      summaryText: '此前目标及已验证的进度；还未发布。',
      sourceDigest: source.digest,
      beforeInputSeq: 3,
      modelId: 'sealed-model'
    });
    const snapshot = await c.context.buildSnapshot(scope, first.sessionId, { beforeInputSeq: 3 });
    expect(snapshot.sections.find((s) => s.role === 'summary')?.text).toBe(
      '此前目标及已验证的进度；还未发布。'
    );
    expect(snapshot.sections.some((s) => s.text === '最近的问题')).toBe(true);
    expect(snapshot.sections.some((s) => s.text === '此前工具和回答')).toBe(false);
    const events = (await c.store.listEvents(scope, first.sessionId, { limit: 1000 })).events;
    expect(events.length).toBeGreaterThan(originalCount);
    const compacted = events.find((e) => e.type === 'context.compacted')!;
    expect(compacted.actor.type).toBe('service');
    expect(compacted.payload).toMatchObject({ automatic: true, sourceDigest: source.digest });
    await expect(
      c.context.compactAutomatically(scope, first.sessionId, {
        actor: { type: 'human', id: 'u1' },
        now: new Date(),
        throughSeq: recent.seq - 1,
        summaryText: '过期摘要',
        sourceDigest: source.digest,
        beforeInputSeq: 3,
        modelId: 'sealed-model'
      })
    ).rejects.toThrow('上下文已改变');
  });

  it('aggregates events into items: one user_message per input, one agent_message per settled run', async () => {
    const c = ctx();
    const first = await submit(c, '你好');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const sessionId = first.sessionId;
    const second = await submit(c, '第二句', sessionId);
    expect(second.ok).toBe(true);
    await settleRun(c, sessionId, 'run-1', '第一次回答，比较长。');
    await c.projection.advance(scope, sessionId);

    const items = await itemsOf(c, sessionId);
    // Storage pages follow the update cursor. Conversation position follows
    // firstSeq even when the first input receives a later delivery receipt.
    const userItems = items
      .filter((item) => item.kind === 'user_message')
      .sort(
        (a, b) =>
          Number((a.payload as { firstSeq: string }).firstSeq) -
          Number((b.payload as { firstSeq: string }).firstSeq)
      );
    // Aggregate-by-item, not per-event: two inputs → two user_message rows.
    expect(userItems).toHaveLength(2);
    expect(userItems.map((item) => (item.payload as { inputSeq?: number }).inputSeq)).toEqual([
      1, 2
    ]);
    const agentItems = items.filter((item) => item.kind === 'agent_message');
    expect(agentItems).toHaveLength(1);
    expect(agentItems[0]?.itemId).toBe('run:run-1');
    // The event records outputLength, never the payload text — the run ledger
    // stays the only execution authority (contract §6).
    expect((agentItems[0]?.payload as { outputLength?: number }).outputLength).toBe(
      '第一次回答，比较长。'.length
    );
  });

  it('keeps supplementary input text as one user message through delivery states', async () => {
    const c = ctx();
    const first = await submit(c, '原始正文');
    if (!first.ok) throw new Error(first.code);
    for (const type of ['input.delivery_deferred', 'input.delivered', 'input.queued']) {
      await c.store.appendEvents(scope, first.sessionId, [
        {
          eventId: `${first.inputId}:${type}`,
          type,
          source: { kind: 'session', id: first.sessionId, eventId: type },
          actor: { type: 'service', id: 'test' },
          itemId: `input:${first.inputId}`,
          payload: { inputId: first.inputId },
          occurredAt: new Date()
        }
      ]);
      await c.projection.advance(scope, first.sessionId);
      const items = await itemsOf(c, first.sessionId);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ kind: 'user_message', payload: { excerpt: '原始正文' } });
    }
  });

  it('run.started never creates an item (activity, not a semantic row — UX §5)', async () => {
    const c = ctx();
    const first = await submit(c, 'start');
    if (!first.ok) return;
    await c.runProjection.projectRunStarted(
      scope,
      first.sessionId,
      { runId: 'run-1', runRole: 'root' },
      new Date()
    );
    await c.projection.advance(scope, first.sessionId);
    const items = await itemsOf(c, first.sessionId);
    expect(items.filter((item) => item.itemId.startsWith('run:'))).toHaveLength(0);
  });

  it('replays fold nothing and rebuild reproduces the same rows from the log alone', async () => {
    const c = ctx();
    const first = await submit(c, 'q1');
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await submit(c, 'q2', sessionId);
    await settleRun(c, sessionId, 'run-1', 'a1');
    await c.projection.advance(scope, sessionId);
    const before = await itemsOf(c, sessionId);

    const replay = await c.projection.advance(scope, sessionId);
    expect(replay.foldedEvents).toBe(0);
    expect(await itemsOf(c, sessionId)).toEqual(before);

    await c.projection.rebuild(scope, sessionId);
    const rebuilt = await itemsOf(c, sessionId);
    expect(rebuilt.map((item) => item.itemId)).toEqual(before.map((item) => item.itemId));
    expect(rebuilt.map((item) => item.revision)).toEqual(before.map((item) => item.revision));
    expect(rebuilt.map((item) => item.payload)).toEqual(before.map((item) => item.payload));
  });

  it('folds one delivery item per manifest and plugin adoption into a call row (G3)', async () => {
    const c = ctx();
    const first = await submit(c, '整理并交付');
    if (!first.ok) return;
    const sessionId = first.sessionId;
    const at = new Date();
    await c.store.appendEvents(scope, sessionId, [
      {
        eventId: 'delivery:dm1:drafted',
        source: { kind: 'session', id: sessionId, eventId: 'delivery:dm1:drafted' },
        actor: { type: 'human', id: 'u1' },
        type: 'delivery.drafted',
        itemId: 'delivery:dm1',
        payload: {
          manifestId: 'dm1',
          status: 'draft',
          items: [{ resourceId: 'res-1', versionRef: 'v1', digest: 'd'.repeat(32) }],
          targets: [{ targetId: 't-1', kind: 'export', destination: 'exports/q4' }],
          summary: '交付清单待确认'
        },
        occurredAt: at
      },
      {
        eventId: 'delivery:dm1:receipt:t-1:succeeded',
        source: { kind: 'session', id: sessionId, eventId: 'delivery:dm1:receipt:t-1:succeeded' },
        actor: { type: 'service', id: 'delivery' },
        type: 'delivery.receipt',
        itemId: 'delivery:dm1',
        payload: {
          manifestId: 'dm1',
          status: 'completed',
          items: [{ resourceId: 'res-1', versionRef: 'v1', digest: 'd'.repeat(32) }],
          targets: [{ targetId: 't-1', kind: 'export', destination: 'exports/q4' }],
          receipts: [{ targetId: 't-1', outcome: 'succeeded' }],
          summary: '交付完成'
        },
        occurredAt: at
      },
      {
        eventId: 'plugin:run-1:inst-1:3:bound',
        source: { kind: 'run', id: 'run-1', eventId: 'plugin:run-1:inst-1:3:bound' },
        actor: { type: 'service', id: 'execution-binding' },
        type: 'plugin.applied',
        itemId: 'plugin:run-1:inst-1:3:bound',
        payload: {
          title: '载入插件 text-tools',
          status: 'succeeded',
          sourceInputSeq: 1,
          detail: JSON.stringify({
            pluginId: 'text-tools',
            installationId: 'inst-1',
            controlVersion: 3,
            operations: ['uppercase'],
            adoption: 'execution_binding'
          })
        },
        occurredAt: at
      }
    ]);
    await c.projection.advance(scope, sessionId);
    const items = await itemsOf(c, sessionId);
    // Draft + receipt merge into ONE stable delivery row carrying the latest
    // manifest state — never one row per event.
    const delivery = items.filter((item) => item.kind === 'delivery');
    expect(delivery).toHaveLength(1);
    expect(delivery[0]?.itemId).toBe('delivery:dm1');
    expect(delivery[0]?.payload).toMatchObject({
      status: 'completed',
      lastEventType: 'delivery.receipt'
    });
    // Plugin adoption is trace work: a call-kind row like skill.applied.
    const pluginRow = items.find((item) => item.itemId === 'plugin:run-1:inst-1:3:bound');
    expect(pluginRow?.kind).toBe('call');
    expect(pluginRow?.payload).toMatchObject({ title: '载入插件 text-tools' });
    // Derivable from the log alone.
    await c.projection.rebuild(scope, sessionId);
    expect((await itemsOf(c, sessionId)).filter((item) => item.kind === 'delivery')).toHaveLength(
      1
    );
  });

  it('folds a branch adoption decision into one readable notice (G3)', async () => {
    const c = ctx();
    const first = await submit(c, '主线工作');
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await c.store.appendEvents(scope, sessionId, [
      {
        eventId: 'branch:fork-1:adopted',
        source: { kind: 'session', id: sessionId, eventId: 'branch:fork-1:adopted' },
        actor: { type: 'human', id: 'u1' },
        type: 'branch.adopted',
        itemId: 'branch:fork-1:adopted',
        payload: {
          forkSessionId: 'fork-1',
          forkTitle: '尝试重写引言',
          boundaryThroughSeq: 3,
          adoptedBy: 'human:u1',
          summary: '分支已采纳：尝试重写引言'
        },
        occurredAt: new Date()
      }
    ]);
    await c.projection.advance(scope, sessionId);
    const items = await itemsOf(c, sessionId);
    const row = items.find((item) => item.itemId === 'branch:fork-1:adopted');
    // The DECISION is content: one notice row, never a copy of branch rows.
    expect(row?.kind).toBe('notice');
    expect(row?.payload).toMatchObject({
      forkSessionId: 'fork-1',
      summary: '分支已采纳：尝试重写引言'
    });
    // Re-appending the same source event id replays the stored fact — the
    // fold stays at one row (idempotent per item, throughSeq unchanged).
    await c.store.appendEvents(scope, sessionId, [
      {
        eventId: 'branch:fork-1:adopted',
        source: { kind: 'session', id: sessionId, eventId: 'branch:fork-1:adopted' },
        actor: { type: 'human', id: 'u1' },
        type: 'branch.adopted',
        itemId: 'branch:fork-1:adopted',
        payload: {
          forkSessionId: 'fork-1',
          forkTitle: '尝试重写引言',
          boundaryThroughSeq: 3,
          adoptedBy: 'human:u1',
          summary: '分支已采纳：尝试重写引言'
        },
        occurredAt: new Date()
      }
    ]);
    await c.projection.advance(scope, sessionId);
    expect(
      (await itemsOf(c, sessionId)).filter((item) => item.itemId === 'branch:fork-1:adopted')
    ).toHaveLength(1);
  });
});

describe('US06 context snapshots (authorized facts, budgets, compaction)', () => {
  it('reads real imported text without reviving old inputs and preserves its owner audience', async () => {
    const c = ctx();
    const first = await submit(c, '新的问题');
    if (!first.ok) return;
    await c.store.appendEvents(scope, first.sessionId, [
      {
        eventId: 'history:input:old-input',
        source: { kind: 'session', id: first.sessionId, eventId: 'history:input:old-input' },
        actor: { type: 'human', id: 'u1' },
        type: 'history.user_message',
        itemId: 'history:input:old-input',
        audience: 'owner',
        payload: {
          text: '原来的问题',
          historical: true,
          historicalAt: '2026-09-20T01:00:00Z',
          sourceInputSeq: null
        },
        occurredAt: new Date('2026-09-20T01:00:00Z')
      },
      {
        eventId: 'history:activity:old-output',
        source: { kind: 'session', id: first.sessionId, eventId: 'history:activity:old-output' },
        actor: { type: 'service', id: 'history-import' },
        type: 'history.agent_message',
        itemId: 'history:activity:old-output',
        audience: 'owner',
        payload: {
          text: '原来的回答',
          historical: true,
          historicalAt: '2026-09-20T01:01:00Z',
          sourceInputSeq: null
        },
        occurredAt: new Date('2026-09-20T01:01:00Z')
      }
    ]);
    await c.projection.advance(scope, first.sessionId);
    const owner = await c.context.buildSnapshot(scope, first.sessionId, {
      position: { audience: 'owner', historyFromInputSeq: 0 }
    });
    expect(
      owner.sections
        .filter((section) => section.role === 'input' || section.role === 'agent')
        .map((section) => section.text)
    ).toEqual(['原来的问题', '原来的回答', '新的问题']);
    const member = await c.context.buildSnapshot(scope, first.sessionId, {
      position: { audience: 'members', historyFromInputSeq: 0 }
    });
    expect(member.sections.map((section) => section.text)).not.toContain('原来的问题');
    expect(member.sections.map((section) => section.text)).not.toContain('原来的回答');
    expect(
      (await c.admission.listInputs(scope, first.sessionId, { limit: 100 })).map(
        (input) => input.id
      )
    ).toEqual([first.inputId]);
  });

  it('builds sections from authorized inputs and committed run outputs with adoption evidence', async () => {
    const c = ctx();
    const first = await submit(c, '用户问题一');
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await submit(c, '用户问题二', sessionId);
    await settleRun(c, sessionId, 'run-1', '模型回答一');
    await c.projection.advance(scope, sessionId);

    const snapshot = await c.context.buildSnapshot(scope, sessionId);
    const inputs = snapshot.sections.filter((section) => section.role === 'input');
    const agents = snapshot.sections.filter((section) => section.role === 'agent');
    expect(inputs.map((section) => section.text)).toEqual(['用户问题一', '用户问题二']);
    expect(agents.map((section) => section.text)).toEqual(['模型回答一']);
    expect(agents[0]?.runId).toBe('run-1');
    expect(snapshot.accounting.inputs).toEqual({ included: 2, droppedByBudget: 0 });
    expect(snapshot.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('bounds combined read history without changing ledger evidence, failures, writes or dialogue', async () => {
    const c = ctx();
    const first = await submit(c, 'history question');
    if (!first.ok) throw new Error('submit failed');
    const runId = 'run-1';
    const calls = [
      ...Array.from({ length: 24 }, (_, page) => ({
        tool: 'device.photos.read',
        value: {
          records: Array.from({ length: 100 }, (_, i) => ({
            ref: page * 100 + i,
            title: '测试内容'.repeat(14)
          })),
          cursor: String(page + 1)
        }
      })),
      ...Array.from({ length: 40 }, (_, i) => ({
        tool: 'catalog.lookup',
        value: { data: 'x'.repeat(400), i }
      })),
      { tool: 'search.query', value: { records: ['latest match'] } },
      { tool: 'catalog.lookup', value: { data: 'latest data' } },
      { tool: 'search.query', value: { status: 'failed' } },
      { tool: 'event.create', value: { status: 'completed', ref: 'keep-write' } }
    ].map(({ tool, value }, i) => ({
      callId: 'receipt-' + i,
      tool,
      runId,
      outcome: 'succeeded',
      invocation: { id: 'invocation-' + i, name: tool, arguments: '{}' },
      result: { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] }
    }));
    const context = new SessionContextService({
      recordedResults: recordedResultFacts,
      store: c.store,
      admission: c.admission,
      runs: {
        getRun: async () => null,
        getCall: async (_t, _s, _r, id) => calls.find((c) => c.callId === id)!
      }
    });
    await c.store.appendEvents(
      scope,
      first.sessionId,
      calls.map(({ callId, tool }) => ({
        eventId: callId,
        itemId: callId,
        type: 'call.updated',
        source: { kind: 'run', id: runId, eventId: callId },
        actor: { type: 'service', id: 'run-projection' },
        payload: { callId, tool, runId, kind: 'tool', sourceInputSeq: 1 },
        occurredAt: new Date()
      }))
    );
    await settleRun(c, first.sessionId, runId, 'history answer');
    await submit(c, 'new request', first.sessionId);
    await c.projection.advance(scope, first.sessionId);
    const full = await context.buildSnapshot(scope, first.sessionId);
    const tools = new Set(['device.photos.read', 'catalog.lookup', 'search.query']);
    const original = sessionToolEvidence(full.sections);
    expect(original).toHaveLength(calls.length);
    for (const maxBytes of [2048, 8192, 32768]) {
      const options = { readHistory: { tools, maxBytes } };
      const view = await context.buildSnapshot(scope, first.sessionId, options);
      expect((await context.buildSnapshot(scope, first.sessionId, options)).digest).toBe(
        view.digest
      );
      const notices = view.sections.filter((s) => s.role === 'notice');
      const budgeted = notices.filter(
        (s) => s.sourceItemId !== 'receipt-66' && s.sourceItemId !== 'receipt-67'
      );
      expect(Buffer.byteLength(JSON.stringify(budgeted))).toBeLessThanOrEqual(maxBytes);
      const evidence = sessionToolEvidence(view.sections);
      expect(evidence.slice(-4)).toEqual(original.slice(-4));
      expect(
        evidence.every((e) => original.some((o) => o.digest === e.digest && o.callId === e.callId))
      ).toBe(true);
      expect(
        notices.map((s) => JSON.parse(s.text)).find((s) => s.omittedHistoricalReads)
          ?.omittedHistoricalReads
      ).toBe(calls.length - evidence.length);
      expect(view.sections.filter((s) => s.role !== 'notice')).toEqual(
        full.sections.filter((s) => s.role !== 'notice')
      );
      expect(JSON.stringify(view.sections)).not.toContain('测试内容');
    }
    expect((await context.buildSnapshot(scope, first.sessionId)).digest).toBe(full.digest);
  });

  it('carries failures and unknown effects as status and only successful readbacks as evidence', async () => {
    const c = ctx();
    const first = await submit(c, '创建项目');
    if (!first.ok) throw new Error('submit failed');
    const runId = 'run-1';
    const calls = [
      { callId: 'bad-index', tool: 'agent.result', outcome: 'failed' },
      { callId: 'cancelled-read', tool: 'session.evidence.read', outcome: 'cancelled' },
      { callId: 'failed-memory', tool: 'memory.read', outcome: 'failed' },
      { callId: 'index', tool: 'agent.result', outcome: 'succeeded' },
      { callId: 'tool:send', tool: 'mcp.send', outcome: 'external-unknown' }
    ];
    const indexPage = {
      part: 'index',
      rangeUnit: 'entries',
      offset: 0,
      calls: [],
      nextOffset: null
    };
    const indexReceipt = {
      isError: false,
      value: indexPage,
      content: [{ type: 'text', text: JSON.stringify(indexPage) }]
    };
    const context = new SessionContextService({
      recordedResults: recordedResultFacts,
      store: c.store,
      admission: c.admission,
      runs: {
        getRun: async () => null,
        getCall: async (_tenant, _session, _run, id) => {
          const call = calls.find(({ callId }) => callId === id)!;
          const success = call.outcome === 'succeeded';
          return {
            ...call,
            runId,
            invocation: {
              id,
              name: call.tool,
              arguments: success ? '{"part":"index"}' : '{"callId":"private","part":"index"}'
            },
            result: success ? indexReceipt : { isError: true },
            reason: success ? null : 'private diagnostic'
          };
        }
      }
    });
    await c.store.appendEvents(
      scope,
      first.sessionId,
      calls.map((call) => ({
        eventId: call.callId,
        itemId: call.callId,
        type: 'call.updated',
        source: { kind: 'run', id: runId, eventId: call.callId },
        actor: { type: 'service', id: 'run-projection' },
        payload: { ...call, runId, kind: 'tool', sourceInputSeq: 1 },
        occurredAt: new Date()
      }))
    );
    c.core.runs.observe(runId, 'failed');
    await c.runProjection.projectRunSettlement(
      scope,
      first.sessionId,
      {
        runId,
        runRole: 'root',
        status: 'failed',
        modelMessageProjection: true,
        failure: { code: 'unknown_side_effect', message: 'private diagnostic' }
      },
      new Date()
    );
    await submit(c, '继续', first.sessionId);
    await c.projection.advance(scope, first.sessionId);
    const { sections } = await context.buildSnapshot(scope, first.sessionId);
    for (const call of calls.filter((call) => call.outcome !== 'succeeded')) {
      const section = sections.find((entry) => entry.sourceItemId === call.callId);
      expect(JSON.parse(section!.text)).toEqual(call);
    }
    expect(sections.some((section) => section.text === '继续')).toBe(true);
    const { transcript, historicalEvidence } = sessionHistoryProjection(sections);
    const history = JSON.stringify(transcript);
    expect(history).toContain('external-unknown');
    expect(history).not.toContain('private');
    expect(historicalEvidence).toMatchObject([
      {
        callId: 'index',
        content: JSON.stringify({ outcome: 'succeeded', result: indexReceipt })
      }
    ]);
  });

  it('keeps what a script returned and leaves out the calls it made', async () => {
    const c = ctx();
    const first = await submit(c, 'count the rows');
    if (!first.ok) throw new Error('submit failed');
    const runId = 'run-1';
    const calls = [
      { callId: 'tool:a', tool: 'tools.script' },
      { callId: 'tool:a.1', tool: 'workspace.files.read' },
      // A provider may put a dot in its own ids.
      { callId: 'tool:b.1', tool: 'workspace.files.read' }
    ];
    const context = new SessionContextService({
      store: c.store,
      admission: c.admission,
      recordedResults: recordedResultFacts,
      runs: {
        getRun: async () => null,
        getCall: async (_tenant, _session, _run, callId) => ({ callId, outcome: 'succeeded' })
      }
    });
    await c.store.appendEvents(
      scope,
      first.sessionId,
      calls.map((call) => ({
        eventId: call.callId,
        itemId: call.callId,
        type: 'call.updated',
        source: { kind: 'run', id: runId, eventId: call.callId },
        actor: { type: 'service', id: 'run-projection' },
        payload: { ...call, runId, kind: 'tool', status: 'succeeded', sourceInputSeq: 1 },
        occurredAt: new Date()
      }))
    );
    await c.projection.advance(scope, first.sessionId);
    const { sections } = await context.buildSnapshot(scope, first.sessionId);
    expect(
      sections.filter(({ role }) => role === 'notice').map(({ sourceItemId }) => sourceItemId)
    ).toEqual(['tool:a', 'tool:b.1']);
  });

  it('retains the latest successful historical plan within visibility and fork boundaries', async () => {
    const c = ctx();
    const first = await submit(c, 'research');
    if (!first.ok) throw new Error('submit failed');
    const receipts = new Map<string, unknown>();
    const reads: string[] = [];
    const context = new SessionContextService({
      recordedResults: recordedResultFacts,
      store: c.store,
      admission: c.admission,
      runs: {
        getRun: async () => null,
        getCall: async (_tenant, _session, _run, callId) => {
          reads.push(callId);
          return receipts.get(callId) ?? null;
        }
      }
    });
    const add = async (
      callId: string,
      status: string,
      options: {
        audience?: 'owner';
        sourceInputSeq?: number;
        failed?: boolean;
        native?: boolean;
      } = {}
    ) => {
      const value = { steps: [{ text: '查证资料', status }] };
      receipts.set(callId, {
        tool: 'agent.plan',
        outcome: options.failed ? 'failed' : 'succeeded',
        result: options.native ? { value } : value
      });
      await c.store.appendEvents(scope, first.sessionId, [
        {
          eventId: callId,
          itemId: callId,
          type: 'call.updated',
          source: { kind: 'run', id: 'run-1', eventId: callId },
          actor: { type: 'service', id: 'run-projection' },
          ...(options.audience ? { audience: options.audience } : {}),
          payload: {
            runId: 'run-1',
            callId,
            tool: 'agent.plan',
            kind: 'tool',
            sourceInputSeq: options.sourceInputSeq ?? 1
          },
          occurredAt: new Date()
        }
      ]);
      await c.projection.advance(scope, first.sessionId);
    };
    await add('started', 'in_progress');
    const boundary = await c.store.eventHead(scope, first.sessionId);
    await add('done', 'completed', { native: true });
    await add('failed', 'pending', { failed: true });
    await add('private', 'pending', { audience: 'owner' });
    await add('future', 'pending', { sourceInputSeq: 2 });
    const plans = (snapshot: Awaited<ReturnType<typeof context.buildSnapshot>>) =>
      snapshot.sections
        .filter((s) => s.role === 'notice')
        .map((s) => JSON.parse(s.text).historicalPlan)
        .filter(Boolean);
    expect(
      plans(
        await context.buildSnapshot(scope, first.sessionId, {
          beforeInputSeq: 2,
          planRunIds: ['run-1']
        })
      )
    ).toEqual([
      { runId: 'run-1', callId: 'done', steps: [{ text: '查证资料', status: 'completed' }] }
    ]);
    expect(
      plans(await context.buildSnapshot(scope, first.sessionId, { beforeInputSeq: 2 }))
    ).toEqual([]);
    expect(
      plans(
        await context.buildSnapshot(scope, first.sessionId, {
          beforeInputSeq: 2,
          planRunIds: ['different-request']
        })
      )
    ).toEqual([]);
    expect(reads).not.toContain('private');
    expect(reads).not.toContain('future');
    expect(
      plans(
        await context.buildSnapshot(scope, first.sessionId, {
          throughEventSeq: boundary,
          planRunIds: ['run-1']
        })
      )[0].callId
    ).toBe('started');
    expect(
      plans(
        await context.buildSnapshot(scope, first.sessionId, {
          historyFromInputSeq: 3,
          planRunIds: ['run-1']
        })
      )
    ).toEqual([]);
    await context.compact(scope, first.sessionId, {
      throughSeq: await c.store.eventHead(scope, first.sessionId),
      summaryText: 'recorded progress',
      actor,
      now: new Date()
    });
    expect(
      plans(
        await context.buildSnapshot(scope, first.sessionId, {
          position: { audience: 'owner', historyFromInputSeq: 0 }
        })
      )
    ).toEqual([]);
  });

  it('rejects an undersized budget without truncating or deleting input history', async () => {
    const c = ctx();
    const first = await submit(c, 'a'.repeat(100));
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await submit(c, 'b'.repeat(100), sessionId);
    await submit(c, 'c'.repeat(30), sessionId);
    await c.projection.advance(scope, sessionId);

    await expect(
      c.context.buildSnapshot(scope, sessionId, {
        budgets: { inputChars: 140 }
      })
    ).rejects.toThrow('资源预算');
    const snapshot = await c.context.buildSnapshot(scope, sessionId);
    const inputs = snapshot.sections.filter((section) => section.role === 'input');
    // Budget configuration must no longer remove accepted conversation history.
    expect(inputs.map((section) => section.text).join('')).toBe(
      'a'.repeat(100) + 'b'.repeat(100) + 'c'.repeat(30)
    );
    expect(snapshot.accounting.inputs).toEqual({ included: 3, droppedByBudget: 0 });
  });

  it('honors the history grant: earlier inputs are invisible to the snapshot', async () => {
    const c = ctx();
    const first = await submit(c, 'early');
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await submit(c, 'later', sessionId);
    await c.projection.advance(scope, sessionId);

    const snapshot = await c.context.buildSnapshot(scope, sessionId, {
      historyFromInputSeq: 2
    });
    const texts = snapshot.sections.filter((section) => section.role === 'input');
    expect(texts.map((section) => section.text)).toEqual(['later']);
  });

  it('records one idempotent context.snapshot fact per run', async () => {
    const c = ctx();
    const first = await submit(c, 'q');
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await c.context.buildSnapshot(scope, sessionId, { record: { runId: 'run-1' } });
    await c.context.buildSnapshot(scope, sessionId, { record: { runId: 'run-1' } });
    const events = (await c.store.listEvents(scope, sessionId, { limit: 100 })).events.filter(
      (event) => event.type === 'context.snapshot'
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.source.eventId).toBe('context:run-1:snapshot');
  });

  it('compaction substitutes the summary inside the snapshot and deletes nothing', async () => {
    const c = ctx();
    const first = await submit(c, '旧问题');
    if (!first.ok) return;
    const sessionId = first.sessionId;
    await settleRun(c, sessionId, 'run-1', '旧回答');
    await submit(c, '新问题', sessionId);
    await c.projection.advance(scope, sessionId);
    const itemsBefore = await itemsOf(c, sessionId);

    // Cover the first input AND the settled agent turn: compact through the
    // run.settled event's seq, leaving only the later input spelled out.
    const agentItem = itemsBefore.find((item) => item.itemId === 'run:run-1');
    const throughSeq = Number.parseInt(agentItem?.throughCursor ?? '0', 10);
    const head = await c.store.eventHead(scope, sessionId);
    expect(head).toBeGreaterThan(throughSeq);

    const compacted = await c.context.compact(scope, sessionId, {
      throughSeq,
      summaryText: '此前会话的摘要。',
      actor: { type: 'human', id: 'u1' },
      now: new Date()
    });
    expect(compacted.eventId).toMatch(
      new RegExp(`^context:compaction:${throughSeq}:[a-f0-9]{16}$`)
    );
    await c.projection.advance(scope, sessionId);

    const snapshot = await c.context.buildSnapshot(scope, sessionId);
    const summaries = snapshot.sections.filter((section) => section.role === 'summary');
    expect(summaries.map((section) => section.text)).toEqual(['此前会话的摘要。']);
    expect(snapshot.accounting.compactedThroughSeq).toBe(throughSeq);
    expect(snapshot.accounting.summaries).toBe(1);
    // The covered turns drop OUT of the spelled-out sections…
    expect(snapshot.sections.filter((section) => section.role === 'agent')).toHaveLength(0);
    expect(
      snapshot.sections.filter((section) => section.role === 'input').map((section) => section.text)
    ).toEqual(['新问题']);
    // …but every durable fact still exists — nothing was deleted.
    const events = (await c.store.listEvents(scope, sessionId, { limit: 1000 })).events;
    expect(events.some((event) => event.type === 'context.compacted')).toBe(true);
    expect(events.some((event) => event.type === 'run.settled')).toBe(true);
    // The compaction itself folds as a NEW notice item — rows only grew.
    expect((await itemsOf(c, sessionId)).length).toBeGreaterThan(itemsBefore.length);
  });

  it('keeps private covered facts out of shared summaries and preserves public raw context', async () => {
    const c = ctx();
    const first = await submit(c, 'public question');
    if (!first.ok) throw new Error('submission failed');
    await c.store.appendEvents(scope, first.sessionId, [
      {
        eventId: 'private-fact',
        type: 'private.notice',
        itemId: 'private-fact',
        source: { kind: 'session', id: first.sessionId, eventId: 'private-fact' },
        actor: { type: 'human', id: 'u1' },
        audience: 'owner',
        payload: { secret: 'private detail', sourceInputSeq: 1 },
        occurredAt: new Date()
      }
    ]);
    await c.context.compact(scope, first.sessionId, {
      throughSeq: await c.store.eventHead(scope, first.sessionId),
      summaryText: 'summary containing private detail',
      actor: { type: 'human', id: 'u1' },
      now: new Date()
    });
    const shared = await c.context.buildSnapshot(scope, first.sessionId);
    expect(shared.sections.some((section) => section.role === 'summary')).toBe(false);
    expect(shared.sections.some((section) => section.text === 'public question')).toBe(true);
    const owner = await c.context.buildSnapshot(scope, first.sessionId, {
      position: { audience: 'owner', historyFromInputSeq: 0 }
    });
    expect(owner.sections.find((section) => section.role === 'summary')?.text).toBe(
      'summary containing private detail'
    );
  });

  describe('fork context from one turn (2026-10-05)', () => {
    const everyone = { audience: 'members' as const, historyFromInputSeq: 0 };
    async function settle(c: Ctx, sessionId: string, runId: string, output: string, seq: number) {
      c.core.runs.observe(runId, 'succeeded');
      c.runOutputs.set(runId, output);
      await c.runProjection.projectRunSettlement(
        scope,
        sessionId,
        {
          runId,
          runRole: 'root',
          status: 'succeeded',
          output,
          sourceInputSeq: 1,
          answeringInputSeq: seq
        },
        new Date()
      );
    }
    async function twoTurns() {
      const c = ctx();
      const first = await submit(c, '问题一');
      if (!first.ok) throw new Error(first.code);
      const sessionId = first.sessionId;
      await settle(c, sessionId, 'run-1', '回答一', 1);
      const second = await submit(c, '问题二', sessionId);
      if (!second.ok) throw new Error(second.code);
      await settle(c, sessionId, 'run-2', '回答二', 2);
      await c.projection.advance(scope, sessionId);
      const items = await itemsOf(c, sessionId);
      const secondInput = items.find((item) => item.itemId === `input:${second.inputId}`)!;
      const secondInputSeq = Number((secondInput.payload as { firstSeq: string }).firstSeq);
      return { c, sessionId, secondInputSeq };
    }
    const texts = (
      context: readonly { role: string; text: string }[] | undefined
    ): string[] | undefined =>
      context
        ?.filter((section) => section.role === 'input' || section.role === 'agent')
        .map((section) => section.text);

    it('after a reply: carries that turn whole and stops before the next question', async () => {
      const { c, sessionId, secondInputSeq } = await twoTurns();
      const fork = await c.context.forkContext(scope, sessionId, everyone, {
        inputSeq: 1,
        placement: 'after'
      });
      expect(texts(fork?.context)).toEqual(['问题一', '回答一']);
      expect(fork!.throughSeq).toBeLessThan(secondInputSeq);
    });

    it('keeps three complete turns when a fourth input arrived before the third settled', async () => {
      const c = ctx();
      let sessionId: string | undefined;
      for (let seq = 1; seq <= 3; seq++) {
        const accepted = await submit(c, `问题${seq}`, sessionId);
        if (!accepted.ok) throw new Error(accepted.code);
        sessionId = accepted.sessionId;
        if (seq === 3) {
          const queued = await submit(c, '排队问题4', sessionId);
          if (!queued.ok) throw new Error(queued.code);
        }
        await settle(c, sessionId, `run-${seq}`, `回答${seq}`, seq);
      }
      await c.projection.advance(scope, sessionId!);
      const fork = await c.context.forkContext(scope, sessionId!, everyone, {
        inputSeq: 3,
        placement: 'after'
      });
      expect(texts(fork?.context)).toEqual(['问题1', '回答1', '问题2', '回答2', '问题3', '回答3']);
    });

    it('before a question: carries everything earlier, and nothing for the first one', async () => {
      const { c, sessionId, secondInputSeq } = await twoTurns();
      const rewrite = await c.context.forkContext(scope, sessionId, everyone, {
        inputSeq: 2,
        placement: 'before'
      });
      expect(texts(rewrite?.context)).toEqual(['问题一', '回答一']);
      expect(rewrite!.throughSeq).toBe(secondInputSeq - 1);
      const fromStart = await c.context.forkContext(scope, sessionId, everyone, {
        inputSeq: 1,
        placement: 'before'
      });
      expect(texts(fromStart?.context)).toEqual([]);
    });

    it('forks at a turn with the derived boundary, and refuses a mixed or missing start', async () => {
      const { c, sessionId, secondInputSeq } = await twoTurns();
      const fork = new SessionFork({
        store: c.store,
        turnContext: (tenant, id, position, at) => c.context.forkContext(tenant, id, position, at)
      });
      const result = await fork.fork(scope, actor, sessionId, {
        title: '分支• 问题一',
        fromTurn: { inputSeq: 1, placement: 'after' }
      });
      expect(result.outcome).toBe('forked');
      if (result.outcome !== 'forked') return;
      expect(result.fork.title).toBe('分支• 问题一');
      expect(result.boundary.throughSeq).toBeLessThan(secondInputSeq);
      expect(result.fork.forkOrigin).toMatchObject({
        sourceSessionId: sessionId,
        contextRef: 'turn:after:1'
      });
      expect(texts(result.fork.forkOrigin?.context)).toEqual(['问题一', '回答一']);
      await expect(
        fork.fork(scope, actor, sessionId, {
          throughSeq: 1,
          fromTurn: { inputSeq: 1, placement: 'after' }
        })
      ).resolves.toMatchObject({ outcome: 'refused', message: '分支起点不合法。' });
      // Never silently falls back to forking at the head.
      await expect(
        fork.fork(scope, actor, sessionId, { fromTurn: { inputSeq: 9, placement: 'before' } })
      ).resolves.toMatchObject({ outcome: 'refused', message: '这条消息不能作为分支起点。' });
    });

    it('refuses a turn the reader cannot see or that does not exist', async () => {
      const { c, sessionId } = await twoTurns();
      await expect(
        c.context.forkContext(
          scope,
          sessionId,
          { audience: 'members', historyFromInputSeq: 2 },
          { inputSeq: 1, placement: 'after' }
        )
      ).resolves.toBeNull();
      await expect(
        c.context.forkContext(scope, sessionId, everyone, { inputSeq: 9, placement: 'after' })
      ).resolves.toBeNull();
    });
  });

  it('rejects compaction beyond the event head', async () => {
    const c = ctx();
    const first = await submit(c, 'q');
    if (!first.ok) return;
    const head = await c.store.eventHead(scope, first.sessionId);
    await expect(
      c.context.compact(scope, first.sessionId, {
        throughSeq: head + 10,
        summaryText: 'x',
        actor: { type: 'human', id: 'u1' },
        now: new Date()
      })
    ).rejects.toThrow('outside the event log');
  });
});

it('admits a retired greeting trigger as an ordinary input and keeps it out of user history', async () => {
  const c = ctx();
  const first = await submit(c, '最近在读一本书。');
  if (!first.ok) throw new Error('setup failed');
  const greeting = (afterInputSeq: number, token: string) =>
    c.service.submit(
      { tenantId: TENANT, workspaceId: WORKSPACE },
      {
        type: 'service',
        id: first.sessionId,
        authorityCeiling: {
          tenantId: TENANT,
          workspaceId: WORKSPACE,
          trigger: 'companion-greeting',
          greetingAfterInputSeq: afterInputSeq,
          onBehalfOf: { userId: actor.id, source: 'http-session' }
        }
      },
      {
        sessionId: first.sessionId,
        submissionToken: token,
        kind: 'advance',
        text: '内部问候触发事实'
      }
    );
  const accepted = await greeting(1, 'greeting-daily');
  if (!accepted.ok) throw new Error('greeting not accepted');
  expect(await greeting(1, 'greeting-daily')).toMatchObject({ inputId: accepted.inputId });
  await settleRun(c, first.sessionId, 'run-2', '后来读到哪里了？');
  await c.projection.advance(scope, first.sessionId);
  const history = await c.context.buildSnapshot(scope, first.sessionId);
  expect(history.sections.map((section) => section.text).join('\n')).toContain('后来读到哪里了？');
  expect(history.sections.map((section) => section.text).join('\n')).not.toContain(
    '内部问候触发事实'
  );
});

it('projects goal wake provenance from the event actor rather than its text', async () => {
  const c = ctx();
  const first = await submit(c, '[goal continuation 1] 用户自己输入的文本');
  if (!first.ok) throw Error('submit failed');
  await c.store.appendEvents(scope, first.sessionId, [
    {
      eventId: 'automatic-wake',
      type: 'input.accepted',
      itemId: 'input:automatic',
      source: { kind: 'session', id: first.sessionId, eventId: 'automatic-wake' },
      actor: { type: 'service', id: 'goal-continuation' },
      payload: {
        inputId: 'automatic',
        inputSeq: 2,
        kind: 'advance',
        excerpt: '[goal continuation 1] 目标'
      },
      occurredAt: new Date()
    }
  ]);
  await c.projection.advance(scope, first.sessionId);
  const items = await itemsOf(c, first.sessionId);
  expect(items.find((item) => item.itemId === 'input:automatic')?.payload).toMatchObject({
    origin: 'goal-continuation'
  });
  expect(
    items.find((item) => item.itemId === `input:${first.inputId}`)?.payload
  ).not.toHaveProperty('origin', 'goal-continuation');
});

it('retains the original human brief after a failed writing Run for a continue request', async () => {
  const c = ctx();
  const first = await submit(c, '用请示模板，预算5000元，文号办字〔2026〕12号，完成填写后导出。');
  if (!first.ok) throw new Error('submit failed');
  c.core.runs.observe('run-1', 'failed');
  await c.runProjection.projectRunSettlement(
    scope,
    first.sessionId,
    {
      runId: 'run-1',
      runRole: 'root',
      status: 'failed',
      failure: { code: 'timeout', message: 'provider timeout' }
    },
    new Date()
  );
  const original = await c.admission.getInput(scope, first.sessionId, first.inputId);
  expect(original?.status).toBe('failed');
  await submit(c, '继续完成同一个文档', first.sessionId);
  await c.projection.advance(scope, first.sessionId);
  const context = await c.context.buildSnapshot(scope, first.sessionId, { beforeInputSeq: 2 });
  expect(context.sections.find((section) => section.inputId === first.inputId)?.text).toContain(
    '预算5000元，文号办字〔2026〕12号'
  );
});

it('reads conversation history through the detail ceiling so a large execution binding cannot break it', async () => {
  // A broad tool catalog puts a ~250 KiB executionBinding.tools into every
  // input's authority_ceiling. When loadInputs hydrated the full ceiling for a
  // whole session it exceeded the owner's 16 MiB per-result budget, so every
  // delivery failed with sqlite_result_limit. The conversation projection reads
  // only `trigger`, which the detail projection still carries.
  const c = ctx();
  const first = await submit(c, '先记录一个普通问题。');
  if (!first.ok) throw new Error('setup failed');
  await settleRun(c, first.sessionId, 'run-1', '收到。');

  // A bulky ceiling whose only fact the projection cares about is `trigger`.
  const bulkyTools = Array.from({ length: 400 }, (_, index) => ({
    capability: `catalog.tool.${index}`,
    capabilityVersion: '1.0.0',
    display: {
      name: `tool-${index}`,
      description: 'x'.repeat(512),
      i18n: { defaultLocale: 'zh-CN', translations: { 'zh-CN': { name: '工具' } } }
    }
  }));
  const greeting = await c.service.submit(
    { tenantId: TENANT, workspaceId: WORKSPACE },
    {
      type: 'service',
      id: first.sessionId,
      authorityCeiling: {
        tenantId: TENANT,
        workspaceId: WORKSPACE,
        trigger: 'companion-greeting',
        greetingAfterInputSeq: 1,
        onBehalfOf: { userId: actor.id, source: 'http-session' },
        executionBinding: { tools: bulkyTools }
      }
    },
    {
      sessionId: first.sessionId,
      submissionToken: 'bulky-greeting',
      kind: 'advance',
      text: '内部问候，不应出现在用户历史里'
    }
  );
  if (!greeting.ok) throw new Error('greeting not accepted');
  await settleRun(c, first.sessionId, 'run-2', '后来呢？');
  await c.projection.advance(scope, first.sessionId);

  // The greeting stays excluded even though the ceiling now rides through the
  // detail projection instead of the full one — `trigger` survives the trim.
  const history = await c.context.buildSnapshot(scope, first.sessionId);
  const text = history.sections.map((section) => section.text).join('\n');
  expect(text).toContain('后来呢？');
  expect(text).not.toContain('内部问候，不应出现在用户历史里');
});
