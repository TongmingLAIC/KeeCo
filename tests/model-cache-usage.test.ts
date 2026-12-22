import { describe, expect, it } from 'vitest';
import { mergeUsage, usageFromUnknown } from '../packages/model-adapters/src/providers/parse.js';
import { generateWithEmptyCompletionRetry } from '../packages/model-adapters/src/providers/recovery.js';
import { providerError } from '../packages/model-adapters/src/providers/errors.js';
import {
  receiptUsageToRuntime,
  runtimeUsageToReceipt
} from '../packages/execution-plane/src/harness/native-model-receipt.js';

describe('model cache usage', () => {
  it.each([
    [
      'openai',
      { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } }
    ],
    [
      'openai',
      { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 800 } }
    ],
    ['openai', { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 800 }],
    ['gemini', { promptTokenCount: 1000, candidatesTokenCount: 100, cachedContentTokenCount: 800 }]
  ] as const)('preserves cache reads within aggregate input for %s', (kind, raw) => {
    expect(usageFromUnknown(raw, kind)).toEqual({
      promptTokens: 1000,
      completionTokens: 100,
      totalTokens: 1100,
      cacheReadTokens: 800
    });
  });

  it('adds Anthropic disjoint input buckets without counting cache writes as hits', () => {
    expect(
      usageFromUnknown(
        {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 700,
          cache_creation_input_tokens: 200
        },
        'anthropic'
      )
    ).toEqual({
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1050,
      cacheReadTokens: 700,
      cacheWriteTokens: 200
    });
  });

  it('preserves explicit zero and does not invent missing or invalid cache values', () => {
    for (const cached_tokens of [undefined, -1, NaN, Infinity, 101]) {
      expect(
        usageFromUnknown({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens } }, 'openai')
      ).not.toHaveProperty('cacheReadTokens');
    }
    expect(
      usageFromUnknown(
        { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } },
        'openai'
      )?.cacheReadTokens
    ).toBe(0);
  });

  it('keeps cache counters and recomputes totalTokens when a later stream frame only reports output', () => {
    const start = usageFromUnknown(
      { input_tokens: 100, cache_read_input_tokens: 700, cache_creation_input_tokens: 200 },
      'anthropic'
    );
    const end = usageFromUnknown({ output_tokens: 50 }, 'anthropic');
    expect(mergeUsage(start, end)).toEqual({
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1050,
      cacheReadTokens: 700,
      cacheWriteTokens: 200
    });
  });

  it('preserves larger provider-reported totalTokens (e.g. Gemini thinking tokens) in mergeUsage', () => {
    const start = usageFromUnknown({ promptTokenCount: 1000, totalTokenCount: 1000 }, 'gemini');
    const end = usageFromUnknown(
      {
        promptTokenCount: 1000,
        candidatesTokenCount: 50,
        thoughtsTokenCount: 200,
        totalTokenCount: 1250
      },
      'gemini'
    );
    expect(mergeUsage(start, end)).toEqual({
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1250,
      reasoningTokens: 200
    });
  });

  it('round-trips cache usage through runtime streams, receipts and replay', () => {
    const receipt = {
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1050,
      cacheReadTokens: 700,
      cacheWriteTokens: 200
    };
    const runtime = receiptUsageToRuntime(receipt);
    expect(runtime).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 1050,
      cacheReadTokens: 700,
      cacheWriteTokens: 200
    });
    expect(runtimeUsageToReceipt(runtime)).toEqual(receipt);
    const { totalTokens: _total, ...withoutTotal } = runtime;
    expect(runtimeUsageToReceipt(withoutTotal)).toEqual(receipt);
  });

  it.each([800, undefined])(
    'preserves cache usage on a failed single attempt (%s)',
    async (cacheReadTokens) => {
      let attempts = 0;
      const usage = {
        promptTokens: 1000,
        completionTokens: 10,
        totalTokens: 1010,
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {})
      };
      await expect(
        generateWithEmptyCompletionRetry(
          async () => {
            attempts++;
            throw providerError('provider_empty_completion', 200, 'empty', usage);
          },
          { transcript: [], tools: [] }
        )
      ).rejects.toMatchObject({ usage });
      expect(attempts).toBe(1);
    }
  );
});
