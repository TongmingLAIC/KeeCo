/**
 * 统一 Session — SessionViewStore discipline.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these
 * (npm run test:client). What is asserted:
 * - the authoritative page folds once and never mixes sessions;
 * - durable events update semantic items IN PLACE (shallow merge, event
 *   wins, revision monotonic) and never fabricate unknown items;
 * - preview frames are droppable: deduped per chunkIndex, reset on epoch
 *   change, corrected by the committed item;
 * - resync notices flag a refetch — the store never gap-fills;
 * - queue/steer selectors expose only admission facts.
 */

import { describe, expect, it } from 'vitest';
import {
  artifactItems,
  initialSessionViewState,
  inputQueuePresentation,
  hasPendingSessionInput,
  openQuestions,
  orderedItems,
  pendingSteers,
  previewText,
  previewTail,
  previewPhase,
  queuedInputs,
  sessionViewReducer,
  toolDraftActive,
  visibleConversationPreviews,
  type SessionViewState
} from './sessionReducer';
import { assembleSessionConversation } from './timelinePresentation';
const conversationEntries = (state: SessionViewState) =>
  assembleSessionConversation(state).nodes.map((node) =>
    node.item
      ? { kind: 'item' as const, item: node.item }
      : { kind: 'preview' as const, itemId: node.key }
  );
import type { SessionDetail, SessionItemView } from './types';

const detail = (inputs: SessionDetail['inputs']): SessionDetail => ({
  session: {
    id: 's1',
    title: '会话',
    lifecycle: 'open',
    revision: 3,
    controlRevision: 1,
    policyRevision: 2,
    stopEpoch: 0,
    mainRunId: null,
    createdAt: '2026-09-29T00:00:00Z',
    updatedAt: '2026-09-29T00:00:00Z'
  },
  role: 'owner',
  liveRun: null,
  inputs,
  eventHead: 4
});

const item = (
  itemId: string,
  kind: SessionItemView['kind'],
  payload: unknown
): SessionItemView => ({
  itemId,
  sessionId: 's1',
  kind,
  parentItemId: null,
  revision: 1,
  throughCursor: 'cur-1',
  audience: 'members',
  payload
});

const reduce = (actions: Parameters<typeof sessionViewReducer>[1][]): SessionViewState =>
  actions.reduce(sessionViewReducer, initialSessionViewState);

it('keeps the displayed transcript during a read refresh and a temporary read failure', () => {
  const message = item('input:1', 'user_message', { text: '第一条消息' });
  const ready = reduce([{ type: 'detailLoaded', detail: detail([]), items: [message] }]);
  expect(sessionViewReducer(ready, { type: 'loadStarted' })).toBe(ready);
  const failed = sessionViewReducer(ready, { type: 'loadFailed', message: '读取会话失败' });
  expect(failed).toMatchObject({ status: 'ready', connection: 'offline' });
  expect(failed.items).toBe(ready.items);
  const revoked = sessionViewReducer(failed, { type: 'connection', value: 'revoked' });
  expect(revoked).toMatchObject({ status: 'error', connection: 'revoked', items: {} });
});

it('keeps the state identity when a compensation refetch observes no change', () => {
  const message = item('input:1', 'user_message', { text: '第一条消息' });
  const ready = reduce([{ type: 'detailLoaded', detail: detail([]), items: [message] }]);
  // The 3s compensation poll repeats while a run is pending; a repeated
  // failure or an unchanged items page must not hand the view a new object,
  // or every tick re-renders the whole session view.
  const failed = sessionViewReducer(ready, { type: 'loadFailed', message: '读取会话失败' });
  expect(sessionViewReducer(failed, { type: 'loadFailed', message: '读取会话失败' })).toBe(failed);
  expect(sessionViewReducer(ready, { type: 'itemsLoaded', items: [message] })).toBe(ready);
  const revised = { ...message, revision: 2, payload: { text: '修订后的消息' } };
  expect(sessionViewReducer(ready, { type: 'itemsLoaded', items: [revised] })).not.toBe(ready);
});

it('replaces a finalization preview with its saved answer and hides rejected attempts', () => {
  const id = 'message:r1:tool:finish';
  const anchor = 'native-call:r1:tool:finish';
  const frame = {
    sessionId: 's1',
    runId: 'r1',
    itemId: id,
    anchorItemId: anchor,
    attemptId: 'model-attempt',
    streamEpoch: 'epoch',
    chunkIndex: 0,
    contentKind: 'text' as const,
    delta: '预览正文'
  };
  let state = reduce([
    { type: 'detailLoaded', detail: detail([]), items: [] },
    { type: 'envelope', envelope: { kind: 'preview', frame } }
  ]);
  expect(previewText(state, id)).toBe('预览正文');
  expect(conversationEntries(state)).toContainEqual({ kind: 'preview', itemId: id });
  const rejected = sessionViewReducer(state, {
    type: 'itemsLoaded',
    items: [item(anchor, 'call', { tool: 'agent.finish', runId: 'r1', status: 'failed' })]
  });
  expect(conversationEntries(rejected)).not.toContainEqual({ kind: 'preview', itemId: id });
  state = sessionViewReducer(state, {
    type: 'itemsLoaded',
    items: [item(id, 'agent_message', { runId: 'r1', text: '最终正文' })]
  });
  expect(state.previews[id]).toBeUndefined();
  expect(
    conversationEntries(state).filter((entry) => entry.kind === 'item' && entry.item.itemId === id)
  ).toHaveLength(1);
});

