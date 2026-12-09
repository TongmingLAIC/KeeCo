import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import type { SqlSessionStore } from '../packages/plugins/src/modules/sessions/service/src/session-store.js';
import {
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import {
  openSqliteDelegationOutboxStore,
  type SqlDelegationOutboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import { RemoteDelegationService } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import { createAgentRunDelegationExecution } from '../packages/plugins/src/modules/sessions/service/src/delegation-execution-agentrun.js';
import {
  RemoteDelegationInitiator,
  orderKeyOf,
  delegationMaterialsDigest
} from '../packages/plugins/src/modules/sessions/service/src/delegation-initiator.js';
import type {
  DelegationTransportPort,
  PendingStallRecord,
  ReconcileFailureRecord,
  ReconcileRefusalReason
} from '../packages/plugins/src/modules/sessions/service/src/delegation-initiator.js';
import type { CreateDelegationInput } from '../packages/plugins/src/modules/sessions/service/src/delegation.js';
// B2 (pending-abandon, A01 ruling 2026-10-18): drive the REAL human terminal
// through the same service the route calls. `abandonDelegation` reads only the
// store + delegation store + `execution.cancelRun`, so the unexercised
// constructor dependencies are pinned stubs below — deliberately throwing, so
// an unexpected call is a failure rather than a silent pass.
import { SessionDelegation } from '../packages/plugins/src/modules/sessions/service/src/delegation.js';
import type {
  SessionExecutionPort,
  SessionService
} from '../packages/plugins/src/modules/sessions/service/src/service.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { AgentRunService } from '../packages/agent-runtime/src/service.js';
import type { DriverPatch } from '../packages/agent-runtime/src/store/port.js';
// A03's real quota ledger — the target admits only a FUNDED budgetReference
// (R16/R24); production wires exactly this port (local-entry budget seam).
import { MemoryBudgetReservations } from '../packages/quota/src/reservations.js';
import { localSessionDelegations } from './helpers/local-stores.js';
import { applySessionDelegationSchema } from '@keeco/local-schema';
import type { SqlSessionDelegationStore } from '@keeco/session';

// SQLite has no server clock — the host epoch IS the ledger clock, so
// the whole two-facade loop runs on one mutable epoch.
const T0 = new Date();
const SCOPE = { tenantId: 'tenant-a' };

/**
 * Structural twins of `apps/api`'s typed transport failures. The production
 * classes set `this.name` explicitly and carry status/code; `packages/**` may
 * not import `apps/**`, so W5-RECONCILE classifies exactly this shape.
 */
class DelegationTransportRejection extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(`delegation transport failed: ${status} ${code}`);
    this.name = 'DelegationTransportError';
  }
}
class DelegationVersionRejection extends Error {
  constructor(readonly supported: readonly number[]) {
    super('delegation protocol version unsupported');
    this.name = 'DelegationVersionUnsupportedError';
  }
}

/**
 * EC-06a initiator half: RemoteDelegationInitiator over the REAL sessions
 * delegation store + outbox, driven through an in-process transport at the
 * REAL target facade over the REAL agent-runtime ledger — the full basic
 * remote-delegation loop with zero mocks below the transport seam.
 */
