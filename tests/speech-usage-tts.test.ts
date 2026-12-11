import { describe, expect, it, vi } from 'vitest';
import {
  countCharacters,
  SpeechTtsUsage,
  type SpeechTtsUsageEvent
} from '../apps/api/src/speech-usage-tts.js';
import { MonthlyBudgetError, type RecoveryReceipt, type UsageMeter } from '@keeco/usage';

const event = (overrides: Partial<SpeechTtsUsageEvent> = {}): SpeechTtsUsageEvent => ({
  id: '0196a000-0000-7000-8000-000000000001',
  requestId: '0196a000-0000-7000-8000-000000000002',
  tenantId: '0196a000-0000-7000-8000-000000000003',
  subjectUserId: '0196a000-0000-7000-8000-000000000004',
  modelCatalogId: '0196a000-0000-7000-8000-000000000005',
  modelId: 'upstream-model',
  routeId: '0196a000-0000-7000-8000-000000000006',
  providerId: '0196a000-0000-7000-8000-000000000007',
  protocol: 'volcengine.tts.http',
  ...overrides
});

/** A meter that records every call and reports what was reserved and billed. */
function fakeMeter(options: { managed?: boolean; reserveError?: Error } = {}) {
  const calls = {
    reserve: [] as unknown[],
    markDispatched: [] as unknown[],
    receipts: [] as RecoveryReceipt[],
    billed: [] as RecoveryReceipt[],
    unbilled: [] as RecoveryReceipt[]
  };
  const meter = {
    reconciliation: {
      markDispatched: vi.fn(async (...args: unknown[]) => {
        calls.markDispatched.push(args);
      })
    },
    reserve: vi.fn(async (input: unknown) => {
      calls.reserve.push(input);
      if (options.reserveError) throw options.reserveError;
      return options.managed ?? true;
    }),
    saveRecoveryReceipt: vi.fn(async (receipt: RecoveryReceipt) => {
      calls.receipts.push(receipt);
    }),
    recordWithPricing: vi.fn(async (receipt: RecoveryReceipt) => {
      calls.billed.push(receipt);
      return { outcome: 'recorded', costMicros: 1, currency: 'CNY' };
    }),
    recordUnbilled: vi.fn(async (receipt: RecoveryReceipt) => {
      calls.unbilled.push(receipt);
      return { outcome: 'recorded', costMicros: null, currency: null };
    })
  };
  return { meter: meter as unknown as UsageMeter, calls, spies: meter };
}

const pricing = { inferencePricing: { 'volcengine.tts.http': { unit: 'input_character' } } };
const usage = (meter: UsageMeter | null, overrides: Partial<SpeechTtsUsageEvent> = {}) =>
  new SpeechTtsUsage({
    meter,
    event: event(overrides),
    pricing,
    providerTenantId: '0196a000-0000-7000-8000-000000000003',
    upstreamModel: 'seed-tts-2.0',
    providerDirect: false
  });

describe('countCharacters', () => {
  it('counts Unicode code points: one per character, mark or emoji', () => {
    expect(countCharacters('你好')).toBe(2);
    expect(countCharacters('你好，世界。')).toBe(6);
    expect(countCharacters('AI 简报')).toBe(5);
    // An emoji outside the basic plane is one code point, not two UTF-16 units.
    expect(countCharacters('好😀')).toBe(2);
    expect(countCharacters('')).toBe(0);
  });
});

