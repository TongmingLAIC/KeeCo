import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { permissionControl } from '@keeco/plugins/permission-control';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  AgentRunOrchestrator,
  HarnessBootstrap,
  type RunToolApprovalPolicy
} from '@keeco/execution-plane';
import {
  SqliteRunStore,
  type ModelClient,
  type ModelGenerateRequest,
  type ModelResponse
} from '@keeco/agent-runtime';
import {
  reviewDelivery,
  type BridgedToolApprovalRecord,
  type RunToolApprovalPort
} from '@keeco/harness';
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
  let killAfterReceipt: string | undefined;
  let stored: SessionEvent[] | undefined;
  let deadFence: string | undefined;
  const kill = () => {
    stored = structuredClone(table.peek(sessionId)!);
    deadFence = ledger.claimFacts(sessionId)!.fence;
  };
  const record = ledger.recordReceipt.bind(ledger);
  vi.spyOn(ledger, 'recordReceipt').mockImplementation(async (row, receipt) => {
    if (row.writerFence === deadFence) throw new Error('fixture: the process is gone');
    const result = await record(row, receipt);
    if (killAfterReceipt && row.callId === `tool:call-${killAfterReceipt}`) {
      killAfterReceipt = undefined;
      kill();
      throw new Error('fixture: the process is gone');
    }
    return result;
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
    killAfterReceipt: (name: string) => (killAfterReceipt = name),
    async begin() {
      const run = await open(false);
      void orchestrator.deliver(runId, 'input', 'Finish the report').catch(() => undefined);
      return run;
    },
    async restart(killNextIn?: string, mutateStored?: (events: SessionEvent[]) => void) {
      await until(() => stored !== undefined || requests.length > 0);
      await orchestrator.dispose().catch(() => undefined);
      if (stored) {
        mutateStored?.(stored);
        table.ensure(sessionId).splice(0, Infinity, ...stored);
      }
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
    events: () => table.ensure(sessionId),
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

it('refuses interruption recovery when a non-dispatch proof cites an unrelated earlier model call', async () => {
  // Step 1 completes `read`; step 2 calls `send` + `save` where `send` settles
  // and the host dies before `save` starts. Process 2 writes `TOOL_NOT_STARTED`
  // for `save` citing step 2's model call, then dies before step 3 starts.
  const f = await world(
    () => calls('read'),
    () => calls('send', 'save'),
    (request) => {
      f.kill();
      return forever(request);
    }
  );
  // Stop Process 1 after `send` records its receipt, before `save` starts.
  f.killAfterReceipt('send');
  await f.begin();
  await until(f.isKilled);
  // Process 2 recovers step 2 (`send` receipt + `save` unstarted -> writes
  // `notDispatched` proof citing step 2's model call), then dies in step 3's model request.
  await f.restart();
  await until(f.isKilled);
  const models = f.models();
  expect(models.length).toBeGreaterThanOrEqual(2);
  const step1Model = models[0]!;
  const step2Model = models[1]!;
  expect(step1Model.callId).not.toBe(step2Model.callId);
  // Tamper step 2's `notDispatched` proof to cite step 1's valid (modelCallId, requestDigest)
  // in the persisted log snapshot that Process 3 restores, forcing interruption recovery
  // to reject the cross-step provenance mismatch.
  await expect(
    f.restart(undefined, (storedEvents) => {
      const unstarted = storedEvents.find(
        (event) =>
          event.type === 'tool/result' &&
          event.data.message.source.callId === 'call-save' &&
          event.data.notDispatched
      );
      expect(unstarted).toBeDefined();
      if (unstarted?.type !== 'tool/result' || !unstarted.data.notDispatched)
        throw new Error('expected unstarted tool/result with notDispatched proof');
      expect(unstarted.data.notDispatched.modelCallId).toBe(step2Model.callId);
      (unstarted.data.notDispatched as { modelCallId: string; requestDigest: string }).modelCallId =
        step1Model.callId;
      (
        unstarted.data.notDispatched as { modelCallId: string; requestDigest: string }
      ).requestDigest = step1Model.modelInput!.requestDigest;
    })
  ).rejects.toThrow('input_reconciliation_required');
});

it('refuses interruption recovery when a non-dispatch proof contradicts a recorded tool correlation', async () => {
  const f = await world(
    () => calls('send'),
    (request) => {
      f.kill();
      return forever(request);
    }
  );
  await f.begin();
  await until(f.isKilled);
  const step1Model = f.models()[0]!;
  expect(f.receipt('send')?.outcome).toBe('succeeded');
  await expect(
    f.restart(undefined, (storedEvents) => {
      const sendResult = storedEvents.find(
        (event) => event.type === 'tool/result' && event.data.message.source.callId === 'call-send'
      );
      if (sendResult?.type !== 'tool/result') throw new Error('expected call-send tool/result');
      sendResult.data = {
        ...sendResult.data,
        message: { ...sendResult.data.message, isError: true },
        error: { name: 'ToolNotStarted', code: 'TOOL_NOT_STARTED' },
        notDispatched: {
          version: 'native-unstarted-tool-v1',
          modelCallId: step1Model.callId,
          requestDigest: step1Model.modelInput!.requestDigest
        },
        continuation: {
          version: 'native-tool-consumption-v1',
          contextIds: [],
          concludesTurn: false
        }
      };
    })
  ).rejects.toThrow('input_reconciliation_required');
});

function createMemoryApprovalPort(): {
  port: RunToolApprovalPort;
  records: Map<string, BridgedToolApprovalRecord>;
  decide: (runId: string, callId: string, decision: 'approved' | 'rejected') => Promise<void>;
} {
  const records = new Map<string, BridgedToolApprovalRecord>();
  const waiters = new Map<string, Set<() => void>>();
  const keyOf = (runId: string, callId: string) => `${runId}:${callId}`;
  const notify = (key: string) => {
    for (const wake of [...(waiters.get(key) ?? [])]) wake();
  };
  const port: RunToolApprovalPort = {
    async recordPendingApproval(input) {
      const key = keyOf(input.runId, input.callId);
      const existing = records.get(key);
      if (existing) {
        if (existing.argumentsDigest !== input.argumentsDigest)
          return { outcome: 'refused', reason: 'digest-mismatch' };
        if (existing.status === 'pending') return { outcome: 'resumed', record: existing };
        return { outcome: 'replay', record: existing };
      }
      const record: BridgedToolApprovalRecord = {
        runId: input.runId,
        runtimeSessionId: input.runtimeSessionId,
        callId: input.callId,
        toolName: input.toolName,
        argumentsDigest: input.argumentsDigest,
        argumentsJson: input.argumentsJson,
        ...(input.explanation !== undefined ? { explanation: input.explanation } : {}),
        status: 'pending',
        writerFence: input.writerFence,
        requestedAt: new Date().toISOString(),
        expiresAt: input.expiresAt.toISOString(),
        decidedAt: null,
        decidedBy: null
      };
      records.set(key, record);
      return { outcome: 'recorded', record };
    },
    async awaitApproval(runId, callId, signal) {
      const key = keyOf(runId, callId);
      while (true) {
        if (signal.aborted) return 'cancelled';
        const row = records.get(key);
        if (!row) return 'cancelled';
        if (row.status === 'approved') return 'approved';
        if (row.status === 'rejected') return 'rejected';
        if (row.status === 'cancelled') return 'cancelled';
        await new Promise<void>((resolve) => {
          const set = waiters.get(key) ?? new Set();
          waiters.set(key, set);
          const done = () => {
            set.delete(done);
            signal.removeEventListener('abort', done);
            resolve();
          };
          set.add(done);
          signal.addEventListener('abort', done, { once: true });
        });
      }
    },
    async decideApproval(input) {
      const key = keyOf(input.runId, input.callId);
      const existing = records.get(key);
      if (!existing) return { outcome: 'refused', reason: 'not-found' };
      if (existing.status !== 'pending') return { outcome: 'refused', reason: 'not-pending' };
      if (input.requestDigest !== existing.argumentsDigest)
        return { outcome: 'refused', reason: 'digest-mismatch' };
      const updated: BridgedToolApprovalRecord = {
        ...existing,
        status: input.decision,
        decidedAt: input.now.toISOString(),
        decidedBy: input.decidedBy
      };
      records.set(key, updated);
      notify(key);
      return { outcome: 'decided', record: updated };
    },
    async listApprovals(runId) {
      return [...records.values()].filter((row) => row.runId === runId);
    },
    async cancelPendingApprovals(runId) {
      let count = 0;
      for (const [key, row] of records) {
        if (row.runId !== runId || row.status !== 'pending') continue;
        records.set(key, { ...row, status: 'cancelled', decidedAt: new Date().toISOString() });
        notify(key);
        count++;
      }
      return count;
    }
  };
  return {
    port,
    records,
    async decide(runId, callId, decision) {
      const row = records.get(keyOf(runId, callId));
      if (!row) throw new Error(`missing approval ${runId}:${callId}`);
      const res = await port.decideApproval({
        runId,
        callId,
        decision,
        requestDigest: row.argumentsDigest,
        decidedBy: 'user:tester',
        now: new Date()
      });
      if (res.outcome !== 'decided') throw new Error(`unexpected decide outcome: ${res.outcome}`);
    }
  };
}

async function approvalWorld(policyRef: { current: RunToolApprovalPolicy }, ...replies: Reply[]) {
  return approvalWorldWithPort(policyRef, undefined, ...replies);
}

async function approvalWorldWithPort(
  policyRef: { current: RunToolApprovalPolicy },
  portOverride: RunToolApprovalPort | undefined,
  ...replies: Reply[]
) {
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  Object.defineProperty(ledger, 'toolReceiptRecoveryProtocol', { value: 'native-tool-receipt-v1' });
  Object.defineProperty(ledger, 'toolBatchRecoveryProtocol', { value: 'native-tool-batch-v1' });
  const approvals = createMemoryApprovalPort();
  const approvalPort = portOverride ?? approvals.port;
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'approval-recovery-test' });
  const [runId, sessionId, publicationId] = [newEntityId(), newEntityId(), newEntityId()];
  ledger.seedRun(runId);
  const generation = await host.mount({
    role: 'api',
    ownerId: 'approval-recovery-test',
    publicationId,
    entries: [{ id: 'persistence', name: 'approval-recovery-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        [
          'approval-recovery-persistence',
          createMemoryPersistencePlugin('approval-recovery-persistence', [], table)
        ]
      ])
    )
  });
  const ran: string[] = [];
  let killAfterReceipt: string | undefined;
  let stored: SessionEvent[] | undefined;
  let deadFence: string | undefined;
  const kill = () => {
    stored = structuredClone(table.peek(sessionId)!);
    deadFence = ledger.claimFacts(sessionId)!.fence;
  };
  const record = ledger.recordReceipt.bind(ledger);
  vi.spyOn(ledger, 'recordReceipt').mockImplementation(async (row, receipt) => {
    if (row.writerFence === deadFence) throw new Error('fixture: the process is gone');
    const result = await record(row, receipt);
    if (killAfterReceipt && row.callId === `tool:${killAfterReceipt}`) {
      killAfterReceipt = undefined;
      kill();
      throw new Error('fixture: the process is gone');
    }
    return result;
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
        return null;
      }
    });
  const requests: ModelGenerateRequest[] = [];
  const client: ModelClient = {
    id: 'approval-recovery-fixture',
    generate: async (request) => {
      requests.push(request);
      return (replies.shift() ?? done)(request);
    }
  };
  host.registerGovernedRoutes({
    routes: { governed: { name: 'approval recovery fixture' } },
    clientFor: () => client,
    resolveInvocation: async (input) => {
      const ownership = await ledger.resolveRunForSession(input.sessionId!);
      return ownership ? invocationFor(ownership, input.callId) : null;
    }
  });
  const makeOrchestrator = () =>
    new AgentRunOrchestrator({
      bootstrap: host,
      ledger,
      approvals: { port: approvalPort, policy: (input) => policyRef.current(input) }
    });
  let orchestrator = makeOrchestrator();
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
    ledger,
    approvals,
    ran,
    requests,
    kill,
    killAfterReceipt: (callId: string) => (killAfterReceipt = callId),
    isKilled: () => stored !== undefined,
    async begin() {
      const run = await open(false);
      void orchestrator.deliver(runId, 'input', 'Execute with approval').catch(() => undefined);
      return run;
    },
    async disposeOnly() {
      await orchestrator.dispose();
    },
    async restart(mutate?: (events: SessionEvent[]) => void) {
      await orchestrator.dispose().catch(() => undefined);
      if (stored) {
        mutate?.(stored);
        table.ensure(sessionId).splice(0, Infinity, ...stored);
        stored = undefined;
      } else {
        mutate?.(table.ensure(sessionId));
      }
      orchestrator = makeOrchestrator();
      return open(true);
    },
    models: () => ledger.correlationsOf(runId).filter((call) => call.kind === 'model'),
    correlation: (callId: string) =>
      ledger.correlationsOf(runId).find((call) => call.callId === `tool:${callId}`)
  };
}

