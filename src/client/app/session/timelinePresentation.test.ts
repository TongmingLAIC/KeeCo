import { projectSessionFixture } from '../../shared/test/session-process';
import { projectSessionProcess } from '@keeco/session/process-projection';
import { externalAgentNames } from '@keeco/contracts';
import type { ConnectionInteractionView } from '@keeco/contracts';
import { externalAgentIcons } from '../../shared/assets/logos/coding-agents';
import { describe, expect, it } from 'vitest';
import { initialSessionViewState, type SessionViewState } from './sessionReducer';
import {
  assembleSessionConversation,
  presentationEntries,
  turnAgentProfile,
  durationLabel,
  type PresentationEntry,
  type TimelineEntry,
  type TurnEntry
} from './timelinePresentation';
import type { SessionItemView } from './types';
const item = (
  itemId: string,
  kind: SessionItemView['kind'],
  payload: unknown,
  parentItemId: string | null = null
): SessionItemView => ({
  itemId,
  kind,
  payload,
  parentItemId,
  sessionId: 's',
  revision: 1,
  throughCursor: 'c',
  audience: 'members',
  get process() {
    return projectSessionProcess(this);
  }
});
const state = (items: SessionItemView[]): SessionViewState => ({
  ...initialSessionViewState,
  items: Object.fromEntries(projectSessionFixture(items).map((i) => [i.itemId, i])),
  itemOrder: items.map((i) => i.itemId)
});
const call = (id: string, runId = 'r1') =>
  item(id, 'call', {
    runId,
    tool: 'web.search',
    status: 'succeeded',
    timelineAt: '2026-10-02T00:00:00Z'
  });
const message = (id: string, runId = 'r1') =>
  item(id, 'agent_message', { runId, callId: id, text: id, phase: 'final_answer' });
const end = (runId = 'r1', status = 'succeeded') =>
  item(`run:${runId}`, 'notice', {
    runId,
    status,
    lastEventType: 'run.settled',
    modelMessageProjection: true,
    timelineAt: '2026-10-02T00:00:12Z'
  });
const idOf = (entry: TimelineEntry) => (entry.kind === 'item' ? entry.item.itemId : entry.itemId);
const ids = (entries: TimelineEntry[] = []) => entries.map(idOf);
const turns = (entries: PresentationEntry[]) =>
  entries.filter((entry): entry is TurnEntry => entry.kind === 'turn');
const onlyTurn = (entries: PresentationEntry[]): TurnEntry => {
  expect(entries).toHaveLength(1);
  const turn = entries[0];
  if (turn?.kind !== 'turn') throw new Error('Missing turn');
  return turn;
};

it.each([2, undefined])(
  'keeps a plugin checkpoint in the run answering the current input (%s)',
  (answeringInputSeq) => {
    const runId = 'r2';
    const checkpoint = item('plugin', 'call', {
      runId,
      lastEventType: 'plugin.lifecycle',
      sourceInputSeq: 1,
      answeringInputSeq,
      conversation: {
        version: 1,
        kind: 'plugin',
        role: 'progress',
        status: 'succeeded',
        title: '载入插件 Klein',
        runId,
        inputSeq: 1
      }
    });
    const tool = item('files', 'call', {
      runId,
      tool: 'workspace.files.read',
      status: 'succeeded',
      sourceInputSeq: 1,
      answeringInputSeq: 2
    });
    const value = state([item('input:2', 'user_message', { inputSeq: 2 }), checkpoint, tool]);
    value.liveRun = { runId };
    const grouped = turns(presentationEntries(value));
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.running).toBe(true);
    expect(grouped[0]?.inputSeq).toBe(2);
    expect(ids(grouped[0]?.process?.entries)).toEqual(['plugin', 'files']);
  }
);

it('waits only for a live unresolved connection belonging to the current run', () => {
  const value = state([call('current')]);
  value.liveRun = { id: 'r1' };
  const request: ConnectionInteractionView = {
    id: 'request',
    runId: 'r1',
    callId: 'current',
    revision: 1,
    requestDigest: 'sha256:' + 'a'.repeat(64),
    status: 'pending',
    selection: null,
    ready: false,
    expiresAt: '2099-01-01T00:00:00Z',
    requirement: {
      providerId: 'http-request',
      providerTitle: 'HTTP 服务',
      connectorId: 'http-request',
      operationId: 'get',
      operationTitle: '读取服务数据',
      operationVersion: '2.0.0',
      requestedScopes: ['http.request'],
      reason: 'none',
      candidates: []
    }
  };
  const live = (changes: Partial<ConnectionInteractionView> = {}) =>
    onlyTurn(presentationEntries(value, undefined, undefined, [{ ...request, ...changes }])).live;
  expect(live()?.kind).toBe('connection');
  expect(live({ status: 'selected' })?.kind).toBe('connection');
  expect(live({ status: 'selected', ready: true })?.kind).toBe('running');
  expect(live({ runId: 'another-run' })?.kind).toBe('running');
  expect(live({ status: 'dismissed' })?.kind).toBe('running');
  expect(live({ expiresAt: '2000-01-01T00:00:00Z' })?.kind).toBe('running');
  const ended = state([call('current'), end()]);
  expect(
    onlyTurn(presentationEntries(ended, undefined, undefined, [request])).live
  ).toBeUndefined();
});

it.each(['application.delivery', 'plugin.delivery'])(
  'keeps a %s document visible beside the model summary',
  (lastEventType) => {
    const delivery = item('app-delivery', 'agent_message', {
      runId: 'r1',
      text: '# 图文简报',
      lastEventType,
      conversation: {
        version: 1,
        kind: 'document',
        role: 'result',
        status: 'succeeded',
        title: '知识订阅',
        runId: 'r1'
      }
    });
    const turn = onlyTurn(presentationEntries(state([delivery, message('summary'), end()])));
    expect(idOf(turn.answer!)).toBe('summary');
    expect(ids(turn.surfaces)).toContain('app-delivery');
  }
);

it('shows only an unresolved blocking question as waiting activity for its own run', () => {
  const question = item('question:q', 'question', {
    askedByRun: 'r1',
    blocking: 'run',
    status: 'open'
  });
  const value = state([call('current'), end(), question]);
  value.liveRun = { id: 'r1' };
  value.session = { id: 's', mainRunId: 'r1', stopEpoch: 0 } as NonNullable<
    SessionViewState['session']
  >;
  expect(onlyTurn(presentationEntries(value)).live?.kind).toBe('question');
  question.payload = { askedByRun: 'r1', blocking: 'run', status: 'answered' };
  expect(onlyTurn(presentationEntries(value)).live?.kind).not.toBe('question');
  question.payload = { askedByRun: 'r1', blocking: 'none', status: 'open' };
  expect(onlyTurn(presentationEntries(value)).live?.kind).not.toBe('question');
  question.payload = { askedByRun: 'r1', blocking: 'run', status: 'open', stopEpoch: 0 };
  value.session.stopEpoch = 1;
  expect(onlyTurn(presentationEntries(value)).live?.kind).not.toBe('question');
});

