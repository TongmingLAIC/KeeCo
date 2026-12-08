import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import { SqlDelegationInboxStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import { SqlDelegationOutboxStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import {
  DELEGATION_INBOX_PG_DDL,
  DELEGATION_PREPARATION_PG_DDL,
  DELEGATION_OUTBOX_PG_DDL,
  DELEGATION_UNPRICED_CALLS_PG_DDL,
  DELEGATION_USAGE_PG_DDL
} from './helpers/delegation-pg-ddl.js';
import { SqlDelegationUsageStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-usage-store.js';
import { DelegationBudgetReconciler } from '../packages/plugins/src/modules/sessions/service/src/delegation-usage.js';
import {
  delegationOrderDigest,
  delegationMaterialsDigest
} from '../packages/plugins/src/modules/sessions/service/src/delegation-initiator.js';
import type {
  DelegationOrderIdentity,
  DelegationOrderPayload
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox.js';

/**
 * EC-06a PG twins (R14 cloud side). Exclusive-schema harness — the same
 * discipline as tests/helpers/p21a-pg.ts: a throwaway delegation_pg_<hex>
 * schema is created for this run, the exported twin DDL is applied BY HAND
 * (the numbered migration is pending A01), and the schema is dropped after.
 * Nothing in the shared keeco schema, public, or the co-tenant legacy
 * database is read or written; no migrations are executed. Skipped silently
 * unless .local/test-database.yaml exists.
 */
const TEST_DATABASE = resolve('.local/test-database.yaml');
const databaseConfigured = existsSync(TEST_DATABASE);
const describePg = (databaseConfigured ? describe : describe.skip) as typeof describe;

const T0 = new Date();
const RETENTION_MS = 60_000;

interface StoreDatabase {
  readonly schema: string;
  readonly pool: Pool;
  /** Apply the twin DDL into this run's exclusive schema (inbox v1 first,
   *  outbox v2 second, usage v3 third — same order the numbered migration
   *  must keep). */
  applyDdl(): Promise<void>;
  close(): Promise<void>;
}

async function openStoreDatabase(): Promise<StoreDatabase> {
  const fileConfig = await loadConfig(TEST_DATABASE);
  if (!fileConfig.database) throw new Error('Integration database is not configured');
  const schema = `delegation_pg_${randomBytes(5).toString('hex')}`;
  const scoped: DatabaseConfig = { ...fileConfig.database, schema, maxConnections: 3 };
  const admin = createPool({ ...scoped, maxConnections: 2 }, () => {});
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = createPool(scoped, () => {});
  return {
    schema,
    pool,
    async applyDdl(): Promise<void> {
      const client = await admin.connect();
      try {
        await client.query(`SET search_path TO "${schema}"`);
        // Multi-statement DDL via the simple query protocol; the constants
        // deliberately contain no client-side parameters.
        await client.query(DELEGATION_INBOX_PG_DDL);
        await client.query(DELEGATION_PREPARATION_PG_DDL);
        await client.query(DELEGATION_OUTBOX_PG_DDL);
        await client.query(DELEGATION_USAGE_PG_DDL);
        await client.query(DELEGATION_UNPRICED_CALLS_PG_DDL);
      } finally {
        client.release();
      }
    },
    async close(): Promise<void> {
      await pool.end().catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  };
}

const identity = (seq: number, orderKey = 'delegation:del_p1'): DelegationOrderIdentity => ({
  orderKey,
  initiatorScope: 'cloud:tenant-a',
  initiatorSeq: seq,
  orderDigest: `sha256:d${seq}-${orderKey}`
});

const payload = (overrides: Partial<DelegationOrderPayload> = {}): DelegationOrderPayload => ({
  taskPrompt: 'summarize the quarterly report',
  resultSchema: {
    type: 'object',
    required: ['summary'],
    properties: { summary: { type: 'string' } }
  },
  context: { doc: 'a.txt' },
  authorityCeiling: null,
  hardDeadline: T0.getTime() + 600_000,
  budgetReference: 'resv-pg-1',
  materials: null,
  materialsDigest: null,
  sessionRef: 'sess_pg',
  delegationRef: 'del_p1',
  ...overrides
});

describePg('delegation inbox/outbox PG twins (exclusive schema)', () => {
  let database: StoreDatabase;
  let inbox: SqlDelegationInboxStore;
  let outbox: SqlDelegationOutboxStore;
  let usage: SqlDelegationUsageStore;

  beforeEach(async () => {
    database = await openStoreDatabase();
    await database.applyDdl();
    inbox = new SqlDelegationInboxStore(postgresEngine(database.pool, { detached: true }));
    outbox = new SqlDelegationOutboxStore(postgresEngine(database.pool, { detached: true }));
    usage = new SqlDelegationUsageStore(postgresEngine(database.pool, { detached: true }));
    await inbox.initialize();
    await outbox.initialize();
    await usage.initialize();
  });

  afterEach(async () => {
    await database.close();
  });

  it('initialize() is fail-closed before the DDL lands', async () => {
    const bare = await openStoreDatabase();
    try {
      const bareInbox = new SqlDelegationInboxStore(postgresEngine(bare.pool, { detached: true }));
      const bareOutbox = new SqlDelegationOutboxStore(
        postgresEngine(bare.pool, { detached: true })
      );
      const bareUsage = new SqlDelegationUsageStore(postgresEngine(bare.pool, { detached: true }));
      await expect(bareInbox.initialize()).rejects.toThrow(/delegation inbox tables missing/);
      await expect(bareOutbox.initialize()).rejects.toThrow(/delegation outbox tables missing/);
      await expect(bareUsage.initialize()).rejects.toThrow(/delegation usage tables missing/);
    } finally {
      await bare.close();
    }
  });

  it('initialize() probes the renewals table too (EC-06b F2)', async () => {
    // 0275 creates all three tables in one transaction, so this state is
    // only reachable with a hand-split schema — where the unprobed renewals
    // table would otherwise surface at renewOrder instead of at startup.
    const store = await openStoreDatabase();
    try {
      await store.applyDdl();
      await store.pool.query('DROP TABLE delegation_inbox_renewals');
      const probe = new SqlDelegationInboxStore(postgresEngine(store.pool, { detached: true }));
      await expect(probe.initialize()).rejects.toThrow(/delegation_inbox_renewals/);
    } finally {
      await store.close();
    }
  });

  it('enumerates crash-window tenants without a global page (EC-06b F3 T-a)', async () => {
    // tenant-x owns three OLDER windows — enough to fill a global page of
    // limit=2 by itself; tenant-y's single window is newer.
    for (let i = 0; i < 3; i += 1) {
      const received = await inbox.receiveOrder(
        'tenant-x',
        identity(i + 1, `delegation:x${i}`),
        payload(),
        new Date(T0.getTime() - 3000 + i * 100)
      );
      expect(received).toEqual({ outcome: 'created' });
    }
    expect(
      await inbox.receiveOrder(
        'tenant-y',
        identity(1, 'delegation:y1'),
        payload(),
        new Date(T0.getTime() - 1000)
      )
    ).toEqual({ outcome: 'created' });

    // GROUP BY collapses x's backlog to one slot: both tenants are named.
    // A global LIMIT 2 + Set() would answer ['tenant-x'] only.
    expect(await inbox.listRecoveryTenants(2, T0)).toEqual(['tenant-x', 'tenant-y']);
    expect(
      (await inbox.scanRecoverableForTenant('tenant-x', 2, T0)).map((row) => row.orderKey)
    ).toEqual(['delegation:x0', 'delegation:x1']);
    expect(
      (await inbox.scanRecoverableForTenant('tenant-y', 2, T0)).map((row) => row.orderKey)
    ).toEqual(['delegation:y1']);
  });

  it('treats a non-positive or non-integer limit as an empty window (EC-06b F3 T-c)', async () => {
    await inbox.receiveOrder('tenant-a', identity(1), payload(), T0);
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(await inbox.scanRecoverableForTenant('tenant-a', limit, T0)).toEqual([]);
      expect(await inbox.listRecoveryTenants(limit, T0)).toEqual([]);
    }
    expect((await inbox.scanRecoverableForTenant('tenant-a', 1, T0)).length).toBe(1);
  });

  it('admits by original key: replay answers the standing receipt, divergent digest conflicts (R01/R07)', async () => {
    const id = identity(1);
    const first = await inbox.receiveOrder('tenant-a', id, payload(), T0);
    expect(first).toEqual({ outcome: 'created' });
    const replay = await inbox.receiveOrder(
      'tenant-a',
      id,
      payload(),
      new Date(T0.getTime() + 1000)
    );
    expect(replay).toMatchObject({ outcome: 'replay', receipt: { state: 'received' } });
    // Same key, different digest: a divergent replay is a conflict.
    const divergent = await inbox.receiveOrder(
      'tenant-a',
      { ...id, orderDigest: 'sha256:other' },
      payload({ taskPrompt: 'a different task' }),
      T0
    );
    expect(divergent).toMatchObject({ outcome: 'conflict', receipt: { state: 'received' } });
  });

  it('rejects past-deadline orders durably at admission (R06)', async () => {
    const late = await inbox.receiveOrder(
      'tenant-a',
      identity(1),
      payload({ hardDeadline: T0.getTime() - 1 }),
      T0
    );
    expect(late).toEqual({ outcome: 'rejected', reason: 'hard_deadline_passed' });
    // The rejection is a durable row: the same key replays the same verdict.
    const again = await inbox.receiveOrder(
      'tenant-a',
      identity(1),
      payload({ hardDeadline: T0.getTime() - 1 }),
      T0
    );
    expect(again).toMatchObject({
      outcome: 'replay',
      receipt: { state: 'rejected', rejectReason: 'hard_deadline_passed' }
    });
  });

  it('bars a cancel that wins the race to accept (R17)', async () => {
    await inbox.receiveOrder('tenant-a', identity(1), payload(), T0);
    const cancel = await inbox.receiveCancel('tenant-a', 'delegation:del_p1', T0);
    expect(cancel).toMatchObject({ outcome: 'barred', receipt: { state: 'cancel_barred' } });
    // The accept CAS can never fire on a barred order.
    expect(await inbox.acceptOrder('tenant-a', 'delegation:del_p1', 'run_pg_1', T0)).toBeNull();
    const record = await inbox.getOrder('tenant-a', 'delegation:del_p1');
    expect(record).toMatchObject({ state: 'cancel_barred', runId: null });
  });

  it('settles only from live states and expires results after retention (R20)', async () => {
    await inbox.receiveOrder('tenant-a', identity(1), payload(), T0);
    // settleOrder's CAS requires accepted/canceling — received is not enough.
    expect(
      await inbox.settleOrder(
        'tenant-a',
        'delegation:del_p1',
        {
          status: 'completed',
          resultDigest: 'sha256:r1',
          retainedUntil: T0.getTime() + RETENTION_MS
        },
        T0
      )
    ).toBeNull();
    await inbox.acceptOrder('tenant-a', 'delegation:del_p1', 'run_pg_1', T0);
    const settled = await inbox.settleOrder(
      'tenant-a',
      'delegation:del_p1',
      {
        status: 'completed',
        resultDigest: 'sha256:r1',
        retainedUntil: T0.getTime() + RETENTION_MS
      },
      T0
    );
    expect(settled).toMatchObject({ state: 'completed', resultDigest: 'sha256:r1' });
    // Terminal states never reopen.
    expect(
      await inbox.settleOrder(
        'tenant-a',
        'delegation:del_p1',
        { status: 'failed', resultDigest: null },
        T0
      )
    ).toBeNull();
    // Before the window closes the receipt still reports completed…
    const fresh = await inbox.getReceipt('tenant-a', 'delegation:del_p1');
    expect(fresh).toMatchObject({ state: 'completed' });
    // …after it, the minimal result_expired receipt.
    const expired = await inbox.expireResult(
      'tenant-a',
      'delegation:del_p1',
      new Date(T0.getTime() + RETENTION_MS + 1)
    );
    expect(expired).toMatchObject({ state: 'result_expired' });
  });

  it('keeps the closed watermark alive across retention GC (R18)', async () => {
    await inbox.receiveOrder('tenant-a', identity(1), payload(), T0);
    await inbox.acceptOrder('tenant-a', 'delegation:del_p1', 'run_pg_1', T0);
    await inbox.settleOrder(
      'tenant-a',
      'delegation:del_p1',
      { status: 'completed', resultDigest: 'sha256:r1', retainedUntil: T0.getTime() },
      T0
    );
    const removed = await inbox.collectRetained('tenant-a', new Date(T0.getTime() + 1), 10);
    expect(removed).toBe(1);
    expect(await inbox.getOrder('tenant-a', 'delegation:del_p1')).toBeNull();
    // The row is gone but the window stays closed: the same order (and any
    // lower-seq key from the same initiator) is rejected, never re-created.
    const replayed = await inbox.receiveOrder('tenant-a', identity(1), payload(), T0);
    expect(replayed).toEqual({ outcome: 'rejected', reason: 'window_closed' });
    const stale = await inbox.receiveOrder(
      'tenant-a',
      identity(0, 'delegation:del_old'),
      payload(),
      T0
    );
    expect(stale).toEqual({ outcome: 'rejected', reason: 'window_closed' });
    // A later window from the same initiator still admits.
    const fresh = await inbox.receiveOrder(
      'tenant-a',
      identity(2, 'delegation:del_p2'),
      payload(),
      T0
    );
    expect(fresh).toEqual({ outcome: 'created' });
  });

  it('persists the staged materials envelope across the crash window (05a)', async () => {
    // The accept path reads the DURABLE row, not the wire payload — the
    // envelope must survive receive→admit in the inbox itself.
    const envelope = {
      format: 'keeco.resource-memory.v1',
      materials: [{ label: 'quarterly', text: 'the quarterly report body' }]
    };
    const digest = delegationMaterialsDigest(envelope);
    await inbox.receiveOrder(
      'tenant-a',
      identity(1),
      payload({ materials: envelope, materialsDigest: digest }),
      T0
    );
    const record = await inbox.getOrder('tenant-a', 'delegation:del_p1');
    expect(record).toMatchObject({ materialsDigest: digest });
    expect(record?.materials).toEqual(envelope);
    // The outbox twin seals the same envelope verbatim inside the payload.
    expect(
      await outbox.recordOrder(
        'tenant-a',
        {
          orderKey: 'delegation:del_p1',
          initiatorScope: 'cloud:tenant-a',
          initiatorSeq: 1,
          orderDigest: delegationOrderDigest(
            payload({ materials: envelope, materialsDigest: digest })
          ),
          payload: payload({ materials: envelope, materialsDigest: digest }),
          targetScope: 'edge:device-3',
          sessionId: 'sess_pg',
          delegationId: 'del_p1'
        },
        T0
      )
    ).toEqual({ outcome: 'recorded' });
    const stored = await outbox.getOrder('tenant-a', 'delegation:del_p1');
    expect((stored?.payload as DelegationOrderPayload).materials).toEqual(envelope);
    expect(delegationMaterialsDigest((stored!.payload as DelegationOrderPayload).materials)).toBe(
      digest
    );
  });

  it('scans recoverable crash windows and live work', async () => {
    await inbox.receiveOrder('tenant-a', identity(1), payload(), T0);
    await inbox.receiveOrder('tenant-a', identity(2, 'delegation:del_p2'), payload(), T0);
    await inbox.acceptOrder('tenant-a', 'delegation:del_p2', 'run_pg_2', T0);
    const recoverable = await inbox.scanRecoverable(10, T0);
    expect(recoverable.map((entry) => entry.order.orderKey)).toEqual(['delegation:del_p1']);
    expect(recoverable[0]?.tenantId).toBe('tenant-a');
    const live = await inbox.scanLive('tenant-a', 10);
    expect(live.map((order) => order.runId)).toEqual(['run_pg_2']);
  });

  it('allocates monotonic initiator seqs and seals payload-verbatim orders (outbox)', async () => {
    expect(await outbox.nextSeq('tenant-a', 'cloud:tenant-a')).toBe(1);
    expect(await outbox.nextSeq('tenant-a', 'cloud:tenant-a')).toBe(2);
    // A different initiator scope has its own sequence.
    expect(await outbox.nextSeq('tenant-a', 'edge:device-9')).toBe(1);

    const sealed = payload({ hardDeadline: T0.getTime() + 300_000 });
    const digest = delegationOrderDigest(sealed);
    const order = {
      orderKey: 'delegation:del_p1',
      initiatorScope: 'cloud:tenant-a',
      initiatorSeq: 2,
      orderDigest: digest,
      payload: sealed,
      targetScope: 'edge:device-3',
      sessionId: 'sess_pg',
      delegationId: 'del_p1'
    };
    expect(await outbox.recordOrder('tenant-a', order, T0)).toEqual({ outcome: 'recorded' });
    // Same key + same digest replays; a different digest conflicts.
    expect(await outbox.recordOrder('tenant-a', order, T0)).toEqual({ outcome: 'replay' });
    expect(
      await outbox.recordOrder(
        'tenant-a',
        { ...order, orderDigest: delegationOrderDigest(payload({ taskPrompt: 'drifted' })) },
        T0
      )
    ).toEqual({ outcome: 'conflict' });
    // The stored payload round-trips VERBATIM — a re-send re-serializes to
    // the same digest the target already holds (R01's second half).
    const stored = await outbox.getOrder('tenant-a', 'delegation:del_p1');
    expect(stored).toMatchObject({
      orderKey: 'delegation:del_p1',
      targetScope: 'edge:device-3',
      cancelRequestedAt: null
    });
    expect(delegationOrderDigest(stored!.payload)).toBe(digest);

    expect(await outbox.markCancelRequested('tenant-a', 'delegation:del_p1', T0)).toBe(true);
    expect((await outbox.getOrder('tenant-a', 'delegation:del_p1'))?.cancelRequestedAt).toBe(
      T0.getTime()
    );
    expect(await outbox.markCancelRequested('tenant-a', 'delegation:missing', T0)).toBe(false);

    // listBySession orders by the initiator's own sequence.
    await outbox.recordOrder(
      'tenant-a',
      {
        orderKey: 'delegation:del_p0',
        initiatorScope: 'cloud:tenant-a',
        initiatorSeq: 1,
        orderDigest: delegationOrderDigest(sealed),
        payload: sealed,
        targetScope: 'edge:device-3',
        sessionId: 'sess_pg',
        delegationId: 'del_p0'
      },
      T0
    );
    const bySession = await outbox.listBySession('tenant-a', 'sess_pg');
    expect(bySession.map((entry) => entry.orderKey)).toEqual([
      'delegation:del_p0',
      'delegation:del_p1'
    ]);
  });

  it('reads the single order for one delegation (A05 read seam join key)', async () => {
    const sealed = payload({ hardDeadline: T0.getTime() + 240_000 });
    const order = {
      orderKey: 'delegation:del_read',
      initiatorScope: 'cloud:tenant-a',
      initiatorSeq: await outbox.nextSeq('tenant-a', 'cloud:tenant-a'),
      orderDigest: delegationOrderDigest(sealed),
      payload: sealed,
      targetScope: 'edge:device-3',
      sessionId: 'sess_read',
      delegationId: 'del_read'
    };
    expect(await outbox.recordOrder('tenant-a', order, T0)).toEqual({ outcome: 'recorded' });

    const stored = await outbox.getOrderByDelegation('tenant-a', 'sess_read', 'del_read');
    expect(stored?.orderKey).toBe('delegation:del_read');
    expect(stored?.targetScope).toBe('edge:device-3');
    expect(stored?.payload.hardDeadline).toBe(T0.getTime() + 240_000);
    expect(stored?.cancelRequestedAt).toBeNull();
    expect(await outbox.markCancelRequested('tenant-a', 'delegation:del_read', T0)).toBe(true);
    expect(
      (await outbox.getOrderByDelegation('tenant-a', 'sess_read', 'del_read'))?.cancelRequestedAt
    ).toBe(T0.getTime());

    // The lookup is the full composite: wrong session, delegation or tenant
    // is absence (null), never a fuzzy match.
    expect(await outbox.getOrderByDelegation('tenant-a', 'sess_other', 'del_read')).toBeNull();
    expect(await outbox.getOrderByDelegation('tenant-a', 'sess_read', 'del_other')).toBeNull();
    expect(await outbox.getOrderByDelegation('tenant-b', 'sess_read', 'del_read')).toBeNull();

    // Protocol shape is one order per delegation; a stray duplicate resolves
    // latest-by-seq (defense in depth, asserted so the twin can't drift).
    const stray = {
      ...order,
      orderKey: 'delegation:del_read:reissue',
      initiatorSeq: await outbox.nextSeq('tenant-a', 'cloud:tenant-a')
    };
    expect(await outbox.recordOrder('tenant-a', stray, T0)).toEqual({ outcome: 'recorded' });
    expect((await outbox.getOrderByDelegation('tenant-a', 'sess_read', 'del_read'))?.orderKey).toBe(
      'delegation:del_read:reissue'
    );
  });

  it('renews durably with seq-keyed idempotency and no resurrection (R15)', async () => {
    const extended = T0.getTime() + 600_000;
    await inbox.receiveOrder(
      'tenant-a',
      identity(1),
      payload({ hardDeadline: T0.getTime() + 60_000 }),
      T0
    );
    const applied = await inbox.renewOrder(
      'tenant-a',
      'delegation:del_p1',
      { renewalSeq: 1, extendedDeadline: extended, requestedAt: T0.getTime() },
      T0
    );
    expect(applied).toMatchObject({ outcome: 'applied', receipt: { hardDeadline: extended } });
    expect((await inbox.getOrder('tenant-a', 'delegation:del_p1'))?.hardDeadline).toBe(extended);
    // Same (seq, deadline) replays the standing fact; a divergent deadline
    // under the used seq conflicts (R07's rule at the renewal boundary).
    expect(
      await inbox.renewOrder(
        'tenant-a',
        'delegation:del_p1',
        { renewalSeq: 1, extendedDeadline: extended, requestedAt: T0.getTime() },
        T0
      )
    ).toMatchObject({ outcome: 'replay' });
    expect(
      await inbox.renewOrder(
        'tenant-a',
        'delegation:del_p1',
        { renewalSeq: 1, extendedDeadline: extended + 1, requestedAt: T0.getTime() },
        T0
      )
    ).toMatchObject({ outcome: 'conflict' });
    // An expired window cannot be resurrected.
    expect(
      await inbox.renewOrder(
        'tenant-a',
        'delegation:del_p1',
        { renewalSeq: 2, extendedDeadline: extended + 300_000, requestedAt: T0.getTime() },
        new Date(extended + 1)
      )
    ).toMatchObject({ outcome: 'rejected', reason: 'expired' });
    // A barred order stops renewing (撤销停止新动作).
    await inbox.receiveOrder('tenant-a', identity(2, 'delegation:del_p2'), payload(), T0);
    await inbox.receiveCancel('tenant-a', 'delegation:del_p2', T0);
    expect(
      await inbox.renewOrder(
        'tenant-a',
        'delegation:del_p2',
        { renewalSeq: 1, extendedDeadline: extended, requestedAt: T0.getTime() },
        T0
      )
    ).toMatchObject({ outcome: 'rejected', reason: 'terminal' });
    // The outbox twin allocates the initiator's monotonic renewal seqs.
    await outbox.recordOrder(
      'tenant-a',
      {
        orderKey: 'delegation:del_p1',
        initiatorScope: 'cloud:tenant-a',
        initiatorSeq: 1,
        orderDigest: delegationOrderDigest(payload()),
        payload: payload(),
        targetScope: 'edge:device-3',
        sessionId: 'sess_pg',
        delegationId: 'del_p1'
      },
      T0
    );
    expect(await outbox.nextRenewalSeq('tenant-a', 'delegation:del_p1')).toBe(1);
    expect(await outbox.nextRenewalSeq('tenant-a', 'delegation:del_p1')).toBe(2);
    expect(await outbox.nextRenewalSeq('tenant-a', 'delegation:missing')).toBe(0);
  });

  it('keeps conservative and actual usage facts side by side (R21)', async () => {
    let usageNow = T0.getTime();
    const reconciler = new DelegationBudgetReconciler({
      usage,
      now: () => new Date(usageNow)
    });
    expect(
      await reconciler.settleConservatively('tenant-a', {
        orderKey: 'delegation:del_p1',
        budgetReference: 'resv-pg-1',
        amountCents: 500,
        basis: 'unknown tail usage'
      })
    ).toEqual({ outcome: 'recorded' });
    expect(
      await reconciler.settleConservatively('tenant-a', {
        orderKey: 'delegation:del_p1',
        budgetReference: 'resv-pg-1',
        amountCents: 500,
        basis: 'unknown tail usage'
      })
    ).toEqual({ outcome: 'replay' });
    expect(
      await reconciler.settleConservatively('tenant-a', {
        orderKey: 'delegation:del_p1',
        budgetReference: 'resv-pg-1',
        amountCents: 700,
        basis: null
      })
    ).toEqual({ outcome: 'conflict' });
    usageNow += 1000;
    expect(
      await reconciler.recordActualBill('tenant-a', {
        usageKey: 'provider-bill-7',
        budgetReference: 'resv-pg-1',
        amountCents: 650
      })
    ).toEqual({ outcome: 'recorded' });
    expect(
      await reconciler.recordActualBill('tenant-a', {
        usageKey: 'provider-bill-7',
        budgetReference: 'resv-pg-1',
        amountCents: 650
      })
    ).toEqual({ outcome: 'replay' });
    expect(
      await reconciler.recordActualBill('tenant-a', {
        usageKey: 'provider-bill-7',
        budgetReference: 'resv-pg-1',
        amountCents: 999
      })
    ).toEqual({ outcome: 'conflict' });
    expect(await reconciler.adjustmentFor('tenant-a', 'resv-pg-1')).toEqual({
      budgetReference: 'resv-pg-1',
      settledCents: 500,
      actualCents: 650,
      deltaCents: 150,
      conservativeCount: 1,
      actualCount: 1
    });
    // A reference with no records answers zeros, not null — the derived view
    // never invents facts either direction.
    expect(await reconciler.adjustmentFor('tenant-a', 'resv-none')).toEqual({
      budgetReference: 'resv-none',
      settledCents: 0,
      actualCents: 0,
      deltaCents: 0,
      conservativeCount: 0,
      actualCount: 0
    });
    // Tenant isolation on the shared-schema table shape.
    expect(await reconciler.listByReference('tenant-b', 'resv-pg-1')).toEqual([]);
    expect((await reconciler.listByReference('tenant-a', 'resv-pg-1')).map((r) => r.kind)).toEqual([
      'conservative',
      'actual'
    ]);
  });

  it('caps unresolved orders per tenant: the third fresh key pauses, then retries after drain (R13)', async () => {
    const capped = new SqlDelegationInboxStore(postgresEngine(database.pool, { detached: true }), {
      maxLiveOrders: 2
    });
    expect(
      (await capped.receiveOrder('tenant-a', identity(1, 'delegation:r13a'), payload(), T0)).outcome
    ).toBe('created');
    expect(
      (await capped.receiveOrder('tenant-a', identity(2, 'delegation:r13b'), payload(), T0)).outcome
    ).toBe('created');
    // At capacity: transient pause, zero durable trace.
    const paused = await capped.receiveOrder(
      'tenant-a',
      identity(3, 'delegation:r13c'),
      payload(),
      T0
    );
    expect(paused).toEqual({ outcome: 'paused', reason: 'queue_full' });
    expect(await capped.getOrder('tenant-a', 'delegation:r13c')).toBeNull();
    // Existing keys still answer standing facts at full capacity.
    expect(
      (await capped.receiveOrder('tenant-a', identity(1, 'delegation:r13a'), payload(), T0)).outcome
    ).toBe('replay');
    // Drain one slot; the SAME key then lands through the normal pipeline.
    await capped.acceptOrder('tenant-a', 'delegation:r13a', 'run_r13', T0);
    await capped.settleOrder(
      'tenant-a',
      'delegation:r13a',
      { status: 'failed', resultDigest: null },
      T0
    );
    expect(
      (await capped.receiveOrder('tenant-a', identity(3, 'delegation:r13c'), payload(), T0)).outcome
    ).toBe('created');
    // The unconfigured twin stays unbounded (06a ruling).
    const unbounded = new SqlDelegationInboxStore(
      postgresEngine(database.pool, { detached: true })
    );
    for (let seq = 4; seq <= 6; seq += 1) {
      expect(
        (
          await unbounded.receiveOrder(
            'tenant-a',
            identity(seq, `delegation:r13o${seq}`),
            payload(),
            T0
          )
        ).outcome
      ).toBe('created');
    }
  });
});