it('deduplicates receipts for identical artifact bytes without moving historical versions after new ones', () => {
  const original = item('legacy', 'artifact_version', {
    resourceId: 'doc',
    versionRef: 'v1',
    digest: 'a'
  });
  const latest = item('latest', 'artifact_version', {
    resourceId: 'doc',
    versionRef: 'v2',
    digest: 'b'
  });
  const repaired = item('repaired', 'artifact_version', original.payload);
  const conflicting = item('conflicting', 'artifact_version', {
    resourceId: 'doc',
    versionRef: 'v1',
    digest: 'different'
  });
  const state = reduce([{ type: 'itemsLoaded', items: [original, latest, repaired, conflicting] }]);
  expect(artifactItems(state).map((value) => value.itemId)).toEqual([
    'repaired',
    'latest',
    'conflicting'
  ]);
  expect(
    conversationEntries(state).map((entry) => entry.kind === 'item' && entry.item.itemId)
  ).toEqual(['legacy', 'latest', 'repaired', 'conflicting']);
});

it('drops preview content from the previous grant when the authoritative policy changes', () => {
  const loaded = sessionViewReducer(initialSessionViewState, {
    type: 'detailLoaded',
    detail: detail([]),
    items: []
  });
  const withPreview: SessionViewState = {
    ...loaded,
    previews: {
      private: {
        streamEpoch: 'old',
        attemptId: 'old',
        chunks: { 0: 'old private content' }
      }
    }
  };
  const changed = detail([]);
  changed.session.policyRevision += 1;
  expect(
    sessionViewReducer(withPreview, { type: 'detailLoaded', detail: changed, items: [] }).previews
  ).toEqual({});
});

