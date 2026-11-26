/**
 * F01.5 adoption rounds and start failures, on the REAL AgentRunBridge /
 * AgentRunOrchestrator over the fixture ledger:
 * - One adoption round routes its nominees one by one: a run whose routing
 *   throws is reported on its own and the runs behind it are still adopted.
 * - A start failure caused by the run's own durable facts (a stored session
 *   log this build cannot read, another event at an accepted input's seq) ends
 *   the run with a readable reason, so no later pass adopts it again.
 * - Capacity and transient failures leave the run to the next holder.
 *
 * The terminal projection (failUnrecoverableRun) is the one PgRunLedgerPort and
 * SqliteRunLedgerPort provide; the fixture ledger mirrors it here.
 */
import { afterEach, afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HarnessGeneration, SessionClaimInput, SessionOwnershipRecord } from '@keeco/harness';
import {
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError
} from '@keeco/harness/runtime/session';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import { createUserMessage } from '@keeco/harness/runtime/types';
import {
  AgentRunBridge,
  AgentRunOrchestrator,
  HarnessBootstrap,
  adoptBridgeRecoverableRuns
} from '@keeco/execution-plane';
import type { BridgedAgentRun, RunSettlementCallback } from '@keeco/execution-plane';
import {
  FixtureSessionTable,
  GatedGovernedClient,
  MemoryRunLedger,
  MemorySessionPersistence,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  until
} from './fixtures/dsh-run-path/helpers.js';

const AGENT_OPTIONS = { provider: 'governed', model: 'f01a-model' };

/** The fixture ledger plus the run-row side of failUnrecoverableRun. */
class TerminalRunLedger extends MemoryRunLedger {
  /** The reason each terminally ended run carries, by run id. */
  readonly failures = new Map<string, string>();

  async failUnrecoverableRun(ownership: SessionOwnershipRecord, reason: string): Promise<boolean> {
    const run = this.runFacts(ownership.runId);
    const hold = this.claimFacts(ownership.runtimeSessionId);
    if (!run) return false;
    // An already-terminal row or a lost hold converges without settling.
    if (run.status !== 'running') return true;
    if (!hold || hold.released || hold.fence !== ownership.writerFence) return true;
    Object.assign(run, { status: 'failed' });
    this.failures.set(ownership.runId, reason);
    return true;
  }
}

/** The `user/message` event the bridge commits for one accepted input. */
function acceptedInputEvent(seq: number, inputId: string, text: string): SessionEvent {
  return {
    type: 'user/message',
    seq,
    time: Date.now(),
    data: createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user', inputId }
    }),
    surfaceOp: 'append'
  } as unknown as SessionEvent;
}

