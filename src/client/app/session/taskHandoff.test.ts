import { describe, expect, it } from 'vitest';
import type { SessionItemView } from '@keeco/contracts';
import type { SessionInputView } from './types';
import { initialSessionViewState, type SessionViewState } from './sessionReducer';
import { pendingTaskHandoff, taskHandoffLabel, taskHandoffOf } from './taskHandoff';

const item = (patch: Partial<SessionItemView> & { itemId: string }): SessionItemView => ({
  sessionId: 's1',
  kind: 'notice',
  parentItemId: null,
  revision: 0,
  throughCursor: 'c0',
  audience: 'members',
  payload: {},
  ...patch
});

const proposal = (inputSeq: number, patch: Record<string, unknown> = {}) =>
  item({
    itemId: `handoff-${inputSeq}`,
    payload: {
      kind: 'task-handoff',
      mode: 'goal',
      task: '把登录流程补上测试',
      runId: `run-${inputSeq}`,
      inputSeq,
      ...patch
    }
  });

const message = (id: string, origin?: string) =>
  item({
    itemId: `input:${id}`,
    kind: 'user_message',
    ...(origin === undefined ? {} : { payload: { origin } })
  });

const state = (
  items: SessionItemView[],
  inputs: SessionViewState['inputs'] = []
): SessionViewState => ({
  ...initialSessionViewState,
  status: 'ready',
  inputs,
  items: Object.fromEntries(items.map((entry) => [entry.itemId, entry])),
  itemOrder: items.map((entry) => entry.itemId)
});

const input = (id: string, inputSeq: number, kind: string): SessionInputView => ({
  id,
  inputSeq,
  kind: kind as SessionInputView['kind'],
  status: 'attached',
  targetRunId: null,
  claim: null,
  blockedReason: null,
  createdAt: '2026-11-25T00:00:00.000Z'
});

describe('taskHandoffOf', () => {
  it('reads a proposal with its mode, task and the turn it answers', () => {
    expect(taskHandoffOf(proposal(4, { reason: ' 需要先确认范围 ' }))).toEqual({
      itemId: 'handoff-4',
      runId: 'run-4',
      inputSeq: 4,
      mode: 'goal',
      task: '把登录流程补上测试',
      reason: ' 需要先确认范围 '
    });
    expect(taskHandoffOf(proposal(4))).toEqual({
      itemId: 'handoff-4',
      runId: 'run-4',
      inputSeq: 4,
      mode: 'goal',
      task: '把登录流程补上测试'
    });
  });

  it.each(['plan', 'execute', 'goal'])('keeps the %s mode', (mode) => {
    expect(taskHandoffOf(proposal(1, { mode }))?.mode).toBe(mode);
    expect(taskHandoffLabel(mode as 'plan' | 'execute' | 'goal')).toMatch(/^助手建议/);
  });

  it('refuses anything that is not a well-formed proposal', () => {
    const refused: SessionItemView[] = [
      message('m1'),
      item({
        itemId: 'plan',
        kind: 'plan',
        payload: { kind: 'task-handoff', mode: 'plan', task: 't', runId: 'r', inputSeq: 1 }
      }),
      item({ itemId: 'n1', payload: { mode: 'plan', task: 't', runId: 'r', inputSeq: 1 } }),
      proposal(1, { kind: 'task-offer' }),
      proposal(1, { mode: 'review' }),
      proposal(1, { mode: undefined }),
      proposal(1, { task: '   ' }),
      proposal(1, { task: 7 }),
      proposal(1, { runId: 3 }),
      proposal(1, { inputSeq: '1' }),
      item({ itemId: 'n2', payload: 'task-handoff' }),
      item({ itemId: 'n3', payload: null })
    ];
    for (const entry of refused) expect(taskHandoffOf(entry)).toBeNull();
  });

  it('drops a reason that carries no words', () => {
    expect(taskHandoffOf(proposal(1, { reason: ' \n ' }))).not.toHaveProperty('reason');
    expect(taskHandoffOf(proposal(1, { reason: 42 }))).not.toHaveProperty('reason');
  });
});

describe('pendingTaskHandoff', () => {
  it('stays silent without a proposal', () => {
    expect(pendingTaskHandoff(state([message('m1')]))).toBeNull();
    expect(pendingTaskHandoff(state([]))).toBeNull();
  });

  it('offers the latest proposal by turn', () => {
    const view = pendingTaskHandoff(
      state([proposal(2, { mode: 'plan' }), proposal(6, { mode: 'execute' }), proposal(4)])
    );
    expect(view).toMatchObject({ itemId: 'handoff-6', mode: 'execute' });
  });

  it('keeps a proposal when only context or nothing followed it', () => {
    const items = [proposal(3)];
    expect(pendingTaskHandoff(state(items))).toMatchObject({ itemId: 'handoff-3' });
    const contextOnly = [proposal(3), message('c1')];
    expect(pendingTaskHandoff(state(contextOnly, [input('c1', 4, 'context')]))).toMatchObject({
      itemId: 'handoff-3'
    });
    const earlier = [message('m0'), proposal(3)];
    expect(pendingTaskHandoff(state(earlier, [input('m0', 1, 'advance')]))).toMatchObject({
      itemId: 'handoff-3'
    });
  });

  it('is answered by the person’s next message', () => {
    for (const kind of ['advance', 'steer', 'queue']) {
      const items = [proposal(3), message('m1')];
      expect(pendingTaskHandoff(state(items, [input('m1', 4, kind)]))).toBeNull();
      const origin = [proposal(3), message('m1', 'question-answer')];
      expect(pendingTaskHandoff(state(origin, [input('m1', 4, kind)]))).toBeNull();
    }
  });

  it('is answered by a later input whose message is not loaded', () => {
    expect(pendingTaskHandoff(state([proposal(3)], [input('m1', 4, 'advance')]))).toBeNull();
  });

  it('stays when the later input was carried for the person', () => {
    expect(
      pendingTaskHandoff(
        state([proposal(3), message('m1', 'automation')], [input('m1', 4, 'advance')])
      )
    ).toMatchObject({ itemId: 'handoff-3' });
    expect(
      pendingTaskHandoff(
        state(
          [proposal(3), item({ itemId: 'input:m1', kind: 'notice' })],
          [input('m1', 4, 'advance')]
        )
      )
    ).toMatchObject({ itemId: 'handoff-3' });
  });

  it('stays when only an older turn could answer it', () => {
    expect(
      pendingTaskHandoff(state([proposal(5), message('m1')], [input('m1', 4, 'advance')]))
    ).toMatchObject({
      itemId: 'handoff-5'
    });
  });
});
