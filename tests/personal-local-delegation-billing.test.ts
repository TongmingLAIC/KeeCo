import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { InMemoryModelCatalogStore } from '@keeco/model-gateway';
import type {
  AuthorizedNativeBinding,
  ModelCatalogStore,
  ModelPrincipal
} from '@keeco/model-gateway';
import type { ModelClient, ModelGenerateRequest, RunRecord } from '@keeco/agent-runtime';
import { MemoryBudgetReservations } from '../packages/quota/src/reservations.js';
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
import { DelegationBudgetRecovery } from '../packages/plugins/src/modules/sessions/service/src/delegation-budget-ledger.js';
import { createPersonalLocalDelegationBilling } from '../apps/api/src/local-entry.js';

const T0 = new Date('2026-10-18T05:00:00.000Z');
const TENANT = 'tenant-bill';

/**
 * A04 request 17 composition (R21 账单桥, 2026-10-18): the personal-local
 * billing bridge asserted at composition level — REAL SQLite stores for the
 * delegation chain (inbox/outbox/usage in domain order) and the REAL budget
 * recovery, with exactly two faces faked at the seams the composition is
 * designed to receive them from: the model client (an inner that answers one
 * canned generate) and the run ledger (a getRun stub answering the terminal
 * fact). Sources only, never executed during development; A05 runs it at
 * unified verification.
 *
 * What is pinned:
 * - the wrap meters every settled call through the governed attempt key and
 *   correlates it invocation.runId → inbox order → SEALED budgetReference;
 *   own-session runs and reference-less orders record nothing, an unknown-
 *   usage failure never asserts a guessed zero-cost fact, and divergent
 *   pricing under one identifier stands unpriced (integrity anomaly);
 * - convergeBudgetActuals settles terminal runs with the REAL total read
 *   back from the usage ledger, takes the conservative full-amount proof
 *   when no bill ever arrived (or the sealed reference diverges from the
 *   reservation id), and never touches a live run.
 */
