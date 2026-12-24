import { ProviderHttpError } from '@keeco/model-adapters';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { HarnessBootstrap, AgentRunOrchestrator } from '@keeco/execution-plane';
import { nativeToolRecoveryPlan } from '../packages/execution-plane/src/harness/native-tool-recovery.js';
import { cancelledStreamedReadReceipt, foldInputProcessing } from '@keeco/harness';
import {
  buildExecutionBinding,
  type ModelClient,
  type ModelGenerateRequest
} from '@keeco/agent-runtime';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import type { ToolRuntime, ToolRunContext, ApprovalService } from '@keeco/harness/runtime/tools';
import { LlmDispatchBlockedError } from '@keeco/harness/runtime/models';
import { createUserMessage } from '@keeco/harness/runtime/types';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  until
} from './fixtures/dsh-run-path/helpers.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it.each(['input-record', 'input-accept', 'model-receipt', 'tool-receipt'] as const)(
  'reconciles a lost commit acknowledgement at %s without losing input or repeating effects',
  async (boundary) => {
    const f = await fixture();
    const orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
    let lost = false;
    const loseOnce = () => {
      if (lost) return;
      lost = true;
      throw Object.assign(new Error('connection lost after commit'), { code: 'ECONNRESET' });
    };
    const record = f.ledger.recordRunInput.bind(f.ledger);
    const accept = f.ledger.acceptRunInput.bind(f.ledger);
    const receipt = f.ledger.recordReceipt.bind(f.ledger);
    vi.spyOn(f.ledger, 'recordRunInput').mockImplementation(async (input) => {
      const result = await record(input);
      if (boundary === 'input-record') loseOnce();
      return result;
    });
    vi.spyOn(f.ledger, 'acceptRunInput').mockImplementation(async (input) => {
      const result = await accept(input);
      if (boundary === 'input-accept') loseOnce();
      return result;
    });
    vi.spyOn(f.ledger, 'recordReceipt').mockImplementation(async (input, result) => {
      await receipt(input, result);
      if (boundary === `${input.kind}-receipt`) loseOnce();
    });
    try {
      const selected = await orchestrator.selectOrCreate(f.start);
      if (selected.path !== 'bridge') throw Error('bridge expected');
      const inputId = newEntityId();
      expect(await orchestrator.deliver(f.runId, inputId, 'write once then continue')).toBe(true);
      await selected.run.whenIdle();
      expect(lost).toBe(true);
      expect(f.requests).toHaveLength(2);
      expect(f.effect).toHaveBeenCalledTimes(1);
      expect((await f.ledger.loadRunInputs(f.runId)).every((row) => row.processedAt)).toBe(true);
      expect(
        (await f.ledger.loadCorrelations(f.runId)).every(
          (row) => row.receipt?.outcome === 'succeeded'
        )
      ).toBe(true);
      expect(
        f.table
          .peek(f.sessionId)
          ?.filter(
            (event) =>
              event.type === 'user/message' &&
              event.data.source.kind === 'user' &&
              event.data.source.inputId === inputId
          )
      ).toHaveLength(1);
      await orchestrator.deliver(f.runId, inputId, 'write once then continue');
      await selected.run.whenIdle();
      expect(f.requests).toHaveLength(2);
      expect(f.effect).toHaveBeenCalledTimes(1);
    } finally {
      await orchestrator.dispose();
      await f.host.close();
    }
  }
);

