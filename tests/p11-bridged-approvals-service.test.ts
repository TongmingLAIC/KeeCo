/**
 * P11 (V94 审批继续): the bridge approval SERVICE and the orchestrator's
 * terminal convergence, in-memory. WRITTEN, NOT RUN — the unified
 * verification phase executes these.
 *
 * Part A proves the BridgeApprovalService mapping against a scripted
 * approvals port:
 * - authority is the F03.1 hold registry — no hold or a lost hold degrades
 *   to 'unavailable' (fail-closed deny) before any durable row appears;
 * - the ask digest is sha256 over the lossless arguments JSON ('null' for a
 *   no-arguments ask), so a re-execution derives the same digest;
 * - replay maps the crash-window decision verbatim: approved →
 *   'allowed-once', rejected → 'rejected', anything else → 'cancelled';
 * - a digest-mismatched row refuses as 'unavailable';
 * - the wait races BOTH the caller's turn signal and the hold's loss signal,
 *   and expired/cancelled waits deny without attributing a human rejection.
 *
 * Part B proves through the real AgentRunOrchestrator over the fixture
 * MemoryRunLedger that pending asks converge on the DEFINITIVELY-terminal
 * paths only: settlement success and cancelBridgedRun flip them, while a
 * plain release (a graceful restart) keeps them decidable for the next
 * holder — that IS the continue semantic.
 */
import { createHash } from 'node:crypto';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { automationCreatorTools } from '@keeco/automation/creator';
import { sha256Hex } from '@keeco/contracts/sha256';
import { SessionId } from '@keeco/harness/runtime/session';
import { ToolCallId } from '@keeco/harness/runtime/types';
import type { Agent } from '@keeco/harness/runtime/agent';
import type {
  BridgedApprovalRecordOutcome,
  BridgedToolApprovalRecord,
  RunToolApprovalPort
} from '@keeco/harness';
import type { SessionClaimInput } from '@keeco/harness';
import {
  AgentRunOrchestrator,
  BridgeApprovalService,
  HarnessBootstrap
} from '@keeco/execution-plane';
import type { RunSettlementCallback } from '@keeco/execution-plane';
import {
  FixtureSessionTable,
  GatedGovernedClient,
  MemoryRunLedger,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  delay,
  until
} from './fixtures/dsh-run-path/helpers.js';

const makeHold = (runId: string, sessionId: string) => ({
  ownership: {
    tenantId: 'tenant-p11',
    runId,
    runtimeSessionId: sessionId,
    writerFence: `fence:${runId}`
  },
  lost: null as { reason: 'renew-refused' | 'renew-error'; at: Date } | null,
  abort: new AbortController()
});

const recordOf = (status: BridgedToolApprovalRecord['status']): BridgedToolApprovalRecord => ({
  runId: 'run-p11s',
  runtimeSessionId: 'sess-p11s',
  callId: 'call-p11s',
  toolName: 'p11.tool',
  argumentsDigest: 'dg'.padEnd(64, '0'),
  argumentsJson: JSON.stringify({ seed: 'p11' }),
  status,
  writerFence: 'fence:run-p11s',
  requestedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  decidedAt: status === 'pending' ? null : new Date().toISOString(),
  decidedBy: status === 'pending' ? null : 'user-p11'
});

/** Scripted port: one programmed record outcome + one programmed wait. */
class ScriptedApprovals implements RunToolApprovalPort {
  readonly recorded: unknown[] = [];
  readonly awaitSignals: AbortSignal[] = [];
  records: BridgedToolApprovalRecord[] = [];
  cancels: string[] = [];
  nextRecord: BridgedApprovalRecordOutcome = { outcome: 'recorded', record: recordOf('pending') };
  nextAwait: 'approved' | 'rejected' | 'cancelled' | 'expired' | 'pending' = 'approved';

  async recordPendingApproval(input: unknown): Promise<BridgedApprovalRecordOutcome> {
    this.recorded.push(input);
    return this.nextRecord;
  }

  async awaitApproval(
    _runId: string,
    _callId: string,
    signal: AbortSignal
  ): Promise<'approved' | 'rejected' | 'cancelled' | 'expired'> {
    this.awaitSignals.push(signal);
    // 'pending' parks like the real port: the wait stays open until the
    // signal aborts (resolved 'cancelled') — without it the scripted wait
    // resolves instantly and the dual-signal race is unfalsifiable.
    if (this.nextAwait === 'pending')
      return new Promise((resolve) => {
        if (signal.aborted) return resolve('cancelled');
        signal.addEventListener('abort', () => resolve('cancelled'), { once: true });
      });
    return this.nextAwait;
  }

  async decideApproval(): Promise<never> {
    throw new Error('ScriptedApprovals.decideApproval is not part of this suite');
  }

  async listApprovals(): Promise<readonly BridgedToolApprovalRecord[]> {
    return this.records;
  }

  async cancelPendingApprovals(runId: string): Promise<number> {
    this.cancels.push(runId);
    return 0;
  }
}

