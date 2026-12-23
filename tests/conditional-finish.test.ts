import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AgentRunOrchestrator,
  HarnessBootstrap,
  defineNativeToolDefinitions
} from '@keeco/execution-plane';
import type { ModelGenerateRequest } from '@keeco/agent-runtime';
import type { CallCorrelationRecord } from '@keeco/harness';
import { ToolCallId } from '@keeco/harness/runtime/types';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { toolLoopReminder } from '@keeco/harness';
import { personalTodoTools } from '@keeco/plugins/todos';
import { finishRefusal } from '../packages/execution-plane/src/harness/conditional-finish.js';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor
} from './fixtures/dsh-run-path/helpers.js';

const until = '2027-03-01T10:00:00Z';
const batch = (...calls: [id: string, name: string, args?: object][]) => ({
  toolCalls: calls.map(([id, name, args = {}]) => ({ id, name, arguments: JSON.stringify(args) }))
});
const model = (at: number, result: object) =>
  ({
    runId: 'run',
    callId: `model-${at}`,
    kind: 'model',
    providerOrTool: 'fixture',
    dispatchState: 'completed',
    intentRecordedAt: new Date(at).toISOString(),
    receipt: { outcome: 'succeeded', result }
  }) as unknown as CallCorrelationRecord;
const tool = (id: string, name: string, over: object = {}, result: object = {}) =>
  ({
    runId: 'run',
    callId: `tool:${id}`,
    kind: 'tool',
    providerOrTool: name,
    dispatchState: 'completed',
    intent: { sideEffect: name === 'move' ? 'idempotent' : 'none', arguments: {} },
    receipt: {
      outcome: 'succeeded',
      result: {
        isError: false,
        value: { event: { endsAt: '2027-03-01T18:00:00+08:00', guests: 3 } },
        verification: { outcome: 'verified' },
        ...result
      }
    },
    ...over
  }) as unknown as CallCorrelationRecord;
const finish = (...expected: object[]) => ({
  status: 'completed',
  summary: '已改期。',
  ifVerified: { expect: expected }
});
const judge = (
  calls: CallCorrelationRecord[],
  over: Partial<Parameters<typeof finishRefusal>[0]> = {}
) =>
  finishRefusal({
    runId: 'run',
    calls,
    callId: 'finish',
    args: finish(),
    settles: () => true,
    interrupted: false,
    ...over
  });
const together = model(2, batch(['write', 'move'], ['finish', 'agent.finish']));
const plan = (status: string) => [
  model(1, batch(['plan', 'agent.plan', { steps: [{ text: '改期', status }] }])),
  tool('plan', 'agent.plan', {}, { value: { steps: [{ text: '改期', status }] } })
];

it('voids even a standalone finish if the user has added new requirements', () => {
  expect(
    judge([model(1, batch(['finish', 'agent.finish']))], {
      args: { status: 'completed', summary: 'done' },
      interrupted: true
    })
  ).toMatchObject({ outcome: 'cancelled', result: { isError: true } });
});

it('accepts a finish only after one verified write that leaves nothing open', () => {
  const written = [together, tool('write', 'move')];
  expect(judge(written)).toBeUndefined();
  expect(judge([...plan('completed'), ...written])).toBeUndefined();
  expect(
    judge(written, {
      args: finish(
        { field: 'event.endsAt', is: 'atMost', value: until },
        { field: 'event.guests', is: 'equal', value: 3 }
      )
    })
  ).toBeUndefined();
});

