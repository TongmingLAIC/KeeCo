import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { AgentRunOrchestrator, HarnessBootstrap } from '@keeco/execution-plane';
import type { ModelClient, ModelGenerateRequest, ModelResponse } from '@keeco/agent-runtime';
import { reviewDelivery } from '@keeco/harness';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  until
} from './fixtures/dsh-run-path/helpers.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

type Reply = (request: ModelGenerateRequest) => Promise<ModelResponse> | ModelResponse;
const calls = (...names: string[]): ModelResponse => ({
  content: null,
  toolCalls: names.map((name) => ({ id: `call-${name}`, name, arguments: '{}' }))
});
const done: Reply = () => ({ content: 'done', toolCalls: [] });

/** One run whose host can be killed at any moment: the log and ledger keep only what was stored. */
async function world(...replies: Reply[]) {
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  Object.defineProperty(ledger, 'toolReceiptRecoveryProtocol', { value: 'native-tool-receipt-v1' });
  Object.defineProperty(ledger, 'toolBatchRecoveryProtocol', { value: 'native-tool-batch-v1' });
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'interruption-test' });
  const [runId, sessionId, publicationId] = [newEntityId(), newEntityId(), newEntityId()];
  ledger.seedRun(runId);
  const generation = await host.mount({
    role: 'api',
    ownerId: 'interruption-test',
    publicationId,
    entries: [{ id: 'persistence', name: 'interruption-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        [
          'interruption-persistence',
          createMemoryPersistencePlugin('interruption-persistence', [], table)
        ]
      ])
    )
  });
  generation.internalContext().provide('approval', {
    check: async () => ({ kind: 'allow' as const }),
    request: async () => {
      throw new Error('No approval interaction expected');
    }
  });
  const ran: string[] = [];
  let killIn: string | undefined;
  let stored: SessionEvent[] | undefined;
  let deadFence: string | undefined;
  const kill = () => {
    stored = structuredClone(table.peek(sessionId)!);
    deadFence = ledger.claimFacts(sessionId)!.fence;
  };
  const record = ledger.recordReceipt.bind(ledger);
  vi.spyOn(ledger, 'recordReceipt').mockImplementation(async (row, receipt) => {
    if (row.writerFence === deadFence) throw new Error('fixture: the process is gone');
    return record(row, receipt);
  });
  for (const [name, sideEffect] of [
    ['read', 'none'],
    ['save', 'idempotent'],
    ['send', 'external-unknown']
  ] as const)
    (generation.internalContext().get('tools') as ToolRuntime).register({
      name,
      description: name,
      sideEffect,
      parameters: { type: 'object', additionalProperties: false },
      output: {
        schema: { type: 'null' },
        render: () => [{ type: 'text', text: `${name} result` }]
      },
      execute: async () => {
        ran.push(name);
        if (killIn === name) kill();
        return null;
      }
    });
  const requests: ModelGenerateRequest[] = [];
  const client: ModelClient = {
    id: 'interruption-fixture',
    generate: async (request) => {
      requests.push(request);
      return (replies.shift() ?? done)(request);
    }
  };
  host.registerGovernedRoutes({
    routes: { governed: { name: 'interruption fixture' } },
    clientFor: () => client,
    resolveInvocation: async (input) => {
      const ownership = await ledger.resolveRunForSession(input.sessionId!);
      return ownership ? invocationFor(ownership, input.callId) : null;
    }
  });
  let orchestrator = new AgentRunOrchestrator({ bootstrap: host, ledger });
  cleanup.push(async () => {
    await orchestrator.dispose();
    await host.close();
  });
  const open = async (resume: boolean) => {
    const selected = await orchestrator.selectOrCreate({
      ownership: {
        tenantId: newEntityId(),
        conversationId: newEntityId(),
        runId,
        runtimeSessionId: sessionId,
        publicationId,
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'governed', model: 'fixture' },
      resume
    });
    if (selected.path !== 'bridge') throw new Error('expected bridge');
    return selected.run;
  };
  return {
    runId,
    context: generation.internalContext(),
    ledger,
    requests,
    ran,
    kill,
    killIn: (name: string) => (killIn = name),
    async begin() {
      const run = await open(false);
      void orchestrator.deliver(runId, 'input', 'Finish the report').catch(() => undefined);
      return run;
    },
    async restart(killNextIn?: string) {
      await until(() => stored !== undefined || requests.length > 0);
      await orchestrator.dispose().catch(() => undefined);
      if (stored) table.ensure(sessionId).splice(0, Infinity, ...stored);
      stored = undefined;
      killIn = killNextIn;
      orchestrator = new AgentRunOrchestrator({ bootstrap: host, ledger });
      return open(true);
    },
    isKilled: () => stored !== undefined,
    processed: () => ledger.inputState(runId, 'input').processed,
    receipt: (name: string) =>
      ledger.correlationsOf(runId).find((call) => call.callId === `tool:call-${name}`)?.receipt,
    models: () => ledger.correlationsOf(runId).filter((call) => call.kind === 'model'),
    transcript: () => JSON.stringify(requests.at(-1)!.transcript)
  };
}
const forever: Reply = (request) =>
  new Promise((_, reject) =>
    request.signal!.addEventListener('abort', () => reject(request.signal!.reason), { once: true })
  );

