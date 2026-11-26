import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  buildExecutionBinding,
  historyContentDigest,
  invocationOf,
  currentModelInvocationOrigin,
  type ExecutionPrincipal,
  type ModelClient
} from '@keeco/agent-runtime';
import { NativeAgentTools, type NativeAgentToolOptions } from '@keeco/execution-plane';

const principal: ExecutionPrincipal = {
  tenantId: 'local',
  workspaceId: 'default',
  subject: { kind: 'user', id: 'owner' },
  source: 'http-session',
  delegatedBy: null
};
function setup(
  model: ModelClient,
  store = new InMemoryRunStore(),
  options: Omit<NativeAgentToolOptions, 'store'> = {}
) {
  const target = new NativeAgentTools({ ...options, store });
  const service = new AgentRunService({
    store,
    scope: principal,
    authority: 'test',
    targets: [new LocalTrustedTarget(model, []), target],
    resolver: {
      async resolveForSubmission({ submission }) {
        return {
          ok: true,
          binding: buildExecutionBinding({
            principal,
            agent: null,
            model: null,
            tools: (submission.tools ?? []).map((capability) => ({
              capability,
              capabilityVersion: '1.0.0',
              plugin: null,
              operations: []
            })),
            skills: [],
            budget: { maxCalls: 20, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
            compilerVersion: 'test/v1',
            targetRequirements: {
              networkPolicy: null,
              deploymentTarget: null,
              sandboxProvider: null
            }
          })
        };
      }
    },
    revalidator: {
      async revalidateForDispatch() {
        return { ok: true };
      }
    }
  });
  return { store, service, target };
}

describe('native Agent tools through the execution ledger', () => {
  it('refuses invalid arguments before an external tool runs and accepts a corrected call', async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const { target, service } = setup(
      {
        id: 'unused',
        async generate() {
          throw new Error('unused');
        }
      },
      new InMemoryRunStore(),
      {
        coreToolIds: [],
        contributions: [
          {
            id: 'fixture.external',
            description: 'External operation',
            sideEffect: 'external-unknown',
            schema: z
              .strictObject({ projectId: z.string().optional(), script: z.string() })
              .refine((input) => Boolean(input.projectId), 'Supply the root identity'),
            run: handler
          }
        ]
      }
    );
    const submitted = await service.submit(
      { idempotencyKey: 'invalid-external-arguments', prompt: 'task', tools: ['fixture.external'] },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    try {
      await expect(
        target.invokeTool('fixture.external', { script: 'echo test' }, submitted.run)
      ).rejects.toMatchObject({ code: 'DISPATCH_REFUSED' });
      expect(handler).not.toHaveBeenCalled();
      await expect(
        target.invokeTool(
          'fixture.external',
          { projectId: 'project', script: 'echo test' },
          submitted.run
        )
      ).resolves.toEqual({ ok: true });
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await target.close();
    }
  });

  it('retains an uncertain external effect in the native execution receipt', async () => {
    const { store, service, target } = setup(
      {
        id: 'unused',
        async generate() {
          throw new Error('unused');
        }
      },
      new InMemoryRunStore(),
      {
        coreToolIds: [],
        contributions: [
          {
            id: 'fixture.external',
            description: 'External operation',
            schema: z.strictObject({}),
            sideEffect: 'external-unknown',
            async run() {
              throw Object.assign(new Error('external_agent_outcome_unknown'), {
                code: 'EXTERNAL_UNKNOWN'
              });
            }
          }
        ]
      }
    );
    const submitted = await service.submit(
      { idempotencyKey: 'external-receipt', prompt: 'task', tools: ['fixture.external'] },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    const run = submitted.run;
    vi.spyOn(store, 'listCalls').mockResolvedValue([
      {
        id: 'external-call',
        capabilityId: 'fixture.external',
        generation: run.leaseGeneration,
        input: {}
      } as never
    ]);
    const invocation = invocationOf(
      { run, call: { id: 'external-call' }, command: { capabilityId: 'fixture.external' } },
      { id: 'external-attempt', generation: run.leaseGeneration }
    );
    try {
      const receipt = await target.execute({
        attemptId: 'external-attempt',
        callId: 'external-call',
        leaseGeneration: run.leaseGeneration,
        capabilityId: 'fixture.external',
        capabilityVersion: '1.0.0',
        input: { invocation },
        idempotencyKey: 'external-attempt',
        deadlineMs: 1000,
        target: { id: target.id, kind: target.kind },
        authorization: {
          tenantId: run.tenantId,
          workspaceId: run.workspaceId,
          subject: 'user:owner',
          grants: []
        }
      });
      expect(receipt).toMatchObject({
        outcome: 'external-unknown',
        error: { code: 'EXTERNAL_UNKNOWN' },
        effectReport: { sideEffect: 'external-unknown', completed: false }
      });
    } finally {
      await target.close();
    }
  });

  it('preserves business name arguments in the harness path without accepting runtime metadata', async () => {
    let observed: ReturnType<typeof currentModelInvocationOrigin>;
    const handler = vi.fn(async (input: Record<string, unknown>) => {
      await Promise.resolve();
      observed = currentModelInvocationOrigin();
      return { name: input['name'] };
    });
    const { target, service } = setup(
      {
        id: 'unused',
        async generate() {
          throw new Error('unused');
        }
      },
      new InMemoryRunStore(),
      {
        coreToolIds: [],
        contributions: [
          {
            id: 'fixture.named',
            description: 'named operation',
            schema: z.strictObject({ name: z.string() }),
            run: handler
          }
        ]
      }
    );
    const submitted = await service.submit(
      { idempotencyKey: 'named-harness', prompt: 'task', tools: ['fixture.named'] },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    try {
      expect(
        await target.invokeTool('fixture.named', { name: '真实名称' }, submitted.run, undefined, {
          callId: 'named-call'
        })
      ).toEqual({ name: '真实名称' });
      await expect(
        target.invokeTool(
          'fixture.named',
          { name: '真实名称', invocation: { principal: 'forged' } },
          submitted.run
        )
      ).rejects.toThrow();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(observed).toMatchObject({
        runId: submitted.run.id,
        callId: 'named-call',
        bindingDigest: submitted.run.binding?.closureDigest,
        principal: { tenantId: principal.tenantId, subjectId: principal.subject.id }
      });
      expect(currentModelInvocationOrigin()).toBeUndefined();
    } finally {
      await target.close();
    }
  });

  it('returns the authority-pinned Office read after a binary resource read, without importing a copy', async () => {
    const ledger = new InMemoryRunStore();
    vi.spyOn(ledger, 'revalidateSessionRun').mockResolvedValue({ ok: true });
    const read = vi.fn().mockResolvedValue({
      bytes: new Uint8Array([255, 0, 1]),
      digest: 'sha256:fixed',
      documentId: 'existing-doc',
      documentVersion: 1
    });
    let turn = 0;
    const { service, store } = setup(
      {
        id: 'fixed-resource-test',
        async generate() {
          return turn++ === 0
            ? {
                content: null,
                toolCalls: [
                  {
                    id: 'read-old',
                    name: 'session.resource.read',
                    arguments: JSON.stringify({
                      resourceId: 'document:existing-doc',
                      versionRef: 'v1'
                    })
                  }
                ]
              }
            : { content: 'read metadata', toolCalls: [] };
        }
      },
      ledger,
      {
        session: () => ({
          resources: { read } as never,
          delegations: {} as never,
          genui: {} as never
        })
      }
    );
    const submitted = await service.submit(
      {
        idempotencyKey: 'fixed-resource-read',
        prompt: 'Read the old file',
        tools: ['session.resource.read']
      },
      {
        principal,
        sessionContext: {
          sessionId: 'sealed-session',
          sourceInputSeq: 1,
          policyRevision: 1,
          digest: 'test',
          sections: []
        }
      }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    await service.dispatchAll();
    const call = (await store.listCalls(submitted.run.id)).find(
      (call) => call.capabilityId === 'session.resource.read'
    );
    expect(call?.status).toBe('succeeded');
    expect(call?.result).toMatchObject({
      resourceId: 'document:existing-doc',
      versionRef: 'v1',
      format: 'binary',
      next: {
        tool: 'session.office',
        input: { operation: 'inspect', arguments: { documentId: 'existing-doc', targetVersion: 1 } }
      }
    });
    expect(read).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'owner' }),
      'sealed-session',
      'document:existing-doc',
      'v1'
    );
  });
  it('binds memory.read to the sealed Session instead of broader self memory', async () => {
    const ledger = new InMemoryRunStore();
    vi.spyOn(ledger, 'revalidateSessionRun').mockResolvedValue({ ok: true });
    const readMaterials = vi.fn(async ({ tenantId, userId, sessionId }) => ({
      format: 'keeco.resource-memory.v1' as const,
      scope: { kind: 'resource' as const, tenantId, userId, sessionId },
      trust: 'reference' as const,
      materials: []
    }));
    let step = 0;
    const { service, store } = setup(
      {
        id: 'memory-test',
        async generate() {
          return step++ === 0
            ? {
                content: null,
                toolCalls: [{ id: 'memory-call', name: 'memory.read', arguments: '{}' }]
              }
            : { content: 'done', toolCalls: [] };
        }
      },
      ledger,
      { memory: () => ({ readMaterials }) }
    );
    const submitted = await service.submit(
      { idempotencyKey: 'memory-session', prompt: 'task', tools: ['memory.read'] },
      {
        principal,
        sessionContext: {
          sessionId: 'sealed-session',
          sourceInputSeq: 1,
          policyRevision: 1,
          digest: 'test',
          sections: []
        }
      }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    await service.dispatchAll();
    expect(readMaterials).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'local', userId: 'owner', sessionId: 'sealed-session' })
    );
    expect(
      (await store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool')?.status
    ).toBe('succeeded');
  });

  it('requires an exact ledger ID when a provider reuses its tool call ID', async () => {
    let step = 0;
    const { store, service, target } = setup({
      id: 'reused-ids',
      async generate() {
        if (step++ < 2)
          return {
            content: null,
            toolCalls: [
              {
                id: 'same-provider-id',
                name: 'agent.plan',
                arguments: JSON.stringify({
                  steps: [{ text: `step ${step}`, status: 'completed' }]
                })
              }
            ]
          };
        return { content: 'done', toolCalls: [] };
      }
    });
    try {
      const submitted = await service.submit(
        { idempotencyKey: 'reused-provider-id', prompt: 'task', tools: ['agent.plan'] },
        { principal }
      );
      if (submitted.outcome !== 'created') throw new Error('submit failed');
      await service.dispatchAll();
      expect((await store.getRun(submitted.run.id))?.status).toBe('succeeded');
      const calls = (await store.listCalls(submitted.run.id)).filter(
        (call) => call.kind === 'tool'
      );
      expect(calls).toHaveLength(2);
      await expect(store.readToolEvidence(submitted.run.id, 'same-provider-id')).rejects.toThrow(
        'tool_result_ambiguous'
      );
      for (const call of calls)
        expect((await store.readToolEvidence(submitted.run.id, call.id))?.arguments?.content).toBe(
          call.input['rawArguments']
        );
      expect(await store.readToolEvidence('other-run', calls[0]!.id)).toBeNull();
    } finally {
      await target.close();
    }
  });
  it('verifies exact readback digests, cancellation and missing argument evidence without scanning receipts', async () => {
    const { store, service, target } = setup({
      id: 'readback',
      generate: async () => ({ content: 'done', toolCalls: [] })
    });
    const submitted = await service.submit(
      { idempotencyKey: 'readback-digest', prompt: 'task', tools: ['agent.result'] },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    const run = (await store.getRun(submitted.run.id))!;
    const text = '字😀\n'.repeat(100);
    const lookup = vi.spyOn(store, 'readToolEvidence').mockResolvedValue({
      callId: 'tool:call',
      tool: 'read',
      arguments: null,
      result: { content: text, encoding: 'text' }
    });
    const scan = vi.spyOn(store, 'listCalls').mockRejectedValue(new Error('must not scan'));
    try {
      const first = await target.invokeTool(
        'agent.result',
        { callId: 'call', maxCharacters: 7 },
        run
      );
      expect(first).toMatchObject({
        callId: 'tool:call',
        content: text.slice(0, 7),
        offset: 0,
        nextOffset: 7,
        contentDigest: historyContentDigest(text),
        rangeUnit: 'utf16-code-units',
        part: 'result'
      });
      const rest = await target.invokeTool(
        'agent.result',
        { callId: 'tool:call', offset: 7, expectedDigest: first['contentDigest'] },
        run
      );
      expect(String(first['content']) + String(rest['content'])).toBe(text);
      expect(rest['nextOffset']).toBeNull();
      await expect(
        target.invokeTool(
          'agent.result',
          { callId: 'call', expectedDigest: `sha256:${'0'.repeat(64)}` },
          run
        )
      ).rejects.toThrow('tool_evidence_digest_mismatch');
      await expect(
        target.invokeTool('agent.result', { callId: 'call', part: 'arguments' }, run)
      ).rejects.toThrow('tool_arguments_unavailable');
      const controller = new AbortController();
      lookup.mockImplementationOnce(async () => {
        controller.abort(new Error('canceled'));
        return null;
      });
      await expect(
        target.invokeTool('agent.result', { callId: 'call' }, run, controller.signal)
      ).rejects.toThrow('canceled');
      expect(scan).not.toHaveBeenCalled();
      for (const tool of ['agent.result', 'session.evidence.read']) {
        lookup.mockResolvedValue({
          callId: 'copy',
          tool,
          arguments: { content: '{}', encoding: 'stored-json' },
          result: { content: JSON.stringify({ content: text }), encoding: 'stored-json' }
        });
        await expect(target.invokeTool('agent.result', { callId: 'copy' }, run)).rejects.toThrow(
          'tool_evidence_read_original_source'
        );
      }
    } finally {
      await target.close();
    }
  });
  it('executes work alongside a plan update without an intervening model round', async () => {
    let turns = 0;
    let searchedAtTurn = 0;
    const { service, store } = setup(
      {
        id: 'batched-progress',
        async generate(request) {
          turns++;
          if (turns === 1)
            return {
              content: null,
              toolCalls: [
                {
                  id: 'plan',
                  name: 'agent.plan',
                  arguments: '{"steps":[{"text":"research","status":"in_progress"}]}'
                },
                { id: 'search', name: 'web.search', arguments: '{"query":"topic"}' }
              ]
            };
          expect(searchedAtTurn).toBe(1);
          expect(
            request.transcript.some(
              (entry) => entry.role === 'tool' && entry.toolName === 'web.search'
            )
          ).toBe(true);
          if (turns === 2)
            return {
              content: null,
              toolCalls: [
                {
                  id: 'done',
                  name: 'agent.plan',
                  arguments: '{"steps":[{"text":"research","status":"completed"}]}'
                }
              ]
            };
          return {
            content: null,
            toolCalls: [
              {
                id: 'finish',
                name: 'agent.finish',
                arguments: '{"status":"completed","summary":"Verified research"}'
              }
            ]
          };
        }
      },
      new InMemoryRunStore(),
      {
        web: () => ({
          async search() {
            searchedAtTurn = turns;
            return { action: 'search', query: 'topic', results: [] };
          },
          async fetch() {
            throw new Error('unexpected');
          }
        })
      }
    );
    const submitted = await service.submit(
      {
        idempotencyKey: 'batched',
        prompt: 'research',
        tools: ['agent.plan', 'web.search', 'agent.finish']
      },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    await service.dispatchAll();
    expect(turns).toBe(3);
    expect(await store.getRun(submitted.run.id)).toMatchObject({
      status: 'succeeded',
      output: 'Verified research'
    });
  });

  it('passes the sealed actor to the web owner and aborts its work before closing', async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let step = 0;
    let aborted = false;
    const { service, target } = setup(
      {
        id: 'web-model',
        async generate() {
          return step++ === 0
            ? {
                content: null,
                toolCalls: [{ id: 'search', name: 'web.search', arguments: '{"query":"topic"}' }]
              }
            : { content: 'stopped', toolCalls: [] };
        }
      },
      new InMemoryRunStore(),
      {
        web: () => ({
          async search(actor, input, signal) {
            expect(actor).toEqual({
              tenantId: principal.tenantId,
              workspaceId: principal.workspaceId,
              subject: principal.subject
            });
            expect(input).toEqual({ query: 'topic' });
            started();
            return new Promise((_resolve, reject) => {
              signal!.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  reject(signal!.reason);
                },
                { once: true }
              );
            });
          },
          async fetch() {
            throw new Error('not expected');
          }
        })
      }
    );
    await service.submit(
      { idempotencyKey: 'web-owner', prompt: 'search', tools: ['web.search'] },
      { principal }
    );
    const dispatch = service.dispatchAll();
    await ready;
    await target.close();
    expect(aborted).toBe(true);
    expect(target.capabilities).toEqual([]);
    await dispatch;
  });
  it('records a plan, reads its durable result and exposes only sealed capabilities', async () => {
    let step = 0;
    const model: ModelClient = {
      id: 'scripted-test',
      async generate(request) {
        if (step++ === 0) {
          expect(request.tools.map((tool) => tool.id).sort()).toEqual(['agent.plan', 'tools.load']);
          return {
            content: null,
            toolCalls: [
              {
                id: 'plan-write',
                name: 'agent.plan',
                arguments: JSON.stringify({
                  steps: [{ text: 'Inspect sources', status: 'in_progress' }]
                })
              }
            ]
          };
        }
        if (step === 2)
          return {
            content: null,
            toolCalls: [{ id: 'plan-read', name: 'agent.plan', arguments: '{}' }]
          };
        if (step === 3) {
          const result = request.transcript.filter((entry) => entry.role === 'tool').at(-1);
          expect(JSON.parse(result!.content)).toEqual({
            steps: [{ text: 'Inspect sources', status: 'in_progress' }]
          });
          return {
            content: null,
            toolCalls: [
              {
                id: 'plan-finish',
                name: 'agent.plan',
                arguments: JSON.stringify({
                  steps: [{ text: 'Inspect sources', status: 'completed' }]
                })
              }
            ]
          };
        }
        return { content: 'finished', toolCalls: [] };
      }
    };
    const { service, store } = setup(model);
    const submitted = await service.submit(
      {
        idempotencyKey: 'native-plan',
        prompt: 'Inspect and report',
        tools: ['agent.plan', 'tools.load']
      },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    await service.dispatchAll();
    expect((await store.getRun(submitted.run.id))?.status).toBe('succeeded');
    expect(
      (await store.listCalls(submitted.run.id)).filter((call) => call.capabilityId === 'agent.plan')
    ).toHaveLength(3);
  });

  it('rejects model-supplied identity instead of accepting another actor', async () => {
    let step = 0;
    const { service, store } = setup({
      id: 'forgery-test',
      async generate(request) {
        if (step++ === 0)
          return {
            content: null,
            toolCalls: [{ id: 'forged', name: 'agent.plan', arguments: '{"tenantId":"other"}' }]
          };
        expect(
          request.transcript.some(
            (entry) => entry.role === 'tool' && entry.content.includes('tenantId')
          )
        ).toBe(true);
        return { content: 'refused', toolCalls: [] };
      }
    });
    const submitted = await service.submit(
      { idempotencyKey: 'native-forged', prompt: 'test', tools: ['agent.plan'] },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    await service.dispatchAll();
    const call = (await store.listCalls(submitted.run.id)).find((entry) => entry.kind === 'tool');
    expect(call?.status).toBe('failed');
    expect(call?.result).toBeNull();
  });

  it('withdraws native capabilities when their owner closes', () => {
    const target = new NativeAgentTools({ store: new InMemoryRunStore() });
    expect(target.canExecute('agent.result')).toBe(true);
    target.close();
    expect(target.describeCapability('agent.result')).toBeNull();
    expect(target.capabilities).toEqual([]);
  });

  it('keeps large results intact in the ledger and reads their continuation by call identity', async () => {
    let step = 0;
    let expected = '';
    let sourceId = '';
    const model: ModelClient = {
      id: 'result-test',
      async generate(request) {
        if (step++ === 0) {
          const steps = Array.from({ length: 25 }, (_, n) => ({
            text: `${n}:` + 'x'.repeat(900),
            status: 'completed'
          }));
          expected = JSON.stringify({ steps });
          return {
            content: null,
            toolCalls: [
              { id: 'large-plan', name: 'agent.plan', arguments: JSON.stringify({ steps }) }
            ]
          };
        }
        const text = request.transcript.filter((entry) => entry.role === 'tool').at(-1)!.content;
        if (step === 2) {
          expect(text).toBe(expected);
          if (submitted.outcome !== 'created') throw new Error('submission failed');
          sourceId = (await store.listCalls(submitted.run.id)).find(
            (call) => call.capabilityId === 'agent.plan'
          )!.id;
          return {
            content: null,
            toolCalls: [
              {
                id: 'continue',
                name: 'agent.result',
                arguments: JSON.stringify({
                  callId: 'large-plan',
                  part: 'arguments',
                  expectedDigest: historyContentDigest(expected),
                  offset: 12000,
                  maxCharacters: 1000
                })
              }
            ]
          };
        }
        expect(JSON.parse(text)).toMatchObject({
          content: expected.slice(12000, 13000),
          nextOffset: 13000,
          callId: sourceId,
          part: 'arguments',
          encoding: 'recorded-json'
        });
        return { content: 'read', toolCalls: [] };
      }
    };
    const { service, store } = setup(model);
    const submitted = await service.submit(
      { idempotencyKey: 'large-result', prompt: 'test', tools: ['agent.plan', 'agent.result'] },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    await service.dispatchAll();
    const calls = await store.listCalls(submitted.run.id);
    expect(JSON.stringify(calls.find((call) => call.id === sourceId)?.result)).toBe(expected);
    expect((await store.getRun(submitted.run.id))?.failure).toBeNull();
    expect((await store.getRun(submitted.run.id))?.status).toBe('succeeded');
  });

  it('refuses result reads from another run even for the same user', async () => {
    const store = new InMemoryRunStore();
    let firstStep = 0;
    const first = setup(
      {
        id: 'source',
        async generate() {
          return firstStep++ === 0
            ? {
                content: null,
                toolCalls: [
                  {
                    id: 'write',
                    name: 'agent.plan',
                    arguments: '{"steps":[{"text":"private task fact","status":"completed"}]}'
                  }
                ]
              }
            : { content: 'done', toolCalls: [] };
        }
      },
      store
    );
    const source = await first.service.submit(
      { idempotencyKey: 'source', prompt: 'source', tools: ['agent.plan'] },
      { principal }
    );
    if (source.outcome !== 'created') throw new Error('submission failed');
    await first.service.dispatchAll();
    const sourceCall = (await store.listCalls(source.run.id)).find((call) => call.kind === 'tool')!;
    let step = 0;
    const second = setup(
      {
        id: 'reader',
        async generate() {
          return step++ === 0
            ? {
                content: null,
                toolCalls: [
                  {
                    id: 'read',
                    name: 'agent.result',
                    arguments: JSON.stringify({ callId: sourceCall.id })
                  }
                ]
              }
            : { content: 'done', toolCalls: [] };
        }
      },
      store
    );
    const target = await second.service.submit(
      { idempotencyKey: 'reader', prompt: 'read', tools: ['agent.result'] },
      { principal }
    );
    if (target.outcome !== 'created') throw new Error('submission failed');
    await second.service.dispatchAll();
    const attempted = (await store.listCalls(target.run.id)).find((call) => call.kind === 'tool')!;
    expect(attempted.status).toBe('failed');
    expect(attempted.error?.message).toContain('tool_result_not_found');
    expect(attempted.result).toBeNull();
  });
});

describe('native finalization contract', () => {
  it('reminds about progress without refusing authorized work and accepts phase updates', async () => {
    let turn = 0;
    const workTurns: number[] = [];
    const research = [
      { text: 'research', status: 'in_progress' },
      { text: 'verify', status: 'pending' }
    ];
    const verify = [
      { text: 'research', status: 'completed' },
      { text: 'verify', status: 'in_progress' }
    ];
    const update = (steps: typeof research) => ({
      id: `plan-${turn}`,
      name: 'agent.plan',
      arguments: JSON.stringify({ steps })
    });
    const work = () => ({ id: `work-${turn}`, name: 'web.search', arguments: '{"query":"topic"}' });
    const { store, service } = setup(
      {
        id: 'review-progress',
        async generate(request) {
          turn++;
          if (turn === 1) return { content: null, toolCalls: [update(research), work()] };
          if (turn <= 4) {
            expect(request.transcript.at(-1)?.content).toContain('Plan progress reminder:');
            if (turn === 2) return { content: null, toolCalls: [work()] };
            if (turn === 3) {
              expect(workTurns).toEqual([1, 2]);
              expect(
                request.transcript.some((entry) => entry.content.includes('plan_progress_required'))
              ).toBe(false);
              // Keeping the current phase is legitimate; no invented completion.
              return { content: null, toolCalls: [update(research), work()] };
            }
            return { content: null, toolCalls: [update(verify), work()] };
          }
          if (turn === 5)
            return {
              content: null,
              toolCalls: [
                {
                  id: 'finish',
                  name: 'agent.finish',
                  arguments:
                    '{"status":"completed","summary":"Verified","completedStepIndexes":[1]}'
                }
              ]
            };
          throw new Error('unexpected round');
        }
      },
      new InMemoryRunStore(),
      {
        web: () => ({
          async search() {
            workTurns.push(turn);
            return { action: 'search', query: 'topic', results: [] };
          },
          async fetch() {
            throw new Error('unexpected fetch');
          }
        })
      }
    );
    const submitted = await service.submit(
      {
        idempotencyKey: 'review-progress',
        prompt: 'research then verify',
        tools: ['agent.plan', 'web.search', 'agent.finish']
      },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    await service.dispatchAll();
    expect(workTurns).toEqual([1, 2, 3, 4]);
    expect(await store.getRun(submitted.run.id)).toMatchObject({
      status: 'succeeded',
      output: 'Verified'
    });
    const plans = (await store.listCalls(submitted.run.id)).filter(
      (call) => call.capabilityId === 'agent.plan'
    );
    expect(plans.map((call) => call.result?.['steps'])).toEqual([research, research, verify]);
  });

  it('rejects multiple active steps without accepting them as progress', async () => {
    const { target, service } = setup({
      id: 'unused',
      async generate() {
        throw new Error('unused');
      }
    });
    const submitted = await service.submit(
      {
        idempotencyKey: 'one-active-step',
        prompt: 'task',
        tools: ['agent.plan']
      },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    try {
      await expect(
        target.invokeTool(
          'agent.plan',
          {
            steps: [
              { text: 'research', status: 'in_progress' },
              { text: 'write', status: 'in_progress' }
            ]
          },
          submitted.run
        )
      ).rejects.toThrow('one in_progress');
    } finally {
      await target.close();
    }
  });

  it('does not make a new request complete an unfinished historical plan', async () => {
    const ledger = new InMemoryRunStore();
    vi.spyOn(ledger, 'revalidateSessionRun').mockResolvedValue({ ok: true });
    const { store, service } = setup(
      {
        id: 'new-request',
        async generate(request) {
          expect(
            request.transcript.some((entry) => entry.content.includes('Historical task progress'))
          ).toBe(true);
          expect(request.transcript.at(-1)?.content).toBe('Answer a different question');
          return {
            content: null,
            toolCalls: [
              {
                id: 'finish-new',
                name: 'agent.finish',
                arguments: '{"status":"completed","summary":"Answer to the new question"}'
              }
            ]
          };
        }
      },
      ledger
    );
    const submitted = await service.submit(
      {
        idempotencyKey: 'new-request',
        prompt: 'Answer a different question',
        tools: ['agent.plan', 'agent.finish']
      },
      {
        principal,
        sessionContext: {
          sessionId: 'session',
          sourceInputSeq: 1,
          policyRevision: 1,
          digest: 'test',
          sections: [
            {
              role: 'notice',
              inputId: null,
              text: JSON.stringify({
                traceReference: 'old-plan',
                historicalPlan: {
                  runId: 'old',
                  callId: 'plan',
                  steps: [{ text: 'Unfinished old work', status: 'in_progress' }]
                }
              })
            }
          ]
        }
      }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    await service.dispatchAll();
    const result = await store.getRun(submitted.run.id);
    expect(result).toMatchObject({ status: 'succeeded', output: 'Answer to the new question' });
    expect(result?.driverState).not.toHaveProperty('plan');
  });

  it('requires a committed finish even when the model stops without making a plan', async () => {
    let turn = 0;
    const { store, service } = setup({
      id: 'finish-test',
      async generate() {
        if (turn++ === 0) return { content: 'I will now do the work.', toolCalls: [] };
        return {
          content: null,
          toolCalls: [
            {
              id: 'finish',
              name: 'agent.finish',
              arguments: '{"status":"completed","summary":"Verified result"}'
            }
          ]
        };
      }
    });
    const submitted = await service.submit(
      { idempotencyKey: 'finish-without-plan', prompt: 'answer', tools: ['agent.finish'] },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    await service.dispatchAll();
    expect(await store.getRun(submitted.run.id)).toMatchObject({
      status: 'succeeded',
      output: 'Verified result'
    });
    expect(turn).toBe(2);
  });
  it('refuses false completion of an unfinished plan and records an explicit blocker as failure', async () => {
    let turn = 0;
    const { store, service } = setup({
      id: 'finish-blocked',
      async generate() {
        const responses = [
          {
            content: null,
            toolCalls: [
              {
                id: 'plan',
                name: 'agent.plan',
                arguments: '{"steps":[{"text":"Write file","status":"pending"}]}'
              }
            ]
          },
          {
            content: null,
            toolCalls: [
              {
                id: 'finish1',
                name: 'agent.finish',
                arguments: '{"status":"completed","summary":"Done"}'
              }
            ]
          },
          {
            content: null,
            toolCalls: [
              {
                id: 'finish2',
                name: 'agent.finish',
                arguments:
                  '{"status":"blocked","summary":"Required write capability is unavailable"}'
              }
            ]
          }
        ];
        const response = responses[turn++];
        if (!response) throw new Error('unexpected extra model call');
        return response;
      }
    });
    const submitted = await service.submit(
      {
        idempotencyKey: 'finish-blocked-plan',
        prompt: 'write',
        tools: ['agent.plan', 'agent.finish']
      },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    await service.dispatchAll();
    expect(await store.getRun(submitted.run.id)).toMatchObject({
      status: 'failed',
      failure: { code: 'task_blocked', message: 'Required write capability is unavailable' }
    });
    expect(
      (await store.listCalls(submitted.run.id))
        .filter((c) => c.capabilityId === 'agent.finish')
        .map((c) => c.status)
    ).toEqual(['failed', 'succeeded']);
  });

  it('rebuilds toolIndex, capabilityCache and invokeTool lookup when an owned tool disposes', async () => {
    const disposeCallbacks: Array<() => void> = [];
    const { store, service, target } = setup(
      {
        id: 'dispose-index',
        async generate() {
          return { content: 'done', toolCalls: [] };
        }
      },
      new InMemoryRunStore(),
      {
        coreToolIds: [],
        contributions: [
          {
            id: 'fixture.disposable',
            description: 'Disposable tool',
            sideEffect: 'none',
            schema: z.strictObject({ value: z.string() }),
            lifecycle: {
              active: true,
              onDispose(callback: () => void) {
                disposeCallbacks.push(callback);
                return () => {};
              }
            },
            async run(input) {
              return { echoed: input['value'] };
            }
          }
        ]
      }
    );
    try {
      const submitted = await service.submit(
        { idempotencyKey: 'dispose-tool', prompt: 'run', tools: ['fixture.disposable'] },
        { principal }
      );
      if (submitted.outcome !== 'created') throw new Error('submit failed');
      const run = (await store.getRun(submitted.run.id))!;
      expect(target.canExecute('fixture.disposable')).toBe(true);
      const capability = target.describeCapability('fixture.disposable')!;
      expect(capability.id).toBe('fixture.disposable');
      (capability.inputSchema as Record<string, unknown>)['tampered'] = true;
      expect(
        (target.describeCapability('fixture.disposable')!.inputSchema as Record<string, unknown>)[
          'tampered'
        ]
      ).toBeUndefined();
      expect(target.toolSpecs().map((spec) => spec.id)).toContain('fixture.disposable');
      await expect(target.invokeTool('fixture.disposable', { value: 'ok' }, run)).resolves.toEqual({
        echoed: 'ok'
      });

      for (const dispose of disposeCallbacks) dispose();

      expect(target.canExecute('fixture.disposable')).toBe(false);
      expect(target.describeCapability('fixture.disposable')).toBeNull();
      expect(target.toolSpecs().map((spec) => spec.id)).not.toContain('fixture.disposable');
      await expect(target.invokeTool('fixture.disposable', { value: 'ok' }, run)).rejects.toThrow(
        'native_tool_not_found:fixture.disposable'
      );
    } finally {
      await target.close();
    }
  });
});
