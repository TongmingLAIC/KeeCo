import { Context } from '@keeco/cordis';
import { describe, expect, it } from 'vitest';
import { agentContextPlugin } from '@keeco/agent-context';
import type { AgentContextAssemblyRequest } from '@keeco/agent-runtime';

const request = (): AgentContextAssemblyRequest => ({
  runId: 'run',
  iteration: 1,
  transcript: [
    { role: 'assistant', content: '', toolCalls: [{ id: 'old', name: 'tool', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'old', toolName: 'tool', content: 'complete receipt' },
    { role: 'user', content: 'continue' }
  ],
  historicalEvidence: [
    {
      reference: 'ref',
      digest: 'sha256:' + 'a'.repeat(64),
      runId: 'past',
      callId: 'call',
      toolCallId: 'old',
      tool: 'tool',
      arguments: '{}',
      content: 'complete receipt'
    }
  ]
});

describe('context strategy contract', () => {
  it.each(['multi-call', 'text', 'separated'] as const)(
    'refuses an adapter trying to collapse a non-isolated %s pair',
    async (mode) => {
      const ctx = new Context(),
        fiber = ctx.plugin(agentContextPlugin, { strategy: 'fixture-v1' });
      await fiber;
      try {
        ctx.agentContext.addStrategy({
          id: 'fixture-v1',
          version: 'fixture-1',
          validate: async () => {},
          project: async () => [
            {
              toolCallId: 'old',
              expectedContent: 'complete receipt',
              content: 'historical fact',
              projection: 'historical-fact'
            }
          ]
        });
        const source = request();
        const transcript = [...source.transcript];
        if (mode === 'multi-call')
          transcript[0]!.toolCalls!.push({ id: 'other', name: 'other', arguments: '{}' });
        if (mode === 'text') transcript[0]!.content = 'Keep original explanation';
        if (mode === 'separated')
          transcript.splice(1, 0, { role: 'user', content: 'Keep chronology' });
        await expect(ctx.agentContext.assemble({ ...source, transcript })).rejects.toThrow(
          'context_history_pair_not_isolated'
        );
      } finally {
        await fiber.dispose();
      }
    }
  );

  it('requires a live validator before adopting a projected receipt', async () => {
    const ctx = new Context(),
      fiber = ctx.plugin(agentContextPlugin, { strategy: 'fixture-v1' });
    await fiber;
    try {
      ctx.agentContext.addStrategy({
        id: 'fixture-v1',
        version: 'fixture-1',
        async project() {
          return [{ toolCallId: 'old', expectedContent: 'complete receipt', content: 'reference' }];
        }
      });
      await expect(ctx.agentContext.assemble(request())).rejects.toThrow(
        'context_history_validator_unavailable'
      );
    } finally {
      await fiber.dispose();
    }
  });

  it.each(['missing', 'duplicate', 'changed'] as const)(
    'rejects a %s historical invocation',
    async (mode) => {
      const ctx = new Context(),
        fiber = ctx.plugin(agentContextPlugin, { strategy: 'fixture-v1' });
      await fiber;
      try {
        ctx.agentContext.addStrategy({
          id: 'fixture-v1',
          version: 'fixture-1',
          validate: async () => {},
          async project() {
            return [
              { toolCallId: 'old', expectedContent: 'complete receipt', content: 'reference' }
            ];
          }
        });
        const source = request();
        const transcript = [...source.transcript];
        if (mode === 'missing') transcript.shift();
        if (mode === 'duplicate') transcript.unshift(structuredClone(transcript[0]!));
        if (mode === 'changed') transcript[0]!.toolCalls![0]!.arguments = '{"changed":true}';
        await expect(ctx.agentContext.assemble({ ...source, transcript })).rejects.toThrow(
          '上下文策略返回了未绑定的历史调用。'
        );
      } finally {
        await fiber.dispose();
      }
    }
  );

  it('selects and removes a registered strategy independently of model and memory', async () => {
    const ctx = new Context(),
      fiber = ctx.plugin(agentContextPlugin, { strategy: 'fixture-v1' });
    await fiber;
    try {
      const remove = ctx.agentContext.addStrategy({
        id: 'fixture-v1',
        version: 'fixture-1',
        async validate() {},
        async project(input) {
          // An adapter cannot mutate the source or the retained assistant call.
          input.transcript[0]!.content = 'changed by adapter';
          return [{ toolCallId: 'old', expectedContent: 'complete receipt', content: 'reference' }];
        }
      });
      const source = request(),
        before = structuredClone(source);
      const result = await ctx.agentContext.assemble(source);
      expect(source).toEqual(before);
      expect(result.transcript[0]).toEqual(before.transcript[0]);
      expect(result.transcript[1]?.content).toBe('reference');
      expect(result.strategyVersion).toBe('fixture-1');
      remove();
      await expect(ctx.agentContext.assemble(source)).rejects.toThrow(
        '上下文策略不可用：fixture-v1'
      );
    } finally {
      await fiber.dispose();
    }
  });

  it.each(['unbound', 'changed-source', 'duplicate'] as const)(
    'rejects a %s replacement',
    async (mode) => {
      const ctx = new Context(),
        fiber = ctx.plugin(agentContextPlugin, { strategy: 'fixture-v1' });
      await fiber;
      try {
        ctx.agentContext.addStrategy({
          id: 'fixture-v1',
          version: 'fixture-1',
          async validate() {},
          async project() {
            const replacement = {
              toolCallId: mode === 'unbound' ? 'current' : 'old',
              expectedContent: mode === 'changed-source' ? 'other' : 'complete receipt',
              content: 'reference'
            };
            return mode === 'duplicate' ? [replacement, replacement] : [replacement];
          }
        });
        await expect(ctx.agentContext.assemble(request())).rejects.toThrow(
          '上下文策略返回了未绑定的历史替换内容。'
        );
      } finally {
        await fiber.dispose();
      }
    }
  );

  it('bounds a stuck strategy and propagates cancellation', async () => {
    const ctx = new Context(),
      fiber = ctx.plugin(agentContextPlugin, { strategy: 'fixture-v1', contributorTimeoutMs: 10 });
    await fiber;
    let signal: AbortSignal | undefined;
    try {
      ctx.agentContext.addStrategy({
        id: 'fixture-v1',
        version: 'fixture-1',
        async validate() {},
        project(input) {
          signal = input.signal;
          return new Promise(() => {});
        }
      });
      await expect(ctx.agentContext.assemble(request())).rejects.toThrow('上下文组装超时。');
      expect(signal?.aborted).toBe(true);
    } finally {
      await fiber.dispose();
    }
  });
});