type ApprovalServiceRequest = Parameters<BridgeApprovalService['request']>[0];

describe('P11 BridgeApprovalService — ask mapping (in-memory)', () => {
  const port = new ScriptedApprovals();
  const hold = makeHold('run-p11s', 'sess-p11s');
  const holds = new Map([['sess-p11s', hold]]);
  const service = new BridgeApprovalService(holds, { port, timeoutMs: 5_000 });

  const ask = (overrides: Partial<ApprovalServiceRequest> = {}) => ({
    agent: { id: SessionId('sess-p11s') } as unknown as Agent,
    toolName: 'p11.tool',
    callId: ToolCallId('call-p11s'),
    reason: 'p11 fixture ask',
    arguments: { path: '/tmp/p11', force: true },
    signal: new AbortController().signal,
    ...overrides
  });
  const delegation = () =>
    ask({
      approvalReason: 'delegation-required',
      delegationKey: 'shared-resource',
      recheck: async () => ({ kind: 'ask', approvalReason: 'delegation-required' })
    });

  it('checks a native cancellation before asking or dispatching the same device action again', async () => {
    const localPort = new ScriptedApprovals();
    const policy = vi.fn(async () => ({ kind: 'ask' as const }));
    const localService = new BridgeApprovalService(holds, { port: localPort, policy });
    const name = 'device.music.control';
    const args = { command: 'queue', ref: '119' };
    const user = { type: 'user/message', data: { source: { kind: 'user' } } };
    const events: unknown[] = [
      user,
      {
        type: 'tool/call',
        data: { callId: 'first', name, arguments: JSON.stringify(args) }
      },
      {
        type: 'tool/result',
        data: { message: { toolCallId: 'first', isError: false }, meta: { deviceCancelled: true } }
      },
      { type: 'user/message', data: { source: { kind: 'runtime-context' } } }
    ];
    const agent = {
      id: SessionId('sess-p11s'),
      ctx: { get: () => undefined },
      session: { workingEvents: () => events }
    } as unknown as Agent;
    const check = (input: Record<string, unknown>, tool = name, callId = 'retry', pin = tool) =>
      localService.check(
        {
          agent,
          name: tool,
          arguments: input,
          callId: ToolCallId(callId),
          signal: new AbortController().signal
        } as never,
        {
          executionPin: { capability: pin },
          parameters: {},
          sideEffect: 'external-unknown'
        } as never
      );
    expect(await check({ ref: '119', command: 'queue' })).toMatchObject({
      kind: 'deny',
      info: { code: 'DEVICE_ACTION_CANCELLED' }
    });
    expect(policy).not.toHaveBeenCalled();
    expect(await check(args, name, 'retry', 'device.music.status')).toEqual({ kind: 'ask' });
    expect(await check({ ...args, ref: '120' })).toEqual({ kind: 'ask' });
    expect(await check({ command: 'pause' })).toEqual({ kind: 'ask' });
    expect(await check({}, 'device.music.status')).toEqual({ kind: 'ask' });
    expect(await check(args, name, 'first')).toEqual({ kind: 'ask' });
    localPort.records = [{ ...recordOf('approved'), toolName: name, callId: 'retry' }];
    expect(await check(args)).toEqual({ kind: 'ask' });
    localPort.records = [];
    events.push(user);
    expect(await check(args)).toEqual({ kind: 'ask' });
  });

  it.each([
    [
      { message: { isError: false, content: [{ type: 'text', text: '{"status":"cancelled"}' }] } },
      'ask'
    ],
    [{ message: { isError: true }, error: { code: 'TOOL_APPROVAL_EXPIRED' } }, 'ask'],
    [{ message: { isError: true }, error: { code: 'TOOL_APPROVAL_REJECTED' } }, 'deny']
  ] as const)('only treats recorded device decisions as refusals (%s)', async (data, kind) => {
    const name = 'device.appAlarms.read';
    const service = new BridgeApprovalService(holds, {
      port: new ScriptedApprovals(),
      policy: async () => ({ kind: 'ask' })
    });
    const agent = {
      id: SessionId('sess-p11s'),
      ctx: { get: () => undefined },
      session: {
        workingEvents: () => [
          { type: 'user/message', data: { source: { kind: 'user' } } },
          { type: 'tool/call', data: { name, callId: 'id', arguments: '{}' } },
          { type: 'tool/result', data: { ...data, message: { ...data.message, toolCallId: 'id' } } }
        ]
      }
    };
    expect(
      await service.check(
        {
          agent,
          name,
          arguments: {},
          callId: ToolCallId('retry'),
          signal: new AbortController().signal
        } as never,
        { executionPin: { capability: name }, parameters: {}, sideEffect: 'none' } as never
      )
    ).toMatchObject({ kind });
  });

  it('does not ask again for the same rejected automation until another user message', async () => {
    const localPort = new ScriptedApprovals();
    const localService = new BridgeApprovalService(holds, { port: localPort });
    const before = { task: { name: '周报', schedule: { time: '09:00' } } };
    const reordered = {
      task: { schedule: { time: '09:00' }, unattendedResearch: false, name: '周报' }
    };
    const events: unknown[] = [
      { type: 'user/message', data: { source: { kind: 'user' } } },
      {
        type: 'tool/call',
        data: { callId: 'rejected', name: 'automation.create', arguments: JSON.stringify(before) }
      },
      {
        type: 'tool/result',
        data: { message: { toolCallId: 'rejected' }, error: { code: 'TOOL_APPROVAL_REJECTED' } }
      }
    ];
    const agent = {
      id: SessionId('sess-p11s'),
      session: { workingEvents: () => events }
    } as unknown as Agent;
    const retry = ask({
      agent,
      toolName: 'automation.create',
      callId: ToolCallId('retry'),
      arguments: reordered
    });
    expect(await localService.request(retry)).toBe('rejected');
    expect(localPort.recorded).toHaveLength(0);

    expect(await localService.request({ ...retry, arguments: undefined })).toBe('unavailable');
    expect(localPort.recorded).toHaveLength(0);
    const invalidEvents = [
      events[0],
      {
        type: 'tool/call',
        data: { callId: 'rejected', name: 'automation.create', arguments: '{invalid' }
      },
      events[2]
    ];
    const invalidAgent = {
      id: SessionId('sess-p11s'),
      session: { workingEvents: () => invalidEvents }
    } as unknown as Agent;
    expect(await localService.request({ ...retry, agent: invalidAgent })).toBe('rejected');
    expect(localPort.recorded).toHaveLength(0);

    // A changed request can still be reviewed; the previous refusal was for
    // a particular action, not a blanket revocation of the capability.
    expect(await localService.request({ ...retry, arguments: { task: { name: '月报' } } })).toBe(
      'allowed-once'
    );
    expect(localPort.recorded).toHaveLength(1);

    // Recovery of any already-recorded call must use its own durable outcome.
    localPort.records = [{ ...recordOf('approved'), callId: 'retry' }];
    localPort.nextRecord = { outcome: 'replay', record: recordOf('approved') };
    expect(await localService.request(retry)).toBe('allowed-once');
    expect(localPort.recorded).toHaveLength(2);

    // A later genuine user instruction is a new opportunity to ask, even if
    // the model proposes the same parameters and the run is still active.
    localPort.records = [];
    localPort.nextRecord = { outcome: 'recorded', record: recordOf('pending') };
    events.push({ type: 'user/message', data: { source: { kind: 'user' } } });
    expect(await localService.request(retry)).toBe('allowed-once');
    expect(localPort.recorded).toHaveLength(3);
  });

  it('refuses duplicate automation creation after its success without inventing a user rejection', async () => {
    const localPort = new ScriptedApprovals();
    const localService = new BridgeApprovalService(holds, {
      port: localPort,
      policy: async () => ({ kind: 'ask' })
    });
    const original = {
      task: {
        name: '周报',
        prompt: '总结',
        agentId: 'agent',
        schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
      }
    };
    const equivalent = {
      task: {
        schedule: { timezone: 'Asia/Shanghai', kind: 'daily', time: '09:00' },
        unattendedResearch: false,
        name: '周报',
        agentId: 'agent',
        prompt: '总结'
      }
    };
    const events: unknown[] = [
      { type: 'user/message', data: { source: { kind: 'user' } } },
      {
        type: 'tool/call',
        data: { callId: 'first', name: 'automation.create', arguments: JSON.stringify(original) }
      },
      { type: 'tool/result', data: { message: { toolCallId: 'first', isError: false } } }
    ];
    const agent = {
      id: SessionId('sess-p11s'),
      ctx: { get: () => undefined },
      session: { workingEvents: () => events }
    } as unknown as Agent;
    const exec = {
      agent,
      name: 'automation.create',
      callId: ToolCallId('duplicate'),
      arguments: equivalent,
      signal: new AbortController().signal
    };
    const factsFor = (id: string) =>
      ({
        parameters: z.toJSONSchema(automationCreatorTools.find((tool) => tool.id === id)!.schema, {
          io: 'input'
        }),
        sideEffect: 'idempotent'
      }) as never;
    const facts = factsFor('automation.create');
    const decision = await localService.check(exec as never, facts);
    expect(decision).toMatchObject({ kind: 'deny', info: { code: 'AUTOMATION_DUPLICATE_CREATE' } });
    expect(decision).toHaveProperty('reason', '该自动化已创建；如需再次创建，请明确提出。');
    expect(localPort.recorded).toHaveLength(0);

    // Different content and a distinct operation remain reviewable.
    expect(
      await localService.check(
        { ...exec, arguments: { task: { ...original.task, name: '月报' } } } as never,
        facts
      )
    ).toMatchObject({ kind: 'ask' });
    expect(
      await localService.check(
        {
          ...exec,
          name: 'automation.update',
          arguments: {
            taskId: 'task',
            expectedDefinitionDigest: 'digest',
            changes: { name: '月报' }
          }
        } as never,
        factsFor('automation.update')
      )
    ).toMatchObject({ kind: 'ask' });

    // Both the completed call and any already-recorded new call retain their
    // existing recovery semantics rather than being replaced by this guard.
    expect(
      await localService.check({ ...exec, callId: ToolCallId('first') } as never, facts)
    ).toMatchObject({ kind: 'ask' });
    localPort.records = [{ ...recordOf('approved'), callId: 'duplicate' }];
    expect(await localService.check(exec as never, facts)).toMatchObject({ kind: 'ask' });
    localPort.records = [];

    const invalidEvents = [
      events[0],
      {
        type: 'tool/call',
        data: { callId: 'first', name: 'automation.create', arguments: '{invalid' }
      },
      events[2]
    ];
    const invalidAgent = {
      id: SessionId('sess-p11s'),
      ctx: agent.ctx,
      session: { workingEvents: () => invalidEvents }
    } as unknown as Agent;
    expect(
      await localService.check({ ...exec, agent: invalidAgent } as never, facts)
    ).toMatchObject({ kind: 'deny', info: { code: 'AUTOMATION_CREATE_HISTORY_UNREADABLE' } });

    events.push({ type: 'user/message', data: { source: { kind: 'user' } } });
    expect(await localService.check(exec as never, facts)).toMatchObject({ kind: 'ask' });
  });

  it('rejects invalid automation arguments before policy or approval, including runtime schedule refinements', async () => {
    const localPort = new ScriptedApprovals();
    const policy = vi.fn(async () => ({ kind: 'ask' as const }));
    const localService = new BridgeApprovalService(holds, { port: localPort, policy });
    const tool = automationCreatorTools.find((entry) => entry.id === 'automation.create')!;
    const facts = {
      parameters: z.toJSONSchema(tool.schema, { io: 'input' }),
      sideEffect: 'idempotent'
    } as never;
    const exec = {
      agent: { id: SessionId('sess-p11s'), ctx: { get: () => undefined } } as unknown as Agent,
      name: 'automation.create',
      callId: ToolCallId('invalid'),
      signal: new AbortController().signal
    };
    const base = {
      name: '测试',
      prompt: '汇总',
      agentId: 'installed',
      schedule: { kind: 'weekly', timezone: 'Asia/Shanghai', time: '09:00', weekdays: [5] }
    };
    for (const task of [
      { name: base.name, prompt: base.prompt, schedule: base.schedule },
      { ...base, schedule: { kind: 'once', timezone: 'Asia/Shanghai' } },
      { ...base, schedule: { kind: 'weekly', timezone: 'Asia/Shanghai', time: '09:00' } },
      { ...base, schedule: { ...base.schedule, timezone: 'Not/AZone' } }
    ]) {
      const decision = await localService.check({ ...exec, arguments: { task } } as never, facts);
      expect(decision).toMatchObject({ kind: 'deny', info: { code: 'AUTOMATION_INPUT_INVALID' } });
      const reason = 'agentId' in task ? /task\.schedule/ : /task: 请选择目录中的智能体或插件方案/;
      expect(decision).toHaveProperty('reason', expect.stringMatching(reason));
    }
    expect(policy).not.toHaveBeenCalled();
    expect(localPort.recorded).toHaveLength(0);
    expect(
      await localService.check({ ...exec, arguments: { task: base } } as never, facts)
    ).toMatchObject({ kind: 'ask' });
    expect(policy).toHaveBeenCalledOnce();
  });

  it('degrades fail-closed without a live hold — no durable row is ever recorded', async () => {
    const foreign = ask({ agent: { id: SessionId('sess-none') } as unknown as Agent });
    expect(await service.request(foreign)).toBe('unavailable');
    hold.lost = { reason: 'renew-refused', at: new Date() };
    expect(await service.request(ask())).toBe('unavailable');
    hold.lost = null;
    expect(port.recorded).toHaveLength(0);
  });

  it('derives the digest over the lossless arguments JSON and records under the claim-time fence', async () => {
    await service.request(ask());
    expect(port.recorded).toHaveLength(1);
    const input = port.recorded[0] as {
      argumentsDigest: string;
      argumentsJson: string;
      writerFence: string;
      runId: string;
      expiresAt: Date;
    };
    const expected = createHash('sha256')
      .update(JSON.stringify({ path: '/tmp/p11', force: true }))
      .digest('hex');
    expect(input.argumentsDigest).toBe(expected);
    expect(input.argumentsJson).toBe(JSON.stringify({ path: '/tmp/p11', force: true }));
    expect(input.writerFence).toBe('fence:run-p11s');
    expect(input.runId).toBe('run-p11s');
    // The durable deadline is the configured per-ask timeout.
    expect(input.expiresAt.getTime()).toBeGreaterThan(Date.now() + 4_000);

    const _bare = await service.request(ask({ arguments: undefined }));
    const bareInput = port.recorded[1] as { argumentsDigest: string; argumentsJson: string | null };
    expect(bareInput.argumentsJson).toBeNull();
    expect(bareInput.argumentsDigest).toBe(createHash('sha256').update('null').digest('hex'));
  });

  it('replays the crash-window decision verbatim; a digest mismatch refuses as unavailable', async () => {
    port.nextRecord = { outcome: 'replay', record: recordOf('approved') };
    expect(await service.request(ask())).toBe('allowed-once');
    port.nextRecord = { outcome: 'replay', record: recordOf('rejected') };
    expect(await service.request(ask())).toBe('rejected');
    port.nextRecord = { outcome: 'replay', record: recordOf('cancelled') };
    expect(await service.request(ask())).toBe('cancelled');
    port.nextRecord = {
      outcome: 'replay',
      record: { ...recordOf('cancelled'), decidedBy: 'expired' }
    };
    expect(await service.request(ask())).toBe('expired');
    port.nextRecord = { outcome: 'refused', reason: 'digest-mismatch' };
    expect(await service.request(ask())).toBe('unavailable');
  });

  it('distinguishes expiry, cancellation and human rejection', async () => {
    port.nextRecord = { outcome: 'recorded', record: recordOf('pending') };
    port.nextAwait = 'approved';
    expect(await service.request(ask())).toBe('allowed-once');
    port.nextAwait = 'rejected';
    expect(await service.request(ask())).toBe('rejected');
    port.nextAwait = 'cancelled';
    expect(await service.request(ask())).toBe('cancelled');
    port.nextAwait = 'expired';
    expect(await service.request(ask())).toBe('expired');
  });

  it('shares a pending delegation but rechecks and confirms each operation separately', async () => {
    const ledger = new ScriptedApprovals();
    const approvals = new BridgeApprovalService(holds, { port: ledger });
    let approve!: () => void;
    const decision = new Promise<'approved'>((resolve) => {
      approve = () => resolve('approved');
    });
    const wait = vi
      .spyOn(ledger, 'awaitApproval')
      .mockReturnValueOnce(decision)
      .mockResolvedValueOnce('rejected');
    const request = delegation();
    const first = approvals.request(request);
    await until(() => wait.mock.calls.length === 1);
    const read = approvals.request({
      ...request,
      callId: ToolCallId('read'),
      recheck: async () => ({ kind: 'allow' })
    });
    const write = approvals.request({
      ...request,
      callId: ToolCallId('write'),
      recheck: async () => ({
        kind: 'ask',
        approvalReason: 'operation-confirmation',
        approvalRevision: 7
      })
    });
    const pending = ledger.recorded.length;
    approve();
    expect(pending).toBe(1);
    await expect(Promise.all([first, read, write])).resolves.toEqual([
      'allowed-once',
      'allowed-by-policy',
      'rejected'
    ]);
    expect(ledger.recorded).toMatchObject([
      { callId: 'call-p11s', reason: 'delegation-required' },
      {
        callId: 'write',
        reason: 'operation-confirmation',
        policyRevision: 7,
        writerFence: hold.ownership.writerFence
      }
    ]);
  });

  it.each(['cancelled', 'replaced'])(
    'discards a policy recheck when the original holder is %s',
    async (change) => {
      const ledger = new ScriptedApprovals();
      const original = makeHold('run-p11s', 'sess-p11s');
      const live = new Map([['sess-p11s', original]]);
      const approvals = new BridgeApprovalService(live, { port: ledger });
      const request = delegation();
      const first = approvals.request(request);
      const queued = approvals.request({
        ...request,
        callId: ToolCallId('queued'),
        recheck: async () => {
          if (change === 'cancelled') {
            original.abort.abort();
            return { kind: 'allow' };
          }
          const successor = makeHold('run-p11s', 'sess-p11s');
          successor.ownership.writerFence = 'new-writer';
          live.set('sess-p11s', successor);
          return { kind: 'ask', approvalReason: 'operation-confirmation' };
        }
      });
      await expect(first).resolves.toBe('allowed-once');
      await expect(queued).resolves.toBe('cancelled');
      expect(ledger.recorded).toHaveLength(1);
    }
  );

  it('races the wait against BOTH the caller signal and the hold-loss signal', async () => {
    port.nextRecord = { outcome: 'recorded', record: recordOf('pending') };
    // The scripted port parks (nextAwait 'pending'), so both listeners stay
    // attached while the wait is open: firing the hold's abort must abort
    // the forwarded waiter signal and settle the ask cancelled.
    port.nextAwait = 'pending';
    const signalsBefore = port.awaitSignals.length;
    const held = service.request(ask());
    // request() awaits recordPendingApproval before it forwards the waiter
    // signal — wait for THIS ask's registration, never the last test's.
    await until(() => port.awaitSignals.length > signalsBefore);
    const waiter = port.awaitSignals[port.awaitSignals.length - 1]!;
    expect(waiter.aborted).toBe(false);
    hold.abort.abort();
    expect(waiter.aborted).toBe(true);
    await expect(held).resolves.toBe('cancelled');
    // The caller's own turn signal races the same wait: a fresh ask under a
    // controller the test holds, aborted from the caller side.
    hold.abort = new AbortController();
    const caller = new AbortController();
    const steered = service.request(ask({ signal: caller.signal }));
    await until(() => port.awaitSignals.length > signalsBefore + 1);
    const callerWaiter = port.awaitSignals[port.awaitSignals.length - 1]!;
    expect(callerWaiter.aborted).toBe(false);
    caller.abort();
    expect(callerWaiter.aborted).toBe(true);
    await expect(steered).resolves.toBe('cancelled');
  });
});