it('stops reporting a task as waiting once a stop ends its question', () => {
  const asked = item('u1', 'user_message', {
    text: '写一份复盘',
    inputSeq: 1,
    timelineAt: '2026-10-04T00:00:00Z'
  });
  const model = item('m1', 'call', {
    runId: 'r1',
    answeringInputSeq: 1,
    tool: 'model.generate',
    status: 'running',
    timelineAt: '2026-10-04T00:00:05Z'
  });
  const question = item('q1', 'question', {
    askedByRun: 'r1',
    blocking: 'run',
    status: 'open',
    stopEpoch: 0,
    timelineAt: '2026-10-04T00:00:20Z'
  });
  const canceled = item('m1x', 'call', {
    runId: 'r1',
    answeringInputSeq: 1,
    tool: 'model.generate',
    status: 'canceled',
    timelineAt: '2026-10-04T00:00:21Z'
  });
  const value = state([asked, model, question, canceled]);
  value.liveRun = { id: 'r1' };
  value.session = { id: 's', mainRunId: 'r1', stopEpoch: 0 } as NonNullable<
    SessionViewState['session']
  >;
  const liveKinds = () =>
    turns(presentationEntries(value)).map((turn) => turn.live?.kind ?? turn.running);
  expect(liveKinds()).toContain('question');
  // A stop ends the question it left open, even when its record still reads open.
  value.session.stopEpoch = 1;
  expect(liveKinds()).not.toContain('question');
});

it('does not settle a partial native history or render empty reasoning as an answer', () => {
  const base = {
    historical: true,
    externalActivity: { provider: 'codex', threadId: 't', turnId: 'r' }
  };
  const steps = [
    item('tool', 'call', {
      ...base,
      status: 'failed',
      tool: 'external.codex.commandExecution',
      externalResult: { outcome: 'nonzero_exit', exitCode: 1 }
    }),
    item('empty', 'agent_message', {
      ...base,
      externalKind: 'reasoning',
      text: '',
      reasoning: '',
      status: 'succeeded'
    })
  ];
  const build = (status: string, observation: string) =>
    onlyTurn(
      presentationEntries(
        state([
          ...steps,
          item('turn', 'notice', { ...base, externalTurn: true, status, observation })
        ])
      )
    );
  expect(build('running', 'current')).toMatchObject({ running: true, process: { settled: false } });
  expect(build('succeeded', 'partial')).toMatchObject({
    running: false,
    process: { settled: true, observation: 'partial' }
  });
  const ended = build('succeeded', 'current');
  expect(ended.process?.settled).toBe(true);
  expect(ended.answer).toBeUndefined();
  expect(ids(ended.process?.entries)).not.toContain('empty');
});

describe('meeting background presentation', () => {
  const operation = (seq: number) =>
    item(`input:meeting-${seq}`, 'notice', {
      origin: 'meeting-organizer',
      inputSeq: seq,
      text: '会议整理已开启'
    });
  const step = (seq: number, status = 'succeeded') =>
    item(`call:meeting-${seq}`, 'call', {
      runId: `meeting-${seq}`,
      answeringInputSeq: seq,
      tool: 'meeting.transcript.wait',
      status
    });
  it('keeps retry and continuation in one process, retaining historical errors and prose inside it', () => {
    const s = state([
      operation(1),
      step(1),
      end('meeting-1', 'failed'),
      operation(2),
      step(2),
      message('本轮整理已保存', 'meeting-2'),
      end('meeting-2'),
      operation(3),
      step(3, 'running')
    ]);
    const turn = onlyTurn(presentationEntries(s));
    expect(turn.background).toBe(true);
    expect(turn.runIds).toEqual(['meeting-1', 'meeting-2', 'meeting-3']);
    expect(turn.running).toBe(true);
    expect(turn.answer).toBeUndefined();
    expect(turn.notices).toEqual([]);
    expect(ids(turn.process?.entries)).toContain('run:meeting-1');
    expect(ids(turn.process?.entries)).toContain('本轮整理已保存');
    expect(Object.keys(s.items)).toHaveLength(9);
  });
  it('keeps the current failure and rejected admission visible', () => {
    const s = state([operation(1), step(1), end('meeting-1', 'failed')]);
    expect(ids(onlyTurn(presentationEntries(s)).notices)).toEqual(['run:meeting-1']);
    const rejected = item('input:rejected', 'notice', {
      origin: 'meeting-organizer',
      rejected: true,
      text: '会议整理未启动'
    });
    expect(presentationEntries(state([rejected]))).toEqual([{ kind: 'item', item: rejected }]);
  });
  it('folds an automatic model response even when it did not call a meeting tool', () => {
    const turn = onlyTurn(
      presentationEntries(
        state([
          operation(1),
          item('automatic', 'agent_message', {
            runId: 'meeting-1',
            answeringInputSeq: 1,
            text: '本轮已保存'
          }),
          end('meeting-1')
        ])
      )
    );
    expect(turn.answer).toBeUndefined();
    expect(ids(turn.process?.entries)).toContain('automatic');
  });
  it('preserves a real question and its answer within the same organizing run', () => {
    const s = state([
      operation(1),
      step(1),
      message('自动整理说明', 'meeting-1'),
      item('human', 'user_message', { inputSeq: 2, text: '负责人是谁？' }),
      message('负责人是小林。', 'meeting-1')
    ]);
    const entries = presentationEntries(s);
    expect(entries.map((entry) => entry.kind)).toEqual(['turn', 'item', 'turn']);
    expect(turns(entries)[0]?.answer).toBeUndefined();
    expect(turns(entries)[1]?.answer && idOf(turns(entries)[1]!.answer!)).toBe('负责人是小林。');
  });
  it('does not fold ordinary user requests based on wording or meeting tool use', () => {
    const entries = presentationEntries(
      state([
        item('human', 'user_message', {
          inputSeq: 1,
          origin: 'meeting-organizer',
          text: '会议整理已开启'
        }),
        step(1),
        message('正常回复', 'meeting-1')
      ])
    );
    expect(entries.map((entry) => entry.kind)).toEqual(['item', 'turn']);
    expect(turns(entries)[0]?.background).toBeUndefined();
    expect(turns(entries)[0]?.answer && idOf(turns(entries)[0]!.answer!)).toBe('正常回复');
  });
});