it('preserves pending approval across two consecutive host disposals without committing a failed receipt', async () => {
  const policyRef: { current: RunToolApprovalPolicy } = {
    current: async (input) =>
      input.toolName === 'send' ? { kind: 'ask', reason: 'confirm send' } : { kind: 'allow' }
  };
  const f = await approvalWorld(policyRef, () => calls('send'), done);
  await f.begin();
  await until(() => f.approvals.records.size === 1);
  // First disposal while waiting on the live approval.
  await f.disposeOnly();
  expect(f.correlation('call-send')).toBeUndefined();
  expect(f.approvals.records.get(`${f.runId}:call-send`)?.status).toBe('pending');
  // Restart #1: recovery resumes the pending approval in maintenance; dispose a SECOND time before deciding.
  await f.restart();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(f.requests).toHaveLength(1);
  await f.disposeOnly();
  expect(f.correlation('call-send')).toBeUndefined();
  expect(f.approvals.records.get(`${f.runId}:call-send`)?.status).toBe('pending');
  // Restart #2: approve now -> executes once and settles cleanly.
  const run = await f.restart();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(f.requests).toHaveLength(1);
  await f.approvals.decide(f.runId, 'call-send', 'approved');
  await run.whenIdle();
  expect(f.ran).toEqual(['send']);
  expect(f.correlation('call-send')?.receipt?.outcome).toBe('succeeded');
  expect(f.requests).toHaveLength(2);
});

