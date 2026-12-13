import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import {
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import { RemoteDelegationService } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';
import type {
  DelegationOrderIdentity,
  DelegationOrderPayload
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox.js';
import type { RemoteDelegationExecutionPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-remote.js';

const T0 = new Date();

/** Deterministic execution seam: a submit is what "the order was admitted"
 *  means on the target, so the counter is the assertion surface. */
function executionMock(): {
  port: RemoteDelegationExecutionPort;
  state: { submits: number };
} {
  const state = { submits: 0 };
  const port: RemoteDelegationExecutionPort = {
    submit: async () => {
      state.submits += 1;
      return { outcome: 'submitted', runId: `run_${state.submits}` };
    },
    cancel: async () => ({ outcome: 'requested' as const }),
    inspect: async () => ({ status: 'live' as const, phase: 'executing' }),
    loadResult: async () => ({ done: true })
  };
  return { port, state };
}

/**
 * EC-06b F3 — cross-tenant recovery starvation (cloud target side).
 *
 * The crash-window scan used to be global (`ORDER BY received_at LIMIT n`)
 * with a tenant filter applied AFTER the limit. One tenant holding a backlog
 * of older `received` rows therefore displaced every other tenant's window:
 * (a) the cloud loop derived its tenant set from that same global page, so a
 * starved tenant was never even visited; (b) a named tenant's own recover()
 * read an all-foreign page and did nothing.
 *
 * T-a proves the tenant set no longer depends on who owns the oldest page.
 * T-b proves a named tenant's recover() reaches its own row behind another
 * tenant's backlog, using the REAL SqlDelegationInboxStore (no structural
 * mock). T-c pins the non-positive-limit window.
 *
 * Fairness scope (deliberately narrow): listRecoveryTenants is bounded by
 * `limit` and every enumerated tenant advances within its own `limit`; this
 * suite does NOT claim global oldest-first scheduling across passes.
 */
describe('delegation recovery tenant scan (SQLite target, EC-06b F3)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let inbox: SqlDelegationInboxStore;
  let nowMs: number;
  let exec: ReturnType<typeof executionMock>;
  let service: RemoteDelegationService;

  const identity = (tenantId: string, seq: number, orderKey: string): DelegationOrderIdentity => ({
    orderKey,
    initiatorScope: `cloud:${tenantId}`,
    initiatorSeq: seq,
    orderDigest: `sha256:${orderKey}`
  });

  const payload = (sessionRef: string): DelegationOrderPayload => ({
    taskPrompt: 'summarize the quarterly report',
    resultSchema: { type: 'object' },
    context: { taskPrompt: 'summarize the quarterly report', inputs: {} },
    authorityCeiling: null,
    hardDeadline: T0.getTime() + 600_000,
    // No budget reference: this half is store/facade only, so no quota
    // ledger is wired and the admit path has nothing to verify.
    budgetReference: null,
    materials: null,
    materialsDigest: null,
    sessionRef,
    delegationRef: sessionRef
  });

  /** Durable receive WITHOUT admission — the exact crash window the recovery
   *  pass exists for. `agoMs` controls received_at so the ordering is the
   *  fixture's, never the clock's. */
  const receiveWindow = async (
    tenantId: string,
    orderKey: string,
    agoMs: number,
    seq = 1
  ): Promise<void> => {
    const received = await inbox.receiveOrder(
      tenantId,
      identity(tenantId, seq, orderKey),
      payload(`sess_${orderKey}`),
      new Date(nowMs - agoMs)
    );
    expect(received).toEqual({ outcome: 'created' });
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-tenants-'));
    database = await SqliteDatabase.open(join(directory, 'target.db'));
    inbox = await openSqliteDelegationInboxStore(database);
    nowMs = T0.getTime();
    exec = executionMock();
    service = new RemoteDelegationService({
      inbox,
      execution: exec.port,
      retentionMs: 1000,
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

  it('enumerates every crash-window tenant regardless of who owns the oldest page (T-a)', async () => {
    // tenant-x owns three OLDER windows and would fill the whole global page
    // of limit=2 by itself; tenant-y's single window is newer.
    await receiveWindow('tenant-x', 'delegation:x1', 3000, 1);
    await receiveWindow('tenant-x', 'delegation:x2', 2900, 2);
    await receiveWindow('tenant-x', 'delegation:x3', 2800, 3);
    await receiveWindow('tenant-y', 'delegation:y1', 1000, 1);

    // GROUP BY collapses x's backlog to one enumeration slot: both tenants
    // are named even under limit=2. A global LIMIT 2 + Set() would return
    // only tenant-x (fix-before-red by construction, not by timing).
    expect(await inbox.listRecoveryTenants(2, new Date(nowMs))).toEqual(['tenant-x', 'tenant-y']);

    // The tenant-scoped window itself is bounded and oldest-first within the
    // tenant — x keeps its own limit, y still sees its row.
    const xWindow = await inbox.scanRecoverableForTenant('tenant-x', 2, new Date(nowMs));
    expect(xWindow.map((row) => row.orderKey)).toEqual(['delegation:x1', 'delegation:x2']);
    const yWindow = await inbox.scanRecoverableForTenant('tenant-y', 2, new Date(nowMs));
    expect(yWindow.map((row) => row.orderKey)).toEqual(['delegation:y1']);
    // x's rows were only READ here; no admission happened.
    expect(exec.state.submits).toBe(0);
    expect((await inbox.getOrder('tenant-x', 'delegation:x1'))?.state).toBe('received');
  });

  it('recovers a named tenant whose window sits behind another tenant backlog (T-b)', async () => {
    // Six older windows for tenant-x — more than recover()'s limit of 5.
    for (let i = 0; i < 6; i += 1) {
      await receiveWindow('tenant-x', `delegation:xj${i}`, 6000 - i * 100, i + 1);
    }
    await receiveWindow('tenant-y', 'delegation:y-window', 500, 1);

    // Before the fix this scanned the five OLDEST rows globally (all
    // tenant-x), filtered them out, and returned an empty recovery — every
    // pass, forever. The red is deterministic: the fixture owns the order.
    const outcomes = await service.recover('tenant-y', 5);

    expect(outcomes).toContainEqual({
      orderKey: 'delegation:y-window',
      outcome: 'submitted'
    });
    expect(exec.state.submits).toBe(1);
    expect((await inbox.getOrder('tenant-y', 'delegation:y-window'))?.state).toBe('accepted');
    // tenant-x's windows are untouched: recovery is per tenant, never a
    // side effect on the other tenant's rows.
    for (let i = 0; i < 6; i += 1) {
      expect((await inbox.getOrder('tenant-x', `delegation:xj${i}`))?.state).toBe('received');
    }
  });

  it('treats a non-positive or non-integer limit as an empty window (T-c)', async () => {
    await receiveWindow('tenant-x', 'delegation:x1', 1000, 1);
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(await inbox.scanRecoverableForTenant('tenant-x', limit, new Date(nowMs))).toEqual([]);
      expect(await inbox.listRecoveryTenants(limit, new Date(nowMs))).toEqual([]);
    }
    // The same call with a valid bound still answers — the guard is a
    // window rule, not a disabled path.
    expect((await inbox.scanRecoverableForTenant('tenant-x', 1, new Date(nowMs))).length).toBe(1);
  });
});
