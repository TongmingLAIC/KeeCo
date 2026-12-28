import { Context } from '@keeco/cordis';
import { describe, expect, it, vi } from 'vitest';
import {
  agentContextPlugin,
  AgentContextService,
  agentContextConfigSchema
} from '@keeco/agent-context';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  buildExecutionBinding,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { memoryMaterialDigest, type ResourceMemoryMaterials } from '@keeco/memory';
import {
  agentMemoryContributor,
  readAgentMemory,
  type AgentMemoryContexts,
  type AgentMemorySource
} from '@keeco/plugins/memory';

const principal: ExecutionPrincipal = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  subject: { kind: 'user', id: 'user' },
  source: 'http-session',
  delegatedBy: null
};
const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
function memory() {
  const state = { revision: '2', allowed: true };
  const source: AgentMemorySource = {
    readMaterials: vi.fn(
      async ({ tenantId, userId, sessionId }): Promise<ResourceMemoryMaterials> => {
        if (!state.allowed) throw new Error('membership revoked');
        return {
          format: 'keeco.resource-memory.v1',
          scope: { kind: 'resource', tenantId, userId, sessionId },
          trust: 'reference',
          materials: [
            {
              source: {
                provider: 'replacement',
                resourceType: 'user',
                id: userId,
                part: 'text',
                revision: state.revision,
                digest: memoryMaterialDigest('original memory')
              },
              label: 'user',
              text: 'original memory',
              mediaType: 'text/plain',
              form: 'original',
              visibility: 'resource'
            }
          ]
        };
      }
    )
  };
  return { source, state };
}
const contexts: AgentMemoryContexts = {
  getOuterRun: vi.fn<AgentMemoryContexts['getOuterRun']>(async () => ({
    ...scope,
    collaborationId: 'space',
    principal: { subjectKind: 'user', subjectId: 'user', source: 'http-session' }
  }))
};