it('enforces an explicit human rejection on restart even if approval policy relaxes to allow', async () => {
  const policyRef: { current: RunToolApprovalPolicy } = {
    current: async (input) =>
      input.toolName === 'send' ? { kind: 'ask', reason: 'confirm send' } : { kind: 'allow' }
  };
  const f = await approvalWorld(policyRef, () => calls('send'), done);
  await f.begin();
  await until(() => f.approvals.records.size === 1);
  await f.disposeOnly();
  await f.approvals.decide(f.runId, 'call-send', 'rejected');
  // Relax live policy to allow before restart.
  policyRef.current = async () => ({ kind: 'allow' });
  const run = await f.restart();
  await run.whenIdle();
  expect(f.ran).toEqual([]);
  const corr = f.correlation('call-send');
  expect(corr?.receipt?.outcome).toBe('failed');
  expect(corr?.intent?.notDispatched).toBe(true);
  expect(
    (corr?.receipt?.result as { error?: { info?: { code?: string } } } | undefined)?.error?.info
      ?.code
  ).toBe('TOOL_APPROVAL_REJECTED');
  expect(f.requests).toHaveLength(2);
});

it('refuses exact approval-resume recovery when an earlier step has a tampered non-dispatch proof', async () => {
  const policyRef: { current: RunToolApprovalPolicy } = {
    current: async (input) =>
      input.callId === 'call-send-step3'
        ? { kind: 'ask', reason: 'confirm step 3 send' }
        : { kind: 'allow' }
  };
  const f = await approvalWorld(
    policyRef,
    () => calls('read'),
    () => ({
      content: null,
      toolCalls: [
        { id: 'call-send-step2', name: 'send', arguments: '{}' },
        { id: 'call-save-step2', name: 'save', arguments: '{}' }
      ]
    }),
    () => ({
      content: null,
      toolCalls: [{ id: 'call-send-step3', name: 'send', arguments: '{}' }]
    }),
    done
  );
  // Step 2: kill right after send-step2 receipt so save-step2 gets TOOL_NOT_STARTED in Process 2.
  f.killAfterReceipt('call-send-step2');
  await f.begin();
  await until(f.isKilled);
  // Process 2 recovers step 2 (writing notDispatched proof for save-step2) and advances to step 3 approval.
  await f.restart();
  await until(() => f.approvals.records.has(`${f.runId}:call-send-step3`));
  await f.disposeOnly();
  const models = f.models();
  expect(models.length).toBeGreaterThanOrEqual(2);
  const step1Model = models[0]!;
  const step2Model = models[1]!;
  // Tamper step 2's notDispatched proof to cite step 1's valid model call while step 3 holds a valid pending approval.
  await expect(
    f.restart((events) => {
      const unstarted = events.find(
        (event) =>
          event.type === 'tool/result' &&
          event.data.message.source.callId === 'call-save-step2' &&
          event.data.notDispatched
      );
      if (unstarted?.type !== 'tool/result' || !unstarted.data.notDispatched)
        throw new Error('expected step 2 unstarted tool/result');
      expect(unstarted.data.notDispatched.modelCallId).toBe(step2Model.callId);
      (unstarted.data.notDispatched as { modelCallId: string; requestDigest: string }).modelCallId =
        step1Model.callId;
      (
        unstarted.data.notDispatched as { modelCallId: string; requestDigest: string }
      ).requestDigest = step1Model.modelInput!.requestDigest;
    })
  ).rejects.toThrow('input_reconciliation_required');
  expect(f.ran).toEqual(['read', 'send']);
});

