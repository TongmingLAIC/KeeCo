import { Context } from '@keeco/cordis';
import { describe, expect, it, vi } from 'vitest';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  createContextPackManifest,
  validateModelDispatch
} from '@keeco/agent-runtime';
import { nativeCurrentRunContext, nativeSessionHistoryContext } from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';

const principal = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  subject: { kind: 'user' as const, id: 'owner' },
  source: 'http-session' as const,
  delegatedBy: null
};
const request = {
  runId: 'run',
  principal,
  scope: { tenantId: 'tenant', workspaceId: 'workspace' },
  transcript: [{ role: 'user' as const, content: 'complete input' }]
};
const setup = (timeout = 1000) =>
  new AgentContextService(
    new Context(),
    agentContextConfigSchema.parse({ strategy: 'full', contributorTimeoutMs: timeout })
  );

describe('input authorization independent of context strategy', () => {
  it('rejects a policy registration added while validation was running', async () => {
    const composer = setup();
    composer.addInputGuard({
      id: 'first',
      version: '1',
      async validate() {
        composer.addInputGuard({ id: 'new', version: '1', async validate() {} });
      }
    });
    try {
      await expect(composer.validateInput(request)).rejects.toThrow('guard_changed');
    } finally {
      composer.release();
    }
  });
  it('checks full input and persists validator identities without changing the transcript', async () => {
    const composer = setup();
    const validate = vi.fn(async () => {});
    const remove = composer.addInputGuard({ id: 'domain', version: '1', validate });
    try {
      const assembled = await composer.assemble({ ...request, iteration: 0 });
      expect(assembled.transcript).toEqual(request.transcript);
      expect(assembled.inputValidators).toEqual([{ id: 'domain', version: '1' }]);
      expect(validate).toHaveBeenCalledOnce();
      remove();
      await expect(composer.validateInput(request, assembled.inputValidators)).rejects.toThrow(
        'guard_unavailable'
      );
      composer.addInputGuard({ id: 'domain', version: '2', validate });
      await expect(composer.validateInput(request, assembled.inputValidators)).rejects.toThrow(
        'guard_unavailable'
      );
    } finally {
      composer.release();
    }
  });
  it('does not let a replacement mutate input or ignore cancellation/withdrawal', async () => {
    const composer = setup(30);
    composer.addInputGuard({
      id: 'mutator',
      version: '1',
      async validate(value) {
        (value.transcript[0] as { content: string }).content = 'changed';
      }
    });
    const withdraw = composer.addInputGuard({
      id: 'pending',
      version: '1',
      async validate() {
        withdraw();
      }
    });
    await expect(composer.validateInput(request)).rejects.toThrow('withdrawn');
    expect(request.transcript[0]!.content).toBe('complete input');
    composer.addInputGuard({ id: 'hang', version: '1', validate: () => new Promise(() => {}) });
    await expect(composer.validateInput(request)).rejects.toThrow('上下文输入校验超时');
    composer.release();
  });
  it.each(['denied', 'removed', 'replacement'] as const)(
    'rechecks %s on resumed queued dispatch, before any model request',
    async (change) => {
      const composer = setup();
      let allowed = true;
      const remove = composer.addInputGuard({
        id: 'domain',
        version: '1',
        async validate() {
          if (!allowed) throw new Error('source_revoked');
        }
      });
      const store = new InMemoryRunStore();
      const generate = vi.fn(async () => ({ content: 'done', toolCalls: [] }));
      const options = {
        store,
        authority: 'test',
        scope: request.scope,
        context: composer,
        targets: [new LocalTrustedTarget({ id: 'test', generate }, [])]
      };
      try {
        const submitted = await new AgentRunService(options).submit(
          { idempotencyKey: change, prompt: 'task' },
          { principal }
        );
        if (submitted.outcome === 'refused') throw new Error(submitted.reason);
        expect((await store.listCalls(submitted.run.id))[0]!.input.context).toHaveProperty(
          'pack.inputValidators',
          [{ id: 'domain', version: '1' }]
        );
        if (change === 'denied') allowed = false;
        else remove();
        const resumed = new AgentRunService(
          change === 'replacement'
            ? { ...options, context: { assemble: (input) => composer.assemble(input) } }
            : options
        );
        await resumed.dispatchAll();
        expect(generate).not.toHaveBeenCalled();
        expect((await store.listCalls(submitted.run.id))[0]!.status).toBe('failed');
      } finally {
        composer.release();
      }
    }
  );
  it('rejects a model adapter with a required input guard but no dispatch hook', async () => {
    const pack = createContextPackManifest(request, {
      strategyVersion: 'full',
      inputValidators: [{ id: 'domain', version: '1' }]
    });
    await expect(
      validateModelDispatch({ transcript: request.transcript, tools: [], contextPack: pack })
    ).rejects.toThrow('validator_unavailable');
  });
  it.each(['current', 'historical'] as const)(
    'revalidates native %s full input immediately before dispatch',
    async (kind) => {
      const f = await evidenceFixture();
      f.run.status = 'running';
      const runs = {
        getRun: vi.fn(async () => structuredClone(f.run)),
        revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
      };
      const composer = setup();
      let allowed = true;
      composer.addInputGuard({
        id: 'domain',
        version: '1',
        async validate() {
          if (!allowed) throw new Error('source_revoked');
        }
      });
      try {
        const result =
          kind === 'historical'
            ? await nativeSessionHistoryContext(runs, composer).assemble({
                runId: f.run.id,
                snapshot: f.run.input.sessionContext!,
                tools: []
              })
            : await nativeCurrentRunContext(runs, () => composer).project(
                {
                  runId: f.run.id,
                  bindingDigest: f.run.binding!.closureDigest,
                  principal: {
                    tenantId: f.run.tenantId,
                    workspaceId: f.run.workspaceId,
                    subjectId: 'owner',
                    subjectKind: 'user'
                  }
                } as never,
                { transcript: request.transcript, tools: [] }
              );
        allowed = false;
        await expect(result.validate()).rejects.toThrow('source_revoked');
      } finally {
        composer.release();
      }
    }
  );
});
