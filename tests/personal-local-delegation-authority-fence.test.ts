import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import {
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import { RemoteDelegationService } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import type { RemoteDelegationExecutionPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import type {
  DelegationOrderIdentity,
  DelegationOrderPayload
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox.js';
import {
  evaluateAuthorityFence,
  storeDerivedSelf,
  DelegationAuthorityFenceError,
  type DelegationAuthorityFencePort
} from '../packages/plugins/src/modules/sessions/service/src/delegation-authority-fence.js';
import type { DelegationBudgetLedgerPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-budget-ledger.js';
import { DelegationBudgetUnavailableError } from '../packages/plugins/src/modules/sessions/service/src/delegation-budget-ledger.js';
// A03's REAL EC-05c handoff coordinator — driving it (not hand-written fact
// rows) is the proof that this fence reads A03's actual record semantics:
// phase vocabulary, seal permanence, activation-once-at-epoch. The structural
// mirror in delegation-authority-fence.ts compiles against these records.
import {
  AuthorityHandoffCoordinator,
  buildManifest,
  type HandoffRecord,
  type HandoffStore
} from '../packages/plugins/src/modules/sessions/service/src/sync/handoff.js';

const T0 = new Date('2026-10-17T12:00:00.000Z');

/** Minimal in-memory HandoffStore (A03's contract) — the same projection the
 *  composition wires as the fence port: listByResource, resourceKind fixed. */
class MemoryHandoffStore implements HandoffStore {
  private readonly rows = new Map<string, HandoffRecord>();

  async create(record: HandoffRecord): Promise<'created' | 'exists'> {
    if (this.rows.has(record.transferId)) return 'exists';
    this.rows.set(record.transferId, record);
    return 'created';
  }

  async read(transferId: string): Promise<HandoffRecord | null> {
    return this.rows.get(transferId) ?? null;
  }

  async update(
    transferId: string,
    expectedRevision: number,
    mutate: (record: HandoffRecord) => HandoffRecord
  ): Promise<HandoffRecord | null> {
    const current = this.rows.get(transferId);
    if (!current || current.revision !== expectedRevision) return null;
    const next = mutate(current);
    this.rows.set(transferId, next);
    return next;
  }

  async listByResource(
    tenantId: string,
    resourceKind: HandoffRecord['resourceKind'],
    resourceId: string
  ): Promise<HandoffRecord[]> {
    return [...this.rows.values()].filter(
      (record) =>
        record.tenantId === tenantId &&
        record.resourceKind === resourceKind &&
        record.resourceId === resourceId
    );
  }
}

function executionMock() {
  const state = { submits: 0, cancels: 0, canceledRuns: new Set<string>() };
  const port: RemoteDelegationExecutionPort = {
    // Unique runId per submit: a shared id would alias separate orders onto
    // one run and make converge() settle an unfenced session through it.
    submit: async () => {
      state.submits += 1;
      return { outcome: 'submitted', runId: `run_f${state.submits}` };
    },
    cancel: async (runId) => {
      state.cancels += 1;
      state.canceledRuns.add(runId);
      return { outcome: 'requested' as const };
    },
    inspect: async (runId) =>
      state.canceledRuns.has(runId)
        ? { status: 'failed' as const, failureDigest: 'fnv1a:canceled' }
        : { status: 'live' as const, phase: 'executing' },
    loadResult: async () => null
  };
  return { port, state };
}

/** Drive A03's real coordinator through request → … → prepare (no seal). */
async function chainTo(
  coordinator: AuthorityHandoffCoordinator,
  input: Parameters<AuthorityHandoffCoordinator['request']>[0],
  through: 'freeze' | 'prepared' | 'sealed'
): Promise<{ proof?: Awaited<ReturnType<AuthorityHandoffCoordinator['seal']>>['proof'] }> {
  await coordinator.request(input);
  await coordinator.validate(input.transferId);
  await coordinator.freeze(input.transferId);
  if (through === 'freeze') return {};
  await coordinator.snapshotReady(input.transferId, {
    finalCursor: null,
    finalRevision: 7,
    manifest: buildManifest({})
  });
  await coordinator.prepare(input.transferId);
  if (through === 'prepared') return {};
  const { proof } = await coordinator.seal(input.transferId);
  return { proof };
}

/**
 * EC-06b R09 generation guard over the EC-05c handoff chain: seal-out fences
 * the OLD owner permanently (durable authority_transferred), activation is
 * the only authority grant, belief-behind and in-transit chains are transient
 * (order stays received), and fenceAndRecover() converges the old owner's
 * orders after the handover. A03's real coordinator produces the records.
 */
describe('delegation authority fence (R09 over EC-05c)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let inbox: SqlDelegationInboxStore;
  let store: MemoryHandoffStore;
  let coordinator: AuthorityHandoffCoordinator;
  let nowMs: number;

  const fencePort = (): DelegationAuthorityFencePort => ({
    sessionHandoffRecords: (tenantId, sessionRef) =>
      store.listByResource(tenantId, 'session', sessionRef)
  });

  const identity = (overrides: Partial<DelegationOrderIdentity> = {}): DelegationOrderIdentity => ({
    orderKey: 'delegation:del_r1',
    initiatorScope: 'cloud:tenant-a',
    initiatorSeq: 4,
    orderDigest: 'sha256:order-r1',
    ...overrides
  });
  const payload = (overrides: Partial<DelegationOrderPayload> = {}): DelegationOrderPayload => ({
    taskPrompt: 'summarize the thread',
    resultSchema: { type: 'object' },
    context: { taskPrompt: 'summarize the thread', inputs: {} },
    authorityCeiling: null,
    hardDeadline: T0.getTime() + 60_000,
    budgetReference: null,
    materials: null,
    materialsDigest: null,
    sessionRef: 'sess_r1',
    delegationRef: 'del_r1',
    ...overrides
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-fence-'));
    database = await SqliteDatabase.open(join(directory, 'fence.db'));
    inbox = await openSqliteDelegationInboxStore(database);
    store = new MemoryHandoffStore();
    coordinator = new AuthorityHandoffCoordinator(store, {
      now: () => new Date(nowMs)
    });
    nowMs = T0.getTime();
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reads the real handoff chain: seal fences the source permanently, activation grants once', async () => {
    const base = {
      transferId: 'tr1',
      tenantId: 'tenant-a',
      resourceKind: 'session' as const,
      resourceId: 'sess_r1',
      source: { nodeId: 'node-A', epoch: 3 },
      target: { nodeId: 'node-B', epoch: 3 }
    };
    const { proof } = await chainTo(coordinator, base, 'sealed');
    expect(proof).toBeDefined();

    const records = () => store.listByResource('tenant-a', 'session', 'sess_r1');
    // Sealed, not yet activated: the source is OUT forever (a seal is
    // forward-only even if the target never activates); the target does not
    // own yet; a chain that never mentions the third node leaves it 'current'
    // — implicit original ownership is outside the fence's remit (documented
    // boundary: proving otherwise is identity work, A03's account-claim).
    expect(evaluateAuthorityFence(await records(), { nodeId: 'node-A', epoch: 3 })).toEqual({
      verdict: 'sealed_out',
      transferId: 'tr1'
    });
    expect(evaluateAuthorityFence(await records(), { nodeId: 'node-B', epoch: 4 })).toEqual({
      verdict: 'not_yet_owner',
      transferId: 'tr1'
    });
    expect(evaluateAuthorityFence(await records(), { nodeId: 'node-C', epoch: 0 })).toEqual({
      verdict: 'current'
    });

    // Activation grants at the transfer's epoch exactly once: the target at
    // its believed epoch is current; the same node behind that fact is
    // epoch_behind (restore case) and must reconcile upward.
    await coordinator.activate('tr1', proof!);
    expect(evaluateAuthorityFence(await records(), { nodeId: 'node-B', epoch: 4 })).toEqual({
      verdict: 'current'
    });
    expect(evaluateAuthorityFence(await records(), { nodeId: 'node-B', epoch: 3 })).toEqual({
      verdict: 'epoch_behind',
      transferId: 'tr1',
      currentEpoch: 4
    });
    // The source stays out after completion — epochs only move forward.
    await coordinator.complete('tr1');
    expect(evaluateAuthorityFence(await records(), { nodeId: 'node-A', epoch: 3 })).toEqual({
      verdict: 'sealed_out',
      transferId: 'tr1'
    });
  });

  it('abort-before-seal hands back; pending transfers fence nothing', async () => {
    await chainTo(
      coordinator,
      {
        transferId: 'tr2',
        tenantId: 'tenant-a',
        resourceKind: 'session',
        resourceId: 'sess_r2',
        source: { nodeId: 'node-A', epoch: 1 },
        target: { nodeId: 'node-C', epoch: 1 }
      },
      'freeze'
    );
    await coordinator.abort('tr2', 'operator cancelled');
    expect(
      evaluateAuthorityFence(await store.listByResource('tenant-a', 'session', 'sess_r2'), {
        nodeId: 'node-A',
        epoch: 1
      })
    ).toEqual({ verdict: 'current' });

    // A chain still freezing (pre-seal) changes nothing for its source.
    await chainTo(
      coordinator,
      {
        transferId: 'tr3',
        tenantId: 'tenant-a',
        resourceKind: 'session',
        resourceId: 'sess_r3',
        source: { nodeId: 'node-A', epoch: 2 },
        target: { nodeId: 'node-B', epoch: 2 }
      },
      'freeze'
    );
    expect(
      evaluateAuthorityFence(await store.listByResource('tenant-a', 'session', 'sess_r3'), {
        nodeId: 'node-A',
        epoch: 2
      })
    ).toEqual({ verdict: 'current' });
  });

  it('durably rejects a sealed-out target and never submits (R09 permanent fence)', async () => {
    await chainTo(
      coordinator,
      {
        transferId: 'tr1',
        tenantId: 'tenant-a',
        resourceKind: 'session',
        resourceId: 'sess_r1',
        source: { nodeId: 'node-A', epoch: 3 },
        target: { nodeId: 'node-B', epoch: 3 }
      },
      'sealed'
    );
    const exec = executionMock();
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fencePort(),
      selfAuthority: () => ({ nodeId: 'node-A', epoch: 3 }),
      now: () => new Date(nowMs)
    });

    const result = await service.receiveOrder('tenant-a', identity(), payload());
    expect(result).toMatchObject({
      kind: 'rejected',
      receipt: { state: 'rejected', rejectReason: 'authority_transferred' }
    });
    expect(exec.state.submits).toBe(0);
    expect(await inbox.getReceipt('tenant-a', 'delegation:del_r1')).toMatchObject({
      state: 'rejected',
      rejectReason: 'authority_transferred'
    });
    // The rejection is durable: a replay of the same order answers the same.
    expect(await service.receiveOrder('tenant-a', identity(), payload())).toMatchObject({
      kind: 'receipt',
      receipt: { state: 'rejected' }
    });
  });

  it('keeps the order received while authority is in transit, then admits after activation', async () => {
    const { proof } = await chainTo(
      coordinator,
      {
        transferId: 'tr1',
        tenantId: 'tenant-a',
        resourceKind: 'session',
        resourceId: 'sess_r1',
        source: { nodeId: 'node-A', epoch: 3 },
        target: { nodeId: 'node-B', epoch: 3 }
      },
      'sealed'
    );
    const exec = executionMock();
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fencePort(),
      selfAuthority: () => ({ nodeId: 'node-B', epoch: 4 }),
      now: () => new Date(nowMs)
    });

    // In transit (sealed toward me, not activated): transient — throws, the
    // durable row stays 'received', nothing submits.
    const pending = service.receiveOrder('tenant-a', identity(), payload());
    await expect(pending).rejects.toBeInstanceOf(DelegationAuthorityFenceError);
    await expect(pending).rejects.toMatchObject({ kind: 'not_yet_owner' });
    expect(await inbox.getReceipt('tenant-a', 'delegation:del_r1')).toMatchObject({
      state: 'received'
    });
    expect(exec.state.submits).toBe(0);

    // Activation IS the recovery: the same order replays, admits, runs once.
    await coordinator.activate('tr1', proof!);
    const admitted = await service.receiveOrder('tenant-a', identity(), payload());
    expect(admitted).toMatchObject({
      kind: 'created',
      receipt: { state: 'accepted', runId: 'run_f1' }
    });
    expect(exec.state.submits).toBe(1);
  });

  it('treats an unreadable fence as unknown (stays received) and an unwired fence as current', async () => {
    const exec = executionMock();
    const unreadable: DelegationAuthorityFencePort = {
      sessionHandoffRecords: async () => {
        throw new Error('handoff store down');
      }
    };
    const fenced = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: unreadable,
      selfAuthority: () => ({ nodeId: 'node-A', epoch: 3 }),
      now: () => new Date(nowMs)
    });
    const unknown = fenced.receiveOrder('tenant-a', identity(), payload());
    await expect(unknown).rejects.toBeInstanceOf(DelegationAuthorityFenceError);
    await expect(unknown).rejects.toMatchObject({ kind: 'unreadable' });
    expect(await inbox.getReceipt('tenant-a', 'delegation:del_r1')).toMatchObject({
      state: 'received'
    });

    // Unwired fence = no handoff system exists here (standalone personal
    // target owns by construction): the same order admits as before.
    const unwired = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      now: () => new Date(nowMs)
    });
    expect(await unwired.receiveOrder('tenant-a', identity(), payload())).toMatchObject({
      kind: 'created',
      receipt: { state: 'accepted' }
    });
    expect(exec.state.submits).toBe(1);

    // Half-wiring is a composition bug: construction fails, never intake.
    expect(
      () =>
        new RemoteDelegationService({
          inbox,
          execution: exec.port,
          authorityFence: fencePort(),
          now: () => new Date(nowMs)
        })
    ).toThrow(/authorityFence and selfAuthority must be wired together/);
  });

  it('fenceAndRecover converges the old owner: rejects its received orders, cancels and settles its live runs', async () => {
    const exec = executionMock();
    // A budget ledger that cannot answer keeps the SECOND order in
    // 'received' — the crash-window stand-in this pass must durably reject.
    const failingBudget: DelegationBudgetLedgerPort = {
      reserve: async () => true,
      settle: async () => undefined,
      confirmEnded: async () => undefined,
      pending: async () => [],
      findPending: async () => {
        throw new Error('quota unreachable');
      }
    };
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      budget: failingBudget,
      authorityFence: fencePort(),
      selfAuthority: () => ({ nodeId: 'node-A', epoch: 3 }),
      now: () => new Date(nowMs)
    });

    // Before any handoff: node-A is the implicit owner; order1 admits and
    // runs live for sess_r1, order2 (same session, budgeted) stays received.
    expect(
      await service.receiveOrder('tenant-a', identity(), payload({ budgetReference: null }))
    ).toMatchObject({ kind: 'created', receipt: { state: 'accepted' } });
    const budgeted = service.receiveOrder(
      'tenant-a',
      identity({
        orderKey: 'delegation:del_r2',
        initiatorSeq: 5,
        orderDigest: 'sha256:order-r2'
      }),
      payload({ budgetReference: 'resv-r2', delegationRef: 'del_r2' })
    );
    await expect(budgeted).rejects.toBeInstanceOf(DelegationBudgetUnavailableError);
    // An order for a session with NO handoff stays live through the pass.
    expect(
      await service.receiveOrder(
        'tenant-a',
        identity({
          orderKey: 'delegation:del_r3',
          initiatorSeq: 6,
          orderDigest: 'sha256:order-r3'
        }),
        payload({ sessionRef: 'sess_r9', delegationRef: 'del_r3' })
      )
    ).toMatchObject({ kind: 'created', receipt: { state: 'accepted' } });

    // The handover A → B seals sess_r1 away from this node.
    await chainTo(
      coordinator,
      {
        transferId: 'tr9',
        tenantId: 'tenant-a',
        resourceKind: 'session',
        resourceId: 'sess_r1',
        source: { nodeId: 'node-A', epoch: 3 },
        target: { nodeId: 'node-B', epoch: 3 }
      },
      'sealed'
    );

    const outcomes = await service.fenceAndRecover('tenant-a', 10);
    const byKey = new Map(outcomes.map((row) => [row.orderKey, row.outcome]));
    expect(byKey.get('delegation:del_r2')).toBe('rejected');
    expect(byKey.get('delegation:del_r1')).toBe('settled');
    expect(byKey.get('delegation:del_r3')).toBe('live');

    // Exactly the fenced session's run was cancelled (sess_r9 untouched).
    expect(exec.state.cancels).toBe(1);
    expect(exec.state.canceledRuns).toEqual(new Set(['run_f1']));
    expect(await inbox.getReceipt('tenant-a', 'delegation:del_r2')).toMatchObject({
      state: 'rejected',
      rejectReason: 'authority_transferred'
    });
    expect(await inbox.getReceipt('tenant-a', 'delegation:del_r1')).toMatchObject({
      state: 'failed'
    });
    expect(await inbox.getReceipt('tenant-a', 'delegation:del_r3')).toMatchObject({
      state: 'accepted'
    });
  });

  // ---- EC-05c G3: the CLOUD target's derivable belief --------------------- //
  // "Before the fix" below is a SHAPE derivation, never an execution of the
  // old bytes: the static cloud belief at epoch 0 is the only shape a cloud
  // composition could express before this change, and T1 asserts exactly why
  // that shape dies after the first inbound activation. Deterministic: record
  // order and fixture clocks only, never timing.

  it('admits the cloud target from a derived belief, where static epoch 0 stays epoch_behind (T1)', async () => {
    const { proof } = await chainTo(
      coordinator,
      {
        transferId: 'tr-cloud',
        tenantId: 'tenant-a',
        resourceKind: 'session',
        resourceId: 'sess_r1',
        source: { nodeId: 'device-9', epoch: 3 },
        target: { nodeId: 'cloud:tenant-a', epoch: 3 }
      },
      'sealed'
    );
    const exec = executionMock();
    const derived = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fencePort(),
      selfAuthority: () => storeDerivedSelf((tenantId) => `cloud:${tenantId}`),
      now: () => new Date(nowMs)
    });
    // Sealed toward the cloud, not activated yet: in transit for BOTH shapes.
    await expect(derived.receiveOrder('tenant-a', identity(), payload())).rejects.toMatchObject({
      kind: 'not_yet_owner'
    });

    await coordinator.activate('tr-cloud', proof!);
    // THE BEFORE-THE-FIX DERIVATION: once activation lands at epoch 4, a cloud
    // composition holding the static belief it could express before this
    // change (epoch 0) is epoch_behind FOREVER — it could never admit this
    // session again.
    const staticCloud = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fencePort(),
      selfAuthority: () => ({ nodeId: 'cloud:tenant-a', epoch: 0 }),
      now: () => new Date(nowMs)
    });
    await expect(staticCloud.receiveOrder('tenant-a', identity(), payload())).rejects.toMatchObject(
      { kind: 'epoch_behind' }
    );
    // The derived belief reads the activation epoch from the SAME records the
    // verdict reads -> current, admitted exactly once.
    expect(await derived.receiveOrder('tenant-a', identity(), payload())).toMatchObject({
      kind: 'created',
      receipt: { state: 'accepted' }
    });
    expect(exec.state.submits).toBe(1);
  });

  it('keeps seal-out permanent under the derived cloud belief (T2)', async () => {
    await chainTo(
      coordinator,
      {
        transferId: 'tr-out',
        tenantId: 'tenant-a',
        resourceKind: 'session',
        resourceId: 'sess_r1',
        source: { nodeId: 'cloud:tenant-a', epoch: 3 },
        target: { nodeId: 'device-9', epoch: 3 }
      },
      'sealed'
    );
    const exec = executionMock();
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fencePort(),
      selfAuthority: () => storeDerivedSelf((tenantId) => `cloud:${tenantId}`),
      now: () => new Date(nowMs)
    });
    expect(await service.receiveOrder('tenant-a', identity(), payload())).toMatchObject({
      kind: 'rejected',
      receipt: { state: 'rejected', rejectReason: 'authority_transferred' }
    });
    expect(exec.state.submits).toBe(0);
    // Durable: the same key replays the same verdict.
    expect(await service.receiveOrder('tenant-a', identity(), payload())).toMatchObject({
      kind: 'receipt',
      receipt: { state: 'rejected', rejectReason: 'authority_transferred' }
    });
  });

  it('never derives a belief from non-canonical records (T4, R22 stays unreadable)', async () => {
    await chainTo(
      coordinator,
      {
        transferId: 'tr-r22',
        tenantId: 'tenant-a',
        resourceKind: 'session',
        resourceId: 'sess_r1',
        source: { nodeId: 'device-9', epoch: 3 },
        target: { nodeId: 'cloud:tenant-a', epoch: 3 }
      },
      'sealed'
    );
    const [record] = await store.listByResource('tenant-a', 'session', 'sess_r1');
    if (!record) throw new Error('Expected persisted handoff');
    // A hand-corrupted sibling row: the record-side R22 guard must fire BEFORE
    // the belief source is consulted (records -> guard -> source), so the
    // verdict is 'unreadable' — never a belief derived from lossy epochs.
    await store.create({ ...record, transferId: 'tr-r22-bad', epoch: 2 ** 60 });
    const exec = executionMock();
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fencePort(),
      selfAuthority: () => storeDerivedSelf('cloud:tenant-a'),
      now: () => new Date(nowMs)
    });
    await expect(service.receiveOrder('tenant-a', identity(), payload())).rejects.toMatchObject({
      kind: 'unreadable'
    });
    expect(await inbox.getReceipt('tenant-a', 'delegation:del_r1')).toMatchObject({
      state: 'received'
    });
    expect(exec.state.submits).toBe(0);
  });

  it('rejects a non-canonical derived belief before any verdict (T5)', async () => {
    const exec = executionMock();
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fencePort(),
      // A source (not storeDerivedSelf) handing back an out-of-range epoch is
      // a local configuration error: thrown before any verdict, never a wire
      // call and never a guessed 'current'.
      selfAuthority: () => () => ({ nodeId: 'cloud:tenant-a', epoch: 2 ** 60 }),
      now: () => new Date(nowMs)
    });
    await expect(service.receiveOrder('tenant-a', identity(), payload())).rejects.toThrow(
      /exceeds the safe integer range/
    );
    expect(exec.state.submits).toBe(0);
  });

  it('counts superseded target-active records in the belief: no phantom epoch_behind (T7)', async () => {
    const { proof } = await chainTo(
      coordinator,
      {
        transferId: 'tr-super',
        tenantId: 'tenant-a',
        resourceKind: 'session',
        resourceId: 'sess_r1',
        source: { nodeId: 'device-9', epoch: 3 },
        target: { nodeId: 'cloud:tenant-a', epoch: 3 }
      },
      'sealed'
    );
    await coordinator.activate('tr-super', proof!);
    const [active] = await store.listByResource('tenant-a', 'session', 'sess_r1');
    if (!active) throw new Error('Expected persisted handoff');
    // A LATER chain superseded this one and its activation carries a HIGHER
    // epoch. The verdict's epoch_behind rule does NOT filter supersededBy, so
    // the belief must not either: excluding such a record would manufacture a
    // PHANTOM epoch_behind against a record the verdict itself counts.
    await store.create({
      ...active,
      transferId: 'tr-super-next',
      epoch: active.epoch + 1,
      supersededBy: 'tr-later'
    });
    const exec = executionMock();
    const service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      authorityFence: fencePort(),
      selfAuthority: () => storeDerivedSelf((tenantId) => `cloud:${tenantId}`),
      now: () => new Date(nowMs)
    });
    expect(await service.receiveOrder('tenant-a', identity(), payload())).toMatchObject({
      kind: 'created',
      receipt: { state: 'accepted' }
    });
    expect(exec.state.submits).toBe(1);
  });
});