it('refuses nativeInputRecoveryPlan recovery when an earlier step has a tampered non-dispatch proof', async () => {
  const f = await world(
    () => calls('read'),
    () => calls('send', 'save'),
    done
  );
  f.killAfterReceipt('send');
  await f.begin();
  await until(f.isKilled);
  // Process 2 recovers step 2 (writing notDispatched proof for `save`), prepares step 3's model call,
  // and dies right before enterModelDispatch so step 3 stays in `prepared` phase (matching nativeInputRecoveryPlan).
  const origEnter = f.ledger.enterModelDispatch.bind(f.ledger);
  vi.spyOn(f.ledger, 'enterModelDispatch').mockImplementationOnce(async () => {
    f.kill();
    throw new Error('fixture: process 2 died at prepared model boundary');
  });
  await f.restart();
  await until(f.isKilled);
  vi.mocked(f.ledger.enterModelDispatch).mockImplementation(origEnter);
  const models = f.models();
  expect(models.length).toBeGreaterThanOrEqual(3);
  const step1Model = models[0]!;
  const step2Model = models[1]!;
  expect(models[2]!.modelInput?.entry?.phase).toBe('prepared');
  // Tamper step 2's notDispatched proof to cite step 1's valid model call:
  // nativeInputRecoveryPlan / nativeRecoveryProof must refuse rather than continuing step 3.
  await expect(
    f.restart(undefined, (storedEvents) => {
      const unstarted = storedEvents.find(
        (event) =>
          event.type === 'tool/result' &&
          event.data.message.source.callId === 'call-save' &&
          event.data.notDispatched
      );
      if (unstarted?.type !== 'tool/result' || !unstarted.data.notDispatched)
        throw new Error('expected step 2 unstarted tool/result');
      expect(unstarted.data.notDispatched.modelCallId).toBe(step2Model.callId);
      (unstarted.data.notDispatched as { modelCallId: string; requestDigest: string }).modelCallId =
        step1Model.callId;
      (
        unstarted.data.notDispatched as { modelCallId: string; requestDigest: string }
      ).requestDigest = step1Model.modelInput!.requestDigest;
    })
  ).rejects.toThrow('input_reconciliation_required');
  expect(f.processed()).toBe(false);
});