async function fixture(approval?: ApprovalService) {
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  Object.defineProperty(ledger, 'toolReceiptRecoveryProtocol', { value: 'native-tool-receipt-v1' });
  Object.defineProperty(ledger, 'toolBatchRecoveryProtocol', { value: 'native-tool-batch-v1' });
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'continuation-test' });
  const runId = newEntityId(),
    sessionId = newEntityId(),
    publicationId = newEntityId();
  ledger.seedRun(runId);
  const generation = await host.mount({
    role: 'api',
    ownerId: 'continuation-test',
    publicationId,
    entries: [{ id: 'persistence', name: 'continuation-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        [
          'continuation-persistence',
          createMemoryPersistencePlugin('continuation-persistence', [], table)
        ]
      ])
    )
  });
  generation.internalContext().provide(
    'approval',
    approval ?? {
      check: async (execution) =>
        execution.name === 'write_once'
          ? { kind: 'allow' as const }
          : { kind: 'deny' as const, reason: 'outside continuation fixture grant' },
      request: async () => {
        throw new Error('No approval interaction expected');
      }
    }
  );
  const effect = vi.fn(async () => null);
  (generation.internalContext().get('tools') as ToolRuntime).register({
    name: 'write_once',
    description: 'Write once',
    sideEffect: 'idempotent',
    parameters: { type: 'object', additionalProperties: false },
    output: { schema: { type: 'null' }, render: () => [] },
    execute: effect
  });
  const requests: ModelGenerateRequest[] = [];
  const client: ModelClient = {
    id: 'continuation-fixture',
    generate: vi.fn(async (request) => {
      requests.push(request);
      return requests.length === 1
        ? {
            content: null,
            toolCalls: [{ id: 'completed-write', name: 'write_once', arguments: '{}' }]
          }
        : requests.length === 2
          ? {
              content: 'first half, ',
              termination: 'max-tokens' as const,
              toolCalls: [{ id: 'incomplete-write', name: 'write_once', arguments: '{' }],
              usage: { promptTokens: 10, completionTokens: 256000, totalTokens: 256010 }
            }
          : { content: 'second half.', toolCalls: [] };
    })
  };
  host.registerGovernedRoutes({
    routes: { governed: { name: 'continuation fixture' } },
    clientFor: () => client,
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
      runtimeSessionId: sessionId,
      publicationId,
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'governed', model: 'fixture' },
    resume: false
  };
  return { table, ledger, host, generation, start, runId, sessionId, effect, requests, client };
}

it.each(['pre-model', 'pre-tool'] as const)(
  'confirms a committed log flush before %s dispatch without repeating execution',
  async (boundary) => {
    const f = await fixture();
    const orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
    let lost = false;
    const detach = f.generation.internalContext().on('session/flush', async (session) => {
      if (
        lost ||
        !session
          .workingEvents()
          .some((event) => event.type === (boundary === 'pre-model' ? 'step/start' : 'tool/call'))
      )
        return;
      lost = true;
      throw Object.assign(new Error('flush committed, acknowledgement lost'), {
        code: 'ECONNRESET'
      });
    });
    try {
      const selected = await orchestrator.selectOrCreate(f.start);
      if (selected.path !== 'bridge') throw Error('bridge expected');
      await orchestrator.deliver(f.runId, newEntityId(), 'write once then continue');
      await selected.run.whenIdle();
      expect(lost).toBe(true);
      expect(f.requests).toHaveLength(2);
      expect(f.effect).toHaveBeenCalledTimes(1);
      expect((await f.ledger.loadRunInputs(f.runId))[0]?.processedAt).toBeTruthy();
    } finally {
      detach();
      await orchestrator.dispose();
      await f.host.close();
    }
  }
);