const unknown = { verification: { outcome: 'unknown', problems: ['unreadable'] } };
it.each<[string, CallCorrelationRecord[], Parameters<typeof judge>[1], string]>([
  [
    'a failed write',
    [
      together,
      tool('write', 'move', { receipt: { outcome: 'failed', result: { isError: true } } })
    ],
    {},
    'did not take effect'
  ],
  [
    'an unknown outcome',
    [
      together,
      tool('write', 'move', { receipt: { outcome: 'external-unknown', result: { isError: true } } })
    ],
    {},
    'Not verified: the outcome of the write is unknown'
  ],
  [
    'a different read-back',
    [
      together,
      tool('write', 'move', {}, { verification: { outcome: 'incomplete', problems: ['x'] } })
    ],
    {},
    'does not show what was asked'
  ],
  ['an unreadable result', [together, tool('write', 'move', {}, unknown)], {}, 'Not verified'],
  [
    'a read claiming a verified result',
    [model(2, batch(['read', 'read'], ['finish', 'agent.finish'])), tool('read', 'read')],
    {},
    'Not verified'
  ],
  [
    'a receipt for another operation',
    [together, tool('write', 'other', { intent: { sideEffect: 'idempotent' } })],
    {},
    'Not verified'
  ],
  [
    'an operation without a full check',
    [together, tool('write', 'move')],
    { settles: () => false },
    'Not verified'
  ],
  [
    'an unfinished plan',
    [...plan('in_progress'), together, tool('write', 'move')],
    {},
    'unfinished steps'
  ],
  ['new user input', [together, tool('write', 'move')], { interrupted: true }, 'user has added'],
  [
    'an unresolved earlier call',
    [
      tool('old', 'read', { dispatchState: 'in-flight', receipt: undefined }),
      together,
      tool('write', 'move')
    ],
    {},
    'no known outcome'
  ],
  [
    'an earlier write or delegation',
    [tool('old', 'move'), together, tool('write', 'move')],
    {},
    'already made another change'
  ],
  [
    'a limit that does not hold',
    [together, tool('write', 'move')],
    { args: finish({ field: 'event.guests', is: 'atMost', value: 2 }) },
    'event.guests is 3'
  ],
  [
    'a limit that cannot be compared',
    [together, tool('write', 'move')],
    { args: finish({ field: 'event.room', is: 'equal', value: 'A' }) },
    'Not verified: event.room'
  ]
])('voids a finish after %s', (_case, calls, over, reason) => {
  const voided = judge(calls, over);
  expect(voided).toMatchObject({
    outcome: 'cancelled',
    result: { isError: true, error: { info: { code: 'finish_condition_unmet' } } }
  });
  expect(voided!.result.error.message).toContain(reason);
});

it.each([
  ['without its write', [['finish', 'agent.finish']]],
  [
    'before the write',
    [
      ['finish', 'agent.finish'],
      ['write', 'move']
    ]
  ],
  [
    'with two writes',
    [
      ['write', 'move'],
      ['other', 'move'],
      ['finish', 'agent.finish']
    ]
  ],
  [
    'with a plan update',
    [
      ['plan', 'agent.plan'],
      ['finish', 'agent.finish']
    ]
  ]
] as [string, [string, string][]][])('refuses a finish %s', (_case, calls) => {
  expect(judge([model(1, batch(...calls)), tool('write', 'move')])).toMatchObject({
    outcome: 'failed',
    result: { error: { info: { code: 'finalization_batch_invalid' } } }
  });
});

it('keeps refusing work beside a finish without a condition', () => {
  expect(
    judge([together, tool('write', 'move')], { args: { status: 'completed', summary: '好了' } })
  ).toMatchObject({ result: { error: { info: { code: 'finalization_batch_invalid' } } } });
});

it('counts a finish voided again without new facts toward the stop limit', () => {
  const first = judge([together, tool('write', 'move', {}, unknown)])!;
  const again = judge([
    model(1, batch(['w1', 'move'], ['f1', 'agent.finish'])),
    tool('f1', 'agent.finish', { receipt: { outcome: 'cancelled', result: first.result } }),
    together,
    tool('write', 'move', {}, unknown)
  ])!;
  expect(again.result.error.info?.code).toBe('finish_condition_repeated');
  const steps = (code: string) =>
    [1, 2, 3, 4].flatMap((step) => [
      {
        type: 'assistant/message',
        time: step,
        data: {
          message: {
            content: ['w', 'f'].map((id) => ({
              type: 'tool-call',
              id: id + step,
              name: id,
              arguments: `{"step":${step}}`
            }))
          }
        }
      },
      ...['w', 'f'].map((id) => ({
        type: 'tool/result',
        time: step,
        data: {
          message: { toolCallId: ToolCallId(id + step), content: [], isError: id === 'f' },
          ...(id === 'f' ? { error: { name: 'FinishRefused', code } } : {})
        }
      }))
    ]) as unknown as SessionEvent[];
  expect(toolLoopReminder(steps('finish_condition_unmet'))).toBeNull();
  expect(toolLoopReminder(steps('finish_condition_repeated'))).toContain('has failed');
});