it('preserves pending approval when host disposes during resumed policy check before awaitApproval', async () => {
  let inResumedPolicy = false;
  const policyRef: { current: RunToolApprovalPolicy } = {
    current: async (input) =>
      input.toolName === 'send' ? { kind: 'ask', reason: 'confirm send' } : { kind: 'allow' }
  };
  const f = await approvalWorld(policyRef, () => calls('send'), done);
  await f.begin();
  await until(() => f.approvals.records.size === 1);
  await f.disposeOnly();
  expect(f.correlation('call-send')).toBeUndefined();
  // On Restart #1, pause inside policy() before requestOne/awaitApproval runs, then dispose.
  policyRef.current = async (input) => {
    inResumedPolicy = true;
    await new Promise<void>((resolve) => {
      if (input.signal.aborted) return resolve();
      input.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { kind: 'cancel' };
  };
  await f.restart();
  await until(() => inResumedPolicy);
  await f.disposeOnly();
  expect(f.correlation('call-send')).toBeUndefined();
  expect(f.approvals.records.get(`${f.runId}:call-send`)?.status).toBe('pending');
  // Restore policy, approve, and restart: tool executes once and succeeds.
  policyRef.current = async (input) =>
    input.toolName === 'send' ? { kind: 'ask', reason: 'confirm send' } : { kind: 'allow' };
  await f.approvals.decide(f.runId, 'call-send', 'approved');
  const run = await f.restart();
  await run.whenIdle();
  expect(f.ran).toEqual(['send']);
  expect(f.correlation('call-send')?.receipt?.outcome).toBe('succeeded');
  expect(f.requests).toHaveLength(2);
});

it('honors a human rejection racing a resumed policy revision upgrade on real SQLite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-approval-recheck-'));
  const db = await SqliteDatabase.open(join(directory, 'approvals.sqlite'));
  cleanup.push(async () => {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await db.query(
    'CREATE TABLE agent_runs(id TEXT PRIMARY KEY, status TEXT, barrier TEXT, approval_policy TEXT)'
  );
  await db.query(`CREATE TABLE agent_run_tool_approvals (
    run_id TEXT NOT NULL,
    runtime_session_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    arguments_digest TEXT NOT NULL,
    arguments_json TEXT,
    reason TEXT,
    explanation TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
    writer_fence TEXT NOT NULL,
    requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT,
    policy_revision INTEGER,
    policy_side_effect TEXT
      CHECK (policy_side_effect IN ('none', 'idempotent', 'external-unknown')),
    PRIMARY KEY (run_id, call_id)
  )`);
  const port = new SqlRunToolApprovalPort(sqliteEngine(db));
  let rev = 1;
  let mode: 'always_ask' | 'on_demand' | 'full_access' = 'always_ask';
  let checks = 0;
  let runId = '';
  let humanDecisionOutcome: string | undefined;
  const change = async (revision: number, level: 'always_ask' | 'on_demand' | 'full_access') => {
    rev = revision;
    mode = level;
    await db.query('UPDATE agent_runs SET approval_policy = ? WHERE id = ?', [
      JSON.stringify({ mode, revision }),
      runId
    ]);
  };
  const policyRef: { current: RunToolApprovalPolicy } = {
    current: async (input) => {
      const verdict = await permissionControl.decide({
        mode,
        revision: rev,
        sideEffect: input.sideEffect,
        risk: 'read',
        tool: input.toolName,
        authorization: { kind: 'granted' }
      });
      if (rev > 1) {
        checks++;
        if (checks === 1) {
          await change(3, 'full_access');
        } else if (checks === 2) {
          const [card] = await port.listApprovals(runId);
          const decided = await port.decideApproval({
            runId,
            callId: card!.callId,
            requestDigest: card!.argumentsDigest,
            decidedBy: 'user:tester',
            decision: 'rejected',
            now: new Date()
          });
          humanDecisionOutcome = decided.outcome;
        }
      }
      return verdict.decision;
    }
  };
  const f = await approvalWorldWithPort(policyRef, port, () => calls('read'), done);
  runId = f.runId;
  await db.query('INSERT INTO agent_runs VALUES (?, ?, ?, ?)', [
    runId,
    'running',
    JSON.stringify({ active: false }),
    JSON.stringify({ mode, revision: rev })
  ]);
  await f.begin();
  for (let i = 0; i < 100 && (await port.listApprovals(runId)).length === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect((await port.listApprovals(runId)).length).toBe(1);
  await f.disposeOnly();
  await change(2, 'on_demand');
  const run = await f.restart();
  await run.whenIdle();
  expect(checks).toBeGreaterThanOrEqual(2);
  expect(humanDecisionOutcome).toBe('decided');
  expect((await port.listApprovals(runId))[0]?.status).toBe('rejected');
  expect(f.ran).toEqual([]);
  expect(f.correlation('call-read')).toMatchObject({
    intent: { notDispatched: true },
    receipt: {
      outcome: 'failed',
      result: {
        isError: true,
        error: { info: { name: 'ToolApprovalError', code: 'TOOL_APPROVAL_REJECTED' } }
      }
    }
  });
});

it('denies a resumed approved call when prepare() produces arguments differing from the approved digest', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-approval-digest-'));
  const db = await SqliteDatabase.open(join(directory, 'approvals.sqlite'));
  cleanup.push(async () => {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });
  await db.query(
    'CREATE TABLE agent_runs(id TEXT PRIMARY KEY, status TEXT, barrier TEXT, approval_policy TEXT)'
  );
  await db.query(`CREATE TABLE agent_run_tool_approvals (
    run_id TEXT NOT NULL,
    runtime_session_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    arguments_digest TEXT NOT NULL,
    arguments_json TEXT,
    reason TEXT,
    explanation TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
    writer_fence TEXT NOT NULL,
    requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT,
    policy_revision INTEGER,
    policy_side_effect TEXT
      CHECK (policy_side_effect IN ('none', 'idempotent', 'external-unknown')),
    PRIMARY KEY (run_id, call_id)
  )`);
  const port = new SqlRunToolApprovalPort(sqliteEngine(db));
  let preparedTime = 11;
  const ranArgs: unknown[] = [];
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  Object.defineProperty(ledger, 'toolReceiptRecoveryProtocol', { value: 'native-tool-receipt-v1' });
  Object.defineProperty(ledger, 'toolBatchRecoveryProtocol', { value: 'native-tool-batch-v1' });
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'approval-digest-test' });
  const [runId, sessionId, publicationId] = [newEntityId(), newEntityId(), newEntityId()];
  ledger.seedRun(runId);
  await db.query('INSERT INTO agent_runs VALUES (?, ?, ?, ?)', [
    runId,
    'running',
    JSON.stringify({ active: false }),
    JSON.stringify({ mode: 'always_ask', revision: 1 })
  ]);
  const generation = await host.mount({
    role: 'api',
    ownerId: 'approval-digest-test',
    publicationId,
    entries: [{ id: 'persistence', name: 'approval-digest-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        [
          'approval-digest-persistence',
          createMemoryPersistencePlugin('approval-digest-persistence', [], table)
        ]
      ])
    )
  });
  (generation.internalContext().get('tools') as ToolRuntime).register({
    name: 'schedule',
    description: 'schedule',
    sideEffect: 'external-unknown',
    parameters: {
      type: 'object',
      properties: { time: { type: 'number' } },
      additionalProperties: false
    },
    output: { schema: { type: 'null' }, render: () => [{ type: 'text', text: 'scheduled' }] },
    prepare: async () => ({ time: preparedTime }),
    execute: async (args) => {
      ranArgs.push(args);
      return null;
    }
  });
  const replies: Reply[] = [() => calls('schedule'), done];
  const client: ModelClient = {
    id: 'approval-digest-fixture',
    generate: async (request) => (replies.shift() ?? done)(request)
  };
  host.registerGovernedRoutes({
    routes: { governed: { name: 'approval digest fixture' } },
    clientFor: () => client,
    resolveInvocation: async (input) => {
      const ownership = await ledger.resolveRunForSession(input.sessionId!);
      return ownership ? invocationFor(ownership, input.callId) : null;
    }
  });
  let policyMode: 'ask' | 'allow' = 'ask';
  const makeOrchestrator = () =>
    new AgentRunOrchestrator({
      bootstrap: host,
      ledger,
      approvals: {
        port,
        policy: async () =>
          policyMode === 'ask' ? { kind: 'ask', reason: 'confirm schedule' } : { kind: 'allow' }
      }
    });
  let orchestrator = makeOrchestrator();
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
  await open(false);
  void orchestrator.deliver(runId, 'input', 'Schedule meeting').catch(() => undefined);
  for (let i = 0; i < 100 && (await port.listApprovals(runId)).length === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const [card] = await port.listApprovals(runId);
  expect(card?.argumentsJson).toBe('{"time":11}');
  await orchestrator.dispose();
  const approved = await port.decideApproval({
    runId,
    callId: card!.callId,
    requestDigest: card!.argumentsDigest,
    decidedBy: 'user:tester',
    decision: 'approved',
    now: new Date()
  });
  expect(approved.outcome).toBe('decided');
  // Restart with prepare() returning { time: 12 } instead of approved { time: 11 } and policy allowing:
  // check() must still refuse because the prepared digest no longer matches the approved row.
  preparedTime = 12;
  policyMode = 'allow';
  orchestrator = makeOrchestrator();
  const resumed = await open(true);
  await resumed.whenIdle();
  expect(ranArgs).toEqual([]);
  expect(ledger.correlationsOf(runId).find((c) => c.callId === 'tool:call-schedule')).toMatchObject(
    {
      intent: { notDispatched: true },
      receipt: { outcome: 'failed' }
    }
  );
});

