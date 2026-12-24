import { withSessionProcess } from '@keeco/session/process-projection';
import { describe, expect, it, vi } from 'vitest';
import { ConversationAssembler, ConversationRegistry } from '@keeco/interaction-view/conversation';
import {
  appendProcessCheckpoint,
  createMemorySessionCore,
  InMemorySessionStore,
  SessionItemProjection
} from '@keeco/session';
import type { SessionItemView, SessionProcess } from '@keeco/contracts';

const process = (status: SessionProcess['status'] = 'running'): SessionProcess => ({
  version: 1,
  kind: 'review',
  role: 'progress',
  status,
  title: '核对资料',
  runId: 'run',
  startedAt: '2026-11-12T12:00:00Z'
});
const item = (id: string, revision = 1, fact = process()): SessionItemView => ({
  itemId: id,
  sessionId: 'session',
  kind: 'notice',
  parentItemId: null,
  revision,
  throughCursor: String(revision),
  audience: 'members',
  process: fact,
  payload: { lastEventType: 'process.updated', process: fact }
});

describe('KeeCo conversation assembly', () => {
  it('places a recorded answer after the asking tool and plan, and preserves that reply seat on replay', () => {
    const assembler = new ConversationAssembler();
    const q = { ...item('question'), kind: 'question' as const };
    const plan = item('plan');
    const call = item('call');
    const event = (id: string, seq: number, type: string) => ({
      eventId: `event-${seq}`,
      seq: String(seq),
      type,
      itemId: id,
      occurredAt: '2026-11-12T12:00:00Z',
      process: process()
    });
    const before = [
      event('question', 1, 'question.asked'),
      event('plan', 2, 'plan.updated'),
      event('call', 3, 'call.updated')
    ];
    assembler.replace([q, plan, call], [], before);
    const after = [...before, event('question', 4, 'question.answered')];
    const answer = assembler.replace([q, plan, call], [], after);
    expect(answer.nodes.map((node) => node.key)).toEqual(['plan', 'call', 'question']);
    expect(answer.byId.get('question')?.eventSeq).toBe('4');
    expect(new ConversationAssembler().replace([q, plan, call], [], after)).toEqual(answer);
    expect(
      assembler
        .replace([q, plan, call], [], [...after, event('call', 5, 'call.updated')])
        .nodes.map((node) => node.key)
    ).toEqual(['plan', 'call', 'question']);
  });
  it('projects a successful settlement notice without a reply as the run ending', () => {
    const settled = withSessionProcess({
      ...item('settled'),
      payload: {
        lastEventType: 'run.settled',
        runId: 'run',
        status: 'succeeded',
        timelineAt: '2026-11-12T12:00:05Z'
      }
    });
    expect(settled.process).toMatchObject({
      kind: 'run',
      role: 'control',
      status: 'succeeded',
      runId: 'run',
      endedAt: '2026-11-12T12:00:05.000Z'
    });
    expect(settled.process?.resultItemId).toBeUndefined();
  });

  it('keeps stable nodes on append and prepend and converges live snapshots with full replay', () => {
    const registry = new ConversationRegistry();
    const present = vi.fn((p: SessionProcess) => ({ title: p.title }));
    registry.register({ kind: 'review', present });
    const assembler = new ConversationAssembler(registry);
    const a = item('a');
    const b = item('b');
    const older = item('older');
    const first = assembler.replace([a]);
    const second = assembler.replace([a, b]);
    expect(second.byId.get('a')).toBe(first.byId.get('a'));
    expect(present).toHaveBeenCalledTimes(2);
    const paged = assembler.replace([older, a, b]);
    expect(paged.byId.get('b')).toBe(second.byId.get('b'));
    expect(present).toHaveBeenCalledTimes(3);
    const done = item('a', 2, process('succeeded'));
    const live = assembler.replace([older, done, b]);
    expect(live).toEqual(new ConversationAssembler(registry).replace([older, done, b]));
    expect(live.nodes.map((node) => node.key)).toEqual(['older', 'a', 'b']);
  });

  it('compacts checkpoint revisions without moving unchanged nodes or retaining removed data', () => {
    const assembler = new ConversationAssembler();
    const retained = item('retained');
    const original = assembler.replace([retained, item('changing')]).byId.get('retained');
    for (let revision = 2; revision < 260; revision++) {
      const snapshot = assembler.replace([retained, item('changing', revision)]);
      expect(snapshot.byId.get('retained')).toBe(original);
      expect(snapshot.byId.get('changing')?.item?.revision).toBe(revision);
    }
    expect(assembler.replace([retained]).nodes.map((node) => node.key)).toEqual(['retained']);
  });

  it('replaces a preview once, under the same identity, and removes transient data on resync', () => {
    const assembler = new ConversationAssembler();
    const anchor = item('call');
    const preview = {
      itemId: 'reply',
      runId: 'run',
      anchorItemId: 'call',
      title: '正在生成回复',
      summary: '部分内容'
    };
    expect(assembler.replace([anchor], [preview]).nodes.map((node) => node.key)).toEqual([
      'call',
      'reply'
    ]);
    const committed = item('reply', 1, { ...process('succeeded'), role: 'answer' });
    const snapshot = assembler.replace([anchor, committed], [preview]);
    expect(snapshot.nodes).toHaveLength(2);
    expect(snapshot.byId.get('reply')?.transient).toBe(false);
    expect(assembler.replace([]).nodes).toEqual([]);
    expect(assembler.replace([anchor]).byId.has('reply')).toBe(false);
  });

  it('retains an authorized preview when its anchor item arrives before the durable window', () => {
    const assembler = new ConversationAssembler();
    const anchor = item('call');
    const preview = { itemId: 'reply', anchorItemId: 'call', title: 'Reply', runId: 'run' };
    expect(assembler.replace([anchor], [preview], []).nodes.map((node) => node.key)).toEqual([
      'reply'
    ]);
    const event = {
      eventId: 'call-start',
      seq: '1',
      type: 'process.updated',
      itemId: 'call',
      occurredAt: '2026-11-12T12:00:00Z',
      process: process()
    };
    expect(assembler.replace([anchor], [preview], [event]).nodes.map((node) => node.key)).toEqual([
      'call',
      'reply'
    ]);
    expect(assembler.replace([], [], []).nodes).toEqual([]);
  });

  it('rejects competing owners, supports disposal and isolates renderer failures', () => {
    const registry = new ConversationRegistry();
    const assembler = new ConversationAssembler(registry);
    const stored = item('review');
    const dispose = registry.register({ kind: 'review', present: () => ({ title: '业务核验' }) });
    expect(() => registry.register({ kind: 'review', present: (p) => p })).toThrow(
      'conversation_definition_conflict'
    );
    expect(assembler.replace([stored]).nodes[0]?.process.title).toBe('业务核验');
    dispose();
    dispose();
    expect(assembler.replace([stored]).nodes[0]?.process.title).toBe('核对资料');
    registry.register({
      kind: 'review',
      present: () => {
        throw new Error('extension failed');
      }
    });
    expect(assembler.replace([stored]).nodes[0]).toMatchObject({
      key: 'review',
      projectionError: true,
      process: { title: '核对资料', status: 'running' }
    });
    expect(stored.process?.title).toBe('核对资料');
  });

  it('never reconstructs missing process semantics from message text', () => {
    const { process: _process, ...without } = item('unavailable');
    expect(new ConversationAssembler().replace([without]).nodes[0]?.process).toMatchObject({
      status: 'unknown',
      kind: 'unavailable'
    });
  });
});