it.each(['input-accept', 'model-receipt', 'tool-receipt', 'refusal-receipt'] as const)(
  'recovers after commit confirmations are exhausted and the old holder exits at %s',
  async (boundary) => {
    const f = await fixture();
    const refused = boundary === 'refusal-receipt';
    const start = refused
      ? {
          ...f.start,
          executionGeneration: 0,
          executionBinding: buildExecutionBinding({
            sessionGuidanceVersion: 2,
            principal: {
              tenantId: f.start.ownership.tenantId,
              workspaceId: 'workspace',
              subject: { kind: 'user', id: newEntityId() },
              source: 'http-session',
              delegatedBy: null
            },
            agent: null,
            model: null,
            tools: [],
            skills: [],
            budget: { maxCalls: 20, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
            compilerVersion: 'refusal-replay-test',
            targetRequirements: {
              networkPolicy: null,
              deploymentTarget: null,
              sandboxProvider: null
            }
          })
        }
      : f.start;
    let orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
    const accept = f.ledger.acceptRunInput.bind(f.ledger);
    const receipt = f.ledger.recordReceipt.bind(f.ledger);
    const lost = () => {
      throw Object.assign(new Error('commit response unavailable'), { code: 'ECONNRESET' });
    };
    let failedCall: string | undefined;
    const acceptSpy = vi.spyOn(f.ledger, 'acceptRunInput').mockImplementation(async (input) => {
      const result = await accept(input);
      if (boundary === 'input-accept') lost();
      return result;
    });
    const receiptSpy = vi
      .spyOn(f.ledger, 'recordReceipt')
      .mockImplementation(async (record, result) => {
        await receipt(record, result);
        if (
          (refused ? record.kind === 'tool' : boundary === `${record.kind}-receipt`) &&
          (!failedCall || failedCall === record.callId)
        ) {
          failedCall = record.callId;
          lost();
        }
      });
    try {
      const selected = await orchestrator.selectOrCreate(start);
      if (selected.path !== 'bridge') throw Error('bridge expected');
      const inputId = newEntityId();
      const delivery = orchestrator.deliver(f.runId, inputId, 'write once then continue');
      if (boundary === 'input-accept') await expect(delivery).rejects.toThrow('commit response');
      else await delivery;
      await selected.run.whenIdle();
      expect((await f.ledger.loadRunInputs(f.runId))[0]?.processedAt).toBeUndefined();
      if (boundary === 'input-accept') expect(selected.run.agent.session.writesBlocked).toBe(true);
      const receipts = structuredClone(
        (await f.ledger.loadCorrelations(f.runId)).filter((row) => row.receipt)
      );
      acceptSpy.mockRestore();
      receiptSpy.mockRestore();
      await orchestrator.dispose();
      orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
      const resumed = await orchestrator.selectOrCreate({ ...start, resume: true });
      if (resumed.path !== 'bridge') throw Error('bridge expected');
      expect(resumed.run.ownership.writerFence).not.toBe(selected.run.ownership.writerFence);
      await resumed.run.whenIdle();
      expect(f.requests).toHaveLength(2);
      expect(f.effect).toHaveBeenCalledTimes(refused ? 0 : 1);
      if (refused) {
        const result = resumed.run.agent.session
          .workingEvents()
          .find((e) => e.type === 'tool/result');
        expect(result?.data.error?.code).toBe('UNKNOWN_TOOL');
        expect(receipts.find((row) => row.kind === 'tool')?.intent?.notDispatched).toBe(true);
      }
      expect((await f.ledger.loadRunInputs(f.runId)).every((row) => row.processedAt)).toBe(true);
      const after = await f.ledger.loadCorrelations(f.runId);
      for (const row of receipts)
        expect(after.find((entry) => entry.callId === row.callId)?.receipt).toEqual(row.receipt);
    } finally {
      acceptSpy.mockRestore();
      receiptSpy.mockRestore();
      await orchestrator.dispose();
      await f.host.close();
    }
  }
);

it.each(['live', 'receipt', 'assistant', 'legacy-notice', 'legacy-queued'] as const)(
  'retains partial text without dispatching more work after truncation (%s)',
  async (cut) => {
    const f = await fixture();
    let orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
    let crash: SessionEvent[] | undefined;
    let crashCallId: string | undefined;
    const recordReceipt = f.ledger.recordReceipt.bind(f.ledger);
    const receiptSpy = vi
      .spyOn(f.ledger, 'recordReceipt')
      .mockImplementation(async (input, receipt) => {
        if (input.callId === crashCallId) return;
        await recordReceipt(input, receipt);
        if (cut === 'receipt' && input.kind === 'model' && f.requests.length === 2 && !crash) {
          crash = structuredClone(f.table.peek(f.sessionId)!);
          crashCallId = input.callId;
          throw new LlmDispatchBlockedError('fixture process stop after receipt');
        }
      });
    const acknowledge =
      cut !== 'live'
        ? vi.spyOn(f.ledger, 'acknowledgeInputProcessed').mockResolvedValue(false)
        : undefined;
    const detach = f.generation.internalContext().on('session/event', (session, event) => {
      if (
        cut === 'live' ||
        cut === 'receipt' ||
        event.type !== 'assistant/message' ||
        f.requests.length !== 2
      )
        return;
      crash = structuredClone([...session.snapshotEvents()]);
      if (cut === 'legacy-notice' || cut === 'legacy-queued') {
        const notice = createUserMessage({
          source: { kind: 'output-continuation', afterMessageId: event.data.message.id },
          content: [{ type: 'text', text: 'Old synthetic continuation prompt' }]
        });
        const seq = (Number(event.seq) + 1) as typeof event.seq;
        crash.push({
          type: 'user/message',
          seq,
          time: event.time,
          data: notice,
          surfaceOp: 'append'
        });
        if (cut === 'legacy-queued')
          crash.push({
            type: 'agent/inbox/spliced',
            seq: (Number(seq) + 1) as typeof seq,
            time: event.time,
            data: { target: 'next-step', start: 0, inserted: [notice] }
          });
      }
    });
    try {
      const selected = await orchestrator.selectOrCreate(f.start);
      if (selected.path !== 'bridge') throw Error('bridge expected');
      const inputId = newEntityId();
      await orchestrator.deliver(f.runId, inputId, 'Write once, then give a long answer');
      await selected.run.whenIdle();
      let run = selected.run;
      if (cut !== 'live') {
        expect(crash).toBeDefined();
        detach();
        await orchestrator.dispose();
        acknowledge?.mockRestore();
        f.table.ensure(f.sessionId).splice(0, Infinity, ...crash!);
        orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
        const recovered = await orchestrator.selectOrCreate({ ...f.start, resume: true });
        if (recovered.path !== 'bridge') throw Error('recovered bridge expected');
        run = recovered.run;
        await run.whenIdle();
      }
      expect(f.requests).toHaveLength(2);
      expect(f.effect).toHaveBeenCalledTimes(1);
      const calls = await f.ledger.loadCorrelations(f.runId);
      expect(calls.filter((call) => call.kind === 'tool')).toHaveLength(1);
      expect(calls.filter((call) => call.kind === 'model').at(-1)?.receipt?.result).toMatchObject({
        text: 'first half, ',
        finish: { kind: 'max-tokens' }
      });
      const events = run.agent.session.workingEvents();
      expect(events.findLast((event) => event.type === 'turn/end')?.data).toMatchObject({
        reason: { kind: 'max-tokens' }
      });
      expect(foldInputProcessing(events).completed.has(inputId)).toBe(true);
      expect(run.agent.inbox.nextStep).toHaveLength(0);
      expect(
        events.filter(
          (event) =>
            event.type === 'user/message' && event.data.source.kind === 'output-continuation'
        )
      ).toHaveLength(cut.startsWith('legacy') ? 1 : 0);

      await orchestrator.deliver(f.runId, newEntityId(), 'Please continue.');
      await run.whenIdle();
      expect(f.requests).toHaveLength(3);
      expect(f.requests.at(-1)?.transcript).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'assistant', content: 'first half, ' }),
          expect.objectContaining({ role: 'user', content: 'Please continue.' })
        ])
      );
      expect(JSON.stringify(f.requests.at(-1)?.transcript)).not.toContain(
        'Old synthetic continuation prompt'
      );
      expect(f.effect).toHaveBeenCalledTimes(1);
    } finally {
      detach();
      acknowledge?.mockRestore();
      receiptSpy.mockRestore();
      await orchestrator.dispose();
      await f.host.close();
    }
  }
);

