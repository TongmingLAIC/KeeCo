import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { UsageMeter, MonthlyQuotaReconciler, SqlMonthlyReconciliation } from '@keeco/usage';
import { parseDashScopeMessage } from '@keeco/asr';
import { seedLegacyLocalAccount } from './helpers/local-owner.js';
import { openSqliteMonthlyBudget } from '../apps/api/src/storage/budget-store-sqlite.js';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';
import { SpeechUsage } from '../apps/api/src/speech-usage.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-speech-billing-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  cleanup.push(() => db.close());
  const accountId = await seedLegacyLocalAccount(db);
  const member = (
    await db.query(
      'SELECT tenant_id,user_id FROM identity_account_memberships WHERE account_id=?',
      [accountId]
    )
  ).rows[0]!;
  const tenantId = String(member.tenant_id),
    userId = String(member.user_id);
  const budget = await openSqliteMonthlyBudget(db);
  const ledger = await openSqliteUsageStore(db, budget);
  const reconciliation = new SqlMonthlyReconciliation(budget.storage.engine);
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO tenant_quotas(tenant_id,max_users,max_instances,max_running_instances,billing_cycle_day,
      monthly_token_limit,monthly_cost_limit_cents,monthly_cost_limit,member_monthly_token_limit,
      member_monthly_cost_limit_cents,member_monthly_cost_limit,created_at,updated_at)
     VALUES (?,0,0,0,1,1,1000,'10.000000000000',1,800,'8.000000000000',?,?)`,
    [tenantId, now, now]
  );
  const event = {
    id: newEntityId(),
    requestId: newEntityId(),
    tenantId,
    subjectUserId: userId,
    modelCatalogId: newEntityId(),
    modelId: 'fun-asr-realtime',
    providerId: newEntityId(),
    routeId: newEntityId(),
    protocol: 'dashscope.asr.realtime'
  };
  const pricing = {
    currency: 'CNY',
    inferencePricing: { 'dashscope.asr.realtime': { unit: 'audio_second', pricePerUnit: '0.1' } }
  };
  const meter = new UsageMeter(
    ledger,
    { pricingFor: async () => pricing },
    budget.service,
    undefined,
    reconciliation
  );
  const speech = new SpeechUsage({
    meter,
    event,
    pricing,
    providerDirect: false,
    providerTenantId: tenantId,
    upstreamModel: event.modelId
  });
  return { db, budget, ledger, reconciliation, meter, speech, event, pricing, tenantId, userId };
}

it('reserves and grows audio seconds before sending, pins price, and settles a single exact receipt without tokens', async () => {
  const w = await world();
  await w.speech.prepare();
  await w.speech.observeResponse('provider-task');
  expect(await w.budget.service.userView(w.tenantId, w.userId)).toMatchObject({
    reservedCost: '3.000000000000',
    reservedTokens: '0'
  });
  w.pricing.inferencePricing['dashscope.asr.realtime'].pricePerUnit = '9';
  await w.speech.beforeSend(31 * 32000);
  await w.speech.beforeSend(31 * 32000);
  expect(await w.budget.service.userView(w.tenantId, w.userId)).toMatchObject({
    reservedCost: '6.000000000000'
  });
  await expect(w.speech.beforeSend(61 * 32000)).rejects.toThrow('本月可用额度不足');
  await w.speech.settle({
    complete: true,
    failed: false,
    attemptedBytes: 31 * 32000,
    providerSeconds: 31
  });
  await w.speech.settle({
    complete: true,
    failed: false,
    attemptedBytes: 31 * 32000,
    providerSeconds: 31
  });
  expect(await w.ledger.list(w.tenantId)).toMatchObject([
    {
      modelCatalogId: w.event.modelCatalogId,
      costDecimal: '3.100000000000',
      measurements: [{ unit: 'audio-second', quantity: '31' }],
      usage: { totalTokens: 0 }
    }
  ]);
  expect(await w.budget.service.userView(w.tenantId, w.userId)).toMatchObject({
    reservedCost: '0.000000000000',
    usedCost: '3.100000000000',
    usedTokens: 0
  });
});

it.each(['cancelled', 'missing-receipt'] as const)(
  'retains %s usage holds instead of inventing free audio',
  async (kind) => {
    const w = await world();
    await w.speech.prepare();
    await w.speech.settle({
      complete: kind === 'missing-receipt',
      failed: false,
      attemptedBytes: 32000,
      ...(kind === 'cancelled' ? { providerSeconds: 1 } : {})
    });
    expect(await w.ledger.list(w.tenantId)).toMatchObject([
      { errorCode: 'usage_unavailable', costDecimal: null }
    ]);
    expect(await w.budget.service.userView(w.tenantId, w.userId)).toMatchObject({
      reservedCost: '3.000000000000',
      usedCost: '0.000000000000'
    });
  }
);

it('releases a failed dial without audio, and rejects absent audio pricing before dispatch', async () => {
  const w = await world();
  await w.speech.prepare();
  await w.speech.settle({ complete: false, failed: true, attemptedBytes: 0 });
  expect(await w.budget.service.userView(w.tenantId, w.userId)).toMatchObject({
    reservedCost: '0.000000000000',
    usedCost: '0.000000000000'
  });
  const unpriced = new SpeechUsage({
    meter: w.meter,
    event: { ...w.event, id: newEntityId(), requestId: newEntityId() },
    pricing: null,
    providerDirect: false,
    providerTenantId: w.tenantId,
    upstreamModel: w.event.modelId
  });
  await expect(unpriced.prepare()).rejects.toThrow('尚未配置每秒价格');
});

it('recovers a durable completed audio receipt when the immediate ledger write fails', async () => {
  const w = await world();
  await w.speech.prepare();
  vi.spyOn(w.ledger, 'record').mockRejectedValueOnce(new Error('temporary ledger failure'));
  await expect(
    w.speech.settle({ complete: true, failed: false, attemptedBytes: 32000, providerSeconds: 1 })
  ).rejects.toThrow('temporary ledger failure');
  const reconciler = new MonthlyQuotaReconciler(w.reconciliation, w.budget.service, w.meter);
  await reconciler.flushOnce();
  expect(await w.budget.service.userView(w.tenantId, w.userId)).toMatchObject({
    usedCost: '0.100000000000',
    reservedCost: '0.000000000000'
  });
  expect(await w.ledger.list(w.tenantId)).toHaveLength(1);
});

it('keeps provider cumulative duration even without transcript text and rejects invalid duration', () => {
  const event = (duration: unknown) =>
    JSON.stringify({
      header: { event: 'result-generated' },
      payload: { usage: { duration }, output: { sentence: { sentence_end: true, text: '' } } }
    });
  expect(parseDashScopeMessage(event(3))).toEqual([{ kind: 'usage', audioSeconds: 3 }]);
  for (const value of [-1, 0.1, '3', Number.MAX_SAFE_INTEGER + 1])
    expect(parseDashScopeMessage(event(value))).toEqual([]);
});