describe('unified session view store', () => {
  it('keeps reasoning separate across interleaved chunks, gaps and attempt changes', () => {
    let state = reduce([{ type: 'detailLoaded', detail: detail([]), items: [] }]);
    const frame = {
      sessionId: 's1',
      runId: 'r1',
      itemId: 'm',
      attemptId: 'a',
      streamEpoch: 'e',
      chunkIndex: 0,
      delta: '先检查',
      contentKind: 'reasoning' as const
    };
    state = sessionViewReducer(state, { type: 'envelope', envelope: { kind: 'preview', frame } });
    state = sessionViewReducer(state, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: { ...frame, chunkIndex: 2, delta: '完成', contentKind: 'text' }
      }
    });
    expect(previewText(state, 'm')).toBe('');
    expect(previewText(state, 'm', 'reasoning')).toBe('先检查');
    expect(previewPhase(state, 'm')).toBe('recovering');
    state = sessionViewReducer(state, {
      type: 'envelope',
      envelope: { kind: 'preview', frame: { ...frame, chunkIndex: 1, delta: '资料' } }
    });
    expect(previewText(state, 'm')).toBe('完成');
    expect(previewText(state, 'm', 'reasoning')).toBe('先检查资料');
    state = sessionViewReducer(state, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: { ...frame, streamEpoch: 'e2', delta: '新回复', contentKind: 'text' }
      }
    });
    expect(previewText(state, 'm')).toBe('新回复');
    expect(previewText(state, 'm', 'reasoning')).toBe('');
  });
  it('waits for missing chunks and replaces the preview with the committed reply once', () => {
    let state = reduce([{ type: 'detailLoaded', detail: detail([]), items: [] }]);
    const frame = {
      sessionId: 's1',
      runId: 'r1',
      itemId: 'message:r1:c1',
      attemptId: 'a1',
      streamEpoch: 'e1',
      chunkIndex: 1,
      delta: '世界'
    };
    state = sessionViewReducer(state, { type: 'envelope', envelope: { kind: 'preview', frame } });
    expect(previewText(state, frame.itemId)).toBe('');
    expect(previewPhase(state, frame.itemId)).toBe('recovering');
    state = sessionViewReducer(state, {
      type: 'envelope',
      envelope: { kind: 'preview', frame: { ...frame, chunkIndex: 0, delta: '你好，' } }
    });
    expect(previewText(state, frame.itemId)).toBe('你好，世界');
    state = sessionViewReducer(state, {
      type: 'itemsLoaded',
      items: [item(frame.itemId, 'agent_message', { text: '你好，世界！' })]
    });
    state = sessionViewReducer(state, {
      type: 'envelope',
      envelope: { kind: 'preview', frame: { ...frame, chunkIndex: 2, delta: '！' } }
    });
    expect(state.previews[frame.itemId]).toBeUndefined();
    expect(conversationEntries(state)).toHaveLength(1);
  });

  it('isolates text after gaps from other channels, complete content and the final receipt', () => {
    const state = reduce([{ type: 'detailLoaded', detail: detail([]), items: [] }]);
    const partial: SessionViewState = {
      ...state,
      previews: {
        reply: {
          attemptId: 'a',
          streamEpoch: 'e',
          chunks: { 0: '开头', 2: '第', 3: '一段', 4: '摘要', 5: '第', 6: '二段', 8: '待补' },
          chunkKinds: { 4: 'reasoning_summary' }
        }
      }
    };
    expect(previewText(partial, 'reply')).toBe('开头');
    expect(previewTail(partial, 'reply')).toBe('第一段\n…第二段');
    const saved = sessionViewReducer(partial, {
      type: 'itemsLoaded',
      items: [item('reply', 'agent_message', { text: '完整回复' })]
    });
    expect(previewTail(saved, 'reply')).toBe('');
  });

  it('keeps newer item revisions and the event watermark when an older refetch arrives', () => {
    const fresh = {
      ...item('tool', 'call', { status: 'succeeded', activity: { result: 'done' } }),
      revision: 3
    };
    let state = reduce([
      { type: 'detailLoaded', detail: { ...detail([]), eventHead: 10 }, items: [fresh] }
    ]);
    state = sessionViewReducer(state, {
      type: 'detailLoaded',
      detail: detail([]),
      items: [item('tool', 'call', { status: 'running' })]
    });
    expect(state.items.tool).toEqual(fresh);
    expect(state.eventHead).toBe(10);
    expect(state.needsResync).toBe(true);
  });

  it('keeps the stream offline through a snapshot refresh and recovers on heartbeat', () => {
    const beat = { type: 'envelope' as const, envelope: { kind: 'heartbeat' as const, at: 'now' } };
    const state = reduce([
      { type: 'connection', value: 'offline' },
      { type: 'detailLoaded', detail: detail([]), items: [] }
    ]);
    expect(state.connection).toBe('offline');
    expect(sessionViewReducer(state, beat).connection).toBe('live');
    expect(
      sessionViewReducer({ ...initialSessionViewState, connection: 'revoked' }, beat).connection
    ).toBe('revoked');
  });

  it('restores remote reachability after a snapshot and restores live updates on an empty poll', () => {
    const snapshot = detail([]);
    snapshot.session.remoteAccess = { deviceId: 'desktop', actions: ['read'] };
    const loaded = {
      type: 'detailLoaded' as const,
      detail: snapshot,
      items: [item('saved', 'user_message', {})]
    };
    const failed = reduce([loaded, { type: 'loadFailed', message: '设备暂时不可用' }]);
    expect(failed.connection).toBe('offline');
    const reachable = sessionViewReducer(failed, loaded);
    expect(reachable.connection).toBe('connecting');
    expect(reachable.error).toBeUndefined();
    expect(reachable.items.saved).toBeTruthy();
    const interrupted = sessionViewReducer(reachable, {
      type: 'connection',
      value: 'reconnecting'
    });
    expect(sessionViewReducer(interrupted, loaded).connection).toBe('reconnecting');
    const restored = sessionViewReducer(interrupted, {
      type: 'envelope',
      envelope: {
        kind: 'events',
        page: {
          events: [],
          cursor: 'current',
          resyncRequired: false,
          policyRevision: snapshot.session.policyRevision
        }
      }
    });
    expect(restored.connection).toBe('live');
    expect(restored.cursor).toBe('current');
  });

  it('retains all authoritative items in order without text-based deduplication', () => {
    const entries = [
      item('message:r1:c2', 'agent_message', {
        runId: 'r1',
        callId: 'c2',
        text: 'duplicate final output',
        timelineAt: '2026-10-01T00:00:03Z',
        firstSeq: '12'
      }),
      item('tool', 'call', { timelineAt: '2026-10-01T00:00:02Z', firstSeq: '3' }),
      item('message:r1:c1', 'agent_message', {
        runId: 'r1',
        callId: 'c1',
        timelineAt: '2026-10-01T00:00:01Z',
        firstSeq: '2'
      }),
      item('run:r1', 'agent_message', { runId: 'r1', text: 'duplicate final output' })
    ];
    const state = reduce([{ type: 'detailLoaded', detail: detail([]), items: entries }]);
    expect(orderedItems(state).map((entry) => entry.itemId)).toEqual([
      'message:r1:c1',
      'tool',
      'message:r1:c2',
      'run:r1'
    ]);
  });

  it('preserves settlement facts regardless of answer text equality', () => {
    const reply = item('message:r1:c1', 'agent_message', {
      runId: 'r1',
      callId: 'c1',
      text: '最终答复'
    });
    for (const [output, visible] of [
      [{ answer: '最终答复' }, true],
      [{ answer: '新的结论' }, true],
      [{ answer: '最终答复', citations: ['source'] }, true]
    ] as const) {
      const terminal = item('run:r1', 'agent_message', {
        runId: 'r1',
        lastEventType: 'run.settled',
        text: JSON.stringify(output)
      });
      const state = reduce([
        { type: 'detailLoaded', detail: detail([]), items: [reply, terminal] }
      ]);
      expect(orderedItems(state).some((entry) => entry.itemId === 'run:r1')).toBe(visible);
    }
  });

  it('replaces an anchored preview in place and never accepts a superseded stream epoch', () => {
    let state = reduce([
      {
        type: 'detailLoaded',
        detail: detail([]),
        items: [item('native-call:r1:c1', 'call', {}), item('later-tool', 'call', {})]
      }
    ]);
    const frame = {
      sessionId: 's1',
      runId: 'r1',
      itemId: 'message:r1:c1',
      anchorItemId: 'native-call:r1:c1',
      attemptId: 'a',
      streamEpoch: 'epoch-1',
      chunkIndex: 0,
      delta: 'First'
    };
    state = sessionViewReducer(state, { type: 'envelope', envelope: { kind: 'preview', frame } });
    expect(
      conversationEntries(state).map((entry) =>
        entry.kind === 'item' ? entry.item.itemId : entry.itemId
      )
    ).toEqual(['native-call:r1:c1', 'message:r1:c1', 'later-tool']);
    state = sessionViewReducer(state, {
      type: 'envelope',
      envelope: { kind: 'preview', frame: { ...frame, streamEpoch: 'epoch-2', delta: 'Restart' } }
    });
    state = sessionViewReducer(state, {
      type: 'envelope',
      envelope: { kind: 'preview', frame: { ...frame, chunkIndex: 1, delta: 'stale' } }
    });
    expect(previewText(state, frame.itemId)).toBe('Restart');
    state = sessionViewReducer(state, {
      type: 'itemsLoaded',
      items: [item(frame.itemId, 'agent_message', { text: 'Committed', firstSeq: '2' })]
    });
    expect(state.previews[frame.itemId]).toBeUndefined();
    expect(conversationEntries(state).filter((entry) => entry.kind === 'preview')).toHaveLength(0);
  });

  it('stopping a waiting turn closes its old interaction without inventing an answer', () => {
    const loaded = { ...detail([]), session: { ...detail([]).session, stopEpoch: 2 } };
    const state = reduce([
      {
        type: 'detailLoaded',
        detail: loaded,
        items: [
          item('old-question', 'question', { blocking: 'run', stopEpoch: 1, status: 'asked' }),
          item('current-question', 'question', { blocking: 'run', stopEpoch: 2, status: 'asked' })
        ]
      }
    ]);
    expect(openQuestions(state).map((entry) => entry.itemId)).toEqual(['current-question']);
    expect((state.items['old-question']!.payload as { status: string }).status).toBe('asked');
  });
  it('folds the authoritative page and renders user text from the input excerpt', () => {
    const state = reduce([
      {
        type: 'detailLoaded',
        detail: detail([]),
        items: [
          item('input:i1', 'user_message', {
            inputId: 'i1',
            inputSeq: 1,
            excerpt: '整理这份资料',
            kind: 'advance'
          }),
          item('run:r1', 'agent_message', { summary: '已完成整理。' })
        ]
      }
    ]);
    expect(state.status).toBe('ready');
    expect(orderedItems(state).map((entry) => entry.itemId)).toEqual(['input:i1', 'run:r1']);
    expect((orderedItems(state)[0]!.payload as { excerpt: string }).excerpt).toBe('整理这份资料');
  });

  it('keeps content until an authorized hydrated snapshot replaces an event reference', () => {
    const state = reduce([
      {
        type: 'detailLoaded',
        detail: detail([]),
        items: [item('input:i1', 'user_message', { excerpt: '问题' })]
      },
      {
        type: 'eventsPage',
        page: {
          events: [
            {
              eventId: 'e5',
              sessionId: 's1',
              seq: '5',
              schemaVersion: 1,
              source: { kind: 'session', id: 's1', eventId: 'e5' },
              actor: { type: 'service', id: 'run' },
              type: 'input.attached',
              itemId: 'input:i1',
              itemRevision: 2,
              payload: { attached: true }
            }
          ],
          cursor: 'cur-5',
          resyncRequired: false,
          policyRevision: 2
        }
      },
      {
        type: 'eventsPage',
        page: {
          events: [
            {
              eventId: 'e5',
              sessionId: 's1',
              seq: '5',
              schemaVersion: 1,
              source: { kind: 'session', id: 's1', eventId: 'e5' },
              actor: { type: 'service', id: 'run' },
              type: 'input.attached',
              itemId: 'input:i1',
              itemRevision: 2,
              payload: { attached: true }
            }
          ],
          cursor: 'cur-5',
          resyncRequired: false,
          policyRevision: 2
        }
      }
    ]);
    const folded = state.items['input:i1']!;
    expect(folded.revision).toBe(1);
    expect(folded.payload).toEqual({ excerpt: '问题' });
    expect(state.itemsBehind).toBe(true);
  });

  it('never fabricates unknown items — an unnamed item only marks the page behind', () => {
    const state = reduce([
      { type: 'detailLoaded', detail: detail([]), items: [] },
      {
        type: 'eventsPage',
        page: {
          events: [
            {
              eventId: 'e9',
              sessionId: 's1',
              seq: '9',
              schemaVersion: 1,
              source: { kind: 'session', id: 's1', eventId: 'e9' },
              actor: { type: 'agent', id: 'a1' },
              type: 'artifact.updated',
              itemId: 'artifact:x',
              itemRevision: 1,
              payload: { name: '报告' }
            }
          ],
          cursor: 'cur-9',
          resyncRequired: false,
          policyRevision: 2
        }
      }
    ]);
    expect(state.items['artifact:x']).toBeUndefined();
    expect(state.itemsBehind).toBe(true);
    // Item changes refresh items only; the full detail is for session facts.
    expect(state.needsResync).toBe(false);
  });

  it('asks for a full detail refresh only when a session fact changes', () => {
    const event = (type: string) => ({
      type: 'eventsPage' as const,
      page: {
        events: [
          {
            eventId: type,
            sessionId: 's1',
            seq: '9',
            schemaVersion: 1,
            source: { kind: 'session' as const, id: 's1', eventId: type },
            actor: { type: 'service' as const, id: 'run' },
            type,
            itemId: 'other',
            itemRevision: 1,
            payload: {}
          }
        ],
        cursor: 'cur-9',
        resyncRequired: false,
        policyRevision: 2
      }
    });
    const base = { type: 'detailLoaded' as const, detail: detail([]), items: [] };
    for (const type of ['run.settled', 'input.accepted', 'control.stopped', 'member.joined'])
      expect(reduce([base, event(type)]).needsResync).toBe(true);
    for (const type of ['call.updated', 'plan.updated'])
      expect(reduce([base, event(type)])).toMatchObject({ itemsBehind: true, needsResync: false });
  });

  it('keeps a tool call being written as a draft after its model call until it is recorded', () => {
    const model = item('native-call:r1:m1', 'call', { status: 'running' });
    const frame = (chunkIndex: number, delta: string) => ({
      kind: 'preview' as const,
      frame: {
        sessionId: 's1',
        runId: 'r1',
        itemId: 'native-call:r1:tool:t1',
        anchorItemId: model.itemId,
        attemptId: 'a1',
        streamEpoch: 'ep1',
        chunkIndex,
        delta,
        contentKind: 'tool' as const,
        toolName: 'office.use'
      }
    });
    let state = reduce([
      { type: 'detailLoaded', detail: detail([]), items: [model, item('later', 'notice', {})] },
      { type: 'envelope', envelope: frame(0, '{"title":"a') },
      { type: 'envelope', envelope: frame(1, '.html"}') }
    ]);
    expect(state.previews['native-call:r1:tool:t1']?.tool).toEqual({ name: 'office.use' });
    expect(previewText(state, 'native-call:r1:tool:t1', 'tool')).toBe('{"title":"a.html"}');
    expect(previewText(state, 'native-call:r1:tool:t1')).toBe('');
    expect(toolDraftActive(state, 'native-call:r1:tool:t1')).toBe(true);
    const order = conversationEntries(state).map((entry) =>
      entry.kind === 'item' ? entry.item.itemId : entry.itemId
    );
    expect(order).toEqual([model.itemId, 'native-call:r1:tool:t1', 'later']);
    // The model call finished: the draft is no longer being written.
    const finished = sessionViewReducer(state, {
      type: 'itemsLoaded',
      items: [{ ...model, revision: 2, payload: { status: 'succeeded' } }]
    });
    expect(toolDraftActive(finished, 'native-call:r1:tool:t1')).toBe(false);
    expect(conversationEntries(finished)).toHaveLength(2);
    // The recorded call replaces the draft and later frames are dropped.
    state = sessionViewReducer(state, {
      type: 'itemsLoaded',
      items: [item('native-call:r1:tool:t1', 'call', { status: 'running' })]
    });
    state = sessionViewReducer(state, { type: 'envelope', envelope: frame(2, ' ') });
    expect(toolDraftActive(state, 'native-call:r1:tool:t1')).toBe(false);
    expect(previewText(state, 'native-call:r1:tool:t1', 'tool')).not.toContain(' ');
  });

  it('treats preview frames as droppable: dedup, epoch reset, commit correction', () => {
    const frame = (chunkIndex: number, delta: string, epoch = 'ep1') => ({
      kind: 'preview' as const,
      frame: {
        sessionId: 's1',
        runId: 'r1',
        itemId: 'run:r1',
        attemptId: 'a1',
        streamEpoch: epoch,
        chunkIndex,
        delta
      }
    });
    const base = reduce([{ type: 'detailLoaded', detail: detail([]), items: [] }]);
    const streaming = [frame(0, '第一'), frame(1, '部分'), frame(1, '部分')].reduce(
      (state, envelope) => sessionViewReducer(state, { type: 'envelope', envelope }),
      base
    );
    expect(previewText(streaming, 'run:r1')).toBe('第一部分');
    // A new epoch resets the buffer — old-stream fragments never append.
    const restarted = sessionViewReducer(streaming, {
      type: 'envelope',
      envelope: frame(0, '重写', 'ep2')
    });
    expect(previewText(restarted, 'run:r1')).toBe('重写');
    // The committed item corrects the preview: buffer cleared for that item.
    const committed = sessionViewReducer(restarted, {
      type: 'itemsLoaded',
      items: [item('run:r1', 'agent_message', { summary: '最终答案' })]
    });
    expect(previewText(committed, 'run:r1')).toBe('');
  });

  it('keeps live text visible while a refreshed snapshot has no committed answer yet', () => {
    const base = reduce([{ type: 'detailLoaded', detail: detail([]), items: [] }]);
    const streaming = sessionViewReducer(base, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r1',
          itemId: 'run:r1',
          attemptId: 'a1',
          streamEpoch: 'e1',
          chunkIndex: 0,
          delta: '正在形成的回答'
        }
      }
    });
    const refreshed = sessionViewReducer(streaming, {
      type: 'detailLoaded',
      detail: detail([]),
      items: []
    });
    expect(previewText(refreshed, 'run:r1')).toBe('正在形成的回答');
    const other = detail([]);
    other.session = { ...other.session, id: 's2' };
    const switched = sessionViewReducer(streaming, {
      type: 'detailLoaded',
      detail: other,
      items: []
    });
    expect(previewText(switched, 'run:r1')).toBe('');
  });

  it('keeps uncertain or interrupted text as preview without claiming that it is still generating', () => {
    const base = reduce([{ type: 'detailLoaded', detail: detail([]), items: [] }]);
    const streaming = sessionViewReducer(base, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r1',
          itemId: 'message:r1:c1',
          anchorItemId: 'native-call:r1:c1',
          attemptId: 'a1',
          streamEpoch: 'epoch',
          chunkIndex: 0,
          delta: '真实片段'
        }
      }
    });
    expect(previewPhase(streaming, 'message:r1:c1')).toBe('streaming');
    for (const [status, phase] of [
      ['external-unknown', 'uncertain'],
      ['cancelled', 'interrupted'],
      ['succeeded', 'settled']
    ] as const) {
      const updated = sessionViewReducer(streaming, {
        type: 'itemsLoaded',
        items: [item('native-call:r1:c1', 'call', { status })]
      });
      expect(previewPhase(updated, 'message:r1:c1')).toBe(phase);
      expect(previewText(updated, 'message:r1:c1')).toBe('真实片段');
      expect(updated.items['message:r1:c1']).toBeUndefined();
    }
    expect(previewPhase({ ...streaming, connection: 'offline' }, 'message:r1:c1')).toBe('offline');
  });

  it('flags resync on notice pages and policy changes — never gap-fills', () => {
    const state = reduce([
      { type: 'detailLoaded', detail: detail([]), items: [] },
      {
        type: 'envelope',
        envelope: { kind: 'resync_required', reason: 'policy_changed', policyRevision: 7 }
      }
    ]);
    expect(state.needsResync).toBe(true);
    expect(state.resyncReason).toBe('policy_changed');
    expect(state.policyRevision).toBe(7);
    const recovered = sessionViewReducer(state, { type: 'resynced' });
    expect(recovered.needsResync).toBe(false);
  });

  it('selects queue and steer rows from admission facts only', () => {
    const state = reduce([
      {
        type: 'detailLoaded',
        detail: detail([
          {
            id: 'q1',
            inputSeq: 2,
            kind: 'queue',
            status: 'queued',
            targetRunId: null,
            claim: null,
            blockedReason: null,
            createdAt: '2026-09-29T00:00:00Z'
          },
          {
            id: 'q2',
            inputSeq: 3,
            kind: 'queue',
            status: 'claimed',
            targetRunId: null,
            claim: { by: 'run' },
            blockedReason: null,
            createdAt: '2026-09-29T00:00:00Z'
          },
          {
            id: 'st1',
            inputSeq: 4,
            kind: 'steer',
            status: 'accepted',
            targetRunId: 'r9',
            claim: null,
            blockedReason: null,
            createdAt: '2026-09-29T00:00:00Z'
          }
        ]),
        items: []
      }
    ]);
    // Accepted inputs remain visible and withdrawable before claim, including steers.
    expect(queuedInputs(state).map((input) => input.id)).toEqual(['q1', 'st1']);
    expect(pendingSteers(state).map((input) => input.id)).toEqual(['st1']);
    expect(openQuestions(state)).toEqual([]);
  });
});