describe('remote delegation initiator (SQLite, full loop)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let sessions: SqlSessionStore;
  let delegations: SqlSessionDelegationStore;
  let runs: SqliteRunStore;
  let target: RemoteDelegationService;
  let targetInbox: SqlDelegationInboxStore;
  let targetBudget: MemoryBudgetReservations;
  let outbox: SqlDelegationOutboxStore;
  let initiator: RemoteDelegationInitiator;
  let transport: DelegationTransportPort;
  let sentOrders: Array<{ orderKey: string; initiatorSeq: number; orderDigest: string }>;
  let reachable: boolean;
  let nowMs: number;

  const input = (overrides: Partial<CreateDelegationInput> = {}): CreateDelegationInput => ({
    delegationId: 'del_i1',
    parentRunId: 'run_parent_1',
    kind: 'task',
    taskPrompt: 'summarize the quarterly report',
    resultSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } }
    },
    context: { taskPrompt: 'summarize the quarterly report', inputs: { doc: 'a.txt' } },
    recoveryCapability: null,
    depth: 1,
    resourceKeys: [],
    waitFor: [],
    createdByType: 'human',
    createdById: 'user-owner',
    authorityCeiling: null,
    now: new Date(nowMs),
    ...overrides
  });
  const extras = { hardDeadline: T0.getTime() + 120_000, budgetReference: 'resv-9' };

  const drive = async (runId: string, patch: DriverPatch) => {
    const run = await runs.getRun(runId);
    if (!run) throw new Error(`run missing: ${runId}`);
    const next = await runs.advanceDriver(runId, run.driverVersion, patch, new Date(nowMs));
    if (!next) throw new Error(`driver version conflict on ${runId}`);
    return next;
  };

  const delegate = async (overrides: Partial<CreateDelegationInput> = {}, extraOverrides = {}) =>
    initiator.delegate(SCOPE, 'sess_i', input(overrides), 'edge:device-3', {
      ...extras,
      ...extraOverrides
    });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-initiator-'));
    database = await SqliteDatabase.open(join(directory, 'loop.db'));
    sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      sessionId: 'sess_i',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'initiator suite',
      now: T0
    });
    delegations = localSessionDelegations(database);
    await applySessionDelegationSchema(database);
    runs = await SqliteRunStore.open(database);
    const service = new AgentRunService({
      store: runs,
      targets: [],
      authority: 'edge-delegation-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      now: () => new Date(nowMs)
    });
    // 'delegations' domain: v1 (inbox) MUST migrate before v2 (outbox).
    targetInbox = await openSqliteDelegationInboxStore(database);
    // Every order this suite seals carries budgetReference 'resv-9' — the
    // initiator side reserves under that deterministic identity before the
    // wire, so the target's admit-time verification must find it funded.
    targetBudget = new MemoryBudgetReservations();
    expect(
      await targetBudget.reserve({
        id: 'resv-9',
        tenantId: 'tenant-a',
        bucket: 'delegation',
        limit: 1000,
        amount: 100,
        windowMs: 60_000
      })
    ).toBe(true);
    target = new RemoteDelegationService({
      inbox: targetInbox,
      execution: createAgentRunDelegationExecution({
        service,
        store: runs,
        now: () => new Date(nowMs)
      }),
      budget: targetBudget,
      retentionMs: 1000,
      now: () => new Date(nowMs)
    });
    outbox = await openSqliteDelegationOutboxStore(database);
    nowMs = T0.getTime();
    reachable = true;
    sentOrders = [];
    transport = {
      receiveOrder: async (tenantId, identity, payload) => {
        if (!reachable) return { kind: 'unreachable' };
        sentOrders.push({
          orderKey: identity.orderKey,
          initiatorSeq: identity.initiatorSeq,
          orderDigest: identity.orderDigest
        });
        return target.receiveOrder(tenantId, identity, payload);
      },
      receiveCancel: async (tenantId, orderKey) => {
        if (!reachable) return { outcome: 'unreachable' };
        return target.receiveCancel(tenantId, orderKey);
      },
      readReceipt: async (tenantId, orderKey) => {
        if (!reachable) return 'unreachable';
        return target.readReceipt(tenantId, orderKey);
      },
      readResult: async (tenantId, orderKey) => {
        if (!reachable) return 'unreachable';
        const value = await target.readResult(tenantId, orderKey);
        return value === null ? { status: 'unavailable' } : { status: 'loaded', value };
      },
      renewOrder: async (tenantId, orderKey, renewal) => {
        if (!reachable) return { outcome: 'unreachable' };
        return target.renew(tenantId, orderKey, renewal);
      }
    };
    initiator = new RemoteDelegationInitiator({
      delegations,
      outbox,
      transport,
      initiatorScope: 'cloud:tenant-a',
      now: () => new Date(nowMs)
    });
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps the order durable across a transport outage and replays one run (R01)', async () => {
    reachable = false;
    const first = await delegate();
    expect(first).toEqual({ status: 'pending_admission', orderKey: 'delegation:del_i1' });
    // Durable-first: the delegation row and the sealed outbox order exist
    // even though nothing left the node.
    const pending = await delegations.getDelegation(SCOPE, 'sess_i', 'del_i1');
    expect(pending).toMatchObject({ state: 'pending', executionScope: 'edge:device-3' });
    expect(await outbox.getOrder('tenant-a', 'delegation:del_i1')).toMatchObject({
      initiatorScope: 'cloud:tenant-a',
      targetScope: 'edge:device-3'
    });
    reachable = true;
    const reconciled = await initiator.reconcile(SCOPE, 'sess_i', 10);
    expect(reconciled).toEqual([{ orderKey: 'delegation:del_i1', outcome: 'dispatched' }]);
    expect(sentOrders).toHaveLength(1);
    const dispatched = await delegations.getDelegation(SCOPE, 'sess_i', 'del_i1');
    expect(dispatched).toMatchObject({ state: 'dispatched', childRunId: null });
    const runId = (await target.readReceipt('tenant-a', 'delegation:del_i1'))?.runId;
    expect(runId).toBeTruthy();
    // Crash-before-accept replay: the SAME sealed order re-sends with the
    // same key, seq and digest — the target answers the SAME run.
    await delegations.setDelegationState(SCOPE, 'sess_i', 'del_i1', 'pending', new Date(nowMs));
    await initiator.reconcile(SCOPE, 'sess_i', 10);
    expect(sentOrders).toHaveLength(2);
    expect(sentOrders[1]).toEqual(sentOrders[0]);
    expect((await target.readReceipt('tenant-a', 'delegation:del_i1'))?.runId).toBe(runId);
  });

  it('settles from target facts and enforces the declared result schema', async () => {
    const good = await delegate();
    expect(good.status).toBe('dispatched');
    const runId = (await target.readReceipt('tenant-a', 'delegation:del_i1'))!.runId!;
    await drive(runId, { status: 'running' });
    await drive(runId, {
      status: 'succeeded',
      output: JSON.stringify({ summary: 'quarterly done' })
    });
    // The target's own convergence pass settles its inbox from ledger facts
    // (in production the target process runs it; the initiator never does).
    await target.converge('tenant-a', 10);
    const settled = await initiator.reconcile(SCOPE, 'sess_i', 10);
    expect(settled).toEqual([{ orderKey: 'delegation:del_i1', outcome: 'settled' }]);
    const record = await delegations.getDelegation(SCOPE, 'sess_i', 'del_i1');
    expect(record).toMatchObject({
      state: 'settled',
      result: { summary: 'quarterly done' },
      resultValid: true
    });
    // A result that misses the declared schema settles FAILED, never
    // silently — same rule as the local settlement path.
    const bad = await delegate({ delegationId: 'del_i2' });
    expect(bad.status).toBe('dispatched');
    const badRunId = (await target.readReceipt('tenant-a', 'delegation:del_i2'))!.runId!;
    await drive(badRunId, { status: 'running' });
    await drive(badRunId, { status: 'succeeded', output: 'plain prose' });
    await target.converge('tenant-a', 10);
    const failed = await initiator.reconcile(SCOPE, 'sess_i', 10);
    expect(failed).toContainEqual({ orderKey: 'delegation:del_i2', outcome: 'failed' });
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_i2')).toMatchObject({
      state: 'failed',
      failure: { code: 'result_schema_invalid' }
    });
  });

  it('settles a target rejection durably (R06)', async () => {
    const late = await delegate({}, { hardDeadline: T0.getTime() - 1 });
    expect(late).toMatchObject({
      status: 'failed',
      reason: 'hard_deadline_passed'
    });
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_i1')).toMatchObject({
      state: 'failed',
      failure: { code: 'hard_deadline_passed' }
    });
    expect(sentOrders).toHaveLength(1);
  });

  it('distinguishes canceled from failed on terminal receipts (R05)', async () => {
    // Canceled: cancel requested, target cancels, reconciliation settles
    // 'canceled' even though the receipt vocabulary has no canceled state.
    await delegate();
    const cancel = await initiator.cancel(SCOPE, 'sess_i', 'del_i1');
    expect(cancel).toMatchObject({ outcome: 'canceling' });
    expect(
      (await outbox.getOrder('tenant-a', 'delegation:del_i1'))?.cancelRequestedAt
    ).not.toBeNull();
    await target.converge('tenant-a', 10);
    const reconciled = await initiator.reconcile(SCOPE, 'sess_i', 10);
    expect(reconciled).toEqual([{ orderKey: 'delegation:del_i1', outcome: 'canceled' }]);
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_i1')).toMatchObject({
      state: 'canceled'
    });
    // Failed: no cancel requested — the same terminal receipt shape settles
    // 'failed' instead.
    await delegate({ delegationId: 'del_i2' });
    const runId = (await target.readReceipt('tenant-a', 'delegation:del_i2'))!.runId!;
    await drive(runId, { status: 'running' });
    await drive(runId, { status: 'failed', failure: { code: 'task_blocked', message: 'stuck' } });
    await target.converge('tenant-a', 10);
    await initiator.reconcile(SCOPE, 'sess_i', 10);
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_i2')).toMatchObject({
      state: 'failed',
      failure: { code: 'remote_failed' }
    });
  });

  it('never re-orders after the retention window closes (R19/R20)', async () => {
    await delegate();
    const runId = (await target.readReceipt('tenant-a', 'delegation:del_i1'))!.runId!;
    await drive(runId, { status: 'running' });
    await drive(runId, { status: 'succeeded', output: JSON.stringify({ summary: 'gone' }) });
    await target.converge('tenant-a', 10);
    nowMs += 2000;
    const reconciled = await initiator.reconcile(SCOPE, 'sess_i', 10);
    expect(reconciled).toEqual([{ orderKey: 'delegation:del_i1', outcome: 'failed' }]);
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_i1')).toMatchObject({
      state: 'failed',
      failure: { code: 'result_expired' }
    });
    // No new order ever left: the single send is the whole history.
    expect(sentOrders).toHaveLength(1);
    expect(sentOrders[0]!.orderKey).toBe(orderKeyOf('del_i1'));
  });

  it('seals staged materials verbatim and the target persists them (05a)', async () => {
    const envelope = {
      format: 'keeco.resource-memory.v1',
      materials: [{ label: 'quarterly', text: 'the quarterly report body' }]
    };
    const sent = await initiator.delegate(SCOPE, 'sess_i', input(), 'edge:device-3', {
      ...extras,
      materials: envelope
    });
    expect(sent.status).toBe('dispatched');
    // The outbox sealed the envelope VERBATIM and DERIVED its digest — a
    // re-send carries the same bytes and the same derived digest.
    const order = await outbox.getOrder('tenant-a', 'delegation:del_i1');
    expect(order?.payload.materials).toEqual(envelope);
    expect(order?.payload.materialsDigest).toBe(delegationMaterialsDigest(envelope));
    // The target's DURABLE row holds the envelope + digest: the accept path
    // reads the row (not the wire payload), so the receive→admit crash
    // window cannot lose the materials.
    const record = await targetInbox.getOrder('tenant-a', 'delegation:del_i1');
    expect(record).toMatchObject({
      state: 'accepted',
      materialsDigest: delegationMaterialsDigest(envelope)
    });
    expect(record?.materials).toEqual(envelope);
    expect(record?.runId).toBe((await target.readReceipt('tenant-a', 'delegation:del_i1'))!.runId);
  });

  // ---- W5-RECONCILE (gate 附则 #7-E): row isolation, typed outcomes, durable why ----

  const withSink = (
    transportOverride: DelegationTransportPort,
    sink: (record: ReconcileFailureRecord) => Promise<void>
  ) =>
    new RemoteDelegationInitiator({
      delegations,
      outbox,
      transport: transportOverride,
      initiatorScope: 'cloud:tenant-a',
      reconcileFailures: sink,
      now: () => new Date(nowMs)
    });

  it('isolates a refused row, lets its sibling settle, and records one deterministic why', async () => {
    await delegate();
    await delegate({ delegationId: 'del_i2' });
    // The sibling completes at the target, so the SAME pass must still settle it.
    const runId = (await target.readReceipt('tenant-a', 'delegation:del_i2'))!.runId!;
    await drive(runId, { status: 'running' });
    await drive(runId, { status: 'succeeded', output: JSON.stringify({ summary: 'second done' }) });
    await target.converge('tenant-a', 10);
    const refusals: ReconcileFailureRecord[] = [];
    const isolated = withSink(
      {
        ...transport,
        readReceipt: async (tenantId, orderKey) => {
          if (orderKey === 'delegation:del_i1')
            throw new DelegationTransportRejection(401, 'delegation_authentication_required');
          return transport.readReceipt(tenantId, orderKey);
        }
      },
      async (record) => {
        refusals.push(record);
      }
    );
    const outcomes = await isolated.reconcile(SCOPE, 'sess_i', 10);
    // The refusal is TYPED (never 'unreachable'), and the sibling was not starved.
    expect(outcomes).toContainEqual({
      orderKey: 'delegation:del_i1',
      outcome: 'refused',
      reason: 'credential_rejected'
    });
    expect(outcomes).toContainEqual({ orderKey: 'delegation:del_i2', outcome: 'settled' });
    // A refusal is not a terminal verdict: the row keeps its durable state.
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_i1')).toMatchObject({
      state: 'dispatched'
    });
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_i2')).toMatchObject({
      state: 'settled',
      result: { summary: 'second done' }
    });
    // Durable "why": the driver receives a fully-described, deterministic record.
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toEqual({
      eventId: 'delegation:remote-refused:delegation:del_i1:credential_rejected',
      sessionId: 'sess_i',
      orderKey: 'delegation:del_i1',
      targetScope: 'edge:device-3',
      observedAt: nowMs,
      outcome: 'refused',
      reason: 'credential_rejected'
    });
    // Repeat passes converge on ONE identity — the driver dedupes on eventId.
    await isolated.reconcile(SCOPE, 'sess_i', 10);
    expect(refusals).toHaveLength(2);
    expect(refusals[1]!.eventId).toBe(refusals[0]!.eventId);
  });

  it('classifies every transport answer into the frozen reason vocabulary', async () => {
    const cases: Array<{
      id: string;
      error: () => Error;
      reason: ReconcileRefusalReason;
    }> = [
      {
        id: 'c401',
        error: () => new DelegationTransportRejection(401, 'delegation_authentication_required'),
        reason: 'credential_rejected'
      },
      {
        id: 'c403',
        error: () => new DelegationTransportRejection(403, 'delegation_principal_denied'),
        reason: 'permission_denied'
      },
      {
        id: 'c404',
        error: () => new DelegationTransportRejection(404, 'delegation_order_not_found'),
        reason: 'not_found'
      },
      {
        id: 'c400',
        error: () => new DelegationTransportRejection(400, 'INVALID_REQUEST'),
        reason: 'protocol_error'
      },
      {
        id: 'cver',
        error: () => new DelegationVersionRejection([2]),
        reason: 'protocol_error'
      },
      {
        // status 0 = a LOCAL typed refusal: no bytes left this node.
        id: 'ccred',
        error: () => new DelegationTransportRejection(0, 'delegation_credential_unavailable'),
        reason: 'credential_rejected'
      },
      {
        id: 'cscope',
        error: () => new DelegationTransportRejection(0, 'delegation_scope_mismatch'),
        reason: 'permission_denied'
      },
      {
        // The target answered with a server error we cannot classify further.
        id: 'c500',
        error: () => new DelegationTransportRejection(500, 'transport_error'),
        reason: 'unknown'
      }
    ];
    for (const item of cases)
      expect(await delegate({ delegationId: `del_${item.id}`, maxChildren: 64 })).toMatchObject({
        status: 'dispatched'
      });
    const byOrderKey = new Map<string, (typeof cases)[number]>(
      cases.map((item) => [`delegation:del_${item.id}`, item] as const)
    );
    const refusals: ReconcileFailureRecord[] = [];
    const isolated = withSink(
      {
        ...transport,
        readReceipt: async (tenantId, orderKey) => {
          const item = byOrderKey.get(orderKey);
          if (item) throw item.error();
          return transport.readReceipt(tenantId, orderKey);
        }
      },
      async (record) => {
        refusals.push(record);
      }
    );
    const outcomes = await isolated.reconcile(SCOPE, 'sess_i', 10);
    for (const item of cases)
      expect(outcomes).toContainEqual({
        orderKey: `delegation:del_${item.id}`,
        outcome: 'refused',
        reason: item.reason
      });
    // 'unreachable' is connectivity, never a refusal reason.
    expect(outcomes.every((entry) => entry.outcome !== 'unreachable')).toBe(true);
    expect(refusals.map((record) => record.eventId)).toContain(
      'delegation:remote-refused:delegation:del_c401:credential_rejected'
    );
  });

  it('records a durable store failure as local_failure, never as the target’s verdict', async () => {
    await delegate();
    const runId = (await target.readReceipt('tenant-a', 'delegation:del_i1'))!.runId!;
    await drive(runId, { status: 'running' });
    await drive(runId, { status: 'succeeded', output: JSON.stringify({ summary: 'done' }) });
    await target.converge('tenant-a', 10);
    const refusals: ReconcileFailureRecord[] = [];
    const isolated = withSink(transport, async (record) => {
      refusals.push(record);
    });
    const original = delegations.settleDelegation.bind(delegations);
    delegations.settleDelegation = async () => {
      throw new Error('disk full');
    };
    try {
      const outcomes = await isolated.reconcile(SCOPE, 'sess_i', 10);
      expect(outcomes).toEqual([
        { orderKey: 'delegation:del_i1', outcome: 'local_failure', reason: 'disk full' }
      ]);
      // Our own write failure never wears the target's vocabulary.
      expect(outcomes.some((entry) => entry.outcome === 'refused')).toBe(false);
      expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_i1')).toMatchObject({
        state: 'dispatched'
      });
      expect(refusals[0]).toMatchObject({
        eventId: 'delegation:local-failure:delegation:del_i1',
        outcome: 'local_failure',
        reason: 'disk full',
        orderKey: 'delegation:del_i1'
      });
    } finally {
      delegations.settleDelegation = original;
    }
    // The durable facts were untouched: the next pass settles normally.
    expect(await isolated.reconcile(SCOPE, 'sess_i', 10)).toEqual([
      { orderKey: 'delegation:del_i1', outcome: 'settled' }
    ]);
  });

  it('keeps connectivity as unreachable and writes no durable refusal', async () => {
    await delegate();
    const refusals: ReconcileFailureRecord[] = [];
    reachable = false;
    const isolated = withSink(transport, async (record) => {
      refusals.push(record);
    });
    const outcomes = await isolated.reconcile(SCOPE, 'sess_i', 10);
    expect(outcomes).toEqual([{ orderKey: 'delegation:del_i1', outcome: 'unreachable' }]);
    expect(refusals).toEqual([]);
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_i1')).toMatchObject({
      state: 'dispatched'
    });
  });

  it('charges the pass limit only against actionable rows, never terminal ones (F-A)', async () => {
    // The outbox is append-only and oldest-first. A session with a long
    // settled history used to spend its ENTIRE pass budget on those head rows:
    // `slice(0, limit)` ran BEFORE classification, so the newest remote order
    // was never even considered (it would wait forever).
    for (let index = 0; index < 51; index += 1) {
      const delegationId = `del_head_${index}`;
      const sealed = await delegate({ delegationId });
      expect(sealed.status).toBe('dispatched');
      // Terminal and irrevocable — exactly the rows that used to fill the
      // window. (State, not deletion: history stays readable.)
      await delegations.settleDelegation(
        SCOPE,
        'sess_i',
        delegationId,
        { status: 'failed', failure: { code: 'probe', message: 'terminal head row' } },
        new Date(nowMs)
      );
    }
    // Two actionable tails sealed while the wire is down: they sit at raw
    // positions 52 and 53, far beyond the old 50-row window.
    reachable = false;
    expect((await delegate({ delegationId: 'del_tail_a' })).status).toBe('pending_admission');
    expect((await delegate({ delegationId: 'del_tail_b' })).status).toBe('pending_admission');
    reachable = true;
    sentOrders.length = 0;

    // limit=1: exactly ONE actionable row is charged and driven. The old
    // accounting charged the first RAW row (a terminal one) and sent nothing.
    const firstPass = await initiator.reconcile(SCOPE, 'sess_i', 1);
    expect(firstPass).toEqual([{ orderKey: 'delegation:del_tail_a', outcome: 'dispatched' }]);
    expect(sentOrders.map((sent) => sent.orderKey)).toEqual(['delegation:del_tail_a']);

    // limit=50 with 51 terminal head rows still reaches the remaining tail:
    // terminal rows never consume the budget, so starvation is closed without
    // a cursor or a scan ceiling.
    const secondPass = await initiator.reconcile(SCOPE, 'sess_i', 50);
    expect(secondPass).toContainEqual({
      orderKey: 'delegation:del_tail_b',
      outcome: 'dispatched'
    });
    expect(sentOrders.map((sent) => sent.orderKey)).toEqual([
      'delegation:del_tail_a',
      'delegation:del_tail_b'
    ]);
  });

  it('rotates the drive window so non-advancing actionable heads cannot starve a newer order (F-A)', async () => {
    // F-A residual (round 65, A01 ruling (a)): terminal head rows are not the
    // only non-advancing class. These 50 ARE actionable (dispatched) but their
    // receipts stay `accepted` — long-runs that every pass merely re-polls and
    // that move nothing. A pure head window would spend the whole budget on
    // them forever.
    for (let index = 0; index < 50; index += 1) {
      const sealed = await delegate({ delegationId: `del_slow_${index}` });
      expect(sealed.status).toBe('dispatched');
    }
    // A newer order for a SECOND peer, sealed while that peer is dark: it is
    // pending (never admitted) and sits behind all 50 in the outbox.
    const routedTo: string[] = [];
    const routed = new RemoteDelegationInitiator({
      delegations,
      outbox,
      transport: (targetScope: string): DelegationTransportPort => ({
        receiveOrder: async (tenantId, identity, payload) => {
          routedTo.push(targetScope);
          return transport.receiveOrder(tenantId, identity, payload);
        },
        receiveCancel: transport.receiveCancel,
        readReceipt: transport.readReceipt,
        readResult: transport.readResult,
        renewOrder: transport.renewOrder
      }),
      initiatorScope: 'cloud:tenant-a',
      now: () => new Date(nowMs)
    });
    reachable = false;
    const tail = await routed.delegate(
      SCOPE,
      'sess_i',
      input({ delegationId: 'del_other_peer' }),
      'edge:device-4',
      extras
    );
    expect(tail).toEqual({ status: 'pending_admission', orderKey: 'delegation:del_other_peer' });
    reachable = true;
    sentOrders.length = 0;
    routedTo.length = 0;

    // Pass 1 starts at the head: all 50 slots go to the accepted long-runs
    // (they produce no outcome — they simply did not advance), and the tail
    // is never sent.
    const firstPass = await routed.reconcile(SCOPE, 'sess_i', 50);
    expect(firstPass).toEqual([]);
    expect(sentOrders).toEqual([]);

    // Pass 2 resumes at position 50: the tail is driven on the second peer.
    const secondPass = await routed.reconcile(SCOPE, 'sess_i', 50);
    expect(secondPass).toEqual([{ orderKey: 'delegation:del_other_peer', outcome: 'dispatched' }]);
    expect(routedTo).toEqual(['edge:device-4']);
    expect(sentOrders.map((sent) => sent.orderKey)).toEqual(['delegation:del_other_peer']);
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_other_peer')).toMatchObject({
      state: 'dispatched',
      executionScope: 'edge:device-4'
    });

    // Pass 3 keeps rotating through the tail zone and wraps into the head
    // rows again: everything is polled, nothing is re-sent.
    sentOrders.length = 0;
    const thirdPass = await routed.reconcile(SCOPE, 'sess_i', 50);
    expect(thirdPass).toEqual([]);
    expect(sentOrders).toEqual([]);
  });

  // ---- B2 (pending-abandon, A01 ruling 2026-10-18) --------------------------
  // The explicit human terminal must also STOP the driver: a canceled row is
  // irrevocable, so the very next reconcile pass sends nothing and polls
  // nothing. Without the terminal the row would stay `pending` and be driven
  // (and re-refused) forever.
  it('B2: after the explicit terminal, the abandoned row is never driven again', async () => {
    reachable = false;
    const sealed = await delegate({ delegationId: 'del_abandon' });
    expect(sealed).toEqual({
      status: 'pending_admission',
      orderKey: 'delegation:del_abandon'
    });
    reachable = true;
    sentOrders.length = 0;

    // The REAL service terminal, through the same method the route calls. Its
    // unexercised dependencies are throwing stubs: a pending remote row has no
    // child run, so reaching `cancelRun` would be a defect, not a no-op.
    const terminal = new SessionDelegation({
      store: sessions,
      delegations,
      sessions: {} as unknown as SessionService,
      execution: {
        cancelRun: async () => {
          throw new Error('cancelRun reached for a pending remote row');
        }
      } as unknown as SessionExecutionPort,
      now: () => new Date(nowMs)
    });
    expect(
      await terminal.abandonDelegation(
        SCOPE,
        { type: 'human', id: 'user-owner', authorityCeiling: null },
        'sess_i',
        'del_abandon'
      )
    ).toBe(true);
    expect(await delegations.getDelegation(SCOPE, 'sess_i', 'del_abandon')).toMatchObject({
      state: 'canceled',
      failure: { code: 'remote_outcome_unknown' }
    });

    // Zero sends, zero receipt probes, no outcome rows — terminal is terminal.
    expect(await initiator.reconcile(SCOPE, 'sess_i', 10)).toEqual([]);
    expect(sentOrders).toEqual([]);
  });
});