describe('turn grouping', () => {
  it('keeps each recorded human decision after its own final answer', () => {
    const decision = (runId: string) =>
      item(`decision:${runId}`, 'notice', {
        runId,
        lastEventType: 'decision.recorded',
        decision: {
          point: 'agent.turn.complete',
          providerKind: 'human',
          choice: 'complete',
          status: 'applied'
        }
      });
    const entries = turns(
      presentationEntries(
        state([
          call('c1'),
          message('a1'),
          decision('r1'),
          end(),
          item('input2', 'user_message', { text: '下一步', inputSeq: 2 }),
          call('c2', 'r2'),
          message('a2', 'r2'),
          decision('r2'),
          end('r2')
        ])
      )
    );
    expect(entries).toHaveLength(2);
    for (const [index, turn] of entries.entries()) {
      expect(turn.answer?.kind === 'item' && turn.answer.item.itemId).toBe(`a${index + 1}`);
      expect(ids(turn.surfaces)).toContain(`decision:r${index + 1}`);
      expect(ids(turn.surfaces)).not.toContain(`decision:r${2 - index}`);
      expect(ids(turn.process?.entries ?? turn.inline)).not.toContain(`decision:r${index + 1}`);
    }
  });
  it.each(['pending', 'answered', 'applied', 'canceled'])(
    'keeps a human completion event in the same position when %s',
    (status) => {
      const decision = item('decision:r1', 'notice', {
        runId: 'r1',
        decision: {
          id: 'd1',
          point: 'agent.turn.complete',
          providerKind: 'human',
          choice: status === 'pending' ? null : 'complete',
          status
        }
      });
      const turn = onlyTurn(presentationEntries(state([message('answer'), decision])));
      expect(turn.answer?.kind === 'item' && turn.answer.item.itemId).toBe('answer');
      expect(ids(turn.surfaces)).toEqual(['decision:r1']);
      expect(ids(turn.process?.entries ?? turn.inline)).not.toContain('decision:r1');
    }
  );
  it('attributes replies and live processing to their own bound agent, never a different turn or @ text', () => {
    const reply = message('reply', 'report-run');
    const activity = item('fetch', 'call', {
      runId: 'report-run',
      tool: 'research.fetch',
      status: 'running',
      agentProfile: { agentId: 'agent', name: '行业报告' }
    });
    const turn = onlyTurn(presentationEntries(state([activity, reply])));
    expect(turnAgentProfile(turn, [activity, reply])).toEqual({ name: '行业报告' });
    const ordinary = message('@行业报告', 'ordinary-run');
    const ordinaryTurn = onlyTurn(presentationEntries(state([ordinary])));
    expect(turnAgentProfile(ordinaryTurn, [activity, ordinary])).toBeUndefined();
    const external = item('external', 'agent_message', {
      runId: 'external-run',
      text: 'Done',
      phase: 'final_answer',
      externalActivity: { provider: 'codex' }
    });
    const externalTurn = onlyTurn(presentationEntries(state([external])));
    expect(turnAgentProfile(externalTurn, [external])).toEqual({
      name: 'Codex',
      avatarUrl: externalAgentIcons.codex
    });
  });
  it('keeps the main agent as author when a delegated worker supplies the answer', () => {
    const main = item('prepare', 'call', {
      runId: 'main',
      tool: 'research.fetch',
      status: 'succeeded',
      agentProfile: { agentId: 'researcher', name: '研究助手' }
    });
    const workerReply = item('worker-reply', 'agent_message', {
      runId: 'worker',
      parentRunId: 'main',
      agentProfile: { agentId: 'writer', name: '写作助手' },
      phase: 'final_answer',
      text: '结果'
    });
    const turn = onlyTurn(presentationEntries(state([main, workerReply])));
    expect(turn.runIds).toEqual(['main']);
    expect(turnAgentProfile(turn, [workerReply, main])).toEqual({ name: '研究助手' });
  });
  it.each([false, true])(
    'keeps a deduplicated final reply visible after agent.finish (envelope=%s)',
    (envelope) => {
      const reply = message('Which task should we start with?');
      const finish = item('finish', 'call', {
        runId: 'r1',
        tool: 'agent.finish',
        status: 'succeeded'
      });
      const settlement = item('run:r1', 'agent_message', {
        runId: 'r1',
        status: 'succeeded',
        lastEventType: 'run.settled',
        text: envelope
          ? JSON.stringify({ answer: 'Which task should we start with?' })
          : 'Which task should we start with?'
      });
      const turn = onlyTurn(presentationEntries(state([reply, finish, settlement])));
      expect(turn.answer && idOf(turn.answer)).toBe(reply.itemId);
      expect(ids(turn.process?.entries)).toEqual([]);
      expect(turn.running).toBe(false);
    }
  );

  it('does not promote earlier prose while later work is still running', () => {
    const reply = item('Earlier progress', 'agent_message', {
      runId: 'r1',
      text: 'Earlier progress',
      phase: 'commentary'
    });
    const work = item('work', 'call', { runId: 'r1', tool: 'web.search', status: 'running' });
    const turn = onlyTurn(presentationEntries(state([reply, work])));
    expect(turn.answer).toBeUndefined();
    expect(ids(turn.process?.entries)).toContain(reply.itemId);
  });

  it('does not promote a previous run plan into a running continuation of the same input', () => {
    const oldPlan = item('old-plan', 'plan', {
      runId: 'r1',
      answeringInputSeq: 1,
      steps: [{ text: 'old step', status: 'in_progress' }]
    });
    const previous = end('r1');
    previous.payload = { ...(previous.payload as object), answeringInputSeq: 1 };
    const current = item('current-call', 'call', {
      runId: 'r2',
      answeringInputSeq: 1,
      tool: 'web.search',
      status: 'running'
    });
    const input = state([oldPlan, previous, current]);
    const turn = onlyTurn(presentationEntries(input));
    expect(turn.running).toBe(true);
    expect(turn.plan).toBeUndefined();
    expect(ids(turn.process?.entries)).toContain('old-plan');
    const newPlan = item('new-plan', 'plan', {
      runId: 'r2',
      answeringInputSeq: 1,
      steps: [{ text: 'current step', status: 'in_progress' }]
    });
    const adopted = onlyTurn(presentationEntries(state([oldPlan, previous, current, newPlan])));
    expect(adopted.plan && idOf(adopted.plan)).toBe('new-plan');
    expect(ids(adopted.process?.entries)).not.toContain('old-plan');
    expect(input.items['old-plan']).toBe(oldPlan);
  });

  it.each(['succeeded', 'failed', 'canceled'])(
    'keeps only the latest checklist after %s',
    (status) => {
      const input = state([
        item('old-plan', 'plan', { runId: 'r1', answeringInputSeq: 1, steps: [] }),
        { ...end('r1'), payload: { ...(end('r1').payload as object), answeringInputSeq: 1 } },
        item('new-plan', 'plan', { runId: 'r2', answeringInputSeq: 1, steps: [] }),
        item('goal', 'plan', {
          runId: 'r2',
          answeringInputSeq: 1,
          goalId: 'g1',
          objective: '目标'
        }),
        {
          ...end('r2', status),
          payload: { ...(end('r2', status).payload as object), answeringInputSeq: 1 }
        }
      ]);
      const turn = onlyTurn(presentationEntries(input));
      expect(turn.running).toBe(false);
      expect(turn.plan).toBeUndefined();
      expect(ids(turn.process?.entries ?? turn.inline)).toEqual(['new-plan', 'goal']);
      expect(input.itemOrder).toContain('old-plan');
    }
  );

  it('retains the plans of separate requests even when their text matches', () => {
    const entries = turns(
      presentationEntries(
        state([
          item('first-plan', 'plan', {
            runId: 'r1',
            steps: [{ text: '检查', status: 'completed' }]
          }),
          end('r1'),
          item('input2', 'user_message', { text: '再检查一次', inputSeq: 2 }),
          item('second-plan', 'plan', { runId: 'r2', steps: [{ text: '检查', status: 'pending' }] })
        ])
      )
    );
    expect(entries).toHaveLength(2);
    expect(ids(entries[0]!.process?.entries ?? entries[0]!.inline)).toEqual(['first-plan']);
    expect(ids(entries[1]!.process?.entries ?? entries[1]!.inline)).toEqual(['second-plan']);
  });

  it('keeps an unfinished old plan on its own turn when the new request has no plan', () => {
    const entries = presentationEntries(
      state([
        item('old-plan', 'plan', { runId: 'r1', steps: [{ text: 'old', status: 'in_progress' }] }),
        end('r1'),
        item('new-request', 'user_message', { text: 'different request' }),
        item('current-call', 'call', { runId: 'r2', tool: 'web.search', status: 'running' })
      ])
    );
    const grouped = turns(entries);
    expect(grouped).toHaveLength(2);
    expect(ids(grouped[0]!.process?.entries ?? grouped[0]!.inline)).toContain('old-plan');
    expect(grouped[1]!.running).toBe(true);
    expect(grouped[1]!.plan).toBeUndefined();
  });

  it('keeps delayed older versions on their producing turn without reopening it', () => {
    const entries = presentationEntries(
      state([
        item('m1', 'agent_message', { runId: 'r1', text: 'first' }),
        item('v6', 'artifact_version', { runId: 'r1', resourceId: 'doc', versionRef: 'v6' }),
        end('r1'),
        item('u2', 'user_message', { text: 'next' }),
        item('m2', 'agent_message', { runId: 'r2', text: 'second' }),
        item('v2', 'artifact_version', { runId: 'r1', resourceId: 'doc', versionRef: 'v2' }),
        end('r2')
      ])
    );
    const grouped = turns(entries);
    expect(grouped).toHaveLength(2);
    expect(ids(grouped[0]!.files)).toEqual(['v6']);
    expect(grouped[1]!.files).toEqual([]);
  });

  it('retains validation staleness even when the new file is already visible', () => {
    const digest = 'a'.repeat(64);
    const entries = presentationEntries(
      state([
        item('file', 'artifact_version', { resourceId: 'doc', versionRef: 'v2', digest }),
        item('warning', 'resource_notice', {
          resourceId: 'doc',
          versionRef: 'v2',
          digest,
          relation: 'supersedes',
          staled: 1
        })
      ])
    );
    expect(entries.some((entry) => entry.kind === 'item' && entry.item.itemId === 'warning')).toBe(
      true
    );
  });
  it('keeps explicitly attributed Office mutations and mirrored file updates in one execution', () => {
    const digest = 'a'.repeat(64);
    const saved = (version: number) =>
      item(`write-${version}`, 'call', {
        runId: 'r1',
        answeringInputSeq: 1,
        tool: 'office.use',
        status: 'succeeded',
        detail: JSON.stringify({
          parameters: JSON.stringify({ operation: 'transact' }),
          output: JSON.stringify({ documentId: 'doc', version, digest })
        })
      });
    const file = (version: number) =>
      item(`file-${version}`, 'artifact_version', {
        runId: 'r1',
        resourceId: 'document:doc',
        versionRef: `v${version}`,
        digest: `sha256:${digest}`,
        sourceInputSeq: 1,
        sourceRef: 'document-version:mirror'
      });
    const mirror = item('mirror', 'resource_notice', {
      runId: 'r1',
      resourceId: 'document:doc',
      versionRef: 'v3',
      digest: `sha256:${digest}`,
      relation: 'supersedes',
      staled: 0,
      sourceInputSeq: 1
    });
    const turn = onlyTurn(
      presentationEntries(
        state([
          saved(2),
          file(2),
          mirror,
          item('keep-writing', 'agent_message', {
            runId: 'r1',
            phase: 'commentary',
            text: '继续整理'
          }),
          saved(3),
          file(3),
          end('r1', 'failed')
        ])
      )
    );
    expect(turn.running).toBe(false);
    expect(ids(turn.files)).toEqual(['file-3', 'mirror']);
    expect(ids(turn.process?.entries)).toEqual(['write-2', 'keep-writing', 'write-3']);
  });

  it.each([
    { status: 'failed', operation: 'transact', changed: true, matches: true },
    { status: 'succeeded', operation: 'transact', changed: true, matches: false },
    { status: 'succeeded', operation: 'inspect', changed: true, matches: true },
    { status: 'succeeded', operation: 'export', changed: true, matches: true },
    { status: 'succeeded', operation: 'transact', changed: false, matches: true }
  ])(
    'does not assign an artifact from a non-producing Office receipt: %j',
    ({ status, operation, changed, matches }) => {
      const digest = 'a'.repeat(64);
      const entries = presentationEntries(
        state([
          item('write', 'call', {
            runId: 'r1',
            tool: 'office.use',
            status,
            receipt: {
              parameters: { operation },
              output: {
                documentId: 'doc',
                version: 1,
                digest: matches ? digest : 'b'.repeat(64),
                changed
              }
            }
          }),
          item('file', 'artifact_version', {
            resourceId: 'document:doc',
            versionRef: 'v1',
            digest: `sha256:${digest}`
          }),
          end('r1', 'failed')
        ])
      );
      expect(entries.some((entry) => entry.kind === 'item' && entry.item.itemId === 'file')).toBe(
        true
      );
    }
  );

  it('ends an orphaned tool draft when its run settles before the model anchor arrives', () => {
    const current = state([end('r1', 'failed')]);
    current.previews = {};
    current.previews['draft'] = {
      runId: 'r1',
      anchorItemId: 'missing',
      streamEpoch: 'e',
      attemptId: 'a',
      chunks: { 0: '{' },
      chunkKinds: { 0: 'tool' },
      tool: { name: 'office.use' }
    };
    const entries = presentationEntries(current);
    expect(turns(entries).every((turn) => !turn.running)).toBe(true);
    expect(JSON.stringify(entries)).not.toContain('"itemId":"draft"');
  });
  it('keeps only real calls in the process and excludes internal preparation', () => {
    const turn = onlyTurn(
      presentationEntries(
        state([
          item('graph', 'call', {
            runId: 'r1',
            lastEventType: 'graph.sealed',
            status: 'succeeded'
          }),
          item('plugin', 'call', {
            runId: 'r1',
            lastEventType: 'plugin.applied',
            status: 'succeeded'
          }),
          item('skill', 'call', {
            runId: 'r1',
            lastEventType: 'skill.applied',
            status: 'succeeded'
          }),
          call('actual-tool'),
          message('answer'),
          end()
        ])
      )
    );
    expect(turn.process).toMatchObject({ kind: 'process', settled: true });
    expect(ids(turn.process?.entries)).toEqual(['plugin', 'skill', 'actual-tool']);
    expect(turn.answer && idOf(turn.answer)).toBe('answer');
    expect(ids(turn.notices)).toEqual([]);
  });
  it('shows actual skill loading in the shared process', () => {
    const turn = onlyTurn(
      presentationEntries(
        state([
          item('graph', 'call', {
            runId: 'r1',
            lastEventType: 'graph.sealed',
            status: 'succeeded'
          }),
          item('skill', 'call', {
            runId: 'r1',
            lastEventType: 'skill.applied',
            status: 'succeeded'
          }),
          message('answer'),
          end()
        ])
      )
    );
    expect(turn.process?.settled).toBe(true);
    expect(ids(turn.process?.entries)).toEqual(['skill']);
    expect(turn.answer && idOf(turn.answer)).toBe('answer');
  });
  it('retains the actual model start in duration after removing its duplicate call row', () => {
    const turn = onlyTurn(
      presentationEntries(
        state([
          item('model', 'call', {
            tool: 'model.generate',
            runId: 'r1',
            callId: 'reply',
            status: 'succeeded',
            timelineAt: '2026-10-02T00:00:00Z'
          }),
          message('reply'),
          item('tool', 'call', {
            tool: 'web.search',
            runId: 'r1',
            status: 'succeeded',
            timelineAt: '2026-10-02T00:00:10Z'
          }),
          message('answer'),
          end()
        ])
      )
    );
    expect(turn.process).toMatchObject({ duration: '12 秒' });
    expect(ids(turn.process?.entries)).toEqual(['reply', 'tool']);
  });
  it('hides completed model calls while preserving messages, tools and unresolved failures', () => {
    const turn = onlyTurn(
      presentationEntries(
        state([
          item('model', 'call', {
            tool: 'model.generate',
            runId: 'r1',
            callId: 'reply',
            status: 'succeeded'
          }),
          item('reply', 'agent_message', {
            runId: 'r1',
            callId: 'reply',
            text: 'reply',
            phase: 'commentary'
          }),
          call('tool'),
          item('orphan', 'call', {
            tool: 'model.generate',
            runId: 'r1',
            callId: 'other',
            status: 'failed'
          }),
          end()
        ])
      )
    );
    expect(ids(turn.process?.entries)).toEqual(['reply', 'tool', 'orphan']);
    expect(turn.answer).toBeUndefined();
    expect(ids(turn.notices)).toEqual([]);
  });
  it('reports an active analysis process without inventing a reply', () => {
    const turn = onlyTurn(
      presentationEntries(
        state([
          item('model', 'call', {
            tool: 'model.generate',
            runId: 'r1',
            callId: 'pending',
            status: 'running'
          })
        ])
      )
    );
    expect(turn.running).toBe(true);
    expect(turn.answer).toBeUndefined();
    expect(turn.process?.entries).toEqual([]);
  });
  it('keeps the final answer outside a process when adoption metadata arrives after the model call', () => {
    const turn = onlyTurn(
      presentationEntries(
        state([
          call('c1'),
          message('answer'),
          item('plugin', 'call', {
            runId: 'r1',
            lastEventType: 'plugin.applied',
            status: 'succeeded'
          }),
          end()
        ])
      )
    );
    expect(turn.process).toMatchObject({ settled: true });
    expect(ids(turn.process?.entries)).toEqual(['c1', 'plugin']);
    expect(turn.answer && idOf(turn.answer)).toBe('answer');
  });
  it('keeps intermediate prose in order and places the final answer outside the finished process', () => {
    const turn = onlyTurn(
      presentationEntries(
        state([call('c1'), message('progress'), call('c2'), message('answer'), end()])
      )
    );
    expect(turn.process).toMatchObject({ settled: true, duration: '12 秒' });
    expect(ids(turn.process?.entries)).toEqual(['c1', 'progress', 'c2']);
    expect(turn.answer && idOf(turn.answer)).toBe('answer');
    expect(turn.running).toBe(false);
  });
  it('does not mistake a completed model dispatch for a finished run', () => {
    const turn = onlyTurn(presentationEntries(state([call('c1'), message('progress')])));
    expect(turn.process).toMatchObject({ settled: false, running: false });
  });
  it('keeps one process across file and surface boundaries, with files and surfaces after the answer', () => {
    const turn = onlyTurn(
      presentationEntries(
        state([
          call('create'),
          message('writing-next'),
          item('file-v1', 'artifact_version', { runId: 'r1', resourceId: 'doc', versionRef: 'v1' }),
          call('write'),
          message('reading-next'),
          item('chart', 'surface', { runId: 'r1' }),
          call('read'),
          message('answer'),
          item('file-v2', 'artifact_version', { runId: 'r1', resourceId: 'doc', versionRef: 'v2' }),
          item('other', 'artifact_version', { runId: 'r1', resourceId: 'img', versionRef: 'v1' }),
          item('skill', 'call', { runId: 'r1', lastEventType: 'skill.applied' }),
          end()
        ])
      )
    );
    expect(ids(turn.process?.entries)).toEqual([
      'create',
      'writing-next',
      'write',
      'reading-next',
      'read',
      'skill'
    ]);
    expect(turn.process?.duration).toBe('12 秒');
    expect(turn.answer && idOf(turn.answer)).toBe('answer');
    expect(ids(turn.surfaces)).toEqual(['chart']);
    expect(ids(turn.files)).toEqual(['file-v2', 'other']);
  });
  it('groups every run that answers one input into a single turn', () => {
    const entries = presentationEntries(
      state([
        item('u1', 'user_message', { text: 'first', sourceInputSeq: 1, answeringInputSeq: 3 }),
        item('c1', 'call', {
          runId: 'r1',
          sourceInputSeq: 1,
          answeringInputSeq: 3,
          tool: 'web.search',
          status: 'succeeded'
        }),
        item('m1', 'agent_message', {
          runId: 'r2',
          sourceInputSeq: 1,
          answeringInputSeq: 3,
          text: 'done'
        }),
        item('u2', 'user_message', { text: 'second', sourceInputSeq: 1, answeringInputSeq: 4 }),
        item('m2', 'agent_message', {
          runId: 'r3',
          sourceInputSeq: 1,
          answeringInputSeq: 4,
          text: 'again'
        })
      ])
    );
    expect(entries.map((entry) => entry.kind)).toEqual(['item', 'turn', 'item', 'turn']);
    const [first, second] = turns(entries);
    expect(ids(first?.process?.entries)).toEqual(['c1']);
    expect(first?.answer && idOf(first.answer)).toBe('m1');
    expect(second?.answer && idOf(second.answer)).toBe('m2');
  });
  it('keeps a delivered file and its link notice inside the turn that produced them', () => {
    const entries = presentationEntries(
      state([
        item('u', 'user_message', { text: 'make it', sourceInputSeq: 1, answeringInputSeq: 5 }),
        item('c1', 'call', {
          runId: 'r1',
          sourceInputSeq: 1,
          answeringInputSeq: 5,
          tool: 'files.write',
          status: 'succeeded'
        }),
        item('resource:l1', 'resource_notice', {
          sourceInputSeq: 1,
          answeringInputSeq: 5,
          resourceId: 'doc',
          versionRef: 'v1',
          relation: 'artifact_delivery'
        }),
        item('artifact:doc:v1', 'artifact_version', {
          sourceInputSeq: 1,
          answeringInputSeq: 5,
          resourceId: 'doc',
          versionRef: 'v1'
        }),
        item('delivery:d1', 'delivery', {
          sourceInputSeq: 1,
          answeringInputSeq: 5,
          status: 'draft'
        }),
        item('m1', 'agent_message', {
          runId: 'r1',
          sourceInputSeq: 1,
          answeringInputSeq: 5,
          text: 'done'
        })
      ])
    );
    expect(entries.map((entry) => entry.kind)).toEqual(['item', 'turn']);
    const [turn] = turns(entries);
    expect(ids(turn?.process?.entries)).toEqual(['c1']);
    expect(turn?.answer && idOf(turn.answer)).toBe('m1');
    expect(ids(turn?.files)).toEqual(['artifact:doc:v1', 'resource:l1']);
    expect(ids(turn?.surfaces)).toEqual(['delivery:d1']);
  });
  it('never starts a turn from a session-recorded file notice', () => {
    const entries = presentationEntries(
      state([
        item('resource:l1', 'resource_notice', {
          sourceInputSeq: 1,
          answeringInputSeq: 2,
          resourceId: 'ref'
        }),
        item('u', 'user_message', { text: 'use this', sourceInputSeq: 1, answeringInputSeq: 2 })
      ])
    );
    expect(entries.map((entry) => entry.kind)).toEqual(['item', 'item']);
  });
  it('keeps one turn per reply for older records without run identity', () => {
    const entries = presentationEntries(
      state([
        item('a1', 'agent_message', { text: 'one' }),
        item('a2', 'agent_message', { text: 'two' })
      ])
    );
    expect(turns(entries).map((turn) => turn.answer && idOf(turn.answer))).toEqual(['a1', 'a2']);
  });
  it('identifies the tool that is currently running', () => {
    const input = state([
      call('create'),
      message('writing-next'),
      item('write', 'call', { runId: 'r1', tool: 'files.write', status: 'running' })
    ]);
    input.session = { mainRunId: 'r1' } as SessionViewState['session'];
    input.liveRun = { status: 'running' } as SessionViewState['liveRun'];
    const turn = onlyTurn(presentationEntries(input));
    expect(turn.running).toBe(true);
    expect(turn.process).toMatchObject({ running: true, settled: false });
    expect(turn.live).toEqual({ kind: 'tool', itemId: 'write' });
  });
  it('anchors the elapsed time to the message the turn answers', () => {
    const entries = presentationEntries(
      state([
        item('u', 'user_message', {
          text: 'go',
          sourceInputSeq: 1,
          answeringInputSeq: 1,
          timelineAt: '2026-10-02T00:00:00Z'
        }),
        item('c', 'call', {
          runId: 'r1',
          sourceInputSeq: 1,
          answeringInputSeq: 1,
          tool: 'web.search',
          status: 'running',
          timelineAt: '2026-10-02T00:00:05Z'
        })
      ])
    );
    expect(turns(entries)[0]?.startedAt).toBe(Date.parse('2026-10-02T00:00:00Z'));
  });
  it('keeps an unresolved approval active across a steer', () => {
    const approval = item('approval', 'call', {
      runId: 'r1',
      answeringInputSeq: 1,
      tool: 'files.write',
      status: 'intended',
      approval: { status: 'pending' }
    });
    const value = state([
      item('original', 'user_message', { inputSeq: 1, text: '写入文档' }),
      approval,
      item('steer', 'user_message', { inputSeq: 2, text: '补充说明' }),
      item('note', 'agent_message', {
        runId: 'r1',
        answeringInputSeq: 2,
        text: '已收到补充说明。'
      })
    ]);
    value.liveRun = { runId: 'r1' };
    const [earlier, current] = turns(presentationEntries(value));
    expect(earlier?.running).toBe(false);
    expect(ids(earlier?.process?.entries)).toContain(approval.itemId);
    expect(current?.live).toMatchObject({ kind: 'approval', item: { itemId: approval.itemId } });
  });
  it('reports the deepest running step of a delegation and puts approvals first', () => {
    const parent = item('parent', 'call', {
      runId: 'r1',
      tool: 'agent.delegate',
      status: 'running'
    });
    const child = item(
      'child',
      'call',
      { runId: 'r1', tool: 'web.search', status: 'running' },
      'parent'
    );
    expect(onlyTurn(presentationEntries(state([parent, child]))).live).toEqual({
      kind: 'tool',
      itemId: 'child'
    });
    const asking = item(
      'asking',
      'call',
      { runId: 'r1', tool: 'files.write', status: 'intended', approval: { status: 'pending' } },
      'parent'
    );
    expect(onlyTurn(presentationEntries(state([parent, child, asking]))).live).toMatchObject({
      kind: 'approval',
      item: { itemId: 'asking' }
    });
  });
  it('reports a pending human decision after tool execution has finished', () => {
    const decision = item('decision:r1', 'notice', {
      runId: 'r1',
      lastEventType: 'decision.requested',
      decision: { id: 'd1', providerKind: 'human', status: 'pending' }
    });
    const turn = onlyTurn(presentationEntries(state([call('read'), decision])));
    expect(turn.live).toMatchObject({ kind: 'decision', item: { itemId: 'decision:r1' } });
  });
  it('keeps a call still being written as a step, never as the answer', () => {
    const input = state([
      call('c1'),
      item('model', 'call', { tool: 'model.generate', runId: 'r1', callId: 'm', status: 'running' })
    ]);
    input.previews = {
      prose: {
        runId: 'r1',
        anchorItemId: 'model',
        attemptId: 'a',
        streamEpoch: 'e',
        chunks: { 0: '我先写页面。' }
      },
      draft: {
        runId: 'r1',
        anchorItemId: 'model',
        attemptId: 'a',
        streamEpoch: 'e',
        chunks: { 0: '{"operation":"create","arguments":{"title":"上海.html"' },
        chunkKinds: { 0: 'tool' },
        tool: { name: 'office.use' }
      }
    };
    const turn = onlyTurn(presentationEntries(input));
    expect(turn.answer).toBeUndefined();
    expect(ids(turn.process?.entries)).toEqual(['c1', 'prose', 'draft']);
    expect(turn.live).toEqual({ kind: 'tool', itemId: 'draft' });
  });
  it('shows a process for a call being written before any call is recorded', () => {
    const input = state([
      item('model', 'call', { tool: 'model.generate', runId: 'r1', callId: 'm', status: 'running' })
    ]);
    input.previews = {
      draft: {
        runId: 'r1',
        anchorItemId: 'model',
        attemptId: 'a',
        streamEpoch: 'e',
        chunks: { 0: '{"query":"上海' },
        chunkKinds: { 0: 'tool' },
        tool: { name: 'web.search' }
      }
    };
    const turn = onlyTurn(presentationEntries(input));
    expect(turn.process).toMatchObject({ running: true });
    expect(ids(turn.process?.entries)).toEqual(['draft']);
  });
  it('leaves plan updates to the plan card instead of showing them as drafts', () => {
    const input = state([
      call('c1'),
      item('model', 'call', { tool: 'model.generate', runId: 'r1', callId: 'm', status: 'running' })
    ]);
    input.previews = {
      draft: {
        processRole: 'control',
        runId: 'r1',
        anchorItemId: 'model',
        attemptId: 'a',
        streamEpoch: 'e',
        chunks: { 0: '{"steps":[' },
        chunkKinds: { 0: 'tool' },
        tool: { name: 'agent.plan' }
      }
    };
    expect(ids(onlyTurn(presentationEntries(input)).process?.entries)).toEqual(['c1']);
  });
  it('keeps the active plan in the same step position after settlement', () => {
    const steps = [
      call('c1'),
      item('plan:r1', 'plan', { runId: 'r1', steps: [{ text: '搜索', status: 'in_progress' }] }),
      item('c2', 'call', { runId: 'r1', tool: 'web.search', status: 'running' })
    ];
    const running = onlyTurn(presentationEntries(state(steps)));
    expect(running.plan && idOf(running.plan)).toBe('plan:r1');
    expect(ids(running.process?.entries)).toEqual(['c1', 'plan:r1', 'c2']);
    const settled = onlyTurn(
      presentationEntries(state([...steps.slice(0, 2), call('c2'), message('answer'), end()]))
    );
    expect(settled.plan).toBeUndefined();
    expect(settled.live).toBeUndefined();
    expect(ids(settled.process?.entries)).toEqual(['c1', 'plan:r1', 'c2']);
  });
  it('does not cross a user message, another run, or an interactive surface without a run', () => {
    const entries = presentationEntries(
      state([
        call('c1'),
        item('u', 'user_message', { text: 'new input' }),
        call('c2', 'r2'),
        item('form', 'surface', {}),
        call('c3', 'r3')
      ])
    );
    expect(entries.map((e) => e.kind)).toEqual(['turn', 'item', 'turn', 'item', 'turn']);
  });
  it('keeps nested pending approval actionable even if the parent has settled', () => {
    const child = item(
      'child',
      'call',
      { tool: 'files.write', status: 'intended', approval: { status: 'pending' } },
      'c1'
    );
    const turn = onlyTurn(
      presentationEntries(state([call('c1'), child, message('answer'), end()]))
    );
    expect(turn.process).toMatchObject({ settled: true, attention: true });
    expect(turn.process?.entries).toHaveLength(1);
  });
  it('does not advertise canceled calls as awaiting approval', () => {
    const canceled = item('canceled', 'call', {
      runId: 'r1',
      tool: 'files.write',
      status: 'canceled',
      approval: { status: 'pending' }
    });
    expect(onlyTurn(presentationEntries(state([canceled]))).process).toMatchObject({
      attention: false
    });
  });
  it('keeps a failure notice visible after the answer', () => {
    const turn = onlyTurn(
      presentationEntries(state([call('c1'), message('partial'), end('r1', 'failed')]))
    );
    expect(turn.process).toMatchObject({ outcome: 'failed' });
    expect(turn.answer && idOf(turn.answer)).toBe('partial');
    expect(ids(turn.notices)).toEqual(['run:r1']);
  });
  it('retains an older agent-message settlement as a failure fact outside the folded process', () => {
    const settlement = item('run:r1', 'agent_message', {
      runId: 'r1',
      status: 'failed',
      lastEventType: 'run.settled',
      failure: { message: 'actual timeout' }
    });
    const turn = onlyTurn(presentationEntries(state([call('c1'), message('partial'), settlement])));
    expect(turn.process).toMatchObject({ outcome: 'failed' });
    expect(ids(turn.process?.entries)).not.toContain('run:r1');
    expect(ids(turn.notices)).toEqual(['run:r1']);
  });
  it('retains streaming text as a process step until its final answer is confirmed', () => {
    const input = state([call('c1')]);
    input.previews = {
      m: {
        runId: 'r1',
        anchorItemId: 'c1',
        attemptId: 'a',
        streamEpoch: 'e',
        chunks: { 0: 'hello' }
      }
    };
    const turn = onlyTurn(presentationEntries(input));
    expect(turn.answer).toBeUndefined();
    expect(ids(turn.process?.entries)).toEqual(['c1', 'm']);
    expect(turn.running).toBe(true);
    expect(turn.live).toEqual({ kind: 'running' });
    expect(durationLabel(NaN, 0)).toBeUndefined();
    expect(durationLabel(100, 0)).toBeUndefined();
    expect(durationLabel(0, 61000)).toBe('1 分钟 1 秒');
  });

  it.each(['reasoning', 'text'] as const)(
    'keeps a %s preview in the same turn and position when it is persisted',
    (kind) => {
      const input = state([call('earlier')]);
      input.liveRun = { id: 'r1' };
      input.previews = {
        message: {
          runId: 'r1',
          anchorItemId: 'earlier',
          attemptId: 'a',
          streamEpoch: 'e',
          chunks: { 0: '检查资料。' },
          chunkKinds: { 0: kind }
        }
      };
      const preview = onlyTurn(presentationEntries(input));
      expect(preview.answer).toBeUndefined();
      expect(ids(preview.process?.entries)).toEqual(['earlier', 'message']);
      const persisted = state([
        call('earlier'),
        item('message', 'agent_message', {
          runId: 'r1',
          phase: 'commentary',
          [kind]: '检查资料。'
        })
      ]);
      persisted.liveRun = { id: 'r1' };
      const saved = onlyTurn(presentationEntries(persisted));
      expect(saved.key).toBe(preview.key);
      expect(saved.answer).toBeUndefined();
      expect(ids(saved.process?.entries)).toEqual(['earlier', 'message']);
    }
  );
});