it('keeps queued and withdrawn messages out of the conversation but shows steers and claimed input', () => {
  const queued = item('input:q', 'user_message', {
    disposition: 'queued',
    status: 'queued',
    text: '排队'
  });
  const steer = item('input:s', 'user_message', {
    status: 'accepted',
    kind: 'steer',
    text: '立即'
  });
  const removed = item('input:x', 'user_message', { status: 'withdrawn' });
  let state = reduce([{ type: 'itemsLoaded', items: [queued, steer, removed] }]);
  expect(orderedItems(state).map((entry) => entry.itemId)).toEqual(['input:s']);
  state = sessionViewReducer(state, {
    type: 'itemsLoaded',
    items: [
      {
        ...queued,
        revision: 2,
        payload: { status: 'attached', disposition: 'queued', text: '已执行' }
      }
    ]
  });
  expect(orderedItems(state).map((entry) => entry.itemId)).toEqual(['input:q', 'input:s']);
});

it('follows a live rename without a detail reload and ignores an older one', () => {
  const renamed = (
    seq: number,
    title: string,
    revision: number
  ): Parameters<typeof sessionViewReducer>[1] => ({
    type: 'eventsPage',
    page: {
      events: [
        {
          eventId: `title:e${seq}`,
          sessionId: 's1',
          seq: String(seq),
          schemaVersion: 1,
          source: { kind: 'session', id: 's1', eventId: `title:e${seq}` },
          actor: { type: 'agent', id: 'a1' },
          type: 'session.renamed',
          payload: { title, revision, source: 'auto' }
        }
      ],
      cursor: `cur-${seq}`,
      resyncRequired: false,
      policyRevision: 2
    }
  });
  const state = reduce([
    { type: 'detailLoaded', detail: detail([]), items: [] },
    renamed(5, '季度复盘', 4),
    renamed(6, '旧标题', 2)
  ]);
  expect(state.session?.title).toBe('季度复盘');
  expect(state.session?.revision).toBe(4);
  expect(state.needsResync).toBe(false);
  expect(state.eventHead).toBe(6);
  const stale = sessionViewReducer(state, { type: 'detailLoaded', detail: detail([]), items: [] });
  expect(stale.session?.title).toBe('季度复盘');
  expect(stale.session?.revision).toBe(4);
  const changedPolicy = detail([]);
  changedPolicy.session.policyRevision += 1;
  changedPolicy.session.title = '新授权下的标题';
  const narrowed = sessionViewReducer(state, {
    type: 'detailLoaded',
    detail: changedPolicy,
    items: []
  });
  expect(narrowed.session?.title).toBe('新授权下的标题');
  const otherSession = detail([]);
  otherSession.session.id = 's2';
  otherSession.session.title = '另一会话';
  expect(
    sessionViewReducer(state, {
      type: 'detailLoaded',
      detail: otherSession,
      items: []
    }).session?.title
  ).toBe('另一会话');
});