describe('P11 BridgeApprovalService — cards nobody waits on', () => {
  /** A port holding one card a former holder left pending, recording every policy decision. */
  function decidingPort() {
    const decided: unknown[] = [];
    let current: BridgedToolApprovalRecord = recordOf('pending');
    const port: RunToolApprovalPort = {
      recordPendingApproval: async () => ({ outcome: 'recorded', record: current }),
      awaitApproval: async () => (current.status === 'rejected' ? 'rejected' : 'approved'),
      decideApproval: async (input) => {
        decided.push(input);
        current = {
          ...recordOf('approved'),
          argumentsDigest: input.requestDigest,
          decidedAt: input.now.toISOString(),
          decidedBy: input.decidedBy
        };
        return { outcome: 'decided', record: current };
      },
      listApprovals: async () => [current],
      cancelPendingApprovals: async () => 0
    };
    return { port, decided };
  }

  const execFor = (callId = 'call-p11s') =>
    ({
      agent: { id: SessionId('sess-p11s'), ctx: { get: () => undefined } } as unknown as Agent,
      name: 'p11.tool',
      callId: ToolCallId(callId),
      arguments: { path: '/tmp/p11', force: true },
      signal: new AbortController().signal
    }) as never;
  const facts = { parameters: {}, sideEffect: 'none' } as never;
  // A holder that took the run over after the card was raised.
  const holds = new Map([['sess-p11s', makeHold('run-p11s', 'sess-p11s')]]);

  it('closes a pending card once the live policy allows the same call', async () => {
    const { port, decided } = decidingPort();
    const service = new BridgeApprovalService(holds, {
      port,
      policy: async () => ({ kind: 'allow', approvalRevision: 3 })
    });

    expect(await service.check(execFor(), facts)).toMatchObject({ kind: 'allow' });
    expect(await service.check(execFor(), facts)).toMatchObject({ kind: 'allow' });
    expect(decided).toHaveLength(1);
    expect(decided[0]).toMatchObject({
      runId: 'run-p11s',
      callId: 'call-p11s',
      decision: 'approved',
      decidedBy: 'policy:recheck:3',
      requestDigest: sha256Hex(JSON.stringify({ path: '/tmp/p11', force: true }))
    });
    // A call that never asked is not touched.
    await service.check(execFor('call-other'), facts);
    expect(decided).toHaveLength(1);
  });

  it('refuses an already-rejected callId even when the live policy has relaxed to allow', async () => {
    const policy = vi.fn(async () => ({ kind: 'allow' as const, approvalRevision: 9 }));
    const decided: unknown[] = [];
    const rejected: BridgedToolApprovalRecord = {
      ...recordOf('rejected'),
      argumentsDigest: sha256Hex(JSON.stringify({ path: '/tmp/p11', force: true })),
      argumentsJson: JSON.stringify({ path: '/tmp/p11', force: true })
    };
    const port: RunToolApprovalPort = {
      recordPendingApproval: async () => ({ outcome: 'replay', record: rejected }),
      awaitApproval: async () => 'rejected',
      decideApproval: async (input) => {
        decided.push(input);
        return { outcome: 'decided', record: recordOf('approved') };
      },
      listApprovals: async () => [rejected],
      cancelPendingApprovals: async () => 0
    };
    const service = new BridgeApprovalService(holds, { port, policy });

    const decision = await service.check(execFor(), facts);
    expect(decision).toMatchObject({
      kind: 'deny',
      info: { name: 'ToolApprovalError', code: 'TOOL_APPROVAL_REJECTED' }
    });
    expect(policy).not.toHaveBeenCalled();
    expect(decided).toEqual([]);
  });

  it('denies when a human rejects a pending card during policy evaluation or after a revision race', async () => {
    const argsDigest = sha256Hex(JSON.stringify({ path: '/tmp/p11', force: true }));
    let currentRecord: BridgedToolApprovalRecord = {
      ...recordOf('pending'),
      argumentsDigest: argsDigest,
      argumentsJson: JSON.stringify({ path: '/tmp/p11', force: true })
    };
    let liveRevision = 2;
    let checks = 0;
    const port: RunToolApprovalPort = {
      recordPendingApproval: async () => ({ outcome: 'resumed', record: currentRecord }),
      awaitApproval: async () => (currentRecord.status === 'rejected' ? 'rejected' : 'approved'),
      decideApproval: async (input) => {
        if (currentRecord.status !== 'pending')
          return { outcome: 'refused', reason: 'not-pending' };
        if (input.decidedBy !== `policy:recheck:${liveRevision}`)
          return { outcome: 'refused', reason: 'digest-mismatch' };
        currentRecord = {
          ...currentRecord,
          status: input.decision,
          decidedAt: input.now.toISOString(),
          decidedBy: input.decidedBy
        };
        return { outcome: 'decided', record: currentRecord };
      },
      listApprovals: async () => [currentRecord],
      cancelPendingApprovals: async () => 0
    };
    const service = new BridgeApprovalService(holds, {
      port,
      policy: async () => {
        checks++;
        if (checks === 1) {
          // Simulate policy advancing to revision 3 before decideApproval(revision 2) commits.
          liveRevision = 3;
          return { kind: 'allow', approvalRevision: 2 };
        }
        // During the second check, a human commits a rejection before policy returns allow.
        currentRecord = {
          ...currentRecord,
          status: 'rejected',
          decidedAt: new Date().toISOString(),
          decidedBy: 'user-p11'
        };
        return { kind: 'allow', approvalRevision: 3 };
      }
    });

    // Attempt 1 loses the revision race and must not allow while the card stays pending.
    expect(await service.check(execFor(), facts)).toMatchObject({ kind: 'ask' });
    // Attempt 2 must still reconcile against the port and observe the concurrent rejection.
    expect(await service.check(execFor(), facts)).toMatchObject({
      kind: 'deny',
      info: { name: 'ToolApprovalError', code: 'TOOL_APPROVAL_REJECTED' }
    });
  });

  it('blocks expired/cancelled cards, unversioned allow over pending mandatory confirmations, and digest-mismatched approvals', async () => {
    const argsDigest = sha256Hex(JSON.stringify({ path: '/tmp/p11', force: true }));
    let currentRecord: BridgedToolApprovalRecord = {
      ...recordOf('cancelled'),
      argumentsDigest: argsDigest,
      decidedBy: 'expired'
    };
    const policy = vi.fn(async () => ({ kind: 'allow' as const }));
    const port: RunToolApprovalPort = {
      recordPendingApproval: async () => ({ outcome: 'replay', record: currentRecord }),
      awaitApproval: async () => 'cancelled',
      decideApproval: async () => ({ outcome: 'refused', reason: 'not-pending' }),
      listApprovals: async () => [currentRecord],
      cancelPendingApprovals: async () => 0
    };
    const service = new BridgeApprovalService(holds, { port, policy });

    // 1. Expired/cancelled card is denied before policy runs.
    expect(await service.check(execFor(), facts)).toEqual({
      kind: 'deny',
      reason: '工具审批已超时，本次未执行。'
    });
    expect(policy).not.toHaveBeenCalled();

    // 2. Unversioned policy allow cannot bypass a pending mandatory-confirmation card.
    currentRecord = {
      ...recordOf('pending'),
      argumentsDigest: argsDigest,
      approvalReason: 'mandatory-confirmation',
      explanation: 'Confirm destructive action'
    };
    expect(await service.check(execFor(), facts)).toEqual({
      kind: 'ask',
      reason: 'Confirm destructive action',
      approvalReason: 'mandatory-confirmation'
    });

    // 3. Approved card whose prepared arguments digest no longer matches must deny.
    currentRecord = {
      ...recordOf('approved'),
      argumentsDigest: sha256Hex(JSON.stringify({ path: '/tmp/other', force: false }))
    };
    expect(await service.check(execFor(), facts)).toEqual({
      kind: 'deny',
      reason: 'tool "p11.tool" requires approval, but no approval channel is available'
    });
  });

  it('reconciles a policy-released card if it is reopened as mandatory-confirmation at the same revision', async () => {
    const argsDigest = sha256Hex(JSON.stringify({ path: '/tmp/p11', force: true }));
    let currentRecord: BridgedToolApprovalRecord = {
      ...recordOf('pending'),
      argumentsDigest: argsDigest,
      approvalReason: 'operation-confirmation'
    };
    const port: RunToolApprovalPort = {
      recordPendingApproval: async () => ({ outcome: 'resumed', record: currentRecord }),
      awaitApproval: async () => 'approved',
      decideApproval: async (input) => {
        if (currentRecord.approvalReason === 'mandatory-confirmation')
          return { outcome: 'refused', reason: 'digest-mismatch' };
        currentRecord = {
          ...currentRecord,
          status: input.decision,
          decidedAt: input.now.toISOString(),
          decidedBy: input.decidedBy
        };
        return { outcome: 'decided', record: currentRecord };
      },
      listApprovals: async () => [currentRecord],
      cancelPendingApprovals: async () => 0
    };
    const service = new BridgeApprovalService(holds, {
      port,
      policy: async () => ({ kind: 'allow', approvalRevision: 3 })
    });

    expect(await service.check(execFor(), facts)).toMatchObject({ kind: 'allow' });
    expect(currentRecord.status).toBe('approved');

    // Reopen the same card at the same policy revision as a mandatory confirmation.
    currentRecord = {
      ...currentRecord,
      status: 'pending',
      approvalReason: 'mandatory-confirmation',
      explanation: 'Confirm reopened mandatory action',
      decidedAt: null,
      decidedBy: null
    };
    expect(await service.check(execFor(), facts)).toEqual({
      kind: 'ask',
      reason: 'Confirm reopened mandatory action',
      approvalReason: 'mandatory-confirmation',
      approvalRevision: 3
    });
  });

  it('leaves the card to a person while the policy still asks, and without a policy', async () => {
    const { port, decided } = decidingPort();
    const asking = new BridgeApprovalService(holds, {
      port,
      policy: async () => ({ kind: 'ask' })
    });
    expect(await asking.check(execFor(), facts)).toMatchObject({ kind: 'ask' });
    expect(await new BridgeApprovalService(holds, { port }).check(execFor(), facts)).toEqual({
      kind: 'deny',
      reason: 'approval_policy_unavailable'
    });
    expect(decided).toHaveLength(0);
  });
});