describe('F01.5 adoption rounds isolate one run from the next', () => {
  const table = new FixtureSessionTable();
  const ledger = new TerminalRunLedger({ table });
  const client = new GatedGovernedClient(ledger.events);
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'f01a-owner' });
  const backends: MemorySessionPersistence[] = [];
  let generation!: HarnessGeneration;

  const ownershipFor = (suffix: string): SessionClaimInput => ({
    tenantId: 'tenant-f01a',
    conversationId: `conv-f01a-${suffix}`,
    runId: `run-${suffix}`,
    runtimeSessionId: `sess-${suffix}`,
    publicationId: 'pub-f01a',
    generationId: 'gen-f01a',
    createdAt: new Date().toISOString()
  });
  /** One session's stored log refuses to open, as a backend read refusal surfaces it. */
  const refuseSessionOpen = (sessionId: string, cause: Error) => {
    const backend = backends[0]!;
    const open = backend.open.bind(backend);
    return vi.spyOn(backend, 'open').mockImplementation(async (id, access) => {
      if (String(id) === sessionId) throw cause;
      return open(id, access);
    });
  };

  beforeAll(async () => {
    generation = await bootstrap.mount({
      role: 'api',
      publicationId: 'pub-f01a',
      ownerId: 'f01a-owner',
      entries: [{ id: 'e-f01a-persist', name: 'f01a-memory-persistence' }],
      moduleResolver: fixtureResolver(
        new Map([
          [
            'f01a-memory-persistence',
            createMemoryPersistencePlugin('f01a-memory-persistence', backends, table)
          ]
        ])
      )
    });
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'F01.5 fixture route' } },
      clientFor: () => client,
      resolveInvocation: async (input) => {
        const bound = await ledger.resolveRunForSession(input.sessionId ?? '');
        return bound ? invocationFor(bound, input.callId) : null;
      }
    });
  });

  afterAll(async () => {
    await bootstrap.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('adoptBridgeRecoverableRuns', () => {
    it('reports a run whose routing throws and still routes the runs behind it', async () => {
      const failing = { runId: 'run-failing', tenantId: 'tenant' };
      const healthy = { runId: 'run-healthy', tenantId: 'tenant' };
      const failure = new Error('route_run_facts_missing');
      const routed: string[] = [];
      const onFailed = vi.fn();
      await adoptBridgeRecoverableRuns({
        scan: async () => [failing, healthy],
        route: async (entry) => {
          if (entry === failing) throw failure;
          routed.push(entry.runId);
        },
        onFailed
      });
      expect(routed).toEqual(['run-healthy']);
      expect(onFailed).toHaveBeenCalledExactlyOnceWith(failing, failure);
    });

    it('routes nothing when the scan itself fails', async () => {
      const route = vi.fn();
      const failure = new Error('relation "agent_runs" does not exist');
      await expect(
        adoptBridgeRecoverableRuns({
          scan: async () => {
            throw failure;
          },
          route,
          onFailed: () => undefined
        })
      ).rejects.toBe(failure);
      expect(route).not.toHaveBeenCalled();
    });
  });

  it('a run whose stored session log cannot be read ends with its reason, and the run behind it is still adopted', async () => {
    const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
    const doomed = ownershipFor('doomed');
    const healthy = ownershipFor('healthy');
    ledger.seedRun(doomed.runId);
    ledger.seedRun(healthy.runId);
    const unreadable =
      `stored session "${doomed.runtimeSessionId}" failed validation: ` +
      'tool/result without a pending call';
    refuseSessionOpen(
      doomed.runtimeSessionId,
      new SessionPersistenceCorruptionError(unreadable, {
        cause: new TypeError('invalid envelope')
      })
    );
    const settled: string[] = [];
    const settle: RunSettlementCallback = async (runId, context) => {
      settled.push(`${runId}:${context.writerFence}`);
    };
    const bridged: BridgedAgentRun[] = [];
    const onFailed = vi.fn();
    try {
      await adoptBridgeRecoverableRuns({
        // The scan's fixed order puts the failing run first.
        scan: async () => [doomed, healthy],
        route: async (entry) => {
          const ownership = [doomed, healthy].find((run) => run.runId === entry.runId);
          if (!ownership) throw new Error(`not a nominee: ${entry.runId}`);
          const selection = await orchestrator.selectOrCreate(
            {
              ownership,
              agentOptions: AGENT_OPTIONS,
              resume: entry.runId === doomed.runId
            },
            settle
          );
          if (selection.path === 'bridge') bridged.push(selection.run);
        },
        onFailed
      });

      // The failing run is terminal with the reason on its row…
      expect(onFailed).toHaveBeenCalledTimes(1);
      expect(onFailed.mock.calls[0]?.[0].runId).toBe(doomed.runId);
      expect(ledger.runFacts(doomed.runId)?.status).toBe('failed');
      expect(ledger.failures.get(doomed.runId)).toBe(unreadable);
      expect(ledger.claimFacts(doomed.runtimeSessionId)?.released).toBe(true);
      // …and it cost the healthy run nothing: the same round bridged it.
      expect(ledger.runFacts(healthy.runId)?.status).toBe('running');
      expect(orchestrator.bridgedRunIds()).toEqual([healthy.runId]);
      expect(bridged).toHaveLength(1);
      expect(await orchestrator.deliver(healthy.runId, 'in-healthy', 'the healthy turn')).toBe(
        true
      );
      await until(() => client.inFlight);
      client.release();
      await bridged[0]!.whenIdle();
      await until(() => settled.length === 1);
      expect(settled[0]).toBe(`${healthy.runId}:${bridged[0]!.ownership.writerFence}`);
      expect(ledger.inputState(healthy.runId, 'in-healthy').processed).toBe(true);
    } finally {
      client.release();
      await orchestrator.dispose().then(
        () => undefined,
        () => undefined
      );
    }
  });

  it.each([
    {
      name: 'a corrupt stored log',
      cause: () =>
        new SessionPersistenceCorruptionError('stored session failed validation: unknown field', {
          cause: new TypeError('invalid envelope')
        }),
      reason: 'stored session failed validation: unknown field'
    },
    {
      name: 'a log format this build cannot read',
      cause: () =>
        new SessionFormatUnsupportedError(
          'session uses log format v9, but this harness reads only v2: upgrade the harness to open it'
        ),
      reason:
        'session uses log format v9, but this harness reads only v2: upgrade the harness to open it'
    },
    ...[
      'session_restore_budget_exceeded',
      'session_read_budget_exceeded',
      'session_checkpoint_budget_exceeded',
      'session_history_read_budget_exceeded',
      'session_event_memory_budget_exceeded'
    ].map((code) => ({
      name: code,
      cause: () => new Error(code),
      reason: `会话记录无法恢复（${code}），请重新发送消息。`
    }))
  ])('ends a run whose start fails on $name', async ({ name, cause, reason }) => {
    const ownership = ownershipFor(name);
    ledger.seedRun(ownership.runId);
    const failure = cause();
    refuseSessionOpen(ownership.runtimeSessionId, failure);
    const bridge = new AgentRunBridge(generation, ledger);
    try {
      await expect(
        bridge.start({ ownership, agentOptions: AGENT_OPTIONS, resume: true })
      ).rejects.toBe(failure);
      expect(ledger.runFacts(ownership.runId)).toMatchObject({ status: 'failed' });
      expect(ledger.failures.get(ownership.runId)).toBe(reason);
      expect(ledger.claimFacts(ownership.runtimeSessionId)?.released).toBe(true);
    } finally {
      await bridge.dispose();
    }
  });

  it('ends a run whose stored log holds another event at its accepted input seq', async () => {
    const ownership = ownershipFor('conflict');
    ledger.seedRun(ownership.runId);
    const holder = new AgentRunBridge(generation, ledger);
    const run = await holder.start({ ownership, agentOptions: AGENT_OPTIONS, resume: false });
    // The holder accepted its input and stopped before its loop claimed it.
    const seq = ledger.sessionLogFacts(ownership.runtimeSessionId)!.eventCount;
    await ledger.recordRunInput({
      runId: ownership.runId,
      inputId: 'in-conflict',
      content: 'the accepted turn'
    });
    await ledger.acceptRunInput({
      runId: ownership.runId,
      runtimeSessionId: ownership.runtimeSessionId,
      inputId: 'in-conflict',
      tenantId: ownership.tenantId,
      writerFence: run.ownership.writerFence,
      expectedSessionEventCount: seq,
      event: acceptedInputEvent(seq, 'in-conflict', 'the accepted turn')
    });
    await holder.dispose();
    // The stored log no longer carries this input's event at the seq its
    // acceptance receipt names.
    table.peek(ownership.runtimeSessionId)![seq] = acceptedInputEvent(
      seq,
      'foreign-input',
      'written over the accepted input'
    );

    const next = new AgentRunBridge(generation, ledger);
    try {
      await expect(
        next.start({ ownership, agentOptions: AGENT_OPTIONS, resume: false })
      ).rejects.toThrow('session-event-conflict');
      expect(ledger.runFacts(ownership.runId)?.status).toBe('failed');
      expect(ledger.failures.get(ownership.runId)).toBe(
        `input_reconciliation_required: accept input in-conflict on run ${ownership.runId} refused: session-event-conflict`
      );
      expect(ledger.claimFacts(ownership.runtimeSessionId)?.released).toBe(true);
    } finally {
      await next.dispose();
    }
  });

  it.each([
    {
      suffix: 'capacity',
      name: 'restore capacity',
      cause: () => new Error('session_restore_capacity_exceeded')
    },
    {
      suffix: 'transport',
      name: 'a storage transport failure',
      cause: () => Object.assign(new Error('connection terminated'), { code: 'ECONNRESET' })
    }
  ])(
    'leaves the run to the next holder when its start fails on $name',
    async ({ suffix, cause }) => {
      const ownership = ownershipFor(`retry-${suffix}`);
      ledger.seedRun(ownership.runId);
      const failed = vi.spyOn(ledger, 'failUnrecoverableRun');
      const failure = cause();
      refuseSessionOpen(ownership.runtimeSessionId, failure);
      const bridge = new AgentRunBridge(generation, ledger);
      try {
        await expect(
          bridge.start({ ownership, agentOptions: AGENT_OPTIONS, resume: true })
        ).rejects.toBe(failure);
        // Nothing terminal was written, and the writer lease is free again.
        expect(failed).not.toHaveBeenCalled();
        expect(ledger.runFacts(ownership.runId)?.status).toBe('running');
        expect(ledger.failures.has(ownership.runId)).toBe(false);
        const abandoned = ledger.claimFacts(ownership.runtimeSessionId);
        expect(abandoned?.released).toBe(true);
        // Once the condition clears, the next holder starts the same run.
        vi.restoreAllMocks();
        const resumed = await bridge.start({
          ownership,
          agentOptions: AGENT_OPTIONS,
          resume: false
        });
        expect(resumed.ownership.writerFence).not.toBe(abandoned?.fence);
        await resumed.dispose();
      } finally {
        await bridge.dispose();
      }
    }
  );
});