// Host-generated greeting triggers stay in the ledger, never as fabricated user messages.
it('retains companion trigger facts for the process projection to classify', () => {
  const state = reduce([
    {
      type: 'detailLoaded',
      detail: detail([]),
      items: [
        item('input:trigger', 'user_message', { origin: 'companion-greeting', inputId: 'trigger' }),
        item('reply', 'agent_message', { text: '最近有什么想聊的吗？' })
      ]
    }
  ]);
  expect(orderedItems(state).map((entry) => entry.itemId)).toEqual(['input:trigger', 'reply']);
  expect(state.items['input:trigger']).toBeTruthy();
});

describe('answer continuation queue presentation', () => {
  it.each(['continue', 'respond'] as const)(
    'keeps %s scheduling facts but hides the duplicate queue row',
    (responseMode) => {
      for (const status of ['accepted', 'attached', 'queued'] as const) {
        const answer = {
          id: 'answer',
          inputSeq: 2,
          kind: 'advance' as const,
          status,
          text: '问题？\n回应：选择 A',
          targetRunId: null,
          claim: null,
          blockedReason: null,
          createdAt: '',
          questionContinuation: { questionId: 'q', runId: 'original', responseMode }
        };
        const loaded = reduce([{ type: 'detailLoaded', detail: detail([answer]), items: [] }]);
        expect(queuedInputs(loaded)).toEqual([answer]);
        expect(hasPendingSessionInput(loaded)).toBe(true);
        expect(inputQueuePresentation(loaded)).toEqual({ queued: [], continuationPending: true });
        const ordinary = { ...answer, id: 'manual', inputSeq: 3, questionContinuation: null };
        if (status !== 'queued') {
          expect(inputQueuePresentation({ ...loaded, inputs: [ordinary] })).toEqual({
            queued: [],
            continuationPending: false
          });
        }
        const manual = { ...ordinary, status: 'queued' as const };
        const refreshed = sessionViewReducer(loaded, {
          type: 'detailLoaded',
          detail: detail([answer, manual]),
          items: []
        });
        expect(inputQueuePresentation(refreshed)).toEqual({
          queued: [manual],
          continuationPending: true
        });
        const claimed = { ...answer, status: 'claimed' as const, claim: { claimedByRun: 'next' } };
        expect(inputQueuePresentation({ ...refreshed, inputs: [claimed, manual] })).toEqual({
          queued: [manual],
          continuationPending: false
        });
      }
    }
  );
  it('uses historical server receipts by input ID, never matching question or answer text', () => {
    const answer = {
      id: 'legacy-answer',
      inputSeq: 2,
      kind: 'advance' as const,
      status: 'queued' as const,
      text: '相同题干和回答',
      targetRunId: null,
      claim: null,
      blockedReason: null,
      createdAt: ''
    };
    const manual = { ...answer, id: 'manual', inputSeq: 3 };
    const loaded = reduce([{ type: 'detailLoaded', detail: detail([answer, manual]), items: [] }]);
    expect(inputQueuePresentation(loaded).queued).toEqual([answer, manual]);
    const marked = sessionViewReducer(loaded, {
      type: 'itemsLoaded',
      items: [item('receipt', 'user_message', { origin: 'question-answer', inputId: answer.id })]
    });
    expect(inputQueuePresentation(marked)).toEqual({ queued: [manual], continuationPending: true });
  });
});