async function session() {
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  Object.defineProperty(ledger, 'toolReceiptRecoveryProtocol', { value: 'native-tool-receipt-v1' });
  Object.defineProperty(ledger, 'toolBatchRecoveryProtocol', { value: 'native-tool-batch-v1' });
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'finish-test' });
  const [runId, runtimeSessionId, publicationId] = [newEntityId(), newEntityId(), newEntityId()];
  ledger.seedRun(runId);
  const generation = await host.mount({
    role: 'api',
    ownerId: 'finish-test',
    publicationId,
    entries: [{ id: 'persistence', name: 'finish-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        ['finish-persistence', createMemoryPersistencePlugin('finish-persistence', [], table)]
      ])
    )
  });
  const context = generation.internalContext();
  context.provide('approval', {
    check: async () => ({ kind: 'allow' as const }),
    request: async () => {
      throw new Error('No approval interaction expected');
    }
  });
  const write = vi.fn(async () => ({ hour: 11, readBack: { unexpected: [] } }));
  const beforeFinish = vi.fn(async () => {});
  const tools = context.get('tools') as ToolRuntime;
  tools.register({
    name: 'move',
    description: 'Move the meeting',
    sideEffect: 'idempotent',
    parameters: { type: 'object', properties: { hour: { type: 'number' } } },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      verify: { hour: 'hour' },
      settles: () => true
    },
    execute: write
  });
  for (const definition of defineNativeToolDefinitions({
    specs: [
      {
        id: 'agent.finish',
        description: 'Finish',
        schema: {
          type: 'object',
          properties: {
            status: { type: 'string' },
            summary: { type: 'string' },
            ifVerified: { type: 'object' }
          }
        },
        sideEffect: 'none'
      }
    ],
    runFor: async () => ({ id: runId }) as never,
    invoke: async (_id, args) => {
      await beforeFinish();
      return args;
    }
  }))
    tools.register(definition);
  const requests: ModelGenerateRequest[] = [];
  host.registerGovernedRoutes({
    routes: { governed: { name: 'finish fixture' } },
    clientFor: () => ({
      id: 'finish-fixture',
      generate: async (request) => {
        requests.push(request);
        return requests.length === 1
          ? {
              content: null,
              ...batch(['write', 'move', { hour: 11 }], ['finish', 'agent.finish', finish()])
            }
          : { content: '看过结果后的答复', toolCalls: [] };
      }
    }),
    resolveInvocation: async (input) => {
      const ownership = await ledger.resolveRunForSession(input.sessionId!);
      return ownership ? invocationFor(ownership, input.callId) : null;
    }
  });
  const start = {
    ownership: {
      tenantId: newEntityId(),
      conversationId: newEntityId(),
      runId,
      runtimeSessionId,
      publicationId,
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'governed', model: 'fixture' },
    resume: false
  };
  let orchestrator = new AgentRunOrchestrator({ bootstrap: host, ledger });
  return {
    ledger,
    runId,
    write,
    beforeFinish,
    requests,
    open: async (resume = false) => {
      if (resume) {
        await orchestrator.dispose();
        orchestrator = new AgentRunOrchestrator({ bootstrap: host, ledger });
      }
      const selected = await orchestrator.selectOrCreate({ ...start, resume });
      if (selected.path !== 'bridge') throw Error('bridge expected');
      return selected.run;
    },
    say: (text: string, mode?: 'steer') => orchestrator.deliver(runId, newEntityId(), text, mode),
    finishReceipt: async () =>
      (await ledger.loadCorrelations(runId, ['tool:finish'])).find(
        (call) => call.callId === 'tool:finish'
      )?.receipt,
    close: async () => {
      await orchestrator.dispose();
      await host.close();
    }
  };
}

it.each([false, true])(
  'ends with the request that made the change unless the user speaks meanwhile (%s)',
  async (interrupted) => {
    const h = await session();
    try {
      const run = await h.open();
      if (interrupted)
        h.write.mockImplementationOnce(async () => {
          await h.say('顺便通知大家', 'steer');
          return { hour: 11, readBack: { unexpected: [] } };
        });
      await h.say('改到十一点');
      await run.whenIdle();
      expect(h.write).toHaveBeenCalledTimes(1);
      expect(h.requests).toHaveLength(interrupted ? 2 : 1);
      expect(await h.finishReceipt()).toMatchObject({
        outcome: interrupted ? 'cancelled' : 'succeeded'
      });
      if (interrupted) expect(JSON.stringify(h.requests[1])).toMatch(/was voided.*顺便通知大家/s);
    } finally {
      await h.close();
    }
  }
);

it('voids a finish when the user steers during verification and never repeats the write', async () => {
  const h = await session();
  try {
    const run = await h.open();
    h.beforeFinish.mockImplementationOnce(async () => {
      await h.say('别发通知，先核对时间', 'steer');
    });
    await h.say('改到十一点');
    await run.whenIdle();
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(await h.finishReceipt()).toMatchObject({
      outcome: 'cancelled',
      result: { isError: true, error: { info: { code: 'TOOL_INPUT_CHANGED' } } }
    });
    expect(h.requests).toHaveLength(2);
    expect(JSON.stringify(h.requests[1])).toContain('别发通知，先核对时间');
  } finally {
    await h.close();
  }
});