it('links only the direct text continuation and omits interrupted reasoning from its input', async () => {
  const f = await fixture();
  vi.mocked(f.client.generate).mockImplementation(async (request) => {
    f.requests.push(request);
    return f.requests.length === 1
      ? { content: 'first half, ', reasoning: 'private', toolCalls: [], termination: 'max-tokens' }
      : { content: 'second half.', toolCalls: [] };
  });
  const orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
  try {
    const selected = await orchestrator.selectOrCreate(f.start);
    if (selected.path !== 'bridge') throw Error('bridge expected');
    await orchestrator.deliver(f.runId, newEntityId(), 'Complete the sentence');
    await selected.run.whenIdle();
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1]?.transcript.at(-2)).toEqual({
      role: 'assistant',
      content: 'first half, '
    });
    const receipt = (await f.ledger.loadCorrelations(f.runId)).find(
      (call) => call.callId === f.requests[1]?.invocation?.callId
    )?.receipt;
    expect(receipt?.result).toMatchObject({
      text: 'second half.',
      continuedFromCallId: f.requests[0]?.invocation?.callId
    });
  } finally {
    await orchestrator.dispose();
    await f.host.close();
  }
});

it('continues a long answer across several cut-offs and links every part', async () => {
  const f = await fixture();
  vi.mocked(f.client.generate).mockImplementation(async (request) => {
    f.requests.push(request);
    const part = f.requests.length;
    return part < 4
      ? { content: `part ${part}, `, toolCalls: [], termination: 'max-tokens' }
      : { content: 'end.', toolCalls: [] };
  });
  const orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
  try {
    const selected = await orchestrator.selectOrCreate(f.start);
    if (selected.path !== 'bridge') throw Error('bridge expected');
    await orchestrator.deliver(f.runId, newEntityId(), 'Write a long answer');
    await selected.run.whenIdle();
    expect(f.requests).toHaveLength(4);
    const ids = f.requests.map((request) => request.invocation!.callId);
    const receipt = (await f.ledger.loadCorrelations(f.runId)).find(
      (call) => call.callId === ids[3]
    )?.receipt;
    expect(receipt?.result).toMatchObject({
      text: 'end.',
      continuedFromCallId: ids[2],
      continuedFromCallIds: [ids[2], ids[1], ids[0]]
    });
  } finally {
    await orchestrator.dispose();
    await f.host.close();
  }
});