it('rejects TOOL_NOT_STARTED without notDispatched when a dispatch exists and rejects altered notDispatched wording', async () => {
  const f = await world(
    () => calls('send', 'save'),
    (request) => {
      f.kill();
      return forever(request);
    }
  );
  await f.begin();
  await until(f.isKilled);
  expect(f.receipt('send')?.outcome).toBe('succeeded');

  // Case 1: TOOL_NOT_STARTED without notDispatched contradicting a recorded dispatch.
  await expect(
    f.restart(undefined, (storedEvents) => {
      const sendResult = storedEvents.find(
        (event) => event.type === 'tool/result' && event.data.message.source.callId === 'call-send'
      );
      if (sendResult?.type !== 'tool/result') throw new Error('expected call-send tool/result');
      sendResult.data = {
        ...sendResult.data,
        message: {
          ...sendResult.data.message,
          isError: true,
          content: [
            {
              type: 'text',
              text: 'This call had not started when the app stopped. Run it if it is still needed.'
            }
          ]
        },
        error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' }
      };
    })
  ).rejects.toThrow('input_reconciliation_required');

  // Case 2: Genuine notDispatched proof metadata paired with altered message content.
  const f2 = await world(
    () => calls('send', 'save'),
    (request) => {
      f2.kill();
      return forever(request);
    }
  );
  f2.killAfterReceipt('send');
  await f2.begin();
  await until(f2.isKilled);
  await f2.restart();
  await until(f2.isKilled);
  await expect(
    f2.restart(undefined, (storedEvents) => {
      const saveResult = storedEvents.find(
        (event) =>
          event.type === 'tool/result' &&
          event.data.message.source.callId === 'call-save' &&
          event.data.notDispatched
      );
      if (saveResult?.type !== 'tool/result' || !saveResult.data.notDispatched)
        throw new Error('expected call-save unstarted tool/result');
      saveResult.data = {
        ...saveResult.data,
        message: {
          ...saveResult.data.message,
          content: [{ type: 'text', text: 'tampered unstarted wording' }]
        }
      };
    })
  ).rejects.toThrow('input_reconciliation_required');
});