describe('native memory context authority', () => {
  it.each(['revision', 'removed', 'revoked'] as const)(
    'refreshes current content for %s while preserving authorization',
    async (change) => {
      const { source, state } = memory();
      const composer = new AgentContextService(new Context(), agentContextConfigSchema.parse({}));
      const contributor = agentMemoryContributor(source);
      let reads = 0;
      composer.addContributor({
        ...contributor,
        async contribute(request) {
          const original = await contributor.contribute(request);
          if (++reads === 1) {
            if (change === 'revision') state.revision = '3';
            else if (change === 'revoked') state.allowed = false;
            else {
              const previous = source.readMaterials;
              source.readMaterials = async (request) => ({
                ...(await previous(request)),
                materials: []
              });
            }
          }
          return original;
        }
      });
      try {
        const work = composer.assembleReferences({ runId: 'run', principal, scope });
        if (change === 'revision') {
          expect(JSON.parse((await work).references[0]!.content).materials[0].source.revision).toBe(
            '2'
          );
          expect(reads).toBe(1);
        } else if (change === 'removed') {
          expect((await work).references[0]!.content).toBe('');
          expect(reads).toBe(2);
        } else {
          await expect(work).rejects.toThrow();
          expect(reads).toBe(1);
        }
      } finally {
        composer.release();
      }
    }
  );
  it('validates an empty authorized collection but rejects a newly populated collection', async () => {
    const { source } = memory();
    const read = source.readMaterials;
    source.readMaterials = async (request) => ({ ...(await read(request)), materials: [] });
    const contributor = agentMemoryContributor(source);
    const request = { principal, scope, runId: 'run' };
    expect(await contributor.contribute(request)).toBeNull();
    await expect(contributor.validate!(request, '')).resolves.toBeUndefined();
    source.readMaterials = read;
    await expect(contributor.validate!(request, '')).rejects.toThrow('core_memory_changed');
  });

  it('accepts a replacement provider while preserving resource ownership, version and text', async () => {
    const { source } = memory();
    const result = JSON.parse((await readAgentMemory(source, { principal, scope }))!);
    expect(result.scope).toEqual({
      kind: 'resource',
      tenantId: 'tenant',
      userId: 'user',
      sessionId: null
    });
    expect(result.materials[0]).toMatchObject({
      text: 'original memory',
      source: { provider: 'replacement', revision: '2' }
    });
  });

  it('uses the canonical Session authority for a Session run', async () => {
    const { source } = memory();
    await readAgentMemory(source, { principal, scope, sessionId: 'session-1' });
    expect(source.readMaterials).toHaveBeenCalledWith({
      tenantId: 'tenant',
      userId: 'user',
      sessionId: 'session-1'
    });
  });

  it('resolves an authorized outer run to its collaboration', async () => {
    const { source } = memory();
    await readAgentMemory(
      source,
      { principal, scope, reference: { kind: 'collaboration', id: 'outer-run', digest: 'sealed' } },
      contexts
    );
    expect(contexts.getOuterRun).toHaveBeenCalledWith('outer-run');
    expect(source.readMaterials).toHaveBeenCalledWith({
      tenantId: 'tenant',
      userId: 'user',
      sessionId: 'space'
    });
  });

  it('refuses a foreign outer run without reading memory', async () => {
    const { source } = memory();
    await expect(
      readAgentMemory(
        source,
        {
          principal,
          scope,
          reference: { kind: 'collaboration', id: 'foreign', digest: 'sealed' }
        },
        {
          async getOuterRun() {
            return { ...scope, tenantId: 'foreign', collaborationId: 'space', principal: null };
          }
        }
      )
    ).rejects.toThrow('记忆上下文所有者不匹配。');
    expect(source.readMaterials).not.toHaveBeenCalled();
  });

  it('refuses scope substitution and propagates revocation without fallback', async () => {
    const { source, state } = memory();
    const read = source.readMaterials;
    source.readMaterials = async (request) => ({
      ...(await read(request)),
      scope: { kind: 'resource', tenantId: 'foreign', userId: 'user', sessionId: null }
    });
    await expect(readAgentMemory(source, { principal, scope })).rejects.toThrow(
      '记忆材料作用域不匹配。'
    );
    state.allowed = false;
    await expect(readAgentMemory(source, { principal, scope })).rejects.toThrow(
      'membership revoked'
    );
  });

  it('ignores same-text revisions while rejecting changed audience and forged stored material', async () => {
    const { source, state } = memory();
    const contributor = agentMemoryContributor(source);
    const request = { principal, scope, runId: 'run' };
    const original = (await contributor.contribute(request))!;
    await expect(contributor.validate!(request, original)).resolves.toBeUndefined();
    state.revision = '3';
    await expect(contributor.validate!(request, original)).resolves.toBeUndefined();
    state.revision = '2';
    await expect(
      contributor.validate!({ ...request, sessionId: 'another' }, original)
    ).rejects.toThrow('core_memory_changed');
    await expect(
      contributor.validate!(request, original.replace('original memory', 'forged'))
    ).rejects.toThrow('memory_material_integrity_invalid');
  });

  it('does not return material after cancellation', async () => {
    const { source } = memory();
    const controller = new AbortController();
    const read = source.readMaterials;
    source.readMaterials = async (request) => {
      const result = await read(request);
      controller.abort();
      return result;
    };
    await expect(
      readAgentMemory(source, { principal, scope, signal: controller.signal })
    ).rejects.toThrow();
  });

  it.each(['digest', 'duplicate'] as const)(
    'rejects a replacement provider with invalid %s',
    async (kind) => {
      const { source } = memory();
      const read = source.readMaterials;
      source.readMaterials = async (request) => {
        const value = await read(request);
        const first = value.materials[0]!;
        return {
          ...value,
          materials:
            kind === 'duplicate' ? [first, first] : [{ ...first, text: 'changed without digest' }]
        };
      };
      await expect(readAgentMemory(source, { principal, scope })).rejects.toThrow(
        'memory_material_integrity_invalid'
      );
    }
  );

  it.each(['revision', 'revocation'] as const)(
    'rechecks %s before a resumed queued call can reach the model',
    async (change) => {
      const ctx = new Context();
      const fiber = ctx.plugin(agentContextPlugin, {});
      await fiber;
      const { source, state } = memory();
      ctx.agentContext.addContributor(agentMemoryContributor(source));
      const store = new InMemoryRunStore();
      const generate = vi.fn(async () => ({ content: 'never', toolCalls: [] }));
      const options = {
        store,
        authority: 'test',
        resolver: {
          async resolveForSubmission() {
            return {
              ok: true as const,
              binding: buildExecutionBinding({
                principal,
                agent: null,
                model: null,
                tools: [],
                skills: [],
                budget: { maxCalls: null, maxAttemptsPerCall: null, runDeadlineMs: null },
                targetRequirements: {
                  networkPolicy: null,
                  deploymentTarget: null,
                  sandboxProvider: null
                },
                compilerVersion: 'memory-test'
              })
            };
          }
        },
        revalidator: {
          async revalidateForDispatch() {
            return { ok: true as const };
          }
        },
        scope,
        context: ctx.agentContext,
        targets: [new LocalTrustedTarget({ id: 'test', generate }, [])]
      };
      try {
        const submitted = await new AgentRunService(options).submit(
          { idempotencyKey: change, prompt: 'task' },
          { principal }
        );
        if (submitted.outcome === 'refused') throw new Error(submitted.reason);
        expect((await store.listCalls(submitted.run.id))[0]?.input.context).toHaveProperty(
          'pack.version',
          'context-pack-v1'
        );
        if (change === 'revision') state.revision = '3';
        else state.allowed = false;
        await new AgentRunService(options).dispatchAll();
        if (change === 'revision') {
          expect(
            generate,
            JSON.stringify((await store.listCalls(submitted.run.id))[0]?.error)
          ).toHaveBeenCalled();
          expect((await store.listCalls(submitted.run.id))[0]?.status).toBe('succeeded');
        } else {
          expect(generate).not.toHaveBeenCalled();
          expect((await store.listCalls(submitted.run.id))[0]?.status).toBe('failed');
        }
      } finally {
        await fiber.dispose();
      }
    }
  );
});
