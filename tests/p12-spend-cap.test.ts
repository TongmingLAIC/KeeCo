/**
 * P12 (B04 provider spend caps): the meter's settled outcome, the daily
 * spend pre-call gate, and the receipt-idempotent post-call charge. WRITTEN,
 * NOT RUN (未运行) — the unified verification phase executes these.
 *
 * Invariants proven here:
 * - UsageMeter.record settles {outcome, costMicros, currency}: the cost is
 *   the computed micro-units (never a client claim), null without pricing,
 *   and never a rounded value beyond the safe-integer range;
 * - the spend charge rides the receipt: ONLY a 'recorded' outcome charges
 *   the window — a replayed requestId settles 'duplicate' and never
 *   re-charges the cap (V47 receipt idempotency);
 * - an over-cap completed call is billed as settled and DIAGNOSED; the NEXT
 *   pre-call gate refuses — the settled receipt is never falsified;
 * - null/<1 limit means no enforcement; a cap-less provider gets the shared
 *   meter back unwrapped;
 * - a backend that cannot report status is a diagnosed skip, never a silent
 *   admission; a failed accounting write is diagnosed, never thrown into
 *   the settled result.
 */
import { describe, expect, it } from 'vitest';
import {
  InMemoryRateWindow,
  QuotaExceededError,
  QuotaGuard,
  createInMemoryRateWindows,
  type RateWindow,
  type RateWindowFactory
} from '@keeco/quota';
import { InMemoryUsageStore, UsageMeter } from '@keeco/usage';
import { createSpendCappedRecorder, enforceSpendGate } from '@keeco/execution-plane';
import type { AuthorizedModelBinding } from '@keeco/model-gateway';

const TENANT = 'tenant-p12';
const SPEND_WINDOW_MS = 86_400_000;
const spendSubjectOf = (providerId: string): string => `provider:${providerId}:spend`;

const spendBindingOf = (
  spendLimitMicros: number | null,
  providerId = 'p1'
): AuthorizedModelBinding =>
  ({
    model: { id: 'mc1', modelId: 'm1', tenantId: TENANT },
    route: { id: 'r1', protocol: 'openai.chat', upstreamModelId: 'up-m1' },
    provider: {
      id: providerId,
      name: 'Provider One',
      rpmLimit: null,
      tpmLimit: null,
      spendLimitMicros
    }
  }) as unknown as AuthorizedModelBinding;

type MeterEvent = Parameters<UsageMeter['record']>[0];
const eventOf = (requestId: string, promptTokens = 1_000): MeterEvent => ({
  id: `evt-${requestId}`,
  tenantId: TENANT,
  requestId,
  subjectUserId: 'user-1',
  modelCatalogId: 'mc1',
  modelId: 'm1',
  routeId: 'r1',
  providerId: 'p1',
  protocol: 'openai.chat',
  status: 'succeeded',
  usage: { promptTokens, completionTokens: 0, totalTokens: promptTokens }
});

/** inputPer1k '0.003' over 1k prompt tokens settles exactly 3000 micros. */
const PRICING = { currency: 'USD', inputPer1k: '0.003', outputPer1k: '0' };

describe('P12/B04 — UsageMeter settles the cost with the receipt', () => {
  it('a fresh receipt reports the computed cost; a replay settles duplicate', async () => {
    const meter = new UsageMeter(new InMemoryUsageStore(), {
      pricingFor: async () => PRICING
    });
    const first = await meter.record(eventOf('req-1'));
    expect(first).toEqual({ outcome: 'recorded', costMicros: 3_000, currency: 'USD' });
    // Same billing identity delivered again: the ledger keeps one bill.
    const replay = await meter.record(eventOf('req-1'));
    expect(replay.outcome).toBe('duplicate');
  });

  it('no pricing on record settles a null cost, never a fabricated zero bill', async () => {
    const meter = new UsageMeter(new InMemoryUsageStore(), { pricingFor: async () => null });
    await expect(meter.record(eventOf('req-2'))).resolves.toEqual({
      outcome: 'recorded',
      costMicros: null,
      currency: null
    });
  });

  it('a cost beyond the safe-integer range is reported null, never rounded', async () => {
    const meter = new UsageMeter(new InMemoryUsageStore(), {
      pricingFor: async () => ({
        currency: 'USD',
        inputPer1k: '9007199254740993',
        outputPer1k: '0'
      })
    });
    const settled = await meter.record(eventOf('req-3'));
    expect(settled.outcome).toBe('recorded');
    expect(settled.costMicros).toBeNull();
    expect(settled.currency).toBe('USD');
  });
});