it('resumes an expired (cancelled) approval through approval-resume with a durable denied receipt instead of TOOL_NOT_STARTED', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-expired-approval-'));
  const db = await SqliteDatabase.open(join(dir, 'approvals.sqlite'));
  cleanup.push(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await db.query(
    'CREATE TABLE agent_runs(id TEXT PRIMARY KEY, status TEXT, barrier TEXT, approval_policy TEXT)'
  );
  await db.query(`CREATE TABLE agent_run_tool_approvals (
    run_id TEXT NOT NULL,
    runtime_session_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    arguments_digest TEXT NOT NULL,
    arguments_json TEXT,
    reason TEXT,
    explanation TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
    writer_fence TEXT NOT NULL,
    requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT,
    policy_revision INTEGER,
    policy_side_effect TEXT
      CHECK (policy_side_effect IN ('none', 'idempotent', 'external-unknown')),
    PRIMARY KEY (run_id, call_id)
  )`);
  let nowMs = Date.now();
  const port = new SqlRunToolApprovalPort(sqliteEngine(db), {
    now: () => new Date(nowMs)
  });
  let executed = 0;
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  Object.defineProperty(ledger, 'toolReceiptRecoveryProtocol', { value: 'native-tool-receipt-v1' });
  Object.defineProperty(ledger, 'toolBatchRecoveryProtocol', { value: 'native-tool-batch-v1' });
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'expired-approval-test' });
  const [runId, sessionId, publicationId] = [newEntityId(), newEntityId(), newEntityId()];
  ledger.seedRun(runId);
  await db.query('INSERT INTO agent_runs VALUES (?, ?, ?, ?)', [
    runId,
    'running',
    JSON.stringify({ active: false }),
    JSON.stringify({ mode: 'always_ask', revision: 1 })
  ]);
  const generation = await host.mount({
    role: 'api',
    ownerId: 'expired-approval-test',
    publicationId,
    entries: [{ id: 'persistence', name: 'expired-approval-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        [
          'expired-approval-persistence',
          createMemoryPersistencePlugin('expired-approval-persistence', [], table)
        ]
      ])
    )
  });
  (generation.internalContext().get('tools') as ToolRuntime).register({
    name: 'protected_read',
    description: 'protected_read',
    sideEffect: 'none',
    parameters: { type: 'object', additionalProperties: false },
    output: { schema: { type: 'null' }, render: () => [{ type: 'text', text: 'ok' }] },
    execute: async () => {
      executed += 1;
      return null;
    }
  });
  const replies: Reply[] = [() => calls('protected_read'), done];
  const client: ModelClient = {
    id: 'expired-approval-fixture',
    generate: async (request) => (replies.shift() ?? done)(request)
  };
  host.registerGovernedRoutes({
    routes: { governed: { name: 'expired approval fixture' } },
    clientFor: () => client,
    resolveInvocation: async (input) => {
      const ownership = await ledger.resolveRunForSession(input.sessionId!);
      return ownership ? invocationFor(ownership, input.callId) : null;
    }
  });
  const makeOrchestrator = () =>
    new AgentRunOrchestrator({
      bootstrap: host,
      ledger,
      approvals: {
        port,
        policy: async () => ({ kind: 'ask', reason: 'confirm protected_read' })
      }
    });
  let orchestrator = makeOrchestrator();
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
        createdAt: new Date(nowMs).toISOString()
      },
      agentOptions: { provider: 'governed', model: 'fixture' },
      resume
    });
    if (selected.path !== 'bridge') throw new Error('expected bridge');
    return selected.run;
  };
  await open(false);
  void orchestrator.deliver(runId, 'input', 'Read memory').catch(() => undefined);
  for (let i = 0; i < 100 && (await port.listApprovals(runId)).length === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  await orchestrator.dispose();

  // Advance clock past expiresAt so listApprovals projects status === 'cancelled'.
  nowMs += 60 * 60 * 1000;
  expect((await port.listApprovals(runId))[0]?.status).toBe('cancelled');

  orchestrator = makeOrchestrator();
  const resumed = await open(true);
  await resumed.whenIdle();
  expect(executed).toBe(0);
  expect(
    ledger.correlationsOf(runId).find((c) => c.callId === 'tool:call-protected_read')
  ).toMatchObject({
    dispatchState: 'completed',
    intent: { notDispatched: true },
    receipt: { outcome: 'failed' }
  });
  const storedResults = table
    .ensure(sessionId)
    .filter(
      (event): event is Extract<SessionEvent, { type: 'tool/result' }> =>
        event.type === 'tool/result' && event.data.message.source.callId === 'call-protected_read'
    );
  expect(storedResults).toHaveLength(1);
  expect(storedResults[0]!.data.error?.code).not.toBe('TOOL_NOT_STARTED');
});

it('readNativeToolFailure returns cancelled native read interruption receipts from SQLite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-cancelled-failure-'));
  const db = await SqliteDatabase.open(join(dir, 'runs.sqlite'));
  cleanup.push(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const store = await SqliteRunStore.open(db);
  const runId = newEntityId();
  const now = new Date('2026-12-27T00:00:00.000Z');
  const submitted = await store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: newEntityId(),
    workspaceId: 'ws-1',
    authority: 'local',
    executionKind: 'harness',
    idempotencyKey: `idem-${runId}`,
    idempotencyDigest: `digest-${runId}`,
    prompt: 'read prefs',
    tools: [],
    budget: {
      maxCalls: 4,
      maxAttemptsPerCall: 2,
      runDeadlineMs: 60_000
    },
    binding: null,
    principal: null,
    history: null,
    now
  });
  expect(submitted.outcome).toBe('created');
  await db.query(
    `INSERT INTO agent_call_correlations (run_id, call_id, attempt_id, provider_or_tool, kind, dispatch_state, intent, intent_recorded_at, receipt, receipt_recorded_at)
     VALUES (?, ?, ?, 'memory.read', 'tool', 'completed', ?, '2026-12-27T00:00:00.000Z', ?, '2026-12-27T00:00:01.000Z')`,
    [
      runId,
      'tool:read-1',
      'attempt:read-1',
      JSON.stringify({ arguments: { key: 'prefs' } }),
      JSON.stringify({
        outcome: 'cancelled',
        reason: 'host_interrupted',
        toolResultVersion: 'native-tool-result-v1',
        result: {
          isError: true,
          error: {
            message: 'The app stopped during this read. It may run again.',
            info: { name: 'AbortError', code: 'ABORTED' }
          },
          content: [{ type: 'text', text: 'The app stopped during this read. It may run again.' }]
        }
      })
    ]
  );
  expect(await store.readNativeToolFailure(runId, 'read-1')).toEqual({
    callId: 'tool:read-1',
    tool: 'memory.read',
    arguments: { content: JSON.stringify({ key: 'prefs' }), encoding: 'stored-json' },
    failureInfo: { name: 'AbortError', code: 'ABORTED' },
    result: {
      content: 'The app stopped during this read. It may run again.',
      encoding: 'text'
    }
  });
});

