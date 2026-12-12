import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
// Pending A01 export requests (same note as the other personal-local
// suites): deep-src imports until the sessions service index exports land.
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import {
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import {
  openSqliteDelegationOutboxStore,
  type SqlDelegationOutboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import { DelegationBudgetReconciler } from '../packages/plugins/src/modules/sessions/service/src/delegation-usage.js';
import {
  openSqliteDelegationUsageStore,
  type SqlDelegationUsageStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-usage-store.js';
import { RemoteDelegationInitiator } from '../packages/plugins/src/modules/sessions/service/src/delegation-initiator.js';
import type { DelegationTransportPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-initiator.js';
import {
  DelegationNonCanonicalIntegerError,
  canonicalInteger,
  readCanonicalInteger
} from '../packages/plugins/src/modules/sessions/service/src/delegation-canonical-integers.js';
import {
  DelegationAuthorityFenceError,
  fenceSessionAuthority
} from '../packages/plugins/src/modules/sessions/service/src/delegation-authority-fence.js';
import type {
  DelegationAuthorityFencePort,
  DelegationHandoffFenceInput
} from '../packages/plugins/src/modules/sessions/service/src/delegation-authority-fence.js';
import type { CreateDelegationInput } from '../packages/plugins/src/modules/sessions/service/src/delegation.js';
import { localSessionDelegations } from './helpers/local-stores.js';
import { applySessionDelegationSchema } from '@keeco/local-schema';
import type { SqlSessionDelegationStore } from '@keeco/session';

const T0 = new Date();
const SCOPE = { tenantId: 'tenant-a' };

/**
 * R22 (EC-06a): 序列/修订超过 JS 安全整数范围时编码、比较和存储必须无损，
 * 非规范版本值必须拒绝。Write-boundary refusals leave NO durable trace;
 * seq allocation and pg BIGINT reads refuse rather than round. Real SQLite
 * twins + the real initiator facade; the fence port is an in-memory stub
 * (its real store is A03's, exercised structurally in the R09 suite).
 */
describe('delegation canonical integers (R22, SQLite)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let delegations: SqlSessionDelegationStore;
  let inbox: SqlDelegationInboxStore;
  let outbox: SqlDelegationOutboxStore;
  let usage: SqlDelegationUsageStore;
  let initiator: RemoteDelegationInitiator;
  let nowMs: number;

  const input = (overrides: Partial<CreateDelegationInput> = {}): CreateDelegationInput => ({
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
    now: new Date(nowMs),
    ...overrides
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-r22-'));
    database = await SqliteDatabase.open(join(directory, 'loop.db'));
    const sessions = await openSqliteSessionStore(database);
    await sessions.createSession({
      sessionId: 'sess_c',
      tenantId: 'tenant-a',
      workspaceId: 'ws-1',
      ownerType: 'human',
      ownerId: 'user-owner',
      title: 'R22 suite',
      now: T0
    });
    delegations = localSessionDelegations(database);
    await applySessionDelegationSchema(database);
    inbox = await openSqliteDelegationInboxStore(database);
    outbox = await openSqliteDelegationOutboxStore(database);
    usage = await openSqliteDelegationUsageStore(database);
    nowMs = T0.getTime();
    // Minimal transport: delegation dispatch lands unreachable — the outbox
    // row (all renew needs) is still recorded by the initiator facade.
    const transport: DelegationTransportPort = {
      receiveOrder: async () => ({ kind: 'unreachable' }),
      receiveCancel: async () => ({ outcome: 'unreachable' }),
      readReceipt: async () => 'unreachable',
      readResult: async () => 'unreachable',
      renewOrder: async () => ({ outcome: 'unreachable' })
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
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('canonical helpers refuse every lossy shape and accept the exact bounds', () => {
    expect(canonicalInteger(0, 'x', 0)).toBe(0);
    expect(canonicalInteger(Number.MAX_SAFE_INTEGER, 'x', 0)).toBe(Number.MAX_SAFE_INTEGER);
    // 2**60 is exactly representable as a double but outside the safe range —
    // the R22 case: no precision has been lost YET, storing it would.
    for (const bad of [2 ** 60, 2 ** 53, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => canonicalInteger(bad, 'x', 0)).toThrow(DelegationNonCanonicalIntegerError);
    }
    // Wire garbage a number type cannot even express — strings, null.
    expect(() => canonicalInteger('5' as unknown as number, 'x', 0)).toThrow(
      DelegationNonCanonicalIntegerError
    );
    expect(() => canonicalInteger(null as unknown as number, 'x', 0)).toThrow(
      DelegationNonCanonicalIntegerError
    );
    // Reads: pg returns BIGINT as string — in-range parses, out-of-range
    // refuses instead of silently rounding (2**63-1 parses to 2**63).
    expect(readCanonicalInteger('123', 'x')).toBe(123);
    expect(readCanonicalInteger(null, 'x')).toBe(0);
    expect(() => readCanonicalInteger('9223372036854775807', 'x')).toThrow(
      DelegationNonCanonicalIntegerError
    );
    expect(() => readCanonicalInteger(2 ** 53, 'x')).toThrow(DelegationNonCanonicalIntegerError);
  });

  it('inbox refuses non-canonical seq/deadline with zero durable trace', async () => {
    const identity = (seq: number) => ({
      orderKey: 'delegation:del_c1',
      initiatorScope: 'cloud:tenant-a',
      initiatorSeq: seq,
      orderDigest: 'sha256:c1'
    });
    const payload = {
      taskPrompt: 'watch the overnight feed',
      resultSchema: { type: 'object' },
      context: null,
      authorityCeiling: null,
      hardDeadline: T0.getTime() + 60_000,
      budgetReference: null,
      materials: null,
      materialsDigest: null,
      sessionRef: 'sess_c',
      delegationRef: 'del_c1'
    };
    await expect(
      inbox.receiveOrder('tenant-a', identity(2 ** 60), payload, new Date(nowMs))
    ).rejects.toThrow(DelegationNonCanonicalIntegerError);
    await expect(
      inbox.receiveOrder(
        'tenant-a',
        identity(1),
        { ...payload, hardDeadline: 1.5 },
        new Date(nowMs)
      )
    ).rejects.toThrow(DelegationNonCanonicalIntegerError);
    // The refusals wrote nothing — the same key then creates cleanly.
    expect(await inbox.getOrder('tenant-a', 'delegation:del_c1')).toBeNull();
    const created = await inbox.receiveOrder('tenant-a', identity(1), payload, new Date(nowMs));
    expect(created.outcome).toBe('created');
    // Renewals: garbage seq/deadline refuse without touching the row.
    await expect(
      inbox.renewOrder(
        'tenant-a',
        'delegation:del_c1',
        { renewalSeq: 2 ** 60, extendedDeadline: T0.getTime() + 600_000, requestedAt: nowMs },
        new Date(nowMs)
      )
    ).rejects.toThrow(DelegationNonCanonicalIntegerError);
    await expect(
      inbox.renewOrder(
        'tenant-a',
        'delegation:del_c1',
        { renewalSeq: 1, extendedDeadline: 2 ** 60, requestedAt: nowMs },
        new Date(nowMs)
      )
    ).rejects.toThrow(DelegationNonCanonicalIntegerError);
    const order = await inbox.getOrder('tenant-a', 'delegation:del_c1');
    expect(order?.hardDeadline).toBe(T0.getTime() + 60_000);
  });

  it('usage refuses non-canonical amounts; the ledger stays empty', async () => {
    // The reconciler is the real caller of the store's record() — route the
    // garbage through it so the refusal fires on the actual write path.
    const reconciler = new DelegationBudgetReconciler({
      usage,
      now: () => new Date(nowMs)
    });
    await expect(
      reconciler.settleConservatively('tenant-a', {
        orderKey: 'delegation:del_c1',
        budgetReference: 'resv-22',
        amountCents: 2 ** 60,
        basis: null
      })
    ).rejects.toThrow(DelegationNonCanonicalIntegerError);
    await expect(
      reconciler.recordActualBill('tenant-a', {
        usageKey: 'bill-1',
        budgetReference: 'resv-22',
        amountCents: 1.5
      })
    ).rejects.toThrow(DelegationNonCanonicalIntegerError);
    expect(await usage.listByReference('tenant-a', 'resv-22')).toEqual([]);
  });

  it('seq allocation refuses a corrupted counter instead of issuing lossy seqs', async () => {
    expect(await outbox.nextSeq('tenant-a', 'cloud:tenant-a')).toBe(1);
    // Hand-corrupt the counter past the safe range (protocol writers cannot
    // reach this — write-boundary validation refuses their inputs first).
    await database.query(
      `UPDATE delegation_initiator_seqs SET last_seq = 9223372036854775807
       WHERE tenant_id='tenant-a' AND initiator_scope='cloud:tenant-a'`
    );
    await expect(outbox.nextSeq('tenant-a', 'cloud:tenant-a')).rejects.toThrow(
      DelegationNonCanonicalIntegerError
    );
  });

  it('initiator fails fast: garbage deadline/delegation never reach durable rows or a seq', async () => {
    await expect(
      initiator.delegate(SCOPE, 'sess_c', input(), 'edge:device-9', {
        hardDeadline: 2 ** 60,
        budgetReference: null
      })
    ).rejects.toThrow(DelegationNonCanonicalIntegerError);
    // No delegation row, no outbox order — the refusal preceded both writes.
    expect(await delegations.getDelegation(SCOPE, 'sess_c', 'del_c1')).toBeNull();
    expect(await outbox.getOrder('tenant-a', 'delegation:del_c1')).toBeNull();
    // A valid delegation records its order; a garbage renewal then refuses
    // BEFORE the renewal seq is allocated.
    const sent = await initiator.delegate(SCOPE, 'sess_c', input(), 'edge:device-9', {
      hardDeadline: T0.getTime() + 600_000,
      budgetReference: null
    });
    expect(sent.status).toBe('pending_admission');
    await expect(initiator.renew(SCOPE, 'sess_c', 'del_c1', 2 ** 60)).rejects.toThrow(
      DelegationNonCanonicalIntegerError
    );
    expect((await outbox.getOrder('tenant-a', 'delegation:del_c1'))?.renewalSeq).toBe(0);
  });

  it('fence: non-canonical self epoch is a local error; non-canonical records are unreadable', async () => {
    const record: DelegationHandoffFenceInput = {
      transferId: 'tr-1',
      source: { nodeId: 'A', epoch: 1 },
      target: { nodeId: 'B', epoch: 1 },
      epoch: 2,
      phase: 'source-sealed',
      supersededBy: null
    };
    const port: DelegationAuthorityFencePort = {
      sessionHandoffRecords: async () => [record]
    };
    // Self belief outside the safe range: deterministic configuration error.
    await expect(
      fenceSessionAuthority(port, { nodeId: 'B', epoch: 2 ** 60 }, 'tenant-a', 'sess_c')
    ).rejects.toThrow(DelegationNonCanonicalIntegerError);
    // A record whose generations cannot be compared losslessly is an
    // UNREADABLE store for this verdict — never a guessed 'current'.
    const corrupt: DelegationAuthorityFencePort = {
      sessionHandoffRecords: async () => [{ ...record, epoch: 2 ** 60 }]
    };
    await expect(
      fenceSessionAuthority(corrupt, { nodeId: 'B', epoch: 2 }, 'tenant-a', 'sess_c')
    ).rejects.toThrow(DelegationAuthorityFenceError);
    // Canonical inputs still evaluate normally through the same path.
    await expect(
      fenceSessionAuthority(port, { nodeId: 'B', epoch: 2 }, 'tenant-a', 'sess_c')
    ).rejects.toMatchObject({ kind: 'not_yet_owner' });
  });
});