it('persists one complete process checkpoint per item, replays idempotently and rebuilds without its producer', async () => {
  const store = new InMemorySessionStore(createMemorySessionCore());
  const scope = { tenantId: 'tenant' };
  const now = new Date('2026-11-12T12:00:00Z');
  await store.createSession({
    sessionId: 'session',
    tenantId: 'tenant',
    workspaceId: 'workspace',
    ownerType: 'human',
    ownerId: 'owner',
    title: '审核',
    now
  });
  const projection = new SessionItemProjection({ store });
  const input = {
    eventId: 'started',
    generation: 0,
    revision: 1,
    itemId: 'review',
    actor: { type: 'service' as const, id: 'review' },
    audience: 'owner' as const,
    process: process(),
    now
  };
  await appendProcessCheckpoint(store, scope, 'session', input);
  await projection.advance(scope, 'session');
  const start = (await store.listItems(scope, 'session')).map(withSessionProcess);
  expect(start[0]?.process?.status).toBe('running');
  const terminal = {
    ...input,
    eventId: 'finished',
    revision: 2,
    process: {
      ...process('succeeded'),
      summary: '已核验 3 份资料',
      endedAt: '2026-11-12T12:00:03Z'
    }
  };
  await appendProcessCheckpoint(store, scope, 'session', terminal);
  await appendProcessCheckpoint(store, scope, 'session', terminal);
  await projection.advance(scope, 'session');
  const before = (await store.listItems(scope, 'session')).map(withSessionProcess);
  expect(before).toHaveLength(1);
  expect(before[0]).toMatchObject({
    audience: 'owner',
    revision: 2,
    process: { status: 'succeeded', summary: '已核验 3 份资料' }
  });
  await projection.rebuild(scope, 'session');
  const after = (await store.listItems(scope, 'session')).map(withSessionProcess);
  expect(after).toEqual(before);
  const tailOnly = new ConversationAssembler().replace(after);
  expect(tailOnly.nodes[0]?.process.summary).toBe('已核验 3 份资料');
  await expect(
    appendProcessCheckpoint(store, scope, 'session', {
      ...input,
      process: { ...process(), status: 'pretend' as 'running' }
    })
  ).rejects.toThrow();
});