describe('P12/B04 — spend-capped recorder charges receipts idempotently', () => {
  const meterOver = (pricing: Record<string, unknown> | null) =>
    new UsageMeter(new InMemoryUsageStore(), { pricingFor: async () => pricing });

  const peekSpend = async (guard: QuotaGuard, providerId = 'p1', limit = 10_000) =>
    guard.peekRequest({
      tenantId: TENANT,
      subject: spendSubjectOf(providerId),
      limit,
      windowMs: SPEND_WINDOW_MS
    });

  it('charges only a recorded receipt; a replayed duplicate never re-charges', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    const recorder = createSpendCappedRecorder(meterOver(PRICING), guard, spendBindingOf(10_000));
    await recorder.record(eventOf('req-10'));
    const replay = await recorder.record(eventOf('req-10'));
    expect(replay.outcome).toBe('duplicate');
    expect(await peekSpend(guard)).toMatchObject({ consumed: 3_000 });
  });

  it('a null cost (no pricing) charges nothing while the receipt still lands', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    const recorder = createSpendCappedRecorder(meterOver(null), guard, spendBindingOf(10_000));
    await recorder.record(eventOf('req-11'));
    expect(await peekSpend(guard)).toMatchObject({ consumed: 0 });
  });

  it('an over-cap completed call is diagnosed and the NEXT gate refuses', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    const diagnoses: string[] = [];
    const recorder = createSpendCappedRecorder(
      meterOver(PRICING),
      guard,
      spendBindingOf(1_000),
      (m) => diagnoses.push(m)
    );
    // The settled receipt propagates unchanged — billing truth survives.
    const settled = await recorder.record(eventOf('req-12'));
    expect(settled).toEqual({ outcome: 'recorded', costMicros: 3_000, currency: 'USD' });
    expect(diagnoses).toHaveLength(1);
    expect(diagnoses[0]).toMatch(/下一次调用被拒绝/);
    await expect(enforceSpendGate(guard, spendBindingOf(1_000))).rejects.toBeInstanceOf(
      QuotaExceededError
    );
  });

  it('spend windows are per provider: another provider is not refused', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    const diagnoses: string[] = [];
    const recorder = createSpendCappedRecorder(
      meterOver(PRICING),
      guard,
      spendBindingOf(1_000, 'p1'),
      (m) => diagnoses.push(m)
    );
    await recorder.record(eventOf('req-13'));
    await expect(enforceSpendGate(guard, spendBindingOf(1_000, 'p1'))).rejects.toBeInstanceOf(
      QuotaExceededError
    );
    await expect(enforceSpendGate(guard, spendBindingOf(1_000, 'p2'))).resolves.toBeUndefined();
  });

  it('a failed accounting write is diagnosed; the settled receipt is never lost', async () => {
    const failing: RateWindowFactory = {
      forTenant: (): RateWindow => ({
        consume: () => Promise.reject(new Error('quota backend down'))
      })
    };
    const diagnoses: string[] = [];
    const recorder = createSpendCappedRecorder(
      meterOver(PRICING),
      new QuotaGuard(failing),
      spendBindingOf(10_000),
      (m) => diagnoses.push(m)
    );
    const settled = await recorder.record(eventOf('req-14'));
    expect(settled.outcome).toBe('recorded');
    expect(diagnoses.join('\n')).toMatch(/该费用未计入上限/);
  });

  it('a cap-less provider gets the shared meter back unwrapped', () => {
    const meter = meterOver(PRICING);
    const guard = new QuotaGuard(createInMemoryRateWindows());
    expect(createSpendCappedRecorder(meter, guard, spendBindingOf(null))).toBe(meter);
    expect(createSpendCappedRecorder(meter, guard, spendBindingOf(0))).toBe(meter);
  });
});

describe('P12/B04 — provider spend pre-call gate', () => {
  it('refuses before the provider call only when the window is already over', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    await guard.checkRequest({
      tenantId: TENANT,
      subject: spendSubjectOf('p1'),
      limit: 1_000,
      windowMs: SPEND_WINDOW_MS,
      amount: 1_200
    });
    await expect(enforceSpendGate(guard, spendBindingOf(1_000))).rejects.toBeInstanceOf(
      QuotaExceededError
    );
    // The daily window is one subject per provider; a fresh provider passes.
    await expect(enforceSpendGate(guard, spendBindingOf(1_000, 'p9'))).resolves.toBeUndefined();
  });

  it('is a no-op without a limit, and a DIAGNOSED skip when the backend cannot peek', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    await expect(enforceSpendGate(guard, spendBindingOf(null))).resolves.toBeUndefined();
    await expect(enforceSpendGate(guard, spendBindingOf(0))).resolves.toBeUndefined();

    const statusless: RateWindowFactory = {
      forTenant: (): RateWindow => ({
        consume: () => Promise.resolve({ allowed: true, remaining: 1, resetAtMs: 0 })
      })
    };
    const diagnoses: string[] = [];
    await expect(
      enforceSpendGate(new QuotaGuard(statusless), spendBindingOf(1_000), (m) => diagnoses.push(m))
    ).resolves.toBeUndefined();
    expect(diagnoses.join('\n')).toMatch(/does not expose window status/);
  });

  it('the gate peeks without spending: an under-cap window stays untouched', async () => {
    const window = new InMemoryRateWindow();
    const guard = new QuotaGuard({ forTenant: () => window });
    await window.consume(spendSubjectOf('p1'), 1_000, SPEND_WINDOW_MS, 400);
    await expect(enforceSpendGate(guard, spendBindingOf(1_000))).resolves.toBeUndefined();
    const peek = await window.status(spendSubjectOf('p1'), 1_000, SPEND_WINDOW_MS);
    expect(peek).toMatchObject({ allowed: true, consumed: 400 });
  });
});
