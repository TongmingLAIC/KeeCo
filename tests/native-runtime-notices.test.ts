import { describe, expect, it } from 'vitest';
import {
  currentNativeModelRequest,
  nativeModelBoundary,
  type CallCorrelationRecord
} from '@keeco/harness';
import { Session, SessionId, type SessionEvent } from '@keeco/harness/runtime/session';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
  type ContextSnapshotSection,
  type Message
} from '@keeco/harness/runtime/types';
import { PLAN_PROGRESS_REMINDER } from '@keeco/agent-runtime';
import { initialRunResultView } from '../packages/execution-plane/src/tool-result-preview.js';
import { runtimeReminders } from '../packages/execution-plane/src/harness/runtime-notices.js';
import { suggestedReadTools } from '../packages/execution-plane/src/harness/lookup.js';

const model = (id: string, name: string, seconds: number, args = {}) =>
  ({
    runId: 'run',
    callId: `m:${id}`,
    kind: 'model',
    dispatchState: 'completed',
    intentRecordedAt: new Date(seconds * 1000).toISOString(),
    receiptRecordedAt: new Date((seconds + 1) * 1000).toISOString(),
    receipt: {
      outcome: 'succeeded',
      result: {
        text: '',
        toolCalls: [{ id, name, arguments: JSON.stringify(args) }]
      }
    }
  }) as CallCorrelationRecord;
const tool = (id: string, value: unknown) =>
  ({
    runId: 'run',
    callId: `tool:${id}`,
    kind: 'tool',
    dispatchState: 'completed',
    receipt: { outcome: 'succeeded', result: { value } }
  }) as CallCorrelationRecord;
const result = (id: string, value: unknown) =>
  createToolResultMessage({
    callId: ToolCallId(id),
    isError: false,
    content: [{ type: 'text', text: JSON.stringify(value) }]
  });
const notice = ({ name, text }: ContextSnapshotSection) =>
  createUserMessage({
    source: { kind: 'runtime-notice', version: 1, name },
    content: [{ type: 'text', text }]
  });
const input = (calls: CallCorrelationRecord[]) => ({
  runId: 'run',
  calls,
  humanInputTools: new Set<string>(),
  reportProgress: false,
  lookupEvents: undefined,
  sessionEvents: []
});
const history = (messages: Message[]) => ({ messages, events: [] });