/**
 * TargetTransportResolver (二十轮 seam): one initiator instance, many wire
 * peers. The composition hook the multi-target reality needs — a cloud tenant
 * delegating to several edge devices — routing every transport call by the
 * DURABLE target scope (the outbox row's targetScope = the delegation row's
 * executionScope), never by call order or shared mutable state. Two REAL
 * target facades on two separate owner files; the resolver is the only thing
 * that knows which peer an order belongs to.
 */
describe('remote delegation initiator: per-target transport resolution', () => {
  let directory: string;
  let initiatorDb: SqliteDatabase;
  let delegations: SqlSessionDelegationStore;
  let outbox: SqlDelegationOutboxStore;
  let initiator: RemoteDelegationInitiator;
  let resolvedScopes: string[];
  let nowMs: number;

  // Each target host is its own owner file: its inbox, its run ledger, its
  // facade — exactly the two-device topology the resolver exists for.
  const makeTarget = async (filename: string) => {
    const database = await SqliteDatabase.open(join(directory, filename));
    const runs = await SqliteRunStore.open(database);
    const service = new AgentRunService({
      store: runs,
      targets: [],
      authority: 'edge-delegation-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      now: () => new Date(nowMs)
    });
    const inbox = await openSqliteDelegationInboxStore(database);
    const facade = new RemoteDelegationService({
      inbox,
      execution: createAgentRunDelegationExecution({
        service,
        store: runs,
        now: () => new Date(nowMs)
      }),
      now: () => new Date(nowMs)
    });
    const transport: DelegationTransportPort = {
      receiveOrder: async (tenantId, identity, payload) =>
        facade.receiveOrder(tenantId, identity, payload),
      receiveCancel: async (tenantId, orderKey) => facade.receiveCancel(tenantId, orderKey),
      readReceipt: async (tenantId, orderKey) => facade.readReceipt(tenantId, orderKey),
      readResult: async (tenantId, orderKey) => {
        const value = await facade.readResult(tenantId, orderKey);
        return value === null ? { status: 'unavailable' } : { status: 'loaded', value };
      },
      renewOrder: async (tenantId, orderKey, renewal) => facade.renew(tenantId, orderKey, renewal)
    };
    return { database, runs, inbox, facade, transport };
  };

  const input = (delegationId: string): CreateDelegationInput => ({
    delegationId,
    parentRunId: 'run_parent_m',
    kind: 'task',
    taskPrompt: `task for ${delegationId}`,
    resultSchema: { type: 'object' },
    context: { taskPrompt: `task for ${delegationId}`, inputs: {} },
    recoveryCapability: null,
    depth: 1,
    resourceKeys: [],
    waitFor: [],
    createdByType: 'human',
    createdById: 'user-owner',
    authorityCeiling: null,
    now: new Date(nowMs)
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-multitarget-'));
    initiatorDb = await SqliteDatabase.open(join(directory, 'initiator.db'));
    const sessions = await openSqliteSessionStore(initiatorDb);
    await sessions.createSession({
      sessionId: 'sess_m',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'multi-target suite',
      now: T0
    });
    delegations = localSessionDelegations(initiatorDb);
    await applySessionDelegationSchema(initiatorDb);
    // 'delegations' domain walks strictly +1: the outbox (v2) needs the inbox
    // (v1) applied on this owner first — same-DB discipline as the target
    // composition (sqlite_domain_migration_gap otherwise).
    await openSqliteDelegationInboxStore(initiatorDb);
    outbox = await openSqliteDelegationOutboxStore(initiatorDb);
    nowMs = T0.getTime();
  });

  afterEach(async () => {
    try {
      await initiatorDb.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('routes every transport call by the durable target scope across two peers', async () => {
    const device1 = await makeTarget('target1.db');
    const device2 = await makeTarget('target2.db');
    resolvedScopes = [];
    // The composition hook: map each order's targetScope to ITS peer's wire.
    // The log proves the initiator hands the DURABLE scope to the resolver,
    // never a guess.
    initiator = new RemoteDelegationInitiator({
      delegations,
      outbox,
      transport: (targetScope) => {
        resolvedScopes.push(targetScope);
        if (targetScope === 'edge:device-1') return device1.transport;
        if (targetScope === 'edge:device-2') return device2.transport;
        throw new Error(`no wire for target scope: ${targetScope}`);
      },
      initiatorScope: 'cloud:tenant-a',
      now: () => new Date(nowMs)
    });

    // delegate → receiveOrder on the right peer, both from one session.
    const first = await initiator.delegate(SCOPE, 'sess_m', input('del_m1'), 'edge:device-1', {
      hardDeadline: T0.getTime() + 120_000,
      budgetReference: null
    });
    expect(first.status).toBe('dispatched');
    const second = await initiator.delegate(SCOPE, 'sess_m', input('del_m2'), 'edge:device-2', {
      hardDeadline: T0.getTime() + 120_000,
      budgetReference: null
    });
    expect(second.status).toBe('dispatched');
    // Each peer's inbox holds ONLY its own order — no cross-delivery.
    expect((await device1.inbox.getOrder('tenant-a', 'delegation:del_m1'))?.state).toBe('accepted');
    expect(await device1.inbox.getOrder('tenant-a', 'delegation:del_m2')).toBeNull();
    expect((await device2.inbox.getOrder('tenant-a', 'delegation:del_m2'))?.state).toBe('accepted');
    expect(await device2.inbox.getOrder('tenant-a', 'delegation:del_m1')).toBeNull();

    // renew → renewOrder routed by executionScope to device 2.
    const renewed = await initiator.renew(SCOPE, 'sess_m', 'del_m2', T0.getTime() + 600_000);
    expect(renewed).toMatchObject({ outcome: 'applied' });
    expect((await device2.inbox.getOrder('tenant-a', 'delegation:del_m2'))?.hardDeadline).toBe(
      T0.getTime() + 600_000
    );

    // Settle del_m1 on ITS peer only; reconcile polls receipts per target.
    const runId1 = (await device1.facade.readReceipt('tenant-a', 'delegation:del_m1'))!.runId!;
    const drive = async (runs: SqliteRunStore, runId: string, patch: DriverPatch) => {
      const run = await runs.getRun(runId);
      if (!run) throw new Error(`run missing: ${runId}`);
      const next = await runs.advanceDriver(runId, run.driverVersion, patch, new Date(nowMs));
      if (!next) throw new Error(`driver version conflict on ${runId}`);
      return next;
    };
    await drive(device1.runs, runId1, { status: 'running' });
    await drive(device1.runs, runId1, {
      status: 'succeeded',
      output: JSON.stringify({ done: true })
    });
    await device1.facade.converge('tenant-a', 10);
    const outcomes = await initiator.reconcile(SCOPE, 'sess_m', 10);
    // del_m1 settles from ITS peer's facts. del_m2 is dispatched with an
    // accepted receipt — a poll, not an event: reconcile pushes NO row for it
    // (still_pending is the pending re-send outcome, not the accepted poll).
    expect(outcomes).toEqual([{ orderKey: 'delegation:del_m1', outcome: 'settled' }]);
    expect(await delegations.getDelegation(SCOPE, 'sess_m', 'del_m1')).toMatchObject({
      state: 'settled'
    });
    expect(await delegations.getDelegation(SCOPE, 'sess_m', 'del_m2')).toMatchObject({
      state: 'dispatched'
    });

    // cancel: a SETTLED row short-circuits on local facts (no wire traffic —
    // the resolver sees nothing new); a DISPATCHED row's cancel goes to ITS
    // peer's wire ('canceling').
    const before = resolvedScopes.length;
    expect(await initiator.cancel(SCOPE, 'sess_m', 'del_m1')).toMatchObject({
      outcome: 'terminal'
    });
    expect(resolvedScopes.length).toBe(before);
    expect(await initiator.cancel(SCOPE, 'sess_m', 'del_m2')).toMatchObject({
      outcome: 'canceling'
    });
    expect(resolvedScopes[resolvedScopes.length - 1]).toBe('edge:device-2');

    // Every resolver call named a known durable scope — the outbox's own
    // targetScope, never an invented one.
    expect(
      resolvedScopes.every((scope) => scope === 'edge:device-1' || scope === 'edge:device-2')
    ).toBe(true);
    expect(resolvedScopes).toContain('edge:device-1');
    expect(resolvedScopes).toContain('edge:device-2');

    await device1.database.close();
    await device2.database.close();
  });
});

/**
 * F-A residual 2 (option (c), A01 ruling 2026-10-18, corrected §二.2): a
 * pending row under a DETERMINISTIC refusal episode stops re-sending, probes
 * `readReceipt` (READ-ONLY) instead, keeps the row pending without inventing a
 * terminal state, and advances the moment a late receipt proves the target
 * admitted. Forget is a PROBE INTERVAL, not an episode end; one notice per
 * (episode, reason).
 *
 * Timing is pinned by fixture clocks, never by wall time. `delegate()` throws
 * OUTSIDE `reconcile()`, so the first episode opens on the first reconcile
 * beat that is deterministically refused (one extra R01 send per process
 * lifetime — the same bound a restart has, see A-8).
 */
describe('pending under a deterministic refusal (F-A residual 2, option (c))', () => {
  let directory: string;
  let database: SqliteDatabase;
  let delegations: SqlSessionDelegationStore;
  let outbox: SqlDelegationOutboxStore;
  let nowMs: number;
  let receiveOrderCalls: number;
  let readReceiptCalls: number;
  let orderBehavior: { kind: 'throw'; status: number } | { kind: 'accept' };
  let receiptBehavior:
    | { kind: 'throw'; status: number }
    | { kind: 'accepted' }
    | { kind: 'completed' }
    | { kind: 'cancel_barred' };
  let failures: ReconcileFailureRecord[];
  let stalls: PendingStallRecord[];

  const receiptOf = (orderKey: string, state: 'accepted' | 'completed' | 'cancel_barred') => ({
    orderKey,
    state,
    runId: 'run_stall_1',
    rejectReason: null,
    resultDigest: state === 'completed' ? 'fnv1a:stall-result' : null,
    resultRetainedUntil: null
  });

  const transport = (): DelegationTransportPort => ({
    receiveOrder: async (_tenantId, identity) => {
      receiveOrderCalls += 1;
      if (orderBehavior.kind === 'throw') {
        throw new DelegationTransportRejection(
          orderBehavior.status,
          'delegation_credential_rejected'
        );
      }
      return { kind: 'created' as const, receipt: receiptOf(identity.orderKey, 'accepted') };
    },
    receiveCancel: async () => ({ outcome: 'unreachable' as const }),
    readReceipt: async (_tenantId, orderKey) => {
      readReceiptCalls += 1;
      if (receiptBehavior.kind === 'throw') {
        throw new DelegationTransportRejection(
          receiptBehavior.status,
          'delegation_credential_rejected'
        );
      }
      return receiptOf(orderKey, receiptBehavior.kind);
    },
    readResult: async () => ({ status: 'loaded' as const, value: { summary: 'recovered' } }),
    renewOrder: async () => ({ outcome: 'unreachable' as const })
  });

  const build = (
    overrides: Partial<ConstructorParameters<typeof RemoteDelegationInitiator>[0]> = {}
  ) =>
    new RemoteDelegationInitiator({
      delegations,
      outbox,
      transport: transport(),
      initiatorScope: 'cloud:tenant-a',
      reconcileFailures: async (record) => {
        failures.push(record);
      },
      pendingStalls: async (record) => {
        stalls.push(record);
      },
      now: () => new Date(nowMs),
      ...overrides
    });

  const input = (overrides: Partial<CreateDelegationInput> = {}): CreateDelegationInput => ({
    delegationId: 'del_s1',
    parentRunId: 'run_parent_s',
    kind: 'task',
    taskPrompt: 'stalled order',
    resultSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } }
    },
    context: { taskPrompt: 'stalled order', inputs: {} },
    recoveryCapability: null,
    depth: 1,
    resourceKeys: [],
    waitFor: [],
    createdByType: 'human',
    createdById: 'user-owner',
    authorityCeiling: null,
    now: new Date(nowMs),
    ...overrides
  });

  /** Durable-first delegate that lands the row, then throws on the wire. */
  const delegate = async (
    initiator: RemoteDelegationInitiator,
    extras: { hardDeadline: number; budgetReference: string | null } = {
      hardDeadline: T0.getTime() + 120_000,
      budgetReference: null
    }
  ) => initiator.delegate(SCOPE, 'sess_s', input(), 'edge:device-3', extras);

  const state = async () => (await delegations.getDelegation(SCOPE, 'sess_s', 'del_s1'))?.state;

  /** delegate (throw) + one refused beat at +1500: the episode opens at 1500
   *  with firstRefusedAt = T0 + 1500, two wire sends total. */
  const openEpisode = async (
    initiator: RemoteDelegationInitiator,
    hardDeadline = T0.getTime() + 120_000
  ) => {
    await expect(
      delegate(initiator, { hardDeadline, budgetReference: null })
    ).rejects.toBeInstanceOf(DelegationTransportRejection);
    nowMs += 1_500;
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'refused', reason: 'credential_rejected' }
    ]);
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-stall-'));
    database = await SqliteDatabase.open(join(directory, 'stall.db'));
    const sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      sessionId: 'sess_s',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'stall suite',
      now: T0
    });
    delegations = localSessionDelegations(database);
    await applySessionDelegationSchema(database);
    // The outbox is domain v2; apply the inbox v1 as the production host does.
    await openSqliteDelegationInboxStore(database);
    outbox = await openSqliteDelegationOutboxStore(database);
    nowMs = T0.getTime();
    receiveOrderCalls = 0;
    readReceiptCalls = 0;
    orderBehavior = { kind: 'throw', status: 401 };
    receiptBehavior = { kind: 'throw', status: 401 };
    failures = [];
    stalls = [];
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('stops re-sending past grace, probes read-only, records no new refusal (A-1)', async () => {
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    await expect(delegate(initiator)).rejects.toBeInstanceOf(DelegationTransportRejection);
    expect(receiveOrderCalls).toBe(1);

    // Inside grace: today's path — re-send, and the FIRST deterministic
    // refusal opens the episode (delegate() threw outside reconcile).
    nowMs += 500;
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'refused', reason: 'credential_rejected' }
    ]);
    expect(receiveOrderCalls).toBe(2);
    expect(failures).toHaveLength(1);

    // Past grace: the row probes READ-ONLY — no re-send, no new typed refusal
    // record, one episode notice, and the row is STILL pending.
    nowMs += 1_000;
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'still_pending' }
    ]);
    expect(receiveOrderCalls).toBe(2);
    expect(readReceiptCalls).toBe(1);
    expect(failures).toHaveLength(1);
    expect(stalls).toHaveLength(1);
    expect(stalls[0]).toMatchObject({
      orderKey: 'delegation:del_s1',
      reason: 'credential_rejected',
      attempts: 2
    });
    expect(stalls[0]!.firstRefusedAt).toBe(T0.getTime() + 500);
    expect(stalls[0]!.eventId).toBe(
      `delegation:remote-stall:delegation:del_s1:${T0.getTime() + 500}:credential_rejected`
    );
    expect(await state()).toBe('pending');

    // Another stalled beat: same episode identity, still no re-send, and no
    // second notice for the same reason.
    nowMs += 1_000;
    await initiator.reconcile(SCOPE, 'sess_s', 10);
    expect(receiveOrderCalls).toBe(2);
    expect(readReceiptCalls).toBe(2);
    expect(stalls).toHaveLength(1);
    expect(await state()).toBe('pending');
  });

  it('advances a pending row from a LATE accepted receipt instead of guessing (A-2)', async () => {
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    await openEpisode(initiator);
    const sentBefore = receiveOrderCalls;

    receiptBehavior = { kind: 'accepted' };
    nowMs += 1_000; // past grace from firstRefusedAt
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'dispatched' }
    ]);
    expect(receiveOrderCalls).toBe(sentBefore);
    expect(await state()).toBe('dispatched');
  });

  it('settles from a completed late receipt through the existing matrix (A-2b)', async () => {
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    await openEpisode(initiator);

    receiptBehavior = { kind: 'completed' };
    nowMs += 1_000;
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'settled' }
    ]);
    expect(await delegations.getDelegation(SCOPE, 'sess_s', 'del_s1')).toMatchObject({
      state: 'settled',
      result: { summary: 'recovered' }
    });
  });

  it('settles a late cancel_barred receipt as canceled (A-2c)', async () => {
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    await openEpisode(initiator);

    receiptBehavior = { kind: 'cancel_barred' };
    nowMs += 1_000;
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'canceled' }
    ]);
    expect(await state()).toBe('canceled');
  });

  it('announces a REASON change within one episode (401 -> 403), one line each (A-3)', async () => {
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    await openEpisode(initiator);

    receiptBehavior = { kind: 'throw', status: 403 };
    nowMs += 1_000;
    await initiator.reconcile(SCOPE, 'sess_s', 10);
    receiptBehavior = { kind: 'throw', status: 401 };
    nowMs += 100;
    await initiator.reconcile(SCOPE, 'sess_s', 10);

    expect(stalls.map((record) => record.reason)).toEqual([
      'permission_denied',
      'credential_rejected'
    ]);
    // Same episode (same firstRefusedAt) — the reason is the discriminator.
    expect(new Set(stalls.map((record) => record.firstRefusedAt)).size).toBe(1);
    expect(new Set(stalls.map((record) => record.eventId)).size).toBe(2);
  });

  it('invents no terminal state when past the hard deadline and still refused (A-4)', async () => {
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    await openEpisode(initiator, T0.getTime() + 1);

    nowMs += 1_000; // well past grace AND the sealed deadline
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'still_pending' }
    ]);
    expect(await state()).toBe('pending');
    expect(stalls).toHaveLength(1);
  });

  it("does not stall on a recoverable 'unknown' refusal (A-5)", async () => {
    orderBehavior = { kind: 'throw', status: 500 };
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    await expect(delegate(initiator)).rejects.toBeInstanceOf(DelegationTransportRejection);
    nowMs += 5_000;
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'refused', reason: 'unknown' }
    ]);
    expect(receiveOrderCalls).toBe(2);
    expect(readReceiptCalls).toBe(0);
    expect(stalls).toHaveLength(0);
  });

  it('re-sends exactly once per forget window; the episode does not restart (A-6)', async () => {
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 2_000 });
    await openEpisode(initiator);
    nowMs += 1_500; // t = 3000: stall beat, notice #1
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'still_pending' }
    ]);
    expect(stalls).toHaveLength(1);
    expect(receiveOrderCalls).toBe(2);

    orderBehavior = { kind: 'accept' };
    nowMs += 500; // t = 3500: BOTH clocks reached forget -> one probe re-send
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'dispatched' }
    ]);
    expect(receiveOrderCalls).toBe(3);
    expect(stalls).toHaveLength(1);
    expect(await state()).toBe('dispatched');
  });

  it('a refused probe keeps the SAME episode and announces nothing new (A-6b)', async () => {
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 2_000 });
    await openEpisode(initiator);

    nowMs += 2_000; // t = 3500: probe beat, one re-send, still refused
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'refused', reason: 'credential_rejected' }
    ]);
    expect(receiveOrderCalls).toBe(3);

    nowMs += 100; // t = 3600: back to a stall beat (rate-limited probe)
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'still_pending' }
    ]);
    expect(stalls).toHaveLength(1);
    expect(stalls[0]!.firstRefusedAt).toBe(T0.getTime() + 1_500);
    expect(await state()).toBe('pending');
  });

  it('keeps byte-identical behavior when the mechanism is disabled (A-7)', async () => {
    const initiator = build({ refusedStallGraceMs: 0, refusedForgetMs: 60_000 });
    await expect(delegate(initiator)).rejects.toBeInstanceOf(DelegationTransportRejection);
    nowMs += 5_000;
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'refused', reason: 'credential_rejected' }
    ]);
    expect(receiveOrderCalls).toBe(2);
    expect(readReceiptCalls).toBe(0);
    expect(stalls).toHaveLength(0);
  });

  it('restarts the window on a fresh process with an empty memory (A-8)', async () => {
    const first = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    await openEpisode(first);
    nowMs += 1_000; // t = 2500: stalled in THIS process
    await first.reconcile(SCOPE, 'sess_s', 10);
    expect(stalls).toHaveLength(1);

    // A restart has no refusal memory: the first beat re-sends once and a new
    // episode begins. No durable row was rewritten by the memory alone.
    const restarted = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    expect(await restarted.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'refused', reason: 'credential_rejected' }
    ]);
    expect(receiveOrderCalls).toBe(3);
    expect(await state()).toBe('pending');
  });

  it('a user cancel() clears the episode before the wire call: the next beat retries cancellation without resubmitting work (A-9)', async () => {
    const initiator = build({ refusedStallGraceMs: 1_000, refusedForgetMs: 60_000 });
    await openEpisode(initiator);
    nowMs += 1_000;
    await initiator.reconcile(SCOPE, 'sess_s', 10); // stalled, notice #1
    expect(receiveOrderCalls).toBe(2);

    expect(await initiator.cancel(SCOPE, 'sess_s', 'del_s1')).toEqual({ outcome: 'unreachable' });
    // Cancel intent is durable even when its delivery failed; a recovery beat
    // retries cancellation instead of submitting the task.
    expect(await initiator.reconcile(SCOPE, 'sess_s', 10)).toEqual([
      { orderKey: 'delegation:del_s1', outcome: 'unreachable' }
    ]);
    expect(receiveOrderCalls).toBe(2);
  });

  it('refuses a forget window shorter than the grace (A-10, construction)', () => {
    expect(() => build({ refusedStallGraceMs: 2_000, refusedForgetMs: 1_000 })).toThrow(
      /refusedForgetMs must be >= refusedStallGraceMs/
    );
  });
});