it('keeps the answer receipt but does not guess task lineage when old records contain none', () => {
  const result = presentationEntries(
    state([
      item('input:human', 'user_message', { excerpt: '制作页面' }),
      call('ask', 'original'),
      item('question:q', 'question', {
        askedByRun: 'original',
        question: '哪一种页面？',
        status: 'resolved',
        answer: '清单'
      }),
      item('run:original', 'agent_message', {
        runId: 'original',
        status: 'succeeded',
        text: '',
        lastEventType: 'run.settled'
      }),
      item('input:answer', 'user_message', {
        origin: 'question-answer',
        excerpt: '哪一种页面？回应：清单'
      }),
      message('接着制作清单', 'continuation')
    ])
  );
  expect(
    result.filter((entry) => entry.kind === 'item' && entry.item.kind === 'user_message')
  ).toHaveLength(1);
  expect(turns(result)).toHaveLength(2);
  expect(ids(turns(result)[0].surfaces)).toEqual([]);
  expect(ids(turns(result)[0].process?.entries)).toEqual(['ask', 'question:q']);
  expect(turns(result)[0].answer).toBeUndefined();
});

describe('durable question continuation turns', () => {
  function continuationState(mode: 'continue' | 'respond' = 'continue') {
    const first = call('first', 'original');
    first.payload = { ...(first.payload as object), answeringInputSeq: 1 };
    const current = call('current', 'continued');
    current.payload = {
      ...(current.payload as object),
      answeringInputSeq: 2,
      status: 'running',
      timelineAt: '2026-10-02T02:00:02Z'
    };
    const value = state([
      first,
      item('question:q', 'question', {
        askedByRun: 'original',
        questionId: 'q',
        responseMode: mode,
        status: 'resolved',
        answer: '继续'
      }),
      end('original'),
      item('input:answer', 'user_message', {
        origin: 'question-answer',
        inputSeq: 2,
        continuationRunId: 'original',
        responseMode: mode
      }),
      current
    ]);
    value.inputs = [
      {
        id: 'i1',
        inputSeq: 1,
        kind: 'advance',
        status: 'processed',
        targetRunId: null,
        claim: { claimedByRun: 'original' },
        blockedReason: null,
        createdAt: '2026-10-02T00:00:00Z'
      },
      {
        id: 'i2',
        inputSeq: 2,
        kind: 'advance',
        status: 'runtime_received',
        targetRunId: null,
        claim: { claimedByRun: 'continued' },
        blockedReason: null,
        createdAt: '2026-10-02T02:00:00Z',
        questionContinuation: { questionId: 'q', runId: 'original', responseMode: mode }
      }
    ];
    return value;
  }

  it('keeps the answer receipt and resumed work in one reply without counting the wait as execution', () => {
    const value = continuationState();
    const turn = onlyTurn(presentationEntries(value));
    expect(turn.runIds).toEqual(['original', 'continued']);
    expect(turn.inputSeq).toBe(1);
    expect(turn.throughInputSeq).toBe(2);
    expect(turn.running).toBe(true);
    expect(turn.startedAt).toBe(Date.parse('2026-10-02T02:00:00Z'));
    expect(ids(turn.surfaces)).toEqual([]);
    expect(ids(turn.process?.entries).indexOf('question:q')).toBeLessThan(
      ids(turn.process?.entries).indexOf('current')
    );
    expect(ids(turn.process?.entries)).toEqual(['first', 'question:q', 'current']);
    value.items.current.payload = {
      ...(value.items.current.payload as object),
      status: 'succeeded'
    };
    const settled = end('continued');
    settled.payload = { ...(settled.payload as object), timelineAt: '2026-10-02T02:00:14Z' };
    value.items[settled.itemId] = settled;
    value.itemOrder.push(settled.itemId);
    expect(onlyTurn(presentationEntries(value)).process?.duration).toBe('24 秒');
  });

  it('shows progress in the same reply after the answer and before the next run has a step', () => {
    const value = continuationState();
    value.items['run:original'] = end('original', 'failed');
    value.itemOrder = value.itemOrder.filter((key) => key !== 'current');
    delete value.items.current;
    const resumed = onlyTurn(presentationEntries(value));
    expect(ids(resumed.process?.entries)).toContain('run:original');
    expect(resumed.notices).toEqual([]);
    expect(resumed.live).toEqual({ kind: 'running' });
    expect(resumed.running).toBe(true);
    expect(resumed.startedAt).toBe(Date.parse(value.inputs[1]!.createdAt));
    value.inputs[1]!.status = 'processed';
    expect(onlyTurn(presentationEntries(value)).running).toBe(false);
  });

  it('uses accepted-event lineage before the detail refresh and legacy input lineage after reload', () => {
    const value = continuationState();
    value.inputs = [];
    expect(onlyTurn(presentationEntries(value)).runIds).toHaveLength(2);
    const reloaded = continuationState();
    reloaded.items['input:answer'].payload = { origin: 'question-answer', inputSeq: 2 };
    expect(onlyTurn(presentationEntries(reloaded)).runIds).toHaveLength(2);
  });

  it.each(['running', 'failed'])(
    'keeps the earlier question reply in order during a %s continuation',
    (status) => {
      const value = continuationState();
      value.items['question-prose'] = message('question-prose', 'original');
      value.itemOrder.splice(1, 0, 'question-prose');
      value.items['run:original'] = item('run:original', 'notice', {
        runId: 'original',
        status: 'succeeded',
        lastEventType: 'run.settled',
        modelMessageProjection: true,
        resultItemId: 'question-prose'
      });
      if (status === 'failed') {
        value.items['run:continued'] = end('continued', 'failed');
        value.itemOrder.push('run:continued');
      }
      const turn = onlyTurn(presentationEntries(value));
      expect(turn.answer).toBeUndefined();
      const ordered = ids(turn.process?.entries);
      expect(ordered.indexOf('question-prose')).toBeLessThan(ordered.indexOf('question:q'));
      expect(ordered.indexOf('question:q')).toBeLessThan(ordered.indexOf('current'));
    }
  );

  it('keeps the previous failure in the process when a question continuation delivers its answer', () => {
    const value = continuationState();
    value.items['run:original'] = end('original', 'failed');
    value.items['first'].payload = {
      ...(value.items['first'].payload as object),
      status: 'external-unknown'
    };
    value.items['reply'] = message('reply', 'continued');
    value.items['run:continued'] = end('continued', 'failed');
    value.itemOrder.push('reply', 'run:continued');

    const turn = onlyTurn(presentationEntries(value));
    expect(ids(turn.process?.entries)).toEqual(['first', 'question:q', 'run:original', 'current']);
    expect(turn.answer && idOf(turn.answer)).toBe('reply');
    expect(ids(turn.notices)).toEqual(['run:continued']);

    const failures = new Set(['run:original', 'run:continued']);
    const interrupted = onlyTurn(presentationEntries(value, undefined, failures));
    expect(ids(interrupted.incomplete?.steps)).toContain('first');
    expect(ids(interrupted.incomplete?.steps)).toContain('run:original');
    expect(interrupted.incomplete?.notice.itemId).toBe('run:continued');
  });

  it('keeps historical questions with the run that asked them, independent of the visibility floor', () => {
    const value = continuationState();
    const question = value.items['question:q'];
    // The run answers input 4; existing members may see history starting at input 1.
    value.inputs[0]!.inputSeq = 4;
    value.inputs[1]!.inputSeq = 5;
    for (const [id, field, seq] of [
      ['first', 'answeringInputSeq', 4],
      ['current', 'answeringInputSeq', 5],
      ['input:answer', 'inputSeq', 5]
    ] as const) {
      const item = value.items[id]!;
      item.payload = { ...(item.payload as object), [field]: seq };
    }
    question.payload = {
      ...(question.payload as object),
      sourceInputSeq: 1,
      conversation: {
        ...assembleSessionConversation(value).byId.get('question:q')!.process,
        inputSeq: 1
      }
    };
    for (const inputs of [value.inputs, []]) {
      const turn = onlyTurn(presentationEntries({ ...value, inputs }));
      expect(turn.runIds).toEqual(['original', 'continued']);
      expect(ids(turn.process?.entries)).toEqual(['first', 'question:q', 'current']);
    }
  });

  it('replaces the checklist across an answered question before and after reload', () => {
    const value = continuationState();
    value.items['old-plan'] = item('old-plan', 'plan', {
      runId: 'original',
      answeringInputSeq: 1,
      steps: []
    });
    value.itemOrder.splice(1, 0, 'old-plan');
    value.items['new-plan'] = item('new-plan', 'plan', {
      runId: 'continued',
      answeringInputSeq: 2,
      steps: []
    });
    value.itemOrder.push('new-plan');
    for (const reloaded of [false, true]) {
      const snapshot = reloaded ? (JSON.parse(JSON.stringify(value)) as SessionViewState) : value;
      const turn = onlyTurn(presentationEntries(snapshot));
      expect(turn.plan && idOf(turn.plan)).toBe('new-plan');
      expect(ids(turn.process?.entries)).not.toContain('old-plan');
      expect(ids(turn.surfaces)).toEqual([]);
      expect(ids(turn.process?.entries).indexOf('question:q')).toBeLessThan(
        ids(turn.process?.entries).indexOf('current')
      );
      expect(snapshot.items['old-plan']).toBeDefined();
    }
  });

  it('does not merge conversational responses, new requests, or cyclic lineage', () => {
    expect(turns(presentationEntries(continuationState('respond')))).toHaveLength(2);
    const value = continuationState();
    value.inputs[1]!.questionContinuation = null;
    value.items['input:answer'].payload = { inputSeq: 2, excerpt: '另一个任务' };
    expect(turns(presentationEntries(value))).toHaveLength(2);
    value.inputs[1]!.questionContinuation = {
      questionId: 'q',
      runId: 'continued',
      responseMode: 'continue'
    };
    expect(turns(presentationEntries(value))).toHaveLength(2);
  });
});

