import { Context } from '@keeco/cordis';
import { describe, expect, it } from 'vitest';
import { agentContextPlugin } from '@keeco/agent-context';

const request = {
  runId: 'run',
  iteration: 0,
  transcript: [{ role: 'user' as const, content: 'Perform the task' }]
};
describe('Cordis context contributors', () => {
  it('orders references, records provenance and removes contributions on disposal', async () => {
    const ctx = new Context();
    const fiber = ctx.plugin(agentContextPlugin, {});
    await fiber;
    const service = ctx.agentContext;
    const contributor = ctx.plugin({
      name: 'test-contributor',
      apply(scope) {
        scope.effect(() =>
          service.addContributor({
            id: 'memory',
            version: '2',
            order: -10,
            async contribute() {
              return 'Remember the user preference';
            }
          })
        );
      }
    });
    await contributor;
    const result = await service.assemble(request);
    expect(result.transcript[0]?.content).toContain('Remember the user preference');
    expect(result.contributions).toEqual([
      expect.objectContaining({
        id: 'memory',
        version: '2',
        digest: expect.stringMatching(/^sha256:/)
      })
    ]);
    expect(request.transcript).toHaveLength(1);
    await contributor.dispose();
    expect((await service.assemble(request)).contributions).toEqual([]);
    await fiber.dispose();
  });

  it('preserves reference material beyond the former default character ceiling', async () => {
    const ctx = new Context();
    const fiber = ctx.plugin(agentContextPlugin, {});
    await fiber;
    const content = 'reference'.repeat(20_000) + 'END';
    ctx.agentContext.addContributor({
      id: 'large',
      version: '1',
      async contribute() {
        return content;
      }
    });
    const result = await ctx.agentContext.assemble(request);
    expect(JSON.parse(result.transcript[0]!.content).content).toBe(content);
    expect(result.compactedEntryCount).toBe(0);
    await fiber.dispose();
  });

  it('bounds stuck contributions and propagates cancellation', async () => {
    const ctx = new Context();
    const fiber = ctx.plugin(agentContextPlugin, { contributorTimeoutMs: 10 });
    await fiber;
    let signal: AbortSignal | undefined;
    ctx.agentContext.addContributor({
      id: 'blocked',
      version: '1',
      contribute(input) {
        signal = input.signal;
        return new Promise(() => {});
      }
    });
    await expect(ctx.agentContext.assemble(request)).rejects.toThrow('上下文组装超时。');
    expect(signal?.aborted).toBe(true);
    await fiber.dispose();
  });

  it('preserves full context even with legacy token budget settings', async () => {
    const ctx = new Context();
    const fiber = ctx.plugin(agentContextPlugin, {
      maxInputTokens: 512,
      reservedOutputTokens: 128
    });
    await fiber;
    const result = await ctx.agentContext.assemble({
      ...request,
      skills: [{ revisionId: 'skill', text: 'x'.repeat(2000) }]
    });
    expect(result.instructions).toEqual(['x'.repeat(2000)]);
    expect(result.estimatedInputTokens).toBeGreaterThan(512);
    expect((await ctx.agentContext.assemble(request)).estimatedInputTokens).toBeLessThanOrEqual(
      384
    );
    await fiber.dispose();
  });
});