it.each(['live', 'recover'] as const)(
  'bounds reasoning-only recovery to one new model call (%s)',
  async (mode) => {
    const f = await fixture();
    vi.mocked(f.client.generate).mockImplementation(async (request) => {
      f.requests.push(request);
      return {
        content: null,
        reasoning: 'private reasoning',
        reasoningSummary: 'unfinished analysis',
        usage: { promptTokens: 12, completionTokens: 25600, totalTokens: 25612 },
        toolCalls: [],
        termination: 'max-tokens'
      };
    });
    let orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
    let crash: SessionEvent[] | undefined;
    const acknowledge =
      mode === 'recover'
        ? vi.spyOn(f.ledger, 'acknowledgeInputProcessed').mockResolvedValue(false)
        : undefined;
    const detach = f.generation.internalContext().on('session/event', (session, event) => {
      if (mode === 'recover' && event.type === 'assistant/message')
        crash = structuredClone([...session.snapshotEvents()]);
    });
    const settle = vi.fn(async () => {});
    try {
      const selected = await orchestrator.selectOrCreate(
        f.start,
        mode === 'live' ? settle : undefined
      );
      if (selected.path !== 'bridge') throw Error('bridge expected');
      await orchestrator.deliver(f.runId, newEntityId(), 'Choose a name');
      await selected.run.whenIdle();
      let run = selected.run;
      if (mode === 'recover') {
        expect(crash).toBeDefined();
        detach();
        await orchestrator.dispose();
        acknowledge?.mockRestore();
        f.table.ensure(f.sessionId).splice(0, Infinity, ...crash!);
        orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
        const recovered = await orchestrator.selectOrCreate({ ...f.start, resume: true });
        if (recovered.path !== 'bridge') throw Error('bridge expected');
        run = recovered.run;
        await run.whenIdle();
      }
      expect(f.requests).toHaveLength(2);
      expect(f.requests[1]?.previousOutputTokens).toBe(25600);
      expect(f.requests[1]?.invocation?.callId).not.toBe(f.requests[0]?.invocation?.callId);
      expect(JSON.stringify(f.requests[1]?.transcript)).not.toMatch(
        /private reasoning|unfinished analysis/
      );
      expect(
        run.agent.session.workingEvents().findLast((e) => e.type === 'turn/end')?.data
      ).toMatchObject({
        reason: { kind: 'max-tokens' }
      });
      if (mode === 'live') {
        await until(() => settle.mock.calls.length > 0);
        expect(settle).toHaveBeenCalledWith(
          f.runId,
          expect.objectContaining({
            controlFailure: 'provider_truncated',
            failureCode: 'provider_truncated'
          })
        );
      }
    } finally {
      detach();
      acknowledge?.mockRestore();
      await orchestrator.dispose();
      await f.host.close();
    }
  }
);