it.each(Object.entries(externalAgentNames))(
  '%s groups peer commentary, checklist and tools with one final answer',
  (provider, name) => {
    const externalActivity = {
      provider,
      threadId: 't',
      turnId: 'u',
      evidence: 'external-agent-reported'
    };
    const entries = presentationEntries(
      state([
        item('commentary', 'agent_message', {
          runId: 'r1',
          externalActivity,
          phase: 'commentary',
          text: 'Working',
          status: 'succeeded'
        }),
        item('plan', 'plan', {
          runId: 'r1',
          externalActivity,
          steps: [{ text: 'Test', status: 'completed' }]
        }),
        item('answer', 'agent_message', {
          runId: 'r1',
          externalActivity,
          phase: 'final_answer',
          text: 'Done',
          status: 'succeeded'
        }),
        item('command', 'call', {
          runId: 'r1',
          externalActivity,
          tool: `external.${provider}.commandExecution`,
          status: 'succeeded'
        }),
        item('dispatch', 'call', {
          runId: 'r1',
          tool: `external.${provider}.run`,
          status: 'succeeded'
        }),
        item('run:r1', 'agent_message', {
          runId: 'r1',
          lastEventType: 'run.settled',
          text: 'Done',
          status: 'succeeded'
        })
      ])
    );
    const turn = onlyTurn(entries);
    expect(turnAgentProfile(turn, [])?.name).toBe(name);
    expect(turn.answer && idOf(turn.answer)).toBe('answer');
    expect(ids(turn.process?.entries)).toEqual(['commentary', 'plan', 'command', 'dispatch']);
  }
);