describe('native plan, decision and delivery lifecycle semantics', () => {
  it.each([
    ['artifact_version', 'artifact.available', {}, { role: 'result', status: 'succeeded' }],
    [
      'artifact_version',
      'artifact.validation',
      { status: 'failed' },
      { role: 'result', status: 'failed' }
    ],
    [
      'plan',
      'plan.updated',
      {
        status: 'active',
        steps: [
          { text: '确认语言', status: 'completed' },
          { text: '交付', status: 'in_progress' }
        ]
      },
      { status: 'running' }
    ],
    [
      'plan',
      'plan.updated',
      { status: 'completed', steps: [{ text: '交付', status: 'completed' }] },
      { status: 'succeeded' }
    ],
    [
      'notice',
      'decision.recorded',
      {
        decision: {
          providerKind: 'llm',
          point: 'tool.execution.admit',
          status: 'applied',
          choice: 'allow'
        }
      },
      { kind: 'decision', title: '执行决策', status: 'succeeded', visibility: 'trajectory' }
    ],
    ['delivery', 'delivery.drafted', { status: 'draft' }, { status: 'waiting', role: 'result' }],
    ['delivery', 'delivery.approved', { status: 'approved' }, { status: 'pending' }],
    ['delivery', 'delivery.receipt', { status: 'executing' }, { status: 'running' }],
    [
      'delivery',
      'delivery.receipt',
      { status: 'partial', receipts: [{ targetId: 'a', outcome: 'unknown' }] },
      { status: 'unknown', observation: 'partial' }
    ],
    ['delivery', 'delivery.receipt', { status: 'completed' }, { status: 'succeeded' }]
  ] as const)(
    'projects %s / %s from the producer payload without synthetic status fields',
    (kind, type, payload, expected) => {
      const projected = withSessionProcess({
        ...item('native'),
        kind,
        payload: { ...payload, lastEventType: type }
      });
      expect(projected.process).toMatchObject(expected);
    }
  );
});
