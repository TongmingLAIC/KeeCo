import { describe, expect, it } from 'vitest';
import { decimalToPicos, formatPicos, picosToMicros } from '../packages/usage/src/money.js';
import { computeCostPicos, computeUnitCostPicos } from '../packages/usage/src/pricing.js';
import { InMemoryUsageStore, UsageMeter } from '@keeco/usage';
import { newEntityId } from '@keeco/ids';

describe('authoritative twelve-decimal model charges', () => {
  it('preserves amounts beyond JS integer precision and rejects excess precision', () => {
    for (const value of ['9007199254740993.000000000001', '-0.000000000001', '0.123456789123']) {
      expect(formatPicos(decimalToPicos(value))).toBe(value);
    }
    for (const value of ['1e-12', '0.0000000000001', 'NaN', ''])
      expect(() => decimalToPicos(value)).toThrow();
    expect(picosToMicros(decimalToPicos('0.000000500000'))).toBe(1n);
    expect(picosToMicros(decimalToPicos('-0.000000500000'))).toBe(-1n);
  });
  it('persists sub-micro charges even when the compatibility display rounds to zero', async () => {
    const pricing = { currency: 'CNY', inputPer1k: '0.000000001', outputPer1k: '0' };
    const usage = { promptTokens: 1, completionTokens: 0, totalTokens: 1 };
    expect(computeCostPicos(pricing, usage)?.picos).toBe(1n);
    const store = new InMemoryUsageStore();
    const meter = new UsageMeter(store, { pricingFor: async () => pricing });
    const tenantId = newEntityId();
    await meter.record({
      id: newEntityId(),
      tenantId,
      requestId: 'small-charge',
      modelId: 'test',
      protocol: 'openai.chat',
      status: 'succeeded',
      usage
    });
    expect((await store.list(tenantId))[0]).toMatchObject({
      costMicros: 0n,
      costDecimal: '0.000000000001'
    });
  });
  it('keeps twelve-place catalog prices and rounds only the aggregate display', async () => {
    expect(
      computeCostPicos(
        { currency: 'CNY', inputPer1k: '0.000000000123', outputPer1k: '0' },
        { promptTokens: 1000, completionTokens: 0, totalTokens: 1000 }
      )?.picos
    ).toBe(123n);
    expect(() =>
      computeCostPicos(
        { currency: 'CNY', inputPer1k: 'bad', outputPer1k: '1' },
        { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
      )
    ).toThrow();
    const store = new InMemoryUsageStore();
    const tenantId = newEntityId();
    for (let i = 0; i < 3; i++)
      await store.record({
        id: newEntityId(),
        tenantId,
        requestId: `fraction-${i}`,
        modelId: 'test',
        protocol: 'openai.chat',
        status: 'succeeded',
        usage: { promptTokens: 1, completionTokens: 0, totalTokens: 1 },
        costMicros: 0n,
        costDecimal: '0.0000004',
        currency: 'CNY'
      });
    expect((await store.totals(tenantId)).costByCurrency).toEqual([
      { currency: 'CNY', micros: '1' }
    ]);
  });
  it.each([
    [
      'GLM cache',
      { inputPer1k: '0.006', outputPer1k: '0.024', implicitCacheHitPer1k: '0.0013' },
      { promptTokens: 8233, completionTokens: 1270, implicitCacheHitTokens: 3000 },
      {},
      '0.065778000000'
    ],
    [
      'Claude cache',
      {
        inputPer1k: '0.005',
        outputPer1k: '0.025',
        explicitCacheReadPer1k: '0.0005',
        cacheCreationPer1k: '0.00625'
      },
      { promptTokens: 2000, completionTokens: 100, cacheReadTokens: 1500, cacheWriteTokens: 100 },
      { protocol: 'anthropic.messages' },
      '0.005875000000'
    ],
    [
      'Codex cache',
      { inputPer1k: '0.00175', outputPer1k: '0.014', implicitCacheHitPer1k: '0.000175' },
      { promptTokens: 1000, completionTokens: 100, cacheReadTokens: 1000 },
      { protocol: 'openai.responses' },
      '0.001575000000'
    ],
    [
      'Bailian reasoning',
      { inputPer1k: '0.6', outputPer1k: '2.4', reasoningOutputPer1k: '1.2' },
      { promptTokens: 1000, completionTokens: 500, reasoningTokens: 200 },
      { providerKey: 'bailian' },
      '1.200000000000'
    ],
    [
      'Image surcharge',
      { inputPer1k: '0.6', outputPer1k: '2.4', imageOutputPer1k: '0.5' },
      { promptTokens: 1000, completionTokens: 500, outputImageTokens: 200 },
      {},
      '1.900000000000'
    ]
  ] as const)(
    'matches the original platform golden vector: %s',
    (_name, pricing, usage, context, expected) => {
      const result = computeCostPicos(
        { currency: 'CNY', ...pricing },
        { ...usage, totalTokens: usage.promptTokens + usage.completionTokens },
        context
      );
      expect(formatPicos(result!.picos)).toBe(expected);
    }
  );

  it('rejects duplicate unit measurements on inferencePricing and ignores inherited prototype keys', () => {
    const pricing = {
      currency: 'CNY',
      inferencePricing: {
        'openai.images.generations': { unit: 'image', pricePerUnit: '0.1' }
      }
    };
    expect(() =>
      computeUnitCostPicos(
        pricing,
        [
          { unit: 'image', quantity: '1' },
          { unit: 'image', quantity: '10' }
        ],
        'openai.images.generations'
      )
    ).toThrow('Duplicate model usage unit');

    expect(
      computeUnitCostPicos({ currency: 'CNY', units: { image: '0.1' } }, [
        { unit: 'toString' as never, quantity: '1' }
      ])
    ).toBeNull();
  });
});
