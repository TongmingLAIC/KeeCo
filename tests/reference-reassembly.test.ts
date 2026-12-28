import { Context } from '@keeco/cordis';
import { describe, expect, it, vi } from 'vitest';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import {
  ReferenceMaterialChangedError,
  createReferenceAssembly,
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  buildExecutionBinding,
  type AgentReferenceComposer,
  type ModelGenerateRequest
} from '@keeco/agent-runtime';
import { registerGenerationContextEntries } from '@keeco/execution-plane';
import { renderContextSections, type SystemPrompt } from '@keeco/harness/runtime/context';
import { preparedGeneration } from './fixtures/dsh-run-path/helpers.js';

const principal = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  subject: { kind: 'user' as const, id: 'owner' },
  source: 'http-session' as const,
  delegatedBy: null
};
const facts = { runId: 'run', principal, scope: { tenantId: 'tenant', workspaceId: 'workspace' } };
const history = [
  { role: 'user' as const, content: 'Keep the original request' },
  {
    role: 'assistant' as const,
    content: '',
    toolCalls: [{ id: 'done', name: 'effect', arguments: '{}' }]
  },
  {
    role: 'tool' as const,
    toolCallId: 'done',
    toolName: 'effect',
    content: 'Complete immutable result'
  }
];
function setup(replacement?: AgentReferenceComposer, timeout = 1000) {
  return new AgentContextService(
    new Context(),
    agentContextConfigSchema.parse({ contributorTimeoutMs: timeout }),
    replacement
  );
}