it('cancels an accepted input handoff before it can start a model call', async () => {
  const f = await fixture();
  const orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
  const pending = gate();
  const accept = f.ledger.acceptRunInput.bind(f.ledger);
  let accepted = false;
  vi.spyOn(f.ledger, 'acceptRunInput').mockImplementation(async (input) => {
    const result = await accept(input);
    accepted = true;
    await pending.promise;
    return result;
  });
  try {
    const selected = await orchestrator.selectOrCreate(f.start);
    if (selected.path !== 'bridge') throw Error('bridge expected');
    const delivery = orchestrator.deliver(
      f.runId,
      newEntityId(),
      'must not start after cancellation'
    );
    await until(() => accepted);
    const cancelled = orchestrator.cancelBridgedRun(f.runId);
    pending.release();
    expect(await delivery).toBe(false);
    expect(await cancelled).toBe(true);
    expect(f.requests).toHaveLength(0);
    expect(f.effect).not.toHaveBeenCalled();
    expect(orchestrator.bridgedRunIds()).toHaveLength(0);
  } finally {
    pending.release();
    await orchestrator.dispose();
    await f.host.close();
  }
});

it.each([false, true])(
  'keeps the input and output log consistent during delayed acceptance (cancel: %s)',
  async (cancelled) => {
    const f = await fixture();
    const orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
    const response = gate(),
      acceptance = gate();
    const generate = f.client.generate;
    f.client.generate = async (request) => {
      const result = await generate(request);
      if (f.requests.length === 2) await response.promise;
      return result;
    };
    try {
      const selected = await orchestrator.selectOrCreate(f.start);
      if (selected.path !== 'bridge') throw Error('bridge expected');
      await orchestrator.deliver(f.runId, newEntityId(), 'original');
      await until(() => f.requests.length === 2);
      const accept = f.ledger.acceptRunInput.bind(f.ledger);
      let committed = false;
      let reservedSeq = -1;
      vi.spyOn(f.ledger, 'acceptRunInput').mockImplementation(async (input) => {
        const result = await accept(input);
        committed = true;
        reservedSeq = result.sessionEventSeq;
        await acceptance.promise;
        return result;
      });
      const delivery = orchestrator.deliver(f.runId, newEntityId(), 'queued correction');
      const deliveryResult = delivery.then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      await until(() => committed);
      const cancel = cancelled ? orchestrator.cancelBridgedRun(f.runId) : Promise.resolve(false);
      const cancelResult = cancel.then(
        (value) => ({ value }),
        (error) => ({ error })
      );
      response.release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(Number(selected.run.agent.session.seq)).toBe(reservedSeq);
      acceptance.release();
      expect(await deliveryResult).toEqual({ value: !cancelled });
      expect(await cancelResult).toEqual({ value: cancelled });
      if (!cancelled) await selected.run.whenIdle();
      expect(f.requests).toHaveLength(cancelled ? 2 : 3);
      expect(f.effect).toHaveBeenCalledTimes(1);
      expect(f.table.peek(f.sessionId)).toEqual(selected.run.agent.session.workingEvents());
    } finally {
      response.release();
      acceptance.release();
      await orchestrator.dispose();
      await f.host.close();
    }
  }
);

