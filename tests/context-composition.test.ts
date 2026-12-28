import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  measureModelInputSize,
  passthroughAgentContextComposer,
  SESSION_EXECUTION_INSTRUCTIONS,
  type DriverTranscriptEntry,
  type ModelClient,
  type ModelGenerateRequest
} from '@keeco/agent-runtime';
import { agentContextPlugin } from '@keeco/agent-context';
import { runSubmitSchema } from '@keeco/contracts';
import { monitorPlugin } from '@keeco/monitor';

/**
 * Narrows the round-20 submit union — these suites proceed on the run the
 * ledger accepted, so a refusal fails the test with its reason instead of a
 * TypeError on a missing property.
 */
const runOf = (submitted: Awaited<ReturnType<AgentRunService['submit']>>) => {
  if (submitted.outcome === 'refused')
    throw new Error(`submission refused: ${submitted.reason} (${submitted.message})`);
  return submitted.run;
};

describe('Agent execution context integration', () => {
  it('persists the shared reference provenance beside the exact ordinary model input', async () => {
    const ctx = new Context();
    const fiber = ctx.plugin(agentContextPlugin, {});
    await fiber;
    const dispose = ctx.agentContext.addContributor({
      id: 'fixture-memory',
      version: '2',
      contribute: async () => '用户修正 {{literal}}'
    });
    const store = new InMemoryRunStore();
    const received: ModelGenerateRequest[] = [];
    try {
      const service = new AgentRunService({
        store,
        authority: 'local-test',
        scope: { tenantId: 'tenant', workspaceId: 'workspace' },
        context: ctx.agentContext,
        targets: [
          new LocalTrustedTarget(
            {
              id: 'reference-recorder',
              generate: async (request) => {
                received.push(request);
                return { content: 'done', toolCalls: [] };
              }
            },
            []
          )
        ]
      });
      const submitted = await service.submit({
        idempotencyKey: 'reference-provenance-0001',
        prompt: 'continue',
        tools: []
      });
      await service.dispatchAll();
      expect(received).toHaveLength(1);
      const envelope = JSON.parse(received[0]!.transcript[0]!.content);
      expect(received[0]!.transcript[0]!.role).toBe('user');
      expect(envelope).toMatchObject({
        kind: 'reference',
        source: 'fixture-memory',
        version: '2',
        content: '用户修正 {{literal}}'
      });
      const calls = await store.listCalls(runOf(submitted).id);
      const model = calls.find((call) => call.kind === 'model')!;
      expect(model.input.transcript).toEqual(received[0]!.transcript);
      expect(model.input.context).toMatchObject({
        contributions: [
          {
            id: 'fixture-memory',
            version: '2',
            digest: envelope.digest,
            characters: envelope.content.length
          }
        ]
      });
    } finally {
      dispose();
      await fiber.dispose();
    }
  });

  it('measures Session instructions added after composition against the actual model request', async () => {
    const store = new InMemoryRunStore();
    vi.spyOn(store, 'revalidateSessionRun').mockResolvedValue({ ok: true });
    const received: ModelGenerateRequest[] = [];
    const service = new AgentRunService({
      store,
      authority: 'local-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'workspace-a' },
      now: () => new Date('2026-10-07T10:00:00.000Z'),
      targets: [
        new LocalTrustedTarget(
          {
            id: 'session-size-recorder',
            async generate(request) {
              received.push(request);
              return { content: 'done', toolCalls: [] };
            }
          },
          []
        )
      ],
      context: {
        async assemble(request) {
          return {
            ...(await passthroughAgentContextComposer.assemble(request)),
            instructions: ['Additional verified instructions']
          };
        }
      }
    });
    const submitted = await service.submit(
      { idempotencyKey: 'session-size-0001', prompt: 'inspect', tools: [] },
      {
        principal: null,
        sessionContext: {
          sessionId: 'session',
          sourceInputSeq: 1,
          policyRevision: 1,
          digest: 'test',
          sections: []
        }
      }
    );
    await service.dispatchAll();
    expect(received).toHaveLength(1);
    expect(received[0]!.instructions).toEqual([
      SESSION_EXECUTION_INSTRUCTIONS,
      'Current server time (UTC): 2026-10-07T10:00:00.000Z. Use this current time rather than timestamps in older conversation messages.',
      'Additional verified instructions'
    ]);
    const calls = await store.listCalls(runOf(submitted).id);
    expect(calls[0]?.input.context).toMatchObject({
      inputSize: measureModelInputSize(received[0]!)
    });
    expect(calls[0]?.input.instructions).toEqual(received[0]!.instructions);
  });

  it('persists and sends the complete transcript despite legacy compaction settings', async () => {
    const cordis = new Context();
    const monitorFiber = cordis.plugin(monitorPlugin, { capacity: 16 });
    await monitorFiber;
    const contextFiber = cordis.plugin(agentContextPlugin, {
      maxCharacters: 512,
      summaryCharacters: 160
    });
    await contextFiber;

    const received: DriverTranscriptEntry[][] = [];
    const model: ModelClient = {
      id: 'context-recorder',
      async generate(request: ModelGenerateRequest) {
        received.push(structuredClone(request.transcript));
        return { content: 'assembled', toolCalls: [] };
      }
    };
    const store = new InMemoryRunStore();
    const service = new AgentRunService({
      store,
      targets: [new LocalTrustedTarget(model, [])],
      authority: 'local-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'workspace-a' },
      context: cordis.agentContext
    });
    const prompt = `retain in ledger ${'x'.repeat(120_000)}`;
    const submitted = await service.submit(
      runSubmitSchema.parse({
        idempotencyKey: 'context-execution-0001',
        prompt,
        tools: []
      })
    );
    await service.dispatchAll();

    expect(received).toHaveLength(1);
    expect(received[0]?.[0]?.content).toBe(prompt);
    const run = await store.getRun(runOf(submitted).id);
    expect(run?.driverState).toMatchObject({ transcript: [{ role: 'user', content: prompt }] });
    const calls = await store.listCalls(runOf(submitted).id);
    expect(calls[0]?.input.context).toMatchObject({
      strategyVersion: 'complete-transcript-v2',
      sourceEntryCount: 1,
      compactedEntryCount: 0,
      inputSize: measureModelInputSize({ transcript: received[0]!, tools: [] })
    });

    await contextFiber.dispose();
    await monitorFiber.dispose();
  });

  it.each([
    ['context provider unavailable: private content', 'context_assembly_failed'],
    ['上下文组装超时。', 'context_timeout'],
    ['office_working_context_revision_mismatch', 'office_working_context_revision_mismatch']
  ])(
    'persists safe context diagnostics for %s without dispatching a model',
    async (message, reason) => {
      const store = new InMemoryRunStore();
      const model: ModelClient = {
        id: 'must-not-run',
        async generate() {
          throw new Error('model should not be called');
        }
      };
      const service = new AgentRunService({
        store,
        targets: [new LocalTrustedTarget(model, [])],
        authority: 'local-test',
        scope: { tenantId: 'tenant-a', workspaceId: 'workspace-a' },
        context: {
          async assemble() {
            throw new Error(message);
          }
        }
      });
      const submitted = await service.submit({
        idempotencyKey: 'context-failure-0001',
        prompt: 'must not reach the model',
        tools: []
      });

      const run = await store.getRun(runOf(submitted).id);
      expect(run?.status).toBe('failed');
      expect(run?.failure).toEqual({ code: 'internal_error', message: '上下文组装失败。' });
      expect(await store.listCalls(runOf(submitted).id)).toEqual([]);
      const events = await store.listEvents(runOf(submitted).id, 0, 100);
      expect(events.events.find((event) => event.type === 'run.failed')?.payload).toEqual({
        code: 'internal_error',
        diagnostic: { phase: 'context-assembly', reason }
      });
      expect(JSON.stringify(events)).not.toContain('private content');
    }
  );
});
