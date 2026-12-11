import { SqliteMonthlyReconciliation } from '../apps/api/src/storage/reconciliation-store-sqlite.js';
import { UsageMeter, MonthlyQuotaReconciler } from '@keeco/usage';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { MonthlyBudgetEngine } from '@keeco/usage';
import { seedLegacyLocalAccount } from './helpers/local-owner.js';
import { SqliteBudgetStorage } from '../apps/api/src/storage/budget-store-sqlite.js';
import { SqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';

it('enforces the shared monthly budget engine atomically and preserves unknown holds on restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-budget-sqlite-'));
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    const accountId = await seedLegacyLocalAccount(db);
    const member = (
      await db.query(
        'SELECT tenant_id,user_id FROM identity_account_memberships WHERE account_id=?',
        [accountId]
      )
    ).rows[0]!;
    const tenantId = String(member.tenant_id),
      userId = String(member.user_id);
    let storage = await SqliteBudgetStorage.open(db);
    await SqliteUsageStore.open(db);
    await storage.transaction(tenantId, async (tx) => {
      tx.save('tenant', tenantId, {
        tenant_id: tenantId,
        billing_cycle_day: 1,
        monthly_token_limit: '150',
        monthly_cost_limit: '1',
        member_monthly_token_limit: '120',
        member_monthly_cost_limit: '0.8'
      });
    });
    const now = () => new Date('2026-11-11T08:00:00Z');
    let service = new MonthlyBudgetEngine(storage, now);
    const input = {
      tenantId,
      userId,
      requestId: newEntityId(),
      currency: 'CNY',
      estimatedTokens: 100n,
      estimatedCost: '0.5',
      pricingSnapshot: { currency: 'CNY', inputPer1k: '1', outputPer1k: '1' }
    };
    const results = await Promise.allSettled([
      service.reserve(input),
      service.reserve({ ...input, requestId: newEntityId() })
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')[0]).toMatchObject({
      reason: { code: 'monthly_quota_exceeded' }
    });
    const reserved = results.find((r) => r.status === 'fulfilled')!;
    if (reserved.status !== 'fulfilled') throw Error('reservation required');
    expect(await service.userView(tenantId, userId)).toMatchObject({
      accountId,
      tokenLimit: 120,
      usedTokens: 0,
      reservedTokens: '100',
      reservedCost: '0.500000000000'
    });
    await service.settle(tenantId, reserved.value.id, null);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    storage = await SqliteBudgetStorage.open(db);
    service = new MonthlyBudgetEngine(storage, now);
    expect(await service.userView(tenantId, userId)).toMatchObject({ reservedTokens: '100' });
    await service.settle(tenantId, reserved.value.id, { tokens: 60n, cost: '0.123456789123' });
    await service.settle(tenantId, reserved.value.id, { tokens: 60n, cost: '0.123456789123' });
    expect(await service.userView(tenantId, userId)).toMatchObject({
      usedTokens: 60,
      usedCost: '0.123456789123',
      reservedTokens: '0',
      reservedCost: '0.000000000000'
    });
    await expect(
      service.settle(tenantId, reserved.value.id, { tokens: 61n, cost: '0.123456789123' })
    ).rejects.toMatchObject({ code: 'billing_receipt_conflict' });
    await expect(
      service.reserve({ ...input, requestId: newEntityId(), accountId: newEntityId() })
    ).rejects.toMatchObject({ code: 'billing_account_attribution_conflict' });
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('commits corrected receipts and quota together, rejects reassignment and recovers durable receipts after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-receipt-sqlite-'));
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    const accountId = await seedLegacyLocalAccount(db);
    const member = (
      await db.query(
        'SELECT tenant_id,user_id FROM identity_account_memberships WHERE account_id=?',
        [accountId]
      )
    ).rows[0]!;
    const tenantId = String(member.tenant_id),
      userId = String(member.user_id);
    let storage = await SqliteBudgetStorage.open(db),
      ledger = await SqliteUsageStore.open(db, storage);
    await storage.transaction(tenantId, async (tx) => {
      tx.save('tenant', tenantId, {
        tenant_id: tenantId,
        billing_cycle_day: 1,
        monthly_token_limit: '1000',
        monthly_cost_limit: '10',
        member_monthly_token_limit: '1000',
        member_monthly_cost_limit: '10'
      });
    });
    const event = {
      id: newEntityId(),
      tenantId,
      requestId: newEntityId(),
      subjectUserId: userId,
      modelId: 'receipt-contract',
      protocol: 'openai.chat',
      status: 'succeeded' as const,
      usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 }
    };
    await storage.service.reserve({
      tenantId,
      userId,
      requestId: event.requestId,
      currency: 'CNY',
      estimatedTokens: 100n,
      estimatedCost: '0.5',
      pricingSnapshot: { currency: 'CNY', inputPer1k: '1', outputPer1k: '1' },
      reconciliation: { event, providerTenantId: tenantId, upstreamModel: event.modelId }
    });
    await ledger.record({ ...event, costMicros: null, costDecimal: null, currency: 'CNY' });
    expect(await storage.service.userView(tenantId, userId)).toMatchObject({
      reservedTokens: '100',
      usedTokens: 0
    });
    await expect(
      ledger.record({
        ...event,
        subjectUserId: newEntityId(),
        costMicros: 100n,
        costDecimal: '0.1',
        currency: 'CNY'
      })
    ).rejects.toMatchObject({ code: 'billing_receipt_identity_conflict' });
    expect((await ledger.list(tenantId))[0]?.costDecimal).toBeNull();
    await ledger.record({
      ...event,
      costMicros: 100n,
      costDecimal: '0.123456789123',
      currency: 'CNY'
    });
    expect(await storage.service.userView(tenantId, userId)).toMatchObject({
      reservedTokens: '0',
      usedTokens: 10,
      usedCost: '0.123456789123'
    });
    expect(
      await ledger.record({
        ...event,
        id: newEntityId(),
        costMicros: 100n,
        costDecimal: '0.123456789123',
        currency: 'CNY'
      })
    ).toEqual({ outcome: 'duplicate' });
    await expect(
      ledger.record({ ...event, costMicros: 100n, costDecimal: '0.2', currency: 'CNY' })
    ).rejects.toMatchObject({ code: 'billing_receipt_conflict' });
    const recoveryEvent = { ...event, id: newEntityId(), requestId: newEntityId() };
    await storage.service.reserve({
      tenantId,
      userId,
      requestId: recoveryEvent.requestId,
      currency: 'CNY',
      estimatedTokens: 100n,
      estimatedCost: '0.5',
      pricingSnapshot: { currency: 'CNY', inputPer1k: '1', outputPer1k: '1' },
      reconciliation: {
        event: recoveryEvent,
        providerTenantId: tenantId,
        upstreamModel: event.modelId
      }
    });
    let recovery = new SqliteMonthlyReconciliation(storage);
    await recovery.markDispatched(tenantId, recoveryEvent.requestId);
    await recovery.saveReceipt(recoveryEvent);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    storage = await SqliteBudgetStorage.open(db);
    ledger = await SqliteUsageStore.open(db, storage);
    recovery = new SqliteMonthlyReconciliation(storage);
    const claim = (await recovery.claim())[0]!;
    expect(claim.request_id).toBe(recoveryEvent.requestId);
    expect(await recovery.claim()).toEqual([]);
    expect(await recovery.finish(claim.id, newEntityId(), 'manual', 'stale', 1)).toBeUndefined();
    // Expire the claimed lease to simulate a worker crash before receipt delivery.
    await storage.transaction(tenantId, async (tx) => {
      const key = JSON.stringify([tenantId, recoveryEvent.requestId]);
      const row = tx.get('reservation', key)!;
      tx.save('reservation', key, { ...row, reconciliation_lease_until: '2000-01-01T00:00:00Z' });
    });
    const meter = new UsageMeter(ledger, { pricingFor: async () => null }, storage.service);
    const reconciler = new MonthlyQuotaReconciler(recovery, storage.service, meter);
    await reconciler.flushOnce();
    await reconciler.close();
    expect(
      (await ledger.list(tenantId)).find((row) => row.requestId === recoveryEvent.requestId)
    ).toMatchObject({ usage: { totalTokens: 10 }, costDecimal: '0.010000000000' });
    expect(await storage.service.userView(tenantId, userId)).toMatchObject({
      reservedTokens: '0',
      usedTokens: 20,
      usedCost: '0.133456789123'
    });
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('preserves inherited member defaults during limit refresh when an active policy has zero base limit and non-zero temporary allowance', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-budget-refresh-'));
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(directory, 'db.sqlite'));
    const accountId = await seedLegacyLocalAccount(db);
    const member = (
      await db.query(
        'SELECT tenant_id,user_id FROM identity_account_memberships WHERE account_id=?',
        [accountId]
      )
    ).rows[0]!;
    const tenantId = String(member.tenant_id),
      userId = String(member.user_id);
    const storage = await SqliteBudgetStorage.open(db);
    await storage.transaction(tenantId, async (tx) => {
      tx.save('tenant', tenantId, {
        tenant_id: tenantId,
        billing_cycle_day: 1,
        monthly_token_limit: '500000',
        monthly_cost_limit: '500',
        member_monthly_token_limit: '100000',
        member_monthly_cost_limit: '100'
      });
      tx.save('policy', JSON.stringify([tenantId, 'account', accountId]), {
        id: newEntityId(),
        tenant_id: tenantId,
        subject_type: 'account',
        subject_id: accountId,
        token_limit: '0',
        cost_limit: '0',
        temporary_allowance_tokens: '5000',
        temporary_allowance_cost: '10',
        overage_policy: 'block',
        status: 'active'
      });
    });
    const now = () => new Date('2026-11-11T08:00:00Z');
    const service = new MonthlyBudgetEngine(storage, now);
    expect(await service.userView(tenantId, userId)).toMatchObject({
      tokenLimit: 100000,
      costLimit: '100.000000000000'
    });
    await storage.transaction(tenantId, async (tx) => {
      await service.refreshCurrentLimitsInTransaction(tx, tenantId, {
        tenant: true,
        members: true
      });
    });
    expect(await service.userView(tenantId, userId)).toMatchObject({
      tokenLimit: 100000,
      costLimit: '100.000000000000'
    });
  } finally {
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