it('keeps a producer preview role within its epoch and clears it when the stream restarts', () => {
  const frame = {
    sessionId: 's1',
    runId: 'run',
    itemId: 'draft',
    attemptId: 'attempt',
    streamEpoch: 'first',
    chunkIndex: 0,
    delta: '{',
    processRole: 'control' as const
  };
  let current = sessionViewReducer(initialSessionViewState, {
    type: 'envelope',
    envelope: { kind: 'preview', frame }
  });
  const { processRole: _role, ...next } = frame;
  current = sessionViewReducer(current, {
    type: 'envelope',
    envelope: { kind: 'preview', frame: { ...next, chunkIndex: 1, delta: '}' } }
  });
  expect(current.previews.draft?.processRole).toBe('control');
  current = sessionViewReducer(current, {
    type: 'envelope',
    envelope: { kind: 'preview', frame: { ...next, streamEpoch: 'second' } }
  });
  expect(current.previews.draft?.processRole).toBeUndefined();
});

it('retires the tool identity on a provider retry and ignores its late frames', () => {
  const frame = {
    sessionId: 's1',
    runId: 'run',
    itemId: 'call',
    attemptId: 'a',
    streamEpoch: 'first',
    chunkIndex: 0,
    contentKind: 'tool' as const,
    toolName: 'lookup',
    delta: ''
  };
  const send = (
    state: SessionViewState,
    update: Partial<
      Extract<import('./types').SessionStreamEnvelope, { kind: 'preview' }>['frame']
    > = {}
  ) =>
    sessionViewReducer(state, {
      type: 'envelope',
      envelope: { kind: 'preview', frame: { ...frame, ...update } }
    });
  let state = send(initialSessionViewState);
  expect(visibleConversationPreviews(state)).toHaveLength(1);
  state = send(state, { streamEpoch: 'first:retracted', contentKind: 'text' });
  expect(state.previews.call?.tool).toBeUndefined();
  expect(visibleConversationPreviews(state)).toHaveLength(0);
  expect(send(state, { chunkIndex: 1 })).toBe(state);
});