// The provider withholds its final receipt until the test releases it. This
// exercises the live model bridge, scheduler, authority and durable tool ledger.
it.each([
  'read',
  'read-pair',
  'write-first',
  'ask',
  'unconfirmed',
  'disconnect',
  'interrupted',
  'changed-id',
  'duplicate-id',
  'cancel',
  'revoke'
] as const)('runs confirmed reads during inference with ordered settlement (%s)', async (mode) => {
  const readId = 'streamed-read';
  const read = { id: readId, name: 'read_catalog', arguments: '{}' };
  const write = { id: 'streamed-write', name: 'write_once', arguments: '{}' };
  const calls =
    mode === 'write-first'
      ? [write, read]
      : mode === 'read-pair'
        ? [read, { ...read, id: 'other-read' }, write]
        : [read, write];
  const readCount = mode === 'read-pair' ? 2 : 1;
  const declared = gate();
  const finish = gate();
  let revoked = false;
  const ask = vi.fn(async () => 'rejected' as const);
  const f = await fixture({
    check: async (exec) =>
      revoked && exec.name === read.name
        ? { kind: 'deny', reason: 'read revoked' }
        : mode === 'ask' && exec.name === read.name
          ? { kind: 'ask' }
          : { kind: 'allow' },
    request: ask
  });
  const laterRead = gate();
  const finishedReads: string[] = [];
  const body = vi.fn(async (_args: unknown, exec: ToolRunContext) => {
    if (mode === 'read-pair') {
      if (exec.callId === readId) await laterRead.promise;
      else laterRead.release();
    }
    if (mode === 'cancel' && !exec.signal.aborted)
      await new Promise<void>((resolve) =>
        exec.signal.addEventListener('abort', () => resolve(), { once: true })
      );
    finishedReads.push(exec.callId);
    return 'available';
  });
  const ctx = f.generation.internalContext();
  let observed = 0;
  ctx.on('agent/assistant-stream', ({ frame }) => {
    if (frame.type === 'chunk') observed++;
  });
  ctx.tools.register({
    name: read.name,
    description: 'Read catalog',
    parameters: { type: 'object' },
    sideEffect: 'none',
    streamingRead: true,
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }]
    },
    execute: body
  });
  vi.mocked(f.client.generate)
    .mockImplementationOnce(async (request) => {
      for (const [index, call] of calls.entries()) {
        request.onDelta?.({ toolCall: { index, ...call } });
        if (mode !== 'unconfirmed') request.onDelta?.({ toolCallComplete: { index, ...call } });
      }
      declared.release();
      await finish.promise;
      if (mode === 'disconnect') throw new Error('fixture stream disconnected');
      if (mode === 'interrupted')
        throw new ProviderHttpError('provider_stream_interrupted', 0, 'interrupted stream');
      return {
        content: null,
        toolCalls:
          mode === 'changed-id'
            ? [{ ...read, id: 'other' }, write]
            : mode === 'duplicate-id'
              ? [read, { ...write, id: readId }]
              : calls
      };
    })
    .mockResolvedValue({ content: 'all done', toolCalls: [] });
  if (mode === 'interrupted')
    vi.mocked(f.client.generate).mockResolvedValueOnce({
      content: null,
      toolCalls: calls.map((call) => ({ ...call, id: `replacement-${call.id}` }))
    });
  const orchestrator = new AgentRunOrchestrator({ bootstrap: f.host, ledger: f.ledger });
  try {
    const selected = await orchestrator.selectOrCreate(f.start);
    if (selected.path !== 'bridge') throw Error('bridge expected');
    await orchestrator.deliver(f.runId, newEntityId(), 'Read tools and write');
    await declared.promise;
    const early = !['ask', 'write-first', 'unconfirmed'].includes(mode);
    if (early) {
      await until(() => body.mock.calls.length === readCount);
      expect(
        (await f.ledger.loadCorrelations(f.runId)).find((row) => row.callId === 'tool:' + readId)
          ?.receipt
      ).toBeUndefined();
      expect(
        (await f.ledger.loadCorrelations(f.runId)).find((row) => row.kind === 'model')?.receipt
      ).toBeUndefined();
      expect(body).toHaveBeenCalledTimes(readCount);
    } else {
      // Wait until the actual reader has consumed all published chunks;
      // empty queues or delayed delivery cannot make these assertions pass.
      await until(() => observed >= (mode === 'unconfirmed' ? 4 : 6));
      expect(body).not.toHaveBeenCalled();
    }
    expect(ask).not.toHaveBeenCalled();
    expect(f.effect).not.toHaveBeenCalled();
    expect(selected.run.agent.session.workingEvents().some((e) => e.type === 'tool/result')).toBe(
      false
    );
    if (mode === 'read-pair') expect(finishedReads).toEqual(['other-read', readId]);
    if (mode === 'cancel') {
      expect(finishedReads).toEqual([]);
      selected.run.agent.cancel({ kind: 'user' });
    }
    revoked = mode === 'revoke';
    finish.release();
    await selected.run.whenIdle();
    const committed = selected.run.agent.session
      .workingEvents()
      .filter((e) => e.type === 'tool/result');
    if (
      mode === 'disconnect' ||
      mode === 'changed-id' ||
      mode === 'duplicate-id' ||
      mode === 'cancel'
    ) {
      expect(f.effect).not.toHaveBeenCalled();
      expect(committed).toHaveLength(0);
      expect(finishedReads).toEqual([readId]);
      const receipt = (await f.ledger.loadCorrelations(f.runId)).find(
        (row) => row.callId === 'tool:' + readId
      )?.receipt;
      expect(receipt?.outcome).toBe('cancelled');
      expect(JSON.stringify(receipt)).not.toContain('available');
      return;
    }
    if (mode === 'interrupted') {
      const rows = await f.ledger.loadCorrelations(f.runId);
      expect(rows.find((row) => row.callId === 'tool:' + readId)?.receipt?.outcome).toBe(
        'cancelled'
      );
      expect(committed.map((e) => [e.data.message.source.callId, e.data.message.isError])).toEqual(
        calls.map((call) => [`replacement-${call.id}`, false])
      );
      expect(f.effect).toHaveBeenCalledOnce();
      expect(selected.run.agent.session.workingEvents().at(-1)).toMatchObject({
        type: 'turn/end',
        data: { reason: { kind: 'completed' } }
      });
      return;
    }
    if (mode === 'revoke') {
      expect(committed[0]?.data.message.isError).toBe(true);
      expect(JSON.stringify(committed[0]?.data)).not.toContain('available');
    }
    if (mode === 'read') {
      // Recover after both receipts committed but before the Session
      // result was consumed. The later write is still unstarted here.
      const rows = await f.ledger.loadCorrelations(f.runId);
      const model = rows.find((row) => row.kind === 'model')!;
      const tool = rows.find((row) => row.callId === 'tool:' + readId)!;
      const events = selected.run.agent.session.workingEvents();
      const beforeResult = events.slice(
        0,
        events.findIndex((event) => event.type === 'tool/result')
      );
      const inputs = (await f.ledger.loadRunInputs(f.runId)).map(
        ({ processedAt: _at, ...input }) => input
      );
      const ownership = (await f.ledger.resolveRunForSession(f.sessionId))!;
      const recovered = nativeToolRecoveryPlan(
        ownership,
        beforeResult,
        inputs,
        [model, tool],
        true
      );
      expect(recovered?.pending.map((item) => item.kind)).toEqual(['receipt', 'unstarted']);
      const beforeCall = beforeResult.slice(
        0,
        beforeResult.findIndex((event) => event.type === 'tool/call')
      );
      const discardedRead = { ...tool, receipt: cancelledStreamedReadReceipt() };
      expect(
        nativeToolRecoveryPlan(
          ownership,
          beforeCall,
          inputs,
          [model, discardedRead],
          true
        )?.pending.map((item) => item.kind)
      ).toEqual(['cancelled-read', 'unstarted']);
      expect(
        nativeToolRecoveryPlan(ownership, beforeCall, inputs, [model, tool], true)
      ).toBeUndefined();
      const { receipt: _receipt, ...missingModelReceipt } = model;
      expect(
        nativeToolRecoveryPlan(ownership, beforeResult, inputs, [missingModelReceipt, tool], true)
      ).toBeUndefined();
    }
    expect(body).toHaveBeenCalledTimes(mode === 'ask' ? 0 : readCount);
    expect(ask).toHaveBeenCalledTimes(mode === 'ask' ? 1 : 0);
    expect(f.effect).toHaveBeenCalledOnce();
    expect(committed.map((e) => e.data.message.source.callId)).toEqual(calls.map((c) => c.id));
  } finally {
    laterRead.release();
    finish.release();
    await orchestrator.dispose();
    await f.host.close();
  }
});
