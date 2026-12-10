import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import type { ModelClient, ModelGenerateRequest, RunRecord } from '@keeco/agent-runtime';
import type { ModelCatalogStore } from '@keeco/model-gateway';
import { SqliteDatabase } from '@keeco/storage';
import { MemoryBudgetReservations } from '../packages/quota/src/reservations.js';
import { createPersonalLocalDelegationBilling } from '../apps/api/src/local-entry.js';
import {
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox-store.js';
import { openSqliteDelegationOutboxStore } from '../packages/plugins/src/modules/sessions/service/src/delegation-outbox-store.js';
import { DelegationBudgetReconciler } from '../packages/plugins/src/modules/sessions/service/src/delegation-usage.js';
import {
  openSqliteDelegationUsageStore,
  type SqlDelegationUsageStore
} from '../packages/plugins/src/modules/sessions/service/src/delegation-usage-store.js';
import {
  DelegationBudgetRecovery,
  type DelegationBudgetLedgerPort,
  type DelegationBudgetReservationInput
} from '../packages/plugins/src/modules/sessions/service/src/delegation-budget-ledger.js';
import type {
  DelegationOrderIdentity,
  DelegationOrderPayload
} from '../packages/plugins/src/modules/sessions/service/src/delegation-inbox.js';

const T0 = new Date('2026-10-18T12:00:00.000Z');
const TENANT = 'tenant-9';
const ORDER_KEY = 'delegation:del_bill';
const RUN_ID = 'run_1';
const REFERENCE = 'resv-bill';

/**
 * R21 composition-level assertion source: the billing
 * bridge `createPersonalLocalDelegationBilling` exported by the real entry is
 * exercised — never re-implemented — over real SQLite inbox/usage stores, the
 * real `DelegationBudgetRecovery`, and a structural model catalog. The four
 * required facts:
 *
 * 1. a succeeded delegated call bills the REAL token counts under the order's
 *    sealed association (usage key = the governed attempt identity);
 * 2. `convergeBudgetActuals` settles a terminal run's pending reservation with
 *    the total read back from the usage ledger; a second pass writes no new
 *    fact and never settles again;
 * 3. unpriced (absent catalog, null pricing, divergent prices under one
 *    identifier) writes NO zero-cost fact and never overrides a conservative
 *    settlement;
 * 4. failed/cancelled events that burned zero tokens are not billed as zero.
 *
 * Pricing is chosen so the arithmetic is exact: inputPer1k=1, outputPer1k=2,
 * USD ⇒ 1000 prompt + 500 completion = 2_000_000 micros = 200 cents;
 * 1000 prompt + 0 completion = 1_000_000 micros = 100 cents.
 */
describe('execution: personal local delegation billing composition (R21)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let inbox: SqlDelegationInboxStore;
  let usage: SqlDelegationUsageStore;
  let ledger: MemoryBudgetReservations;
  let budget: DelegationBudgetLedgerPort;
  let settlements: Array<{ id: string; actual: number | null }>;
  let confirms: string[];
  let catalog: ModelCatalogStore | null;
  let runStates: Map<string, string>;
  let errors: string[];

  const pricing = { currency: 'USD', inputPer1k: '1', outputPer1k: '2' };

  const catalogWith = (models: ReadonlyArray<{ pricing: Record<string, unknown> | null }>) =>
    ({ findModelsByIdentifier: async () => models }) as unknown as ModelCatalogStore;

  /** Only the wrap seam's binding fields are read by the bridge. */
  type WrapBinding = Parameters<ReturnType<typeof createPersonalLocalDelegationBilling>['wrap']>[1];
  const binding = {
    model: { id: 'cat-1', modelId: 'model-a' },
    route: { id: 'route-1', protocol: 'openai.chat' },
    provider: { id: 'prov-1' }
  } as unknown as WrapBinding;
  const principal = { tenantId: TENANT, userId: 'user-1' };

  const invocation = (
    attemptId: string,
    runId = RUN_ID
  ): NonNullable<ModelGenerateRequest['invocation']> => ({
    runId,
    callId: `call_${attemptId}`,
    attemptId,
    generation: 1,
    bindingDigest: null,
    principal: {
      tenantId: TENANT,
      workspaceId: 'ws-1',
      subjectId: 'user-1',
      subjectKind: 'user',
      source: 'trusted-local'
    },
    modelIdentifier: 'model-a',
    modelCatalogId: 'cat-1',
    modelSemanticDigest: null,
    agentReleaseId: null,
    tool: null
  });

  const request = (attemptId: string, runId = RUN_ID): ModelGenerateRequest => ({
    transcript: [],
    tools: [],
    invocation: invocation(attemptId, runId)
  });

  const innerClient = (
    outcome:
      { promptTokens: number; completionTokens: number; totalTokens: number } | 'fail' | 'unknown'
  ): ModelClient => ({
    id: 'test-inner',
    async generate() {
      if (outcome === 'fail') throw new Error('provider down');
      return { content: 'ok', toolCalls: [], ...(outcome === 'unknown' ? {} : { usage: outcome }) };
    }
  });

  const billing = (
    findDelegatedRun?: (tenantId: string, key: string) => Promise<RunRecord | null>
  ) =>
    createPersonalLocalDelegationBilling({
      inbox,
      usage,
      budget,
      budgetRecovery: new DelegationBudgetRecovery({
        budget,
        reconciler: new DelegationBudgetReconciler({ usage, now: () => T0 })
      }),
      runs: {
        ...(findDelegatedRun ? { findDelegatedRun } : {}),
        getRun: async (runId) => {
          const status = runStates.get(runId);
          return status === undefined ? null : ({ status } as unknown as RunRecord);
        }
      },
      catalog: () => catalog,
      onError: (message) => errors.push(message)
    });

  const identity = (orderKey: string): DelegationOrderIdentity => ({
    orderKey,
    initiatorScope: 'cloud:tenant-a',
    initiatorSeq: 1,
    orderDigest: `sha256:${orderKey}`
  });

  const payload = (budgetReference: string | null): DelegationOrderPayload => ({
    taskPrompt: 'summarize the thread',
    resultSchema: { type: 'object' },
    context: { taskPrompt: 'summarize the thread', inputs: {} },
    authorityCeiling: null,
    hardDeadline: T0.getTime() + 600_000,
    budgetReference,
    materials: null,
    materialsDigest: null,
    sessionRef: 'sess_1',
    delegationRef: 'del_bill'
  });

  const seedOrder = async (
    orderKey: string,
    runId: string,
    budgetReference: string | null,
    tenantId = TENANT
  ): Promise<void> => {
    await inbox.receiveOrder(tenantId, identity(orderKey), payload(budgetReference), T0);
    const accepted = await inbox.acceptOrder(tenantId, orderKey, runId, T0);
    if (accepted === null) throw new Error(`accept lost for ${orderKey}`);
  };

  const reserve = async (input: DelegationBudgetReservationInput): Promise<void> => {
    const created = await ledger.reserve(input);
    if (!created) throw new Error('reservation refused');
  };

  const reservation = (
    id: string,
    orderKey: string,
    amount: number,
    tenantId = TENANT
  ): DelegationBudgetReservationInput => ({
    id,
    tenantId,
    bucket: 'delegation',
    limit: 10_000,
    amount,
    windowMs: 3_600_000,
    requestId: orderKey
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-billing-'));
    database = await SqliteDatabase.open(join(directory, 'billing.db'));
    // 'delegations' domain chain: v1 inbox → v2 outbox → v3 usage.
    inbox = await openSqliteDelegationInboxStore(database);
    await openSqliteDelegationOutboxStore(database);
    usage = await openSqliteDelegationUsageStore(database);
    ledger = new MemoryBudgetReservations(() => T0.getTime());
    settlements = [];
    confirms = [];
    // Recording port over the real reservation store: the composition's calls
    // are observed as ledger operations, not inferred from their effects.
    budget = {
      reserve: (input) => ledger.reserve(input),
      settle: async (id, actual) => {
        settlements.push({ id, actual });
        await ledger.settle(id, actual);
      },
      confirmEnded: async (id) => {
        confirms.push(id);
        await ledger.confirmEnded(id);
      },
      pending: (limit) => ledger.pending(limit),
      findPending: (id) => ledger.findPending(id)
    };
    catalog = catalogWith([{ pricing }]);
    runStates = new Map([[RUN_ID, 'succeeded']]);
    errors = [];
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('bills a succeeded delegated call with the real token counts under the sealed association', async () => {
    await seedOrder(ORDER_KEY, RUN_ID, REFERENCE);
    const bridge = billing();
    const wrapped = bridge.wrap(
      innerClient({ promptTokens: 1000, completionTokens: 500, totalTokens: 1500 }),
      binding,
      principal,
      request('att_1')
    );

    await expect(wrapped.generate(request('att_1'))).resolves.toEqual({
      content: 'ok',
      toolCalls: [],
      usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 }
    });

    const rows = await usage.listByReference(TENANT, REFERENCE);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      usageKey: 'usage:attempt:att_1',
      orderKey: ORDER_KEY,
      budgetReference: REFERENCE,
      kind: 'actual',
      amountCents: 200,
      basis: 'model:model-a'
    });

    // The same governed attempt replaying (a provider retry) is ONE fact.
    await wrapped.generate(request('att_1'));
    expect(await usage.listByReference(TENANT, REFERENCE)).toHaveLength(1);

    // A different attempt bills its own counts (1000 prompt → 100 cents).
    const second = bridge.wrap(
      innerClient({ promptTokens: 1000, completionTokens: 0, totalTokens: 1000 }),
      binding,
      principal,
      request('att_2')
    );
    await second.generate(request('att_2'));
    const again = await usage.listByReference(TENANT, REFERENCE);
    expect(again).toHaveLength(2);
    expect(again.map((row) => row.amountCents).sort((a, b) => a - b)).toEqual([100, 200]);
    expect(errors).toEqual([]);
  });

  it('returns the client untouched when the call carries no trusted invocation', async () => {
    const inner = innerClient({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    const untouched = billing().wrap(inner, binding, principal, { transcript: [], tools: [] });
    expect(untouched).toBe(inner);
  });

  it('does not record actual usage for a failed call without a usage receipt', async () => {
    await seedOrder(ORDER_KEY, RUN_ID, REFERENCE);
    const wrapped = billing().wrap(innerClient('fail'), binding, principal, request('att_fail'));
    await expect(wrapped.generate(request('att_fail'))).rejects.toThrow('provider down');
    expect(await usage.listByReference(TENANT, REFERENCE)).toHaveLength(0);
  });

  it('keeps a mixed delegated bill conservative until matching late usage arrives', async () => {
    await seedOrder(ORDER_KEY, RUN_ID, REFERENCE);
    await reserve(reservation(REFERENCE, ORDER_KEY, 2000));
    const bridge = billing();
    const bill = (attempt: string, counts: Parameters<typeof innerClient>[0]) =>
      bridge
        .wrap(innerClient(counts), binding, principal, request(attempt))
        .generate(request(attempt));
    await bill('missing', 'unknown');
    await bill('zero', { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    expect(await usage.adjustmentFor(TENANT, REFERENCE)).toMatchObject({
      actualCount: 1,
      actualCents: 0
    });
    await bridge.convergeBudgetActuals(TENANT);
    expect(settlements).toEqual([]);
    expect(confirms).toEqual([REFERENCE]);
    expect(
      (await usage.listByReference(TENANT, REFERENCE)).find((row) => row.kind === 'conservative')
        ?.basis
    ).toContain(':run-terminal-unpriced-calls:');
    for (let i = 0; i < 2; i++)
      await bill('missing', { promptTokens: 1000, completionTokens: 0, totalTokens: 1000 });
    expect(await usage.hasUnpricedCalls(TENANT, REFERENCE)).toBe(false);
    expect(await usage.adjustmentFor(TENANT, REFERENCE)).toMatchObject({
      actualCount: 2,
      actualCents: 100,
      conservativeCount: 1
    });
  });

  it('unpriced or divergent pricing writes no zero-cost fact and keeps a conservative charge', async () => {
    await seedOrder(ORDER_KEY, RUN_ID, REFERENCE);
    await reserve(reservation(REFERENCE, ORDER_KEY, 2000));
    // The reservation was already conservatively ended (unknown bill), and
    // the conservative fact stands as the settled amount.
    const bridge = billing();
    catalog = null;
    await bridge.convergeBudgetActuals(TENANT);
    expect(confirms).toEqual([REFERENCE]);
    const inner = innerClient({ promptTokens: 1000, completionTokens: 500, totalTokens: 1500 });

    await bridge
      .wrap(inner, binding, principal, request('att_absent'))
      .generate(request('att_absent'));
    catalog = catalogWith([{ pricing: null }]);
    await bridge.wrap(inner, binding, principal, request('att_null')).generate(request('att_null'));
    // Two catalog rows under one identifier disagree on money: stand unpriced.
    catalog = catalogWith([
      { pricing },
      { pricing: { currency: 'USD', inputPer1k: '3', outputPer1k: '2' } }
    ]);
    await bridge
      .wrap(inner, binding, principal, request('att_divergent'))
      .generate(request('att_divergent'));

    const rows = await usage.listByReference(TENANT, REFERENCE);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'conservative', amountCents: 2000 });
    expect(await usage.adjustmentFor(TENANT, REFERENCE)).toMatchObject({
      conservativeCount: 1,
      settledCents: 2000,
      actualCount: 0
    });
    // A later converge pass cannot turn the unpriced calls into a bill.
    await bridge.convergeBudgetActuals(TENANT);
    expect(confirms).toEqual([REFERENCE]);
    expect(await usage.listByReference(TENANT, REFERENCE)).toHaveLength(1);
  });

  it('settles a terminal run with the ledger total and a second pass adds no fact', async () => {
    await seedOrder(ORDER_KEY, RUN_ID, REFERENCE);
    await reserve(reservation(REFERENCE, ORDER_KEY, 2000));
    const bridge = billing();
    await bridge
      .wrap(
        innerClient({ promptTokens: 1000, completionTokens: 500, totalTokens: 1500 }),
        binding,
        principal,
        request('att_1')
      )
      .generate(request('att_1'));

    await bridge.convergeBudgetActuals(TENANT);
    expect(settlements).toEqual([{ id: REFERENCE, actual: 200 }]);
    expect(confirms).toEqual([]);
    expect(await ledger.findPending(REFERENCE)).toBeNull();

    // The settled reservation no longer lists as an orphan: zero new facts.
    await bridge.convergeBudgetActuals(TENANT);
    expect(settlements).toHaveLength(1);
    expect(confirms).toEqual([]);
    expect(await usage.listByReference(TENANT, REFERENCE)).toHaveLength(1);
    expect(await usage.adjustmentFor(TENANT, REFERENCE)).toMatchObject({
      actualCount: 1,
      actualCents: 200,
      conservativeCount: 0,
      deltaCents: 200
    });
  });

  it('a late real bill after the conservative end only adjusts — never re-settles', async () => {
    await seedOrder(ORDER_KEY, RUN_ID, REFERENCE);
    await reserve(reservation(REFERENCE, ORDER_KEY, 2000));
    catalog = null;
    const bridge = billing();

    await bridge.convergeBudgetActuals(TENANT);
    expect(confirms).toEqual([REFERENCE]);
    expect(settlements).toEqual([]);
    const conservative = await usage.listByReference(TENANT, REFERENCE);
    expect(conservative).toHaveLength(1);
    expect(conservative[0]).toMatchObject({
      usageKey: `settle:${ORDER_KEY}`,
      kind: 'conservative',
      amountCents: 2000
    });
    expect(conservative[0]!.basis ?? '').toMatch(
      new RegExp(`^unreconciled:${REFERENCE}:run-terminal-no-actual-facts:`)
    );

    // The real bill lands afterwards, under the ORIGINAL association.
    catalog = catalogWith([{ pricing }]);
    await bridge
      .wrap(
        innerClient({ promptTokens: 1000, completionTokens: 500, totalTokens: 1500 }),
        binding,
        principal,
        request('att_late')
      )
      .generate(request('att_late'));
    expect(await usage.listByReference(TENANT, REFERENCE)).toHaveLength(2);
    expect(await usage.adjustmentFor(TENANT, REFERENCE)).toMatchObject({
      settledCents: 2000,
      actualCents: 200,
      conservativeCount: 1,
      actualCount: 1,
      deltaCents: -1800
    });

    // The reservation is already settled: another pass touches nothing.
    await bridge.convergeBudgetActuals(TENANT);
    expect(confirms).toEqual([REFERENCE]);
    expect(settlements).toEqual([]);
    expect(await usage.listByReference(TENANT, REFERENCE)).toHaveLength(2);
  });

  it('never touches a live run or another tenant’s reservation', async () => {
    await seedOrder(ORDER_KEY, RUN_ID, REFERENCE);
    await reserve(reservation(REFERENCE, ORDER_KEY, 2000));
    runStates.set(RUN_ID, 'running');

    // A foreign tenant's orphan stays for that tenant's own converge pass.
    await seedOrder('delegation:del_other', 'run_other', 'resv-other', 'tenant-other');
    await reserve(reservation('resv-other', 'delegation:del_other', 5000, 'tenant-other'));
    runStates.set('run_other', 'succeeded');

    await billing().convergeBudgetActuals(TENANT);
    expect(settlements).toEqual([]);
    expect(confirms).toEqual([]);
    expect(await ledger.findPending(REFERENCE)).not.toBeNull();
    expect(await ledger.findPending('resv-other')).not.toBeNull();
    expect(await usage.listByReference(TENANT, REFERENCE)).toHaveLength(0);
    expect(await usage.listByReference('tenant-other', 'resv-other')).toHaveLength(0);
  });
  it('releases a rejected peer preparation only after the original Run owner proves no execution exists', async () => {
    const key = 'peer:fixture:delegation:waiting';
    await inbox.receiveOrder(TENANT, identity(key), payload(REFERENCE), T0);
    await reserve(reservation(REFERENCE, key, 2000));
    const bridge = billing(async () => null);
    await bridge.convergeBudgetActuals(TENANT);
    expect(settlements).toEqual([]);
    await inbox.rejectOrder(TENANT, key, 'hard_deadline_passed', T0);
    await billing().convergeBudgetActuals(TENANT);
    expect(settlements).toEqual([]);
    await billing(async () => ({ status: 'running' }) as RunRecord).convergeBudgetActuals(TENANT);
    expect(settlements).toEqual([]);
    await bridge.convergeBudgetActuals(TENANT);
    expect(settlements).toEqual([{ id: REFERENCE, actual: 0 }]);
    await bridge.convergeBudgetActuals(TENANT);
    expect(settlements).toHaveLength(1);
  });
});