it('preserves state reference identity on no-op connection, heartbeat, preview_reset, and resynced actions', () => {
  const loaded = reduce([{ type: 'detailLoaded', detail: detail([]), items: [] }]);
  expect(loaded.connection).toBe('live');
  expect(
    sessionViewReducer(loaded, { type: 'envelope', envelope: { kind: 'heartbeat', at: 't' } })
  ).toBe(loaded);
  expect(
    sessionViewReducer(loaded, { type: 'envelope', envelope: { kind: 'preview_reset' } })
  ).toBe(loaded);
  expect(sessionViewReducer(loaded, { type: 'connection', value: 'live' })).toBe(loaded);
  expect(sessionViewReducer(loaded, { type: 'resynced' })).toBe(loaded);

  const offline = sessionViewReducer(loaded, { type: 'connection', value: 'offline' });
  expect(offline).not.toBe(loaded);
  expect(sessionViewReducer(offline, { type: 'connection', value: 'offline' })).toBe(offline);

  const needResync = sessionViewReducer(loaded, {
    type: 'envelope',
    envelope: { kind: 'resync_required', reason: 'cursor_expired', policyRevision: 2 }
  });
  const cleared = sessionViewReducer(needResync, { type: 'resynced' });
  expect(cleared.needsResync).toBe(false);
  expect(sessionViewReducer(cleared, { type: 'resynced' })).toBe(cleared);

  const revoked = sessionViewReducer(loaded, { type: 'connection', value: 'revoked' });
  expect(
    sessionViewReducer(revoked, { type: 'envelope', envelope: { kind: 'heartbeat', at: 't2' } })
  ).toBe(revoked);
});