it.each([
  ['read', 'cancelled', 'It may run again'],
  ['save', 'cancelled', 'check the current state before running it again'],
  ['send', 'external-unknown', 'do not repeat it']
] as const)(
  'continues after the host dies during %s, without running it again',
  async (name, outcome, advice) => {
    const f = await world(() => calls(name));
    f.killIn(name);
    await f.begin();
    await until(f.isKilled);
    const run = await f.restart();
    await run.whenIdle();
    expect(f.ran).toEqual([name]);
    expect(f.receipt(name)).toMatchObject({ outcome });
    expect(f.requests).toHaveLength(2);
    expect(f.transcript()).toContain(advice);
    expect(f.processed()).toBe(true);
  }
);

it('continues after the host dies during a model request', async () => {
  const f = await world((request) => {
    f.kill();
    return forever(request);
  });
  await f.begin();
  const run = await f.restart();
  await run.whenIdle();
  expect(f.models().map((call) => call.receipt?.outcome)).toEqual(['cancelled', 'succeeded']);
  expect(f.transcript()).toContain('Finish the report');
  expect(f.processed()).toBe(true);
});

it('keeps a committed reply when the host stops during delivery review', async () => {
  const f = await world(
    () => calls('save'),
    done,
    (request) => {
      f.kill();
      return forever(request);
    }
  );
  f.context.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const last = agent.session
      .workingEvents()
      .findLast((event) => event.type === 'assistant/message' && event.data.turn === turn);
    if (last?.type !== 'assistant/message') throw new Error('missing delivery reply');
    await reviewDelivery(
      agent,
      {
        runId: f.runId,
        callId: last.data.message.id,
        summary: 'done',
        documents: [{ name: 'report.md', text: 'Report' }],
        isMaterial: () => true
      },
      signal
    );
  });
  await f.begin();
  await until(f.isKilled);
  expect(f.models()).toMatchObject([
    { receipt: { outcome: 'succeeded' } },
    { receipt: { outcome: 'succeeded', result: { text: 'done' } } },
    { dispatchState: 'in-flight', modelInput: { request: { purpose: 'tool-review' } } }
  ]);
  expect(f.processed()).toBe(false);
  const run = await f.restart();
  await run.whenIdle();
  expect(f.requests).toHaveLength(3);
  expect(f.ran).toEqual(['save']);
  expect(f.models().map((call) => call.receipt?.outcome)).toEqual([
    'succeeded',
    'succeeded',
    'cancelled'
  ]);
  const events = run.agent.session.snapshotEvents();
  expect(
    events.filter(
      (e) =>
        e.type === 'assistant/message' &&
        e.data.message.content.some((block) => block.type === 'text' && block.text === 'done')
    )
  ).toHaveLength(1);
  expect(
    events.some((e) => e.type === 'user/message' && e.data.source.kind === 'host-recovery')
  ).toBe(false);
  expect(f.processed()).toBe(true);
});

