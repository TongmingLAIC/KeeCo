import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import {
  openSqliteDelegationInboxStore,
  SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import { openSqliteDelegationOutboxStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import { RemoteDelegationService } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import type {
  DelegationInboxStore,
  DelegationOrderIdentity,
  DelegationOrderPayload,
  DelegationInboxOrderRecord
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox.js';
import type { RemoteDelegationExecutionPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import { RemoteDelegationInitiator } from '../packages/plugins/src/modules/sessions/service/src/delegation-initiator.js';
import type { DelegationTransportPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-initiator.js';
import type { CreateDelegationInput } from '../packages/plugins/src/modules/sessions/service/src/delegation.js';
import { localSessionDelegations } from './helpers/local-stores.js';
import { applySessionDelegationSchema } from '@keeco/local-schema';

const T0 = new Date();
const SCOPE = { tenantId: 'tenant-a' };
const NOW_MS = T0.getTime();

const identity = (seq: number, key = 'delegation:del_c1'): DelegationOrderIdentity => ({
  orderKey: key,
  initiatorScope: 'cloud:tenant-a',
  initiatorSeq: seq,
  orderDigest: `sha256:${key}:${seq}`
});

const payload = (deadlineMs = 60_000): DelegationOrderPayload => ({
  taskPrompt: 'watch the overnight feed',
  resultSchema: { type: 'object' },
  context: null,
  authorityCeiling: null,
  hardDeadline: NOW_MS + deadlineMs,
  budgetReference: null,
  materials: null,
  materialsDigest: null,
  sessionRef: 'sess_c',
  delegationRef: 'del_c1'
});

/** Counting execution stub — proves a pause never attempts admission. */
const executionStub = (): RemoteDelegationExecutionPort & { submits: number } => {
  const port: RemoteDelegationExecutionPort & { submits: number } = {
    submits: 0,
    submit: async () => {
      port.submits += 1;
      return { outcome: 'submitted', runId: 'run_x' };
    },
    cancel: async () => ({ outcome: 'terminal', status: 'succeeded' }),
    inspect: async () => ({ status: 'live', phase: 'running' }),
    loadResult: async () => null
  };
  return port;
};

/**
 * R13 磁盘满/队列满/中继超额 (06a case set, delivery doc R-13): a target
 * whose UNRESOLVED queue is at capacity refuses NEW orders with a bounded,
 * TRANSIENT pause — never a silent drop, never an unbounded accept, never a
 * durable rejection that a drained queue could not forgive. Disk-full
 * honesty (L19 discipline): storage errors propagate, never misreported.
 * Real SQLite twin + real facade + real initiator; execution port stubbed.
 */
describe('delegation inbox capacity (R13, SQLite)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let inbox: SqlDelegationInboxStore;
  let facade: RemoteDelegationService;
  let execution: ReturnType<typeof executionStub>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-r13-'));
    database = await SqliteDatabase.open(join(directory, 'loop.db'));
    inbox = await openSqliteDelegationInboxStore(database, { maxLiveOrders: 2 });
    execution = executionStub();
    facade = new RemoteDelegationService({
      inbox,
      execution,
      now: () => new Date(NOW_MS)
    });
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('rejects non-positive or fractional caps at construction, never at intake', () => {
    expect(() => new SqlDelegationInboxStore(sqliteEngine(database), { maxLiveOrders: 0 })).toThrow(
      TypeError
    );
    expect(
      () => new SqlDelegationInboxStore(sqliteEngine(database), { maxLiveOrders: 1.5 })
    ).toThrow(TypeError);
    expect(
      () => new SqlDelegationInboxStore(sqliteEngine(database), { maxLiveOrders: 2 })
    ).not.toThrow();
  });

  it('pauses the third fresh key with zero durable trace, and the pause is transient', async () => {
    expect(
      (
        await inbox.receiveOrder(
          'tenant-a',
          identity(1, 'delegation:a'),
          payload(),
          new Date(NOW_MS)
        )
      ).outcome
    ).toBe('created');
    expect(
      (
        await inbox.receiveOrder(
          'tenant-a',
          identity(2, 'delegation:b'),
          payload(),
          new Date(NOW_MS)
        )
      ).outcome
    ).toBe('created');
    // At capacity: the facade surfaces the pause, and admission is NEVER
    // attempted (no submit — nothing exists to admit).
    const paused = await facade.receiveOrder('tenant-a', identity(3, 'delegation:c'), payload());
    expect(paused).toEqual({ kind: 'paused', reason: 'queue_full' });
    expect(execution.submits).toBe(0);
    // Zero durable trace: no row was written for the paused key.
    expect(await inbox.getOrder('tenant-a', 'delegation:c')).toBeNull();
    // Drain one live slot (accept + settle → terminal, no longer unresolved).
    await inbox.acceptOrder('tenant-a', 'delegation:a', 'run_a', new Date(NOW_MS));
    const settled = await inbox.settleOrder(
      'tenant-a',
      'delegation:a',
      { status: 'failed', resultDigest: null },
      new Date(NOW_MS)
    );
    expect(settled?.state).toBe('failed');
    // The SAME key now retries cleanly through the normal pipeline — the
    // pause poisoned no watermark and left no row behind.
    const retried = await facade.receiveOrder('tenant-a', identity(3, 'delegation:c'), payload());
    expect(retried.kind).toBe('created');
    expect(execution.submits).toBe(1);
  });

  it('existing keys never pause: replay and conflict still answer at full capacity', async () => {
    await inbox.receiveOrder('tenant-a', identity(1, 'delegation:a'), payload(), new Date(NOW_MS));
    await inbox.receiveOrder('tenant-a', identity(2, 'delegation:b'), payload(), new Date(NOW_MS));
    const replay = await inbox.receiveOrder(
      'tenant-a',
      identity(1, 'delegation:a'),
      payload(),
      new Date(NOW_MS)
    );
    expect(replay.outcome).toBe('replay');
    // Same key, divergent digest: R07 conflict — never paused, never a second
    // execution.
    const conflict = await inbox.receiveOrder(
      'tenant-a',
      { ...identity(1, 'delegation:a'), orderDigest: 'sha256:divergent' },
      payload(),
      new Date(NOW_MS)
    );
    expect(conflict.outcome).toBe('conflict');
  });

  it('window_closed still answers at full capacity (watermark verdict precedes the probe)', async () => {
    // Build a watermark first: receive → accept → settle → collect advances
    // closed_through to seq 10 and deletes the row (it no longer counts).
    await inbox.receiveOrder('tenant-a', identity(10, 'delegation:w'), payload(), new Date(NOW_MS));
    await inbox.acceptOrder('tenant-a', 'delegation:w', 'run_w', new Date(NOW_MS));
    await inbox.settleOrder(
      'tenant-a',
      'delegation:w',
      { status: 'failed', resultDigest: null },
      new Date(NOW_MS)
    );
    expect(await inbox.collectRetained('tenant-a', new Date(NOW_MS), 10)).toBe(1);
    // Fill the queue to capacity with fresh windows.
    await inbox.receiveOrder('tenant-a', identity(11, 'delegation:a'), payload(), new Date(NOW_MS));
    await inbox.receiveOrder('tenant-a', identity(12, 'delegation:b'), payload(), new Date(NOW_MS));
    // A replayed CLOSED window gets its terminal answer — a read-only
    // verdict is free at full capacity and saves the initiator a retry.
    const closed = await inbox.receiveOrder(
      'tenant-a',
      identity(9, 'delegation:c'),
      payload(),
      new Date(NOW_MS)
    );
    expect(closed).toEqual({ outcome: 'rejected', reason: 'window_closed' });
  });

  it('renewals are not gated by capacity: existing work keeps its window', async () => {
    await inbox.receiveOrder('tenant-a', identity(1, 'delegation:a'), payload(), new Date(NOW_MS));
    await inbox.receiveOrder('tenant-a', identity(2, 'delegation:b'), payload(), new Date(NOW_MS));
    const renewed = await inbox.renewOrder(
      'tenant-a',
      'delegation:a',
      { renewalSeq: 1, extendedDeadline: NOW_MS + 600_000, requestedAt: NOW_MS },
      new Date(NOW_MS)
    );
    expect(renewed.outcome).toBe('applied');
    const order: DelegationInboxOrderRecord | null = await inbox.getOrder(
      'tenant-a',
      'delegation:a'
    );
    expect(order?.hardDeadline).toBe(NOW_MS + 600_000);
  });

  it('absent cap = unbounded (06a ruling preserved): five orders all land', async () => {
    const unbounded = await openSqliteDelegationInboxStore(database);
    const openFacade = new RemoteDelegationService({
      inbox: unbounded,
      execution,
      now: () => new Date(NOW_MS)
    });
    for (let seq = 1; seq <= 5; seq += 1) {
      const answer = await openFacade.receiveOrder(
        'tenant-a',
        identity(seq, `delegation:o${seq}`),
        payload()
      );
      expect(answer.kind).toBe('created');
    }
    expect(execution.submits).toBe(5);
  });

  it('initiator maps a paused wire answer to retry-later, never a verdict', async () => {
    // Sessions + delegations + outbox domains for the real initiator.
    const sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      sessionId: 'sess_c',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'R13 suite',
      now: T0
    });
    const delegations = localSessionDelegations(database);
    await applySessionDelegationSchema(database);
    const outbox = await openSqliteDelegationOutboxStore(database);
    const transport: DelegationTransportPort = {
      // Alive and full: the pause is distinguishable from unreachable on the
      // wire, but recovery has the same shape — the outbox row stays.
      receiveOrder: async () => ({ kind: 'paused', reason: 'queue_full' }),
      receiveCancel: async () => ({ outcome: 'unreachable' }),
      readReceipt: async () => 'unreachable',
      readResult: async () => 'unreachable',
      renewOrder: async () => ({ outcome: 'unreachable' })
    };
    const initiator = new RemoteDelegationInitiator({
      delegations,
      outbox,
      transport,
      initiatorScope: 'cloud:tenant-a',
      now: () => new Date(NOW_MS)
    });
    const input: CreateDelegationInput = {
      delegationId: 'del_c1',
      parentRunId: 'run_parent_c',
      kind: 'task',
      taskPrompt: 'watch the overnight feed',
      resultSchema: { type: 'object' },
      context: { taskPrompt: 'watch the overnight feed', inputs: {} },
      recoveryCapability: null,
      depth: 1,
      resourceKeys: [],
      waitFor: [],
      createdByType: 'human',
      createdById: 'user-owner',
      authorityCeiling: null,
      now: new Date(NOW_MS)
    };
    const sent = await initiator.delegate(SCOPE, 'sess_c', input, 'edge:device-9', {
      hardDeadline: NOW_MS + 600_000,
      budgetReference: null
    });
    // Transport state, never a delegation verdict: the order stays
    // pending admission (reconcile re-drives) and no seq was consumed by
    // a settlement that never happened.
    expect(sent).toEqual({ status: 'pending_admission', orderKey: 'delegation:del_c1' });
    const order = await outbox.getOrder('tenant-a', 'delegation:del_c1');
    expect(order?.renewalSeq).toBe(0);
  });

  it('a full disk propagates — never misreported as created or paused (L19)', async () => {
    // Object.create keeps every real method; only receiveOrder fails the way
    // the storage layer would on a full disk.
    const failing = Object.create(inbox) as DelegationInboxStore;
    failing.receiveOrder = async () => {
      throw new Error('sqlite_query_failed: database or disk is full');
    };
    const failingFacade = new RemoteDelegationService({
      inbox: failing,
      execution,
      now: () => new Date(NOW_MS)
    });
    await expect(
      failingFacade.receiveOrder('tenant-a', identity(1, 'delegation:a'), payload())
    ).rejects.toThrow('database or disk is full');
    expect(execution.submits).toBe(0);
    // And the real store still has nothing for that key.
    expect(await inbox.getOrder('tenant-a', 'delegation:a')).toBeNull();
  });
});