it.each(['succeeded', 'failed'])(
  'keeps the native finalization reply visible after later controls (%s)',
  (status) => {
    const entries = presentationEntries(
      state([
        item('commentary', 'agent_message', { runId: 'r1', callId: 'model', text: 'Checking' }),
        item('finish', 'call', {
          runId: 'r1',
          callId: 'tool:finish',
          tool: 'agent.finish',
          status: 'succeeded'
        }),
        item('final', 'agent_message', {
          runId: 'r1',
          callId: 'tool:finish',
          phase: 'final_answer',
          text: 'Verified result',
          status: 'succeeded'
        }),
        item('plan', 'plan', { runId: 'r1', steps: [{ text: 'Verify', status: 'completed' }] }),
        item('run:r1', 'agent_message', {
          runId: 'r1',
          lastEventType: 'run.settled',
          text: status === 'succeeded' ? 'Verified result' : '',
          status
        })
      ])
    );
    const turn = onlyTurn(entries);
    expect(turn.answer && idOf(turn.answer)).toBe('final');
    expect(ids(turn.process?.entries)).not.toContain('final');
  }
);

it('retains imported peer turns and their plans on the shared timeline without a fake run', () => {
  const externalActivity = {
    provider: 'codex',
    threadId: 't',
    turnId: 'u',
    evidence: 'external-agent-reported'
  };
  const s = state([
    item('a', 'agent_message', {
      historical: true,
      historicalAt: '2026-10-21T00:00:00Z',
      externalActivity,
      phase: 'commentary',
      text: 'Checking',
      status: 'succeeded'
    }),
    item('p', 'plan', {
      historical: true,
      historicalAt: '2026-10-21T00:00:01Z',
      externalActivity,
      steps: [],
      status: 'unknown'
    }),
    item('f', 'agent_message', {
      historical: true,
      historicalAt: '2026-10-21T00:00:02Z',
      externalActivity,
      phase: 'final_answer',
      text: 'Finished',
      status: 'succeeded'
    })
  ]);
  const turn = onlyTurn(presentationEntries(s));
  expect(turn.answer && idOf(turn.answer)).toBe('f');
  expect(ids(turn.process?.entries)).toEqual(['a', 'p']);
  expect(turn.process?.settled).toBe(false);
  expect(turn.process?.observation).toBe('unavailable');
});