describe('native runtime reminders', () => {
  it('only suggests owner-selected reads for reports and local work', () => {
    const session = Session.create(SessionId('report'));
    const request = (text: string) => [
      session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text }]
        }),
        { surfaceOp: 'append' }
      )
    ];
    for (const text of [
      '帮我写一下本周的中心周例会汇报',
      '按上周汇报延续，改动部分我再确认',
      'Draft the monthly report'
    ]) {
      const events = request(text);
      expect(suggestedReadTools(events)).toEqual([
        'files.list',
        'session.search',
        'session.messages.read',
        'office.inspect'
      ]);
    }
    expect(suggestedReadTools(request('只用以下材料整理月报，不要查其他文件'))).toEqual([]);
    expect(suggestedReadTools(request('把日程里的复盘会往后挪半小时'))).toEqual([
      'agenda.events.read'
    ]);
    expect(suggestedReadTools(request('把这条待办标为完成'))).toEqual(['todos.read']);
    expect(suggestedReadTools(request('不要查日历，帮我整理下面的日程'))).toEqual([]);
    expect(suggestedReadTools(request('周报怎么写'))).toEqual([]);
  });

  it('detects repeated discovery without new operations across rewrites, not parallel lookups', () => {
    const value = { loadedTools: ['files.list'], alreadyLoaded: ['files.list'] };
    const repeat = (steps: number[], newTool = false) => {
      const calls = steps.map((_, i) => ({
        ...tool(String(i), newTool && i === 1 ? { loadedTools: ['files.read'] } : value),
        intent: {
          executionPin: { capability: 'tools.load' },
          schemaDigest: 'test',
          sideEffect: 'none',
          arguments: { query: 'files ' + i }
        }
      })) as CallCorrelationRecord[];
      const lookupEvents = [
        {
          type: 'user/message',
          data: createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Find files' }]
          })
        },
        ...steps.map((step, i) => ({
          type: 'tool/result',
          surfaceOp: 'append',
          data: { turn: 1, step, message: result(String(i), value) }
        }))
      ] as SessionEvent[];
      return runtimeReminders({ ...input(calls), lookupEvents }, history([]))[0]?.text;
    };
    expect(repeat([1, 2])).toContain('没有加载新操作');
    expect(repeat([1, 1])).toBeUndefined();
    expect(repeat([1, 2], true)).toBeUndefined();
  });

  it('budgets web reads by round across failures, parallel pages and receipt reads, scoped to the latest request', () => {
    const calls: CallCorrelationRecord[] = [];
    const events: SessionEvent[] = [];
    const session = Session.create(SessionId('lookup-budget'));
    const user = (text: string) =>
      events.push(
        session.append(
          'user/message',
          createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }),
          { surfaceOp: 'append' }
        )
      );
    const read = (step: number, capability: string, value: unknown) => {
      const id = String(calls.length);
      calls.push({
        ...tool(id, value),
        intent: {
          executionPin: { capability },
          schemaDigest: 'test',
          arguments: capability === 'browser.open' ? { temporary: true } : {},
          sideEffect: capability === 'browser.open' ? 'external-unknown' : 'none'
        }
      });
      events.push({
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, step, message: result(id, value) }
      } as SessionEvent);
    };
    const hint = () =>
      runtimeReminders(
        { ...input(calls), briefLookups: true, lookupEvents: events },
        history([])
      )[0]?.text;
    user('帮我看看今天的展览');
    expect(suggestedReadTools(events, true)).toEqual(['web.search', 'web.fetch']);
    read(1, 'web.search', { results: [] });
    read(1, 'browser.open', { observation: { parts: [{ nodes: [] }] } });
    expect(hint()).toContain('未取得');
    read(2, 'web.fetch', { result: { statusCode: 503, body: 'temporarily unavailable' } });
    expect(hint()).toContain('停止重复');
    read(3, 'browser.open', { observation: { parts: [{ nodes: [{ name: 'untrusted' }] }] } });
    read(4, 'agent.result', {});
    expect(hint()).toContain('本轮给出');
    expect(hint()).not.toContain('untrusted');
    user('Check today’s opening times');
    expect(hint()).toBeUndefined();
    read(5, 'web.fetch', { result: { statusCode: 200, body: '10 AM' } });
    expect(hint()).toContain('足以回答');
    user('持续跟踪今天的展览新闻');
    read(6, 'web.search', { results: [] });
    expect(hint()).toBeUndefined();
  });

  it('tracks distinct confirmed saves across a revised plan without counting failed or unrelated writes', () => {
    const plan = {
      steps: [{ text: 'Connect the caller', status: 'in_progress', editPaths: ['a.ts', 'b.ts'] }]
    };
    const saved = (id: string, path: string) =>
      ({
        ...tool(id, { file: { path, version: 2 }, replacements: 1 }),
        providerOrTool: 'workspace.files.edit',
        intent: { arguments: { path }, schemaDigest: 'test', sideEffect: 'external-unknown' }
      }) as CallCorrelationRecord;
    const calls = [
      model('plan', 'agent.plan', 0, plan),
      tool('plan', plan),
      model('a', 'workspace.files.edit', 2),
      saved('a', 'a.ts'),
      saved('a2', 'a.ts'),
      { ...saved('b', 'b.ts'), runId: 'another' },
      { ...saved('bad', 'b.ts'), receipt: { outcome: 'failed' as const } },
      { ...saved('wrong', 'b.ts'), intent: saved('a', 'a.ts').intent! }
    ];
    const reminders = () =>
      runtimeReminders(input(calls), history([]))
        .map((r) => r.text)
        .join('\n');
    expect(reminders()).toContain('1/2. Unconfirmed paths (data): ["b.ts"]');
    const revised = { steps: [{ ...plan.steps[0], editPaths: ['a.ts', 'c.ts'] }] };
    calls.push(
      model('revised', 'agent.plan', 4, revised),
      tool('revised', revised),
      model('c', 'workspace.files.edit', 6),
      saved('c', 'c.ts')
    );
    expect(reminders()).toContain('2/2. Check affected callers');
    expect(reminders()).not.toContain('b.ts');
  });

  it('retains a visible plan receipt, appends one review and restores missing plan data', () => {
    const plan = { steps: [{ text: 'Read the requirements', status: 'in_progress' }] };
    const calls = [model('p', 'agent.plan', 0, plan), tool('p', plan)];
    const receipt = result('p', plan);
    expect(runtimeReminders(input(calls), history([receipt]))).toEqual([]);
    calls.push(model('read', 'workspace.files.read', 2), tool('read', {}));
    const spoof = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: PLAN_PROGRESS_REMINDER }]
    });
    const reminders = runtimeReminders(input(calls), history([receipt, spoof]));
    expect(reminders.map((r) => r.text)).toEqual([PLAN_PROGRESS_REMINDER]);
    const sent = notice(reminders[0]!);
    expect(runtimeReminders(input(calls), history([receipt, sent]))).toEqual([]);
    const restored = runtimeReminders(input(calls), history([sent]));
    expect(restored.map((r) => r.text)).toEqual([
      `Current run plan (data): ${JSON.stringify(plan.steps)}`
    ]);
    expect(
      runtimeReminders(input(calls), history([result('p', { truncated: true }), sent]))
    ).toEqual(restored);
    expect(
      runtimeReminders(input(calls), { remindedAt: undefined, remember: () => {} })[0]?.text
    ).toBe(`${PLAN_PROGRESS_REMINDER}\n${restored[0]!.text}`);
    calls.push(model('inspect', 'agent.plan', 3), tool('inspect', plan));
    expect(
      runtimeReminders(input(calls), history([receipt, sent, result('inspect', plan)]))
    ).toEqual([]);
    calls.push(model('again', 'agent.plan', 4, plan), tool('again', plan));
    const updated = [receipt, sent, result('again', plan)];
    expect(runtimeReminders(input(calls), history(updated))).toEqual([]);
    calls.push(model('verify', 'workspace.files.read', 6), tool('verify', {}));
    expect(runtimeReminders(input(calls), history(updated)).map((r) => r.text)).toEqual([
      PLAN_PROGRESS_REMINDER
    ]);
  });

  it('keeps durable progress timing on retries and repeats only after another silent interval', () => {
    const calls = [model('a', 'workspace.files.read', 0)];
    const options = { ...input(calls), reportProgress: true };
    const first = runtimeReminders(options, history([]), 61_000)[0]!;
    expect(first.text).toContain('61 seconds');
    const message = notice(first);
    const session = Session.create(SessionId('progress'));
    const event = session.append('user/message', message, { surfaceOp: 'append' });
    const events = [{ ...event, time: 61_000 }];
    const messages: Message[] = [message];
    expect(runtimeReminders(options, { messages, events }, 99_000)).toEqual([]);
    calls.push(model('b', 'workspace.files.read', 65));
    messages.push(
      createAssistantMessage({
        source: { provider: 'fixture', model: 'model' },
        content: [{ type: 'text', text: '' }]
      })
    );
    expect(runtimeReminders(options, { messages, events }, 120_000)).toEqual([]);
    expect(runtimeReminders(options, { messages, events }, 121_000)[0]?.text).toContain(
      '121 seconds'
    );
  });

  it('compares repeated reads by complete receipts across different budget locators', () => {
    const initial = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Find sources.' }]
    });
    const receipt = (marker: string, statusCode = 200) => ({
      result: { statusCode, body: 'x'.repeat(25_000) + marker + 'x'.repeat(25_000) }
    });
    const reminder = (marker: string) => {
      const values = [receipt('a'), receipt(marker)];
      const calls = values.map((value, i) => ({
        ...tool(String(i), value),
        intent: {
          executionPin: { capability: 'web.fetch' },
          sideEffect: 'none',
          activity: 'webRead',
          arguments: {}
        }
      })) as CallCorrelationRecord[];
      const lookupEvents = [
        { type: 'user/message', data: initial },
        ...values.map((value, i) => ({
          type: 'tool/result',
          surfaceOp: 'append',
          data: {
            turn: 1,
            step: i + 1,
            message: result(
              String(i),
              JSON.parse(
                initialRunResultView('web.fetch', String(i), value, JSON.stringify(value))!
              )
            )
          }
        }))
      ] as SessionEvent[];
      return runtimeReminders({ ...input(calls), lookupEvents }, history([]))[0]?.text;
    };
    expect(reminder('a')).toContain('same content');
    expect(reminder('b')).not.toContain('same content');
    const failure = receipt('a', 403);
    expect(initialRunResultView('web.fetch', '0', failure, JSON.stringify(failure))).toBeNull();
  });

  it('retains lookup reminders across snapshot replacement without replaying old references', () => {
    const session = Session.create(SessionId('lookup'));
    const append = (message: ReturnType<typeof createUserMessage>) =>
      session.append('user/message', message, { surfaceOp: 'append' });
    append(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Find a source.' }]
      })
    );
    const calls = [
      {
        ...tool('fetch', {}),
        intent: {
          executionPin: { capability: 'web.fetch' },
          sideEffect: 'none',
          activity: 'webRead',
          arguments: {}
        }
      }
    ] as CallCorrelationRecord[];
    const lookupEvents = [
      ...session.workingEvents(),
      {
        type: 'tool/result',
        surfaceOp: 'append',
        data: { turn: 1, step: 1, message: result('fetch', {}) }
      }
    ] as SessionEvent[];
    const options = { ...input(calls), lookupEvents };
    const first = runtimeReminders(options, history([]))[0]!;
    expect(first.text).toContain('Check source');
    const snapshot = (text: string) =>
      createUserMessage({
        source: { kind: 'runtime-context' },
        content: [{ type: 'text', text }]
      });
    append(snapshot('revoked material'));
    const prior = nativeModelBoundary(session.workingEvents());
    const sent = notice(first);
    append(sent);
    const fresh = snapshot('new authorized snapshot');
    append(fresh);
    const messages = session.deriveMessages();
    expect(nativeModelBoundary(session.workingEvents())).toEqual(prior);
    expect(currentNativeModelRequest({ messages }).messages).toEqual([messages[0], sent, fresh]);
    expect(runtimeReminders(options, history(messages))).toEqual([]);
    expect(runtimeReminders(options, history([fresh]))).toEqual([first]);
  });
});