describe('pre-adoption reference reassembly', () => {
  it.each(['registry', 'replacement'] as const)(
    're-reads the whole authorized draft with %s while preserving input',
    async (mode) => {
      let current = 'old';
      const read = vi.fn(async () => current);
      const validate = vi.fn(async (_request: unknown, content: string) => {
        if (content === 'old') {
          current = 'corrected';
          throw new ReferenceMaterialChangedError('memory');
        }
      });
      const other = vi.fn(async () => 'independent');
      const composer = setup(
        mode === 'replacement'
          ? {
              assembleReferences: async (request) =>
                createReferenceAssembly(request, [
                  { id: 'memory', version: '1', content: await read() },
                  { id: 'other', version: '1', content: await other() }
                ]),
              validateReferences: async (request, assembly) =>
                validate(request, assembly.references[0]!.content)
            }
          : undefined
      );
      if (mode === 'registry') {
        composer.addContributor({ id: 'memory', version: '1', contribute: read, validate });
        composer.addContributor({ id: 'other', version: '1', contribute: other });
      }
      try {
        const result = await composer.assemble({ ...facts, iteration: 1, transcript: history });
        expect(read).toHaveBeenCalledTimes(2);
        expect(other).toHaveBeenCalledTimes(2);
        expect(result.references!.references[0]!.content).toBe('corrected');
        expect(result.transcript.slice(2)).toEqual(history);
        expect(JSON.stringify(result.transcript)).not.toContain('"content":"old"');
        // Dispatch validation remains read-only and does not silently refresh adopted input.
        validate.mockRejectedValueOnce(new ReferenceMaterialChangedError('memory'));
        await expect(composer.validateReferences(facts, result.references!)).rejects.toBeInstanceOf(
          ReferenceMaterialChangedError
        );
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        composer.release();
      }
    }
  );

  it('rejects the same invalid source draft again even if another source changes', async () => {
    const composer = setup();
    const read = vi.fn(async () => 'stale');
    let unrelated = 0;
    composer.addContributor({
      id: 'memory',
      version: '1',
      contribute: read,
      async validate() {
        throw new ReferenceMaterialChangedError('memory');
      }
    });
    composer.addContributor({
      id: 'other',
      version: '1',
      contribute: async () => String(unrelated++)
    });
    try {
      await expect(composer.assembleReferences(facts)).rejects.toThrow('reassembly_stalled');
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      composer.release();
    }
  });

  it.each(['revoked', 'forged-hint', 'retrieval-failure', 'withdrawn'] as const)(
    'does not recover %s',
    async (reason) => {
      const composer = setup();
      let remove = () => {};
      const read = vi.fn(async () => {
        if (reason === 'retrieval-failure') throw new ReferenceMaterialChangedError('memory');
        return 'original';
      });
      remove = composer.addContributor({
        id: 'memory',
        version: '1',
        contribute: read,
        async validate() {
          if (reason === 'revoked') throw new Error('source_revoked');
          if (reason === 'withdrawn') remove();
          throw new ReferenceMaterialChangedError(reason === 'forged-hint' ? 'other' : 'memory');
        }
      });
      try {
        await expect(composer.assembleReferences(facts)).rejects.toThrow();
        expect(read).toHaveBeenCalledOnce();
      } finally {
        composer.release();
      }
    }
  );

  it('waits for parallel validations and gives revocation priority over a revision change', async () => {
    const composer = setup();
    const read = vi.fn(async () => 'draft');
    composer.addContributor({
      id: 'memory',
      version: '1',
      contribute: read,
      async validate() {
        throw new ReferenceMaterialChangedError('memory');
      }
    });
    composer.addContributor({
      id: 'access',
      version: '1',
      contribute: read,
      async validate() {
        await new Promise<void>((resolve) => setImmediate(resolve));
        throw new Error('source_revoked');
      }
    });
    try {
      await expect(composer.assembleReferences(facts)).rejects.toThrow('source_revoked');
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      composer.release();
    }
  });

  it.each(['timeout', 'cancel'] as const)(
    'keeps one deadline and responds to %s across changing drafts',
    async (reason) => {
      const composer = setup(undefined, 30);
      const controller = new AbortController();
      let revision = 0;
      composer.addContributor({
        id: 'memory',
        version: '1',
        contribute: async () => String(++revision),
        async validate() {
          if (reason === 'cancel' && revision === 2) controller.abort(new Error('cancelled'));
          throw new ReferenceMaterialChangedError('memory');
        }
      });
      try {
        await expect(
          composer.assembleReferences({ ...facts, signal: controller.signal })
        ).rejects.toThrow(reason === 'timeout' ? '上下文组装超时。' : 'cancelled');
        expect(revision).toBeGreaterThan(1);
      } finally {
        composer.release();
      }
    }
  );

  it('uses the same refresh boundary for native prompt assembly and still refuses later drift', async () => {
    const { host, generation } = await preparedGeneration('reference-reassembly');
    const composer = setup();
    let revision = 'old';
    const read = vi.fn(async () => revision);
    composer.addContributor({
      id: 'memory',
      version: '1',
      contribute: read,
      async validate(_request, content) {
        if (revision === 'old') revision = 'current';
        if (content !== revision) throw new ReferenceMaterialChangedError('memory');
      }
    });
    const ctx = generation.internalContext();
    const dispose = registerGenerationContextEntries(ctx, [
      { kind: 'references', composer, requestFor: async () => facts, required: true }
    ]);
    try {
      const prompt = ctx.get('systemPrompt') as SystemPrompt;
      const assembly = await prompt.assemble();
      const text = renderContextSections(assembly)
        .map((part) => part.text)
        .join('\n');
      expect(text).toContain('current');
      expect(text).not.toContain('"content":"old"');
      expect(read).toHaveBeenCalledTimes(2);
      revision = 'later';
      await expect(assembly.validate!()).rejects.toBeInstanceOf(ReferenceMaterialChangedError);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      composer.release();
      await host.close();
    }
  });

  it('does not replay a completed tool while preparing a fresh second model input', async () => {
    const composer = setup();
    let revision = 1;
    composer.addContributor({
      id: 'memory',
      version: '1',
      contribute: async () => String(revision),
      async validate(_request, content) {
        if (revision === 1 || revision === 3) revision++;
        if (content !== String(revision)) throw new ReferenceMaterialChangedError('memory');
      }
    });
    const effect = vi.fn(async () => {
      revision = 3;
      return { result: 'done once' };
    });
    const generate = vi.fn(async (_request: ModelGenerateRequest) =>
      generate.mock.calls.length === 1
        ? { content: null, toolCalls: [{ id: 'effect-call', name: 'effect', arguments: '{}' }] }
        : { content: 'completed', toolCalls: [] }
    );
    const store = new InMemoryRunStore();
    const service = new AgentRunService({
      store,
      authority: 'test',
      scope: facts.scope,
      context: composer,
      resolver: {
        async resolveForSubmission() {
          return {
            ok: true as const,
            binding: buildExecutionBinding({
              principal,
              agent: null,
              model: null,
              tools: [
                { capability: 'effect', capabilityVersion: '1.0.0', plugin: null, operations: [] }
              ],
              skills: [],
              budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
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
          return { ok: true as const };
        }
      },
      targets: [
        new LocalTrustedTarget({ id: 'test', generate }, [
          { id: 'effect', version: '1.0.0', sideEffect: 'none', run: effect }
        ])
      ]
    });
    try {
      const submitted = await service.submit(
        { idempotencyKey: 'refresh', prompt: 'do the task', tools: ['effect'] },
        { principal }
      );
      if (submitted.outcome === 'refused') throw new Error(submitted.reason);
      await service.dispatchAll();
      expect(effect).toHaveBeenCalledOnce();
      expect(generate).toHaveBeenCalledTimes(2);
      expect(
        generate.mock.calls.map(([request]) => JSON.parse(request.transcript[0]!.content).content)
      ).toEqual(['2', '4']);
      expect((await store.getRun(submitted.run.id))!.status).toBe('succeeded');
      const calls = await store.listCalls(submitted.run.id);
      expect(calls.filter((call) => call.kind === 'tool')).toHaveLength(1);
      expect(calls.every((call) => call.status === 'succeeded')).toBe(true);
    } finally {
      composer.release();
    }
  });
});
