import { describe, expect, it } from 'vitest';
import {
  modelContextStatisticsSchema,
  type ModelContextStatistics,
  type SessionItemView
} from '@keeco/contracts';
import { measureModelInputSize, type ModelGenerateRequest } from '@keeco/agent-protocol';
import {
  estimateModelContextStatistics,
  nativeContextAttribution
} from '../packages/execution-plane/src/harness/context-statistics.js';
import {
  readSessionContextStatistics,
  summarizeSessionContext
} from '../packages/session/src/context-statistics.js';
import type { ExecutionBinding } from '@keeco/agent-runtime';
import type { PromptAssembly } from '@keeco/harness/runtime/context';
import type { SessionProjectionStore } from '@keeco/session';

const snapshot: ModelContextStatistics = {
  version: 1,
  precision: 'estimate',
  method: 'utf8-json-bytes',
  unmeasuredMedia: false,
  categories: { messages: 60, systemTools: 20, mcpTools: 10, skills: 5, systemPrompt: 4, other: 1 }
};
function call(id: string, seq: number, input = 100, cached?: number): SessionItemView {
  return {
    sessionId: 's',
    itemId: `call:${id}`,
    kind: 'call',
    parentItemId: null,
    revision: 1,
    throughCursor: String(seq),
    audience: 'members',
    payload: {
      runId: 'r',
      callId: id,
      kind: 'model',
      status: 'succeeded',
      sourceInputSeq: seq,
      timelineAt: new Date(seq * 1000).toISOString(),
      modelName: 'configured-model',
      detail: JSON.stringify({
        usage: { promptTokens: input, cacheReadTokens: cached },
        contextStatistics: snapshot
      })
    }
  };
}

describe('context classification at the model boundary', () => {
  it('partitions the selected input using registered sources, without guessing MCP from tool names', () => {
    const assembly: PromptAssembly = {
      sections: [
        { name: 'identity', text: 'System rules' },
        { name: 'keeco-run-instructions:r', text: 'Pinned skill' }
      ],
      contexts: [],
      variables: {},
      tools: [
        { name: 'local', description: 'host tool', parameters: {} },
        { name: 'remote', description: 'installed tool', parameters: {} },
        { name: 'mcp_fake', description: 'unclassified', parameters: {} }
      ]
    };
    const attribution = nativeContextAttribution(
      assembly,
      (name) =>
        name === 'local'
          ? ({ name, capabilityProvider: { kind: 'builtin', id: 'host', name: 'host' } } as never)
          : name === 'remote'
            ? ({ name, executionPin: { capability: 'plugin.remote' } } as never)
            : undefined,
      {
        tools: [
          {
            capability: 'plugin.remote',
            plugin: { provider: { kind: 'package', protocol: 'mcp' } }
          }
        ]
      } as unknown as ExecutionBinding,
      'r'
    );
    const request: Pick<ModelGenerateRequest, 'transcript' | 'instructions' | 'tools'> = {
      instructions: ['System rules\n\nPinned skill'],
      transcript: [{ role: 'user', content: '中文问题' }],
      tools: assembly.tools.map((tool) => ({
        id: tool.name,
        description: tool.description,
        inputSchema: tool.parameters
      }))
    };
    const result = estimateModelContextStatistics(request, attribution);
    expect(modelContextStatisticsSchema.safeParse(result).success).toBe(true);
    expect(result.categories.systemTools).toBeGreaterThan(0);
    expect(result.categories.mcpTools).toBeGreaterThan(0);
    expect(result.categories.skills).toBe('Pinned skill'.length);
    expect(Object.values(result.categories).reduce((a, b) => a + b, 0)).toBe(
      measureModelInputSize(request).totalBytes
    );
    expect(JSON.stringify(result)).not.toContain('Pinned skill');
    expect(
      estimateModelContextStatistics(
        { ...request, transcript: [{ role: 'user', content: '短' }], tools: [] },
        attribution
      ).categories.messages
    ).toBeLessThan(result.categories.messages);
    expect(
      estimateModelContextStatistics(
        { ...request, instructions: ['different prompt'] },
        attribution
      ).categories.skills
    ).toBe(0);
  });

  it('does not turn image base64 size or duplicated text previews into token shares', () => {
    const measure = (data: string) =>
      estimateModelContextStatistics({
        tools: [],
        transcript: [
          {
            role: 'user',
            content: 'duplicated preview'.repeat(100),
            contentParts: [
              { type: 'text', text: 'caption' },
              { type: 'image', source: { kind: 'inline', mediaType: 'image/png', data } }
            ]
          }
        ]
      });
    expect(measure('a')).toEqual(measure('a'.repeat(10000)));
    expect(measure('a')).toMatchObject({ unmeasuredMedia: true, categories: { messages: 7 } });
  });
});

describe('session context aggregation', () => {
  it('weights reported cache tokens, preserves zero, excludes missing values and deduplicates replayed calls', () => {
    const older = call('one', 1, 100, 100);
    const duplicate = { ...older, throughCursor: '20', revision: 2 };
    const result = summarizeSessionContext([
      older,
      call('two', 2, 900, 0),
      call('missing', 3, 4000),
      duplicate
    ]);
    expect(result.cache).toEqual({
      precision: 'reported',
      reportedCalls: 2,
      eligibleCalls: 3,
      inputTokens: 1000,
      readTokens: 100,
      hitRate: 0.1
    });
    expect(summarizeSessionContext([call('zero', 1, 100, 0)]).cache.hitRate).toBe(0);
    expect(summarizeSessionContext([call('missing', 1)]).cache.hitRate).toBeNull();
    expect(summarizeSessionContext([call('invalid', 1, 100, 101)]).cache.reportedCalls).toBe(0);
  });

  it('does not show an old classification for a newer request without metadata, or replace it with a child request', () => {
    const missing = call('new', 2);
    (missing.payload as Record<string, unknown>).detail = '{}';
    const child = { ...call('child', 3), parentItemId: 'delegation:1' };
    expect(summarizeSessionContext([call('old', 1), missing, child]).latest?.statistics).toBeNull();
  });

  it('scans beyond the timeline page while applying audience and history grants', async () => {
    const rows = Array.from({ length: 205 }, (_, i) => call(String(i), i + 1, 100, 50));
    rows[204] = { ...rows[204]!, audience: 'owner' };
    const store = {
      listItems: async (
        _scope: unknown,
        _session: string,
        options: { afterSeq: number; limit: number }
      ) =>
        rows.filter((row) => Number(row.throughCursor) > options.afterSeq).slice(0, options.limit)
    } as SessionProjectionStore;
    const result = await readSessionContextStatistics(store, { tenantId: 't' }, 's', {
      audience: 'members',
      historyFromInputSeq: 200
    });
    expect(result.cache).toMatchObject({
      eligibleCalls: 5,
      reportedCalls: 5,
      inputTokens: 500,
      readTokens: 250,
      hitRate: 0.5
    });
    expect(
      (
        await readSessionContextStatistics(store, { tenantId: 't' }, 's', {
          audience: 'owner',
          historyFromInputSeq: 0
        })
      ).cache.eligibleCalls
    ).toBe(205);
  });
});