describe('P11 orchestrator — pending approvals converge on terminal paths only', () => {
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  const client = new GatedGovernedClient(ledger.events);
  const approvals = new ScriptedApprovals();
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'p11-owner' });
  const orchestrator = new AgentRunOrchestrator({
    bootstrap,
    ledger,
    approvals: { port: approvals, timeoutMs: 5_000 }
  });
  const backends: MemorySessionPersistence[] = [];

  const ownershipFor = (suffix: string): SessionClaimInput => ({
    tenantId: 'tenant-p11o',
    conversationId: 'conv-p11o',
    runId: `run-p11o${suffix}`,
    runtimeSessionId: `sess-p11o${suffix}`,
    publicationId: 'pub-p11o',
    generationId: 'gen-p11o',
    createdAt: new Date().toISOString()
  });

  beforeAll(async () => {
    await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-p11o',
      ownerId: 'p11-owner',
      entries: [{ id: 'e-p11-persist', name: 'p11-memory-persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'p11-memory-persistence',
            createMemoryPersistencePlugin('p11-memory-persistence', backends, table)
          ]
        ])
      )
    });
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'P11 fixture route' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
        return bound ? invocationFor(bound, input.callId) : null;
      }
    });
  });

  afterAll(async () => {
    await orchestrator.dispose().then(
      () => undefined,
      () => undefined
    );
    await bootstrap.close();
  });

  it("a SUCCESSFUL settlement converges the run's pending asks before release", async () => {
    const settled: string[] = [];
    const onSettled: RunSettlementCallback = async (runId) => {
      settled.push(runId);
    };
    ledger.seedRun('run-p11oa');
    const selection = await orchestrator.selectOrCreate(
      {
        ownership: ownershipFor('a'),
        agentOptions: { provider: 'governed', model: 'p11-model' },
        resume: false
      },
      onSettled
    );
    if (selection.path !== 'bridge') throw new Error('P11: expected the bridge path');
    expect(await orchestrator.deliver('run-p11oa', 'input-a1', 'Settlement turn')).toBe(true);
    await until(() => client.inFlight);
    client.release();
    await selection.run.whenIdle();
    await until(() => settled.length === 1, 200);
    // The definitively-terminal flip happened, exactly once, for this run.
    await until(() => approvals.cancels.includes('run-p11oa'), 200);
    expect(approvals.cancels.filter((runId) => runId === 'run-p11oa')).toHaveLength(1);
    // Converge happens BEFORE release in the settlement path — the bridged
    // entry leaves in the step AFTER the cancels land, so await it.
    await until(() => !orchestrator.bridgedRunIds().includes('run-p11oa'), 200);
    expect(orchestrator.bridgedRunIds()).not.toContain('run-p11oa');
  });

  it('cancelBridgedRun converges the pending asks after the loop stops', async () => {
    ledger.seedRun('run-p11ob');
    const selection = await orchestrator.selectOrCreate({
      ownership: ownershipFor('b'),
      agentOptions: { provider: 'governed', model: 'p11-model' },
      resume: false
    });
    if (selection.path !== 'bridge') throw new Error('P11: expected the bridge path');
    expect(await orchestrator.cancelBridgedRun('run-p11ob')).toBe(true);
    expect(approvals.cancels).toContain('run-p11ob');
    expect(orchestrator.bridgedRunIds()).not.toContain('run-p11ob');
  });

  it('a PLAIN release (graceful restart) keeps the asks decidable — no terminal flip, ever', async () => {
    ledger.seedRun('run-p11oc');
    const selection = await orchestrator.selectOrCreate({
      ownership: ownershipFor('c'),
      agentOptions: { provider: 'governed', model: 'p11-model' },
      resume: false
    });
    if (selection.path !== 'bridge') throw new Error('P11: expected the bridge path');
    await orchestrator.release('run-p11oc');
    await delay(200);
    expect(approvals.cancels).not.toContain('run-p11oc');
    expect(orchestrator.bridgedRunIds()).not.toContain('run-p11oc');
  });
});