describe('SpeechTtsUsage.prepare', () => {
  it('reserves the estimated characters before anything is sent', async () => {
    const { meter, calls, spies } = fakeMeter();
    await usage(meter).prepare('你好，世界。');
    expect(calls.reserve).toHaveLength(1);
    expect(calls.reserve[0]).toMatchObject({
      tenantId: '0196a000-0000-7000-8000-000000000003',
      subjectUserId: '0196a000-0000-7000-8000-000000000004',
      modelCatalogId: '0196a000-0000-7000-8000-000000000005',
      protocol: 'volcengine.tts.http',
      estimatedTokens: null,
      estimatedMeasurements: [{ unit: 'character', quantity: '6' }]
    });
    expect(spies.reconciliation.markDispatched).toHaveBeenCalledWith(
      '0196a000-0000-7000-8000-000000000003',
      '0196a000-0000-7000-8000-000000000002'
    );
  });

  it('does nothing without a meter', async () => {
    const { spies } = fakeMeter();
    await usage(null).prepare('你好');
    expect(spies.reserve).not.toHaveBeenCalled();
  });

  it('does not reserve for a provider the person connected directly', async () => {
    const { meter, spies } = fakeMeter();
    await new SpeechTtsUsage({
      meter,
      event: event(),
      pricing,
      providerTenantId: '0196a000-0000-7000-8000-000000000003',
      upstreamModel: 'seed-tts-2.0',
      providerDirect: true
    }).prepare('你好');
    expect(spies.reserve).not.toHaveBeenCalled();
  });

  it('says a billing refusal in the person terms and keeps the cause', async () => {
    const cause = new MonthlyBudgetError('monthly_quota_exceeded', 402);
    const { meter } = fakeMeter({ reserveError: cause });
    const error = await usage(meter)
      .prepare('你好')
      .catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_billing_unavailable');
    expect((error as { userGuidance: string }).userGuidance).toContain('本月可用额度不足');
    expect((error as { cause: unknown }).cause).toBe(cause);
  });
});

describe('SpeechTtsUsage.settle', () => {
  it('bills the upstream count when it reports one, not the estimate', async () => {
    const { meter, calls } = fakeMeter();
    const instance = usage(meter);
    await instance.prepare('你好，**世界**。');
    await instance.settle({ status: 'succeeded', billedChars: 5 });
    expect(calls.billed).toHaveLength(1);
    expect(calls.billed[0]).toMatchObject({
      status: 'succeeded',
      errorCode: null,
      measurements: [{ unit: 'character', quantity: '5' }]
    });
  });

  it('bills the estimate when the upstream reports no count', async () => {
    const { meter, calls } = fakeMeter();
    const instance = usage(meter);
    await instance.prepare('你好，世界。');
    await instance.settle({ status: 'succeeded' });
    expect(calls.billed[0]).toMatchObject({
      measurements: [{ unit: 'character', quantity: '6' }]
    });
  });

  it('ignores a billed count that is not a count', async () => {
    const { meter, calls } = fakeMeter();
    const instance = usage(meter);
    await instance.prepare('你好');
    await instance.settle({ status: 'succeeded', billedChars: -1 });
    expect(calls.billed[0]).toMatchObject({
      measurements: [{ unit: 'character', quantity: '2' }]
    });
  });

  it('releases the hold of a failed synthesis instead of billing it', async () => {
    const { meter, calls } = fakeMeter();
    const instance = usage(meter);
    await instance.prepare('你好，世界。');
    await instance.settle({ status: 'failed', billedChars: 6 });
    expect(calls.billed[0]).toMatchObject({
      status: 'failed',
      measurements: [{ unit: 'character', quantity: '0' }]
    });
  });

  it('records the outcome once, however often it is settled', async () => {
    const { meter, spies } = fakeMeter();
    const instance = usage(meter);
    await instance.prepare('你好');
    await Promise.all([
      instance.settle({ status: 'succeeded' }),
      instance.settle({ status: 'failed' })
    ]);
    expect(spies.recordWithPricing).toHaveBeenCalledTimes(1);
  });

  it('records a directly connected provider without billing it', async () => {
    const { meter, calls } = fakeMeter();
    const instance = new SpeechTtsUsage({
      meter,
      event: event(),
      pricing,
      providerTenantId: '0196a000-0000-7000-8000-000000000003',
      upstreamModel: 'seed-tts-2.0',
      providerDirect: true
    });
    await instance.prepare('你好');
    await instance.settle({ status: 'succeeded' });
    expect(calls.unbilled).toHaveLength(1);
    expect(calls.billed).toHaveLength(0);
  });

  it('does nothing without a meter', async () => {
    const { spies } = fakeMeter();
    await usage(null).settle({ status: 'succeeded' });
    expect(spies.recordWithPricing).not.toHaveBeenCalled();
    expect(spies.recordUnbilled).not.toHaveBeenCalled();
  });
});