describe('personal-local delegation billing composition (A04 request 17)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let inbox: SqlDelegationInboxStore;
  let usage: SqlDelegationUsageStore;
  let budget: MemoryBudgetReservations;
  let budgetRecovery: DelegationBudgetRecovery;
  let catalog: ModelCatalogStore | null;
  const errors: string[] = [];
  const runsById = new Map<string, RunRecord>();

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-billing-'));
    database = await SqliteDatabase.open(join(directory, 'billing.db'));
    // 'delegations' domain chain: v1 inbox → v2 outbox → v3 usage.
    inbox = await openSqliteDelegationInboxStore(database);
    await openSqliteDelegationOutboxStore(database);
    usage = await openSqliteDelegationUsageStore(database);
    budget = new MemoryBudgetReservations(() => T0.getTime());
    budgetRecovery = new DelegationBudgetRecovery({
      budget,
      reconciler: new DelegationBudgetReconciler({ usage }),
      now: () => T0
    });
    catalog = new InMemoryModelCatalogStore();
    errors.length = 0;
    runsById.clear();
  });

  afterEach(async () => {
    try {
      await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  const billing = () =>
    createPersonalLocalDelegationBilling({
      inbox,
      usage,
      budget,
      budgetRecovery,
      runs: { getRun: async (runId) => runsById.get(runId) ?? null },
      catalog: () => catalog,
      onError: (message) => errors.push(message)
    });

  const seedPricedModel = async (
    overrides: Partial<Parameters<InMemoryModelCatalogStore['createModel']>[0]> = {}
  ): Promise<void> => {
    const store = catalog as InMemoryModelCatalogStore;
    const created = await store.createModel({
      id: 'model-bill-1',
      tenantId: TENANT,
      providerId: 'prov-1',
      ownerUserId: null,
      modelId: 'glm-bill',
      legacyModelIds: [],
      upstreamModelId: 'glm-bill',
      upstreamModelName: null,
      baseModelName: null,
      name: 'GLM bill',
      modelVendor: null,
      modelTypes: ['chat'],
      modelFeatures: [],
      protocolCapabilities: null,
      webSearchEnabled: false,
      contextLength: null,
      maxOutputTokens: null,
      modelSource: null,
      pricing: { currency: 'USD', inputPer1k: '0.002', outputPer1k: '0.004' },
      status: 'enabled',
      ...overrides
    });
    expect(created.outcome).toBe('created');
  };

  const seedOrder = async (options: {
    orderKey: string;
    budgetReference: string | null;
    runId: string;
  }): Promise<void> => {
    const created = await inbox.receiveOrder(
      TENANT,
      {
        orderKey: options.orderKey,
        initiatorScope: 'cloud:t9',
        initiatorSeq: 1,
        orderDigest: `sha256:${options.orderKey}`
      },
      {
        taskPrompt: 'watch the overnight feed',
        resultSchema: null,
        context: null,
        authorityCeiling: null,
        hardDeadline: T0.getTime() + 600_000,
        budgetReference: options.budgetReference,
        materials: null,
        materialsDigest: null,
        sessionRef: 'sess_bill',
        delegationRef: 'del_bill'
      },
      T0
    );
    expect(created.outcome).toBe('created');
    const accepted = await inbox.acceptOrder(TENANT, options.orderKey, options.runId, T0);
    expect(accepted).not.toBeNull();
  };

  const seedReservation = async (
    id: string,
    orderKey: string,
    amountCents: number
  ): Promise<void> => {
    const reserved = await budget.reserve({
      id,
      tenantId: TENANT,
      bucket: 'delegation',
      limit: 1_000_000,
      amount: amountCents,
      windowMs: 3_600_000,
      requestId: orderKey
    });
    expect(reserved).toBe(true);
  };

  /** Total durable usage rows — the honest "nothing was written" check. */
  const usageRowCount = async (): Promise<number> => {
    const result = await database.query('SELECT COUNT(*) AS n FROM delegation_usage_records');
    return Number((result.rows[0] as Record<string, unknown>)['n']);
  };

  /** The model faces the wrap receives — faked exactly at the seams. */
  const modelFaces = (runId: string, attemptId: string) => {
    const counts = {
      promptTokens: 1_000_000,
      completionTokens: 500_000,
      totalTokens: 1_500_000
    };
    const inner = {
      id: 'inner-test',
      generate: async () => ({ usage: counts })
    } as unknown as ModelClient;
    const binding = {
      model: { id: 'model-bill-1', modelId: 'glm-bill' },
      route: { id: 'route-1', protocol: 'openai.chat' },
      provider: { id: 'prov-1' }
    } as unknown as AuthorizedNativeBinding;
    const principal = { tenantId: TENANT, userId: 'user-1' } as ModelPrincipal;
    const request = {
      invocation: {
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
          source: 'session'
        },
        modelIdentifier: 'glm-bill',
        modelCatalogId: 'model-bill-1',
        modelSemanticDigest: null,
        agentReleaseId: null,
        tool: null
      }
    } as unknown as ModelGenerateRequest;
    return { inner, binding, principal, request, counts };
  };

  it('a priced delegated call records exactly one actual fact under the sealed reference, keyed by the governed attempt', async () => {
    await seedPricedModel();
    await seedOrder({
      orderKey: 'delegation:del_bill1',
      budgetReference: 'resv-bill-1',
      runId: 'run_bill1'
    });
    const faces = modelFaces('run_bill1', 'att_1');
    const wrapped = billing().wrap(faces.inner, faces.binding, faces.principal, faces.request);
    const response = await wrapped.generate(faces.request);
    // 1M prompt × $0.002/1k + 500k completion × $0.004/1k = $4.00 = 400 cents.
    expect(response).toEqual({ usage: faces.counts });
    const rows = await usage.listByReference(TENANT, 'resv-bill-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      usageKey: 'usage:attempt:att_1',
      orderKey: 'delegation:del_bill1',
      budgetReference: 'resv-bill-1',
      kind: 'actual',
      amountCents: 400,
      basis: 'model:glm-bill'
    });
    // The same attempt metered again replays — one durable row, never two.
    await wrapped.generate(faces.request);
    expect(await usage.listByReference(TENANT, 'resv-bill-1')).toHaveLength(1);
  });

  it('own-session runs and reference-less orders meter nothing into the delegation ledger', async () => {
    await seedPricedModel();
    // (a) no inbox order owns this run — an own-session model call.
    const own = modelFaces('run_own', 'att_own');
    await billing().wrap(own.inner, own.binding, own.principal, own.request).generate(own.request);
    // (b) an accepted order WITHOUT a sealed budget reference.
    await seedOrder({
      orderKey: 'delegation:del_bill2',
      budgetReference: null,
      runId: 'run_bill2'
    });
    const free = modelFaces('run_bill2', 'att_2');
    await billing()
      .wrap(free.inner, free.binding, free.principal, free.request)
      .generate(free.request);
    expect(await usageRowCount()).toBe(0);
  });

  it('a failed call with unobserved usage asserts no guessed zero-cost fact', async () => {
    await seedPricedModel();
    await seedOrder({
      orderKey: 'delegation:del_bill3',
      budgetReference: 'resv-bill-3',
      runId: 'run_bill3'
    });
    const faces = modelFaces('run_bill3', 'att_3');
    // The provider died before any tokens were observable: metering records
    // failed + ZERO usage, and the bridge must NOT turn "unknown" into a
    // 0-cost money fact (the conservative settlement stays authoritative).
    const failing = {
      id: 'inner-fail',
      generate: async () => {
        throw new Error('provider down before any token');
      }
    } as unknown as ModelClient;
    const wrapped = billing().wrap(failing, faces.binding, faces.principal, faces.request);
    await expect(wrapped.generate(faces.request)).rejects.toThrow('provider down');
    expect(await usage.listByReference(TENANT, 'resv-bill-3')).toHaveLength(0);
  });

  it('divergent pricing under one identifier stands unpriced — no fact, no winner', async () => {
    await seedPricedModel();
    // A second catalog row reachable through the SAME identifier (a legacy
    // id collision) with different money: the adapter refuses to choose.
    await seedPricedModel({
      id: 'model-bill-2',
      modelId: 'glm-bill-alias',
      legacyModelIds: ['glm-bill'],
      pricing: { currency: 'USD', inputPer1k: '0.20', outputPer1k: '0.40' }
    });
    await seedOrder({
      orderKey: 'delegation:del_bill4',
      budgetReference: 'resv-bill-4',
      runId: 'run_bill4'
    });
    const faces = modelFaces('run_bill4', 'att_4');
    await billing()
      .wrap(faces.inner, faces.binding, faces.principal, faces.request)
      .generate(faces.request);
    expect(await usage.listByReference(TENANT, 'resv-bill-4')).toHaveLength(0);
    // Same refusal when no catalog is reachable at all.
    catalog = null;
    const absent = modelFaces('run_bill4', 'att_4b');
    await billing()
      .wrap(absent.inner, absent.binding, absent.principal, absent.request)
      .generate(absent.request);
    expect(await usage.listByReference(TENANT, 'resv-bill-4')).toHaveLength(0);
  });

  it('converge settles a terminal run with its REAL billed total', async () => {
    await seedPricedModel();
    await seedOrder({
      orderKey: 'delegation:del_bill5',
      budgetReference: 'resv-bill-5',
      runId: 'run_bill5'
    });
    await seedReservation('resv-bill-5', 'delegation:del_bill5', 5_000);
    const faces = modelFaces('run_bill5', 'att_5');
    await billing()
      .wrap(faces.inner, faces.binding, faces.principal, faces.request)
      .generate(faces.request);
    runsById.set('run_bill5', { status: 'succeeded' } as unknown as RunRecord);
    await billing().convergeBudgetActuals(TENANT);
    // The reservation left the pending set with the actual total — and no
    // conservative fact exists (the real bill was the settlement basis).
    expect(await budget.findPending('resv-bill-5')).toBeNull();
    const adjustment = await usage.adjustmentFor(TENANT, 'resv-bill-5');
    expect(adjustment).toMatchObject({
      actualCount: 1,
      actualCents: 400,
      conservativeCount: 0
    });
  });

  it('converge takes the conservative full-amount proof when no bill ever arrived', async () => {
    await seedOrder({
      orderKey: 'delegation:del_bill6',
      budgetReference: 'resv-bill-6',
      runId: 'run_bill6'
    });
    await seedReservation('resv-bill-6', 'delegation:del_bill6', 5_000);
    runsById.set('run_bill6', { status: 'failed' } as unknown as RunRecord);
    await billing().convergeBudgetActuals(TENANT);
    expect(await budget.findPending('resv-bill-6')).toBeNull();
    const adjustment = await usage.adjustmentFor(TENANT, 'resv-bill-6');
    expect(adjustment).toMatchObject({
      actualCount: 0,
      conservativeCount: 1,
      settledCents: 5_000
    });
    expect(adjustment.deltaCents).toBe(-5_000);
  });

  it('a divergent sealed reference settles conservatively under the reservation id', async () => {
    // The initiator sealed a NON-derived reference; bills would land under
    // it, so the actual-true-up cannot be used — the conservative proof
    // charges the full amount and names the divergence in the basis.
    await seedOrder({
      orderKey: 'delegation:del_bill7',
      budgetReference: 'custom-sealed-ref',
      runId: 'run_bill7'
    });
    await seedReservation('resv-bill-7', 'delegation:del_bill7', 7_000);
    runsById.set('run_bill7', { status: 'canceled' } as unknown as RunRecord);
    await billing().convergeBudgetActuals(TENANT);
    expect(await budget.findPending('resv-bill-7')).toBeNull();
    const adjustment = await usage.adjustmentFor(TENANT, 'resv-bill-7');
    expect(adjustment.conservativeCount).toBe(1);
    expect(adjustment.settledCents).toBe(7_000);
  });

  it('a live run is never released on the converge beat (R16)', async () => {
    await seedOrder({
      orderKey: 'delegation:del_bill8',
      budgetReference: 'resv-bill-8',
      runId: 'run_bill8'
    });
    await seedReservation('resv-bill-8', 'delegation:del_bill8', 5_000);
    runsById.set('run_bill8', { status: 'running' } as unknown as RunRecord);
    await billing().convergeBudgetActuals(TENANT);
    expect(await budget.findPending('resv-bill-8')).not.toBeNull();
    expect(await usage.listByReference(TENANT, 'resv-bill-8')).toHaveLength(0);
  });
});