it('replays a pre-dispatch refusal and adopts the correction after a lost receipt acknowledgement', async () => {
  const h = await session();
  const begin = h.ledger.beginDispatch.bind(h.ledger);
  const record = h.ledger.recordReceipt.bind(h.ledger);
  const intercept = vi.spyOn(h.ledger, 'beginDispatch').mockImplementation(async (input) => {
    if (input.callId === 'tool:write' && input.toolProposalSeq !== undefined)
      await h.ledger.recordRunInput({
        runId: h.runId,
        inputId: newEntityId(),
        content: '先不要改期',
        deliveryBoundary: 'tool'
      });
    return begin(input);
  });
  const lost = vi.spyOn(h.ledger, 'recordReceipt').mockImplementation(async (call, receipt) => {
    await record(call, receipt);
    if (call.callId === 'tool:write') throw new Error('process stopped');
  });
  try {
    const run = await h.open();
    await h.say('改到十一点');
    await run.whenIdle();
    const [write] = await h.ledger.loadCorrelations(h.runId, ['tool:write']);
    expect(write).toMatchObject({
      intent: { notDispatched: true },
      receipt: { outcome: 'failed' }
    });
    intercept.mockRestore();
    lost.mockRestore();
    const resumed = await h.open(true);
    await resumed.whenIdle();
    expect(h.write).not.toHaveBeenCalled();
    expect(JSON.stringify(h.requests.at(-1)?.transcript)).toContain('先不要改期');
    expect((await h.ledger.loadCorrelations(h.runId, ['tool:write']))[0]).toEqual(write);
  } finally {
    intercept.mockRestore();
    lost.mockRestore();
    await h.close();
  }
});

it.each([false, true])(
  'settles after an interruption without writing again, unless the user has spoken since (%s)',
  async (spoken) => {
    const h = await session();
    const record = h.ledger.recordReceipt.bind(h.ledger);
    const spy = vi.spyOn(h.ledger, 'recordReceipt').mockImplementation(async (call, receipt) => {
      await record(call, receipt);
      // The write is recorded, and the process is gone before the finish starts.
      if (call.callId === 'tool:write')
        throw Object.assign(new Error('process gone'), { code: 'ECONNRESET' });
    });
    try {
      const run = await h.open();
      await h.say('改到十一点');
      await run.whenIdle();
      expect(h.requests).toHaveLength(1);
      expect(await h.finishReceipt()).toBeUndefined();
      spy.mockRestore();
      if (spoken)
        await h.ledger.recordRunInput({
          runId: h.runId,
          inputId: newEntityId(),
          content: '顺便通知大家',
          deliveryBoundary: 'tool'
        });
      const resumed = await h.open(true);
      await resumed.whenIdle();
      expect(h.write).toHaveBeenCalledTimes(1);
      expect(await h.finishReceipt()).toMatchObject({
        outcome: spoken ? 'cancelled' : 'succeeded'
      });
      expect(h.requests).toHaveLength(spoken ? 2 : 1);
      if (spoken) expect(JSON.stringify(h.requests[1])).toMatch(/was voided.*顺便通知大家/s);
      expect((await h.ledger.loadRunInputs(h.runId)).every((row) => row.processedAt)).toBe(true);
    } finally {
      spy.mockRestore();
      await h.close();
    }
  }
);

it('lets one local update settle only if every effect can be read back', () => {
  const rule = (destination?: string) =>
    personalTodoTools(undefined as never, undefined as never, destination).find(
      (tool) => tool.id === 'todos.update'
    )!.settles;
  const settles = rule()!;
  const item = { details: { recurrence: null } };
  const stored = { todos: [item, item] };
  const pair = { updates: [{}, {}] };
  expect(settles(pair, stored)).toBe(true);
  expect(settles(pair, { todos: [item] })).toBe(false);
  expect(settles(pair, { todos: [item, { ...item, inSeries: true }] })).toBe(false);
  expect(
    settles(pair, { todos: [item, { details: { recurrence: { frequency: 'weekly' } } }] })
  ).toBe(false);
  for (const unseen of [
    { repeatScope: 'future' },
    { comment: '备注' },
    { details: { recurrence: null } }
  ])
    expect(settles({ updates: [{}, unseen] }, stored)).toBe(false);
  expect(rule('网页个人待办')).toBeUndefined();
});