it('recovers a parallel approval alongside an in-flight sibling read without downgrading a rejected approval to TOOL_NOT_STARTED', async () => {
  const executed: string[] = [];
  let policyMode: 'ask' | 'allow' = 'ask';
  const approvals = createMemoryApprovalPort();
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  Object.defineProperty(ledger, 'toolReceiptRecoveryProtocol', { value: 'native-tool-receipt-v1' });
  Object.defineProperty(ledger, 'toolBatchRecoveryProtocol', { value: 'native-tool-batch-v1' });
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'parallel-approval-test' });
  const [runId, sessionId, publicationId] = [newEntityId(), newEntityId(), newEntityId()];
  ledger.seedRun(runId);
  const generation = await host.mount({
    role: 'api',
    ownerId: 'parallel-approval-test',
    publicationId,
    entries: [{ id: 'persistence', name: 'parallel-approval-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        [
          'parallel-approval-persistence',
          createMemoryPersistencePlugin('parallel-approval-persistence', [], table)
        ]
      ])
    )
  });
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
  const tools = generation.internalContext().get('tools') as ToolRuntime;
  tools.register({
    name: 'send',
    description: 'send',
    sideEffect: 'none',
    isConcurrencySafe: () => true,
    parameters: { type: 'object', additionalProperties: false },
    output: { schema: { type: 'null' }, render: () => [{ type: 'text', text: 'sent' }] },
    execute: async () => {
      executed.push('send');
      return null;
    }
  });
  tools.register({
    name: 'read',
    description: 'read',
    sideEffect: 'none',
    isConcurrencySafe: () => true,
    parameters: { type: 'object', additionalProperties: false },
    output: { schema: { type: 'null' }, render: () => [{ type: 'text', text: 'read-ok' }] },
    execute: async () => {
      executed.push('read');
      await until(() => approvals.records.has(`${runId}:call-send`));
      kill();
      return null;
    }
  });
  const replies: Reply[] = [() => calls('send', 'read'), done];
  const client: ModelClient = {
    id: 'parallel-approval-fixture',
    generate: async (request) => (replies.shift() ?? done)(request)
  };
  host.registerGovernedRoutes({
    routes: { governed: { name: 'parallel approval fixture' } },
    clientFor: () => client,
    resolveInvocation: async (input) => {
      const ownership = await ledger.resolveRunForSession(input.sessionId!);
      return ownership ? invocationFor(ownership, input.callId) : null;
    }
  });
  const makeOrchestrator = () =>
    new AgentRunOrchestrator({
      bootstrap: host,
      ledger,
      approvals: {
        port: approvals.port,
        policy: async (input) =>
          input.toolName === 'send' && policyMode === 'ask'
            ? { kind: 'ask', reason: 'confirm send' }
            : { kind: 'allow' }
      }
    });
  let orchestrator = makeOrchestrator();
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
  await open(false);
  void orchestrator.deliver(runId, 'input', 'Send and read').catch(() => undefined);
  await until(() => stored !== undefined);
  await orchestrator.dispose().catch(() => undefined);
  table.ensure(sessionId).splice(0, Infinity, ...stored!);
  stored = undefined;
  expect(
    ledger.correlationsOf(runId).find((c) => c.callId === 'tool:call-read')?.dispatchState
  ).toBe('in-flight');

  // Human rejects `call-send` while host is down, and live policy relaxes to allow before restart.
  await approvals.decide(runId, 'call-send', 'rejected');
  policyMode = 'allow';
  orchestrator = makeOrchestrator();
  const resumed = await open(true);
  await resumed.whenIdle();

  expect(executed).toEqual(['read']);
  expect(ledger.correlationsOf(runId).find((c) => c.callId === 'tool:call-send')).toMatchObject({
    dispatchState: 'completed',
    intent: { notDispatched: true },
    receipt: {
      outcome: 'failed',
      result: {
        isError: true,
        error: { info: { name: 'ToolApprovalError', code: 'TOOL_APPROVAL_REJECTED' } }
      }
    }
  });
  expect(ledger.correlationsOf(runId).find((c) => c.callId === 'tool:call-read')).toMatchObject({
    dispatchState: 'completed',
    receipt: { outcome: 'cancelled' }
  });
  const sendResults = table
    .ensure(sessionId)
    .filter(
      (event): event is Extract<SessionEvent, { type: 'tool/result' }> =>
        event.type === 'tool/result' && event.data.message.source.callId === 'call-send'
    );
  expect(sendResults).toHaveLength(1);
  expect(sendResults[0]!.data.error?.code).toBe('TOOL_APPROVAL_REJECTED');
});

it.each(['approved', 'rejected'] as const)(
  'recovers normally when the host dies during a subsequent model request after an %s tool approval',
  async (decision) => {
    let killModel = true;
    const policyRef: { current: RunToolApprovalPolicy } = {
      current: async (input) =>
        input.toolName === 'send' ? { kind: 'ask', reason: 'confirm send' } : { kind: 'allow' }
    };
    const f = await approvalWorld(
      policyRef,
      () => calls('send'),
      (request) => {
        if (killModel) {
          killModel = false;
          // Freeze session & fence while the second model call is in-flight.
          f.kill();
          return forever(request);
        }
        return done(request);
      },
      done
    );
    await f.begin();
    await until(() => f.approvals.records.has(`${f.runId}:call-send`));
    await f.approvals.decide(f.runId, 'call-send', decision);
    await until(f.isKilled);

    const resumed = await f.restart();
    await resumed.whenIdle();
    expect(f.models().map((call) => call.receipt?.outcome)).toEqual([
      'succeeded',
      'cancelled',
      'succeeded'
    ]);
    expect(f.ran).toEqual(decision === 'approved' ? ['send'] : []);
  }
);
