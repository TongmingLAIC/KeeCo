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

const AUDIO_TTS = 'dashscope.audio-tts.http';
/** The same protocol priced by tokens (qwen-audio-3.1-tts-flash) and by characters (the others). */
const tokenPricing = { inferencePricing: { [AUDIO_TTS]: { unit: 'token' } } };
const characterPricing = { inferencePricing: { [AUDIO_TTS]: { unit: 'input_character' } } };
const audioTts = (
  meter: UsageMeter,
  model: 'flash' | 'plus',
  overrides: Partial<SpeechTtsUsageEvent> = {}
) =>
  new SpeechTtsUsage({
    meter,
    event: event({ ...overrides, protocol: AUDIO_TTS }),
    pricing: model === 'flash' ? tokenPricing : characterPricing,
    providerTenantId: '0196a000-0000-7000-8000-000000000003',
    upstreamModel: model === 'flash' ? 'qwen-audio-3.1-tts-flash' : 'qwen-audio-3.1-tts-plus',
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

// Two models of one protocol answer with the same fields and are billed in
// different units, so what is recorded follows what the upstream stated, and
// the billing engine picks the branch the model's configured price unit names.
describe('SpeechTtsUsage with tokens and characters', () => {
  /** Both the token-billed and the character-billed model answer like this. */
  const both = {
    status: 'succeeded' as const,
    billedChars: 21,
    billedTokens: { input: 11, output: 30 }
  };

  it('records the upstream tokens and the character measurement together, whichever the model is priced by', async () => {
    for (const model of ['flash', 'plus'] as const) {
      const { meter, calls } = fakeMeter();
      const instance = audioTts(meter, model);
      await instance.prepare('欢迎使用百炼语音合成。');
      await instance.settle(both);
      expect(calls.billed[0]).toMatchObject({
        status: 'succeeded',
        errorCode: null,
        usage: { promptTokens: 11, completionTokens: 30, totalTokens: 41 },
        measurements: [{ unit: 'character', quantity: '21' }]
      });
    }
  });

  it('records tokens alone without attaching a character unit', async () => {
    const { meter, calls } = fakeMeter();
    const instance = audioTts(meter, 'flash');
    await instance.prepare('你好');
    await instance.settle({ status: 'succeeded', billedTokens: { input: 11, output: 30 } });
    expect(calls.billed[0]).toMatchObject({
      errorCode: null,
      usage: { promptTokens: 11, completionTokens: 30, totalTokens: 41 }
    });
    expect(calls.billed[0]!.measurements).toBeUndefined();
  });

  it('ignores token counts that are not counts', async () => {
    const { meter, calls } = fakeMeter();
    const instance = audioTts(meter, 'flash');
    await instance.prepare('你好');
    await instance.settle({
      status: 'succeeded',
      billedChars: 2,
      billedTokens: { input: -1, output: 30 }
    });
    expect(calls.billed[0]!.usage).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0
    });
  });

  it('never bills a failed or cancelled synthesis, tokens or not', async () => {
    for (const status of ['failed', 'cancelled'] as const) {
      const { meter, calls } = fakeMeter();
      const instance = audioTts(meter, 'flash');
      await instance.prepare('你好');
      await instance.settle({ ...both, status });
      expect(calls.billed[0]).toMatchObject({
        status,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        measurements: [{ unit: 'character', quantity: '0' }]
      });
    }
  });

  // A token-priced model whose answer carried no token count has nothing to
  // settle by: its characters would be billed as zero tokens, a free call.
  it('records usage as unavailable, not as zero tokens, when a token-priced model stated only characters', async () => {
    const { meter, calls } = fakeMeter();
    const instance = audioTts(meter, 'flash');
    await instance.prepare('你好');
    await instance.settle({ status: 'succeeded', billedChars: 2 });
    expect(calls.billed[0]).toMatchObject({
      status: 'succeeded',
      errorCode: 'usage_unavailable',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    });
    expect(calls.billed[0]!.measurements).toBeUndefined();
  });

  it('records usage as unavailable when a token-priced model stated nothing at all', async () => {
    const { meter, calls } = fakeMeter();
    const instance = audioTts(meter, 'flash');
    await instance.prepare('你好');
    await instance.settle({ status: 'succeeded' });
    expect(calls.billed[0]).toMatchObject({ errorCode: 'usage_unavailable' });
  });

  // The Volcengine protocols report no tokens, and 3.0 reports no character
  // count either. Their path must not change: the estimate stands and is billed.
  it('keeps billing the estimate for a character-priced model that stated no tokens and no count', async () => {
    const { meter, calls } = fakeMeter();
    const instance = usage(meter, { protocol: 'volcengine.tts-3.http' });
    await instance.prepare('你好，世界。');
    await instance.settle({ status: 'succeeded' });
    expect(calls.billed[0]).toMatchObject({
      errorCode: null,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      measurements: [{ unit: 'character', quantity: '6' }]
    });
  });

  it('keeps billing the upstream count for a character-priced model that stated characters only', async () => {
    const { meter, calls } = fakeMeter();
    const instance = audioTts(meter, 'plus');
    await instance.prepare('你好，世界。');
    await instance.settle({ status: 'succeeded', billedChars: 5 });
    expect(calls.billed[0]).toMatchObject({
      errorCode: null,
      measurements: [{ unit: 'character', quantity: '5' }]
    });
  });
});

describe('SpeechTtsUsage.prepare by price unit', () => {
  it('reserves characters for a model priced by characters', async () => {
    const { meter, calls } = fakeMeter();
    await audioTts(meter, 'plus').prepare('你好，世界。');
    expect(calls.reserve[0]).toMatchObject({
      protocol: AUDIO_TTS,
      estimatedTokens: null,
      estimatedMeasurements: [{ unit: 'character', quantity: '6' }]
    });
  });

  it('reserves an estimated token count for a model priced by tokens', async () => {
    const { meter, calls } = fakeMeter();
    await audioTts(meter, 'flash').prepare('你好，世界。');
    expect(calls.reserve[0]).toMatchObject({ protocol: AUDIO_TTS, estimatedTokens: 24 });
    // The token branch is taken, so no character unit is attached to the hold.
    expect(calls.reserve[0]).not.toHaveProperty('estimatedMeasurements');
  });

  it('says a missing price in the unit the model is priced by', async () => {
    const token = await audioTts(
      fakeMeter({ reserveError: new MonthlyBudgetError('billing_price_unavailable', 503) }).meter,
      'flash'
    )
      .prepare('你好')
      .catch((cause: unknown) => cause);
    expect((token as { userGuidance: string }).userGuidance).toContain('尚未配置 Token 价格');

    const character = await audioTts(
      fakeMeter({ reserveError: new MonthlyBudgetError('billing_media_price_unavailable', 503) })
        .meter,
      'plus'
    )
      .prepare('你好')
      .catch((cause: unknown) => cause);
    expect((character as { userGuidance: string }).userGuidance).toContain('尚未配置每字符价格');
  });
});
