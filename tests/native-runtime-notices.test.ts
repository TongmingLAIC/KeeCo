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
  lookupEvents: undefined
});
const history = (messages: Message[]) => ({ messages, events: [] });

describe('native runtime reminders', () => {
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
      result: { statusCode, body: 'x'.repeat(5000) + marker + 'x'.repeat(5000) }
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