it('retains only out-of-order chunks and rejects duplicates after filling gaps', () => {
  const send = (state: SessionViewState, chunkIndex: number) =>
    sessionViewReducer(state, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r1',
          itemId: 'reply',
          attemptId: 'a',
          streamEpoch: 'e',
          chunkIndex,
          delta: String(chunkIndex)
        }
      }
    });
  const base = reduce([{ type: 'detailLoaded', detail: detail([]), items: [] }]);
  const partial = [0, 1, 3, 4, 6, 7].reduce(send, base);
  expect(previewTail(partial, 'reply')).toBe('34\n…67');
  const next = send(partial, 2);
  expect(previewText(next, 'reply')).toBe('01234');
  expect(previewTail(next, 'reply')).toBe('67');
  expect(previewText(partial, 'reply')).toBe('01');
  expect(previewTail(partial, 'reply')).toBe('34\n…67');
  expect(send(next, 3)).toBe(next);
  expect(send(next, 7)).toBe(next);
  const complete = send(next, 5);
  expect(previewText(complete, 'reply')).toBe('01234567');
  expect(previewPhase(complete, 'reply')).toBe('streaming');
  expect(complete.previews.reply?.chunks).toEqual({});
  expect(complete.previews.reply?.chunkKinds).toEqual({});
});

it('assembles sequential and out-of-order multi-kind preview streams deterministically', () => {
  const base = reduce([{ type: 'detailLoaded', detail: detail([]), items: [] }]);
  const frameBase = {
    sessionId: 's1',
    runId: 'r1',
    itemId: 'm-fast',
    attemptId: 'a1',
    streamEpoch: 'e1'
  };
  let state = sessionViewReducer(base, {
    type: 'envelope',
    envelope: {
      kind: 'preview',
      frame: { ...frameBase, chunkIndex: -1, delta: '异常负索引', contentKind: 'text' }
    }
  });
  expect(previewPhase(state, 'm-fast')).toBe('recovering');
  expect(previewText(state, 'm-fast', 'text')).toBe('');

  state = sessionViewReducer(base, {
    type: 'envelope',
    envelope: {
      kind: 'preview',
      frame: { ...frameBase, chunkIndex: 2, delta: '思考完毕', contentKind: 'reasoning_summary' }
    }
  });
  expect(previewPhase(state, 'm-fast')).toBe('recovering');
  expect(previewText(state, 'm-fast', 'reasoning_summary')).toBe('');

  state = sessionViewReducer(state, {
    type: 'envelope',
    envelope: {
      kind: 'preview',
      frame: { ...frameBase, chunkIndex: 0, delta: '先', contentKind: 'reasoning' }
    }
  });
  expect(previewPhase(state, 'm-fast')).toBe('recovering');
  expect(previewText(state, 'm-fast', 'reasoning')).toBe('先');

  state = sessionViewReducer(state, {
    type: 'envelope',
    envelope: {
      kind: 'preview',
      frame: { ...frameBase, chunkIndex: 1, delta: '检查', contentKind: 'reasoning' }
    }
  });
  expect(previewPhase(state, 'm-fast')).toBe('streaming');
  expect(previewText(state, 'm-fast', 'reasoning')).toBe('先检查');
  expect(previewText(state, 'm-fast', 'reasoning_summary')).toBe('思考完毕');

  for (let i = 3; i < 60; i++) {
    state = sessionViewReducer(state, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: { ...frameBase, chunkIndex: i, delta: `[${i}]`, contentKind: 'text' }
      }
    });
  }
  expect(previewPhase(state, 'm-fast')).toBe('streaming');
  expect(previewText(state, 'm-fast', 'text')).toBe(
    Array.from({ length: 57 }, (_, idx) => `[${idx + 3}]`).join('')
  );

  // Hand-constructed literal state without prior reducer cache still works cleanly.
  const literal: SessionViewState = {
    ...base,
    previews: {
      manual: {
        streamEpoch: 'e',
        attemptId: 'a',
        chunks: { 0: '你好', 2: '世界' },
        chunkKinds: { 0: 'text', 2: 'text' }
      }
    }
  };
  expect(previewText(literal, 'manual')).toBe('你好');
  expect(previewPhase(literal, 'manual')).toBe('recovering');
});