it('keeps known results beside an unknown one', async () => {
  const f = await world(() => calls('read', 'send', 'save'));
  f.killIn('send');
  await f.begin();
  await until(f.isKilled);
  const run = await f.restart();
  await run.whenIdle();
  expect(f.ran).toEqual(['read', 'send']);
  expect(f.transcript()).toContain('read result');
  expect(f.transcript()).toContain('do not repeat it');
  expect(f.transcript()).toContain('had not started');
  expect(f.processed()).toBe(true);
});

it('keeps a refused retry unsent if the host dies while recording the refusal', async () => {
  const f = await world(
    () => calls('send'),
    () => ({ content: null, toolCalls: [{ id: 'call-retry', name: 'send', arguments: '{}' }] })
  );
  const begin = f.ledger.beginDispatch.bind(f.ledger);
  vi.spyOn(f.ledger, 'beginDispatch').mockImplementation(async (input) => {
    if (input.callId !== 'tool:call-retry') return begin(input);
    if (!input.intent?.notDispatched)
      return { state: 'refused', reason: 'prior-effect-unconfirmed' };
    const result = await begin(input);
    f.kill();
    return result;
  });
  f.killIn('send');
  await f.begin();
  await until(f.isKilled);
  await f.restart();
  await until(f.isKilled);
  const resumed = await f.restart();
  await resumed.whenIdle();
  expect(f.ran).toEqual(['send']);
  expect(f.receipt('send')).toMatchObject({ outcome: 'external-unknown' });
  expect(
    f.ledger.correlationsOf(f.runId).filter((call) => call.intent?.priorEffectUnconfirmed)
  ).toMatchObject([
    {
      callId: 'tool:call-retry',
      intent: { notDispatched: true },
      receipt: { outcome: 'cancelled' }
    }
  ]);
  expect(f.transcript()).toContain('not dispatched');
});

it('recovers a later restart although an earlier outcome stayed unknown', async () => {
  const f = await world(
    () => calls('send'),
    () => calls('read')
  );
  f.killIn('send');
  await f.begin();
  await until(f.isKilled);
  await f.restart('read');
  await until(f.isKilled);
  const third = await f.restart();
  await third.whenIdle();
  expect(f.ran).toEqual(['send', 'read']);
  expect(f.processed()).toBe(true);
});

it('continues through repeated app restarts and stops at the limit', async () => {
  const f = await world(...Array.from({ length: 12 }, () => forever));
  await f.begin();
  for (let restarts = 0; restarts < 10; restarts++) {
    await until(() => f.requests.length === restarts + 1);
    await f.restart();
  }
  await until(() => f.requests.length === 11);
  await expect(f.restart()).rejects.toThrow('已中断 10 次');
  expect(f.requests).toHaveLength(11);
});

it('queues one notice when the host dies again before the next request', async () => {
  const f = await world((request) => {
    f.kill();
    return forever(request);
  });
  await f.begin();
  await until(f.isKilled);
  const begin = f.ledger.beginDispatch.bind(f.ledger);
  vi.spyOn(f.ledger, 'beginDispatch').mockImplementationOnce(async () => {
    f.kill();
    throw new Error('fixture: the process is gone');
  });
  await f.restart();
  await until(f.isKilled);
  vi.mocked(f.ledger.beginDispatch).mockImplementation(begin);
  const run = await f.restart();
  await run.whenIdle();
  expect(f.transcript().match(/The app stopped while this task was running/g)).toHaveLength(1);
  expect(f.processed()).toBe(true);
});
