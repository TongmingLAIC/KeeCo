import { describe, expect, it, vi } from 'vitest';
import type { RunStore, RunToolEvidence } from '@keeco/agent-runtime';
import { memoryMaterialDigest, type ResourceMemoryMaterials } from '@keeco/memory';
import { coreMemoryRunEvidenceAuthorizer, NativeAgentTools } from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';

async function fixture(encoding: 'text' | 'stored-json' = 'stored-json') {
  const { run } = await evidenceFixture();
  run.status = 'running';
  run.leaseGeneration = 1;
  run.binding = {
    ...run.binding!,
    tools: [
      ...run.binding!.tools,
      {
        capability: 'agent.result',
        capabilityVersion: '1.0.0',
        plugin: null,
        operations: []
      }
    ]
  };
  const text = `  原始记忆\n${'🙂多行\n'.repeat(24000)}尾部  `;
  const materials: ResourceMemoryMaterials = {
    format: 'keeco.resource-memory.v1',
    scope: {
      kind: 'resource',
      tenantId: 'tenant',
      userId: 'owner',
      sessionId: run.input.sessionContext!.sessionId
    },
    trust: 'reference',
    materials: [
      {
        source: {
          provider: 'replacement',
          resourceType: 'user',
          id: 'owner',
          part: 'text',
          revision: '2',
          digest: memoryMaterialDigest(text)
        },
        label: 'original',
        visibility: 'resource',
        form: 'original',
        mediaType: 'text/plain',
        text
      }
    ]
  };
  const evidence: RunToolEvidence = {
    callId: 'tool:canonical',
    tool: 'memory.read',
    arguments: { content: '{}', encoding: 'recorded-json' },
    result: {
      content:
        encoding === 'text'
          ? JSON.stringify(materials)
          : JSON.stringify({ text: JSON.stringify(materials) }),
      encoding
    }
  };
  const memory = { readMaterials: vi.fn(async () => structuredClone(materials)) };
  const runs = {
    getRun: vi.fn(async () => structuredClone(run)),
    readToolEvidence: vi.fn(async (): Promise<RunToolEvidence | null> => structuredClone(evidence)),
    revalidateSessionRun: vi.fn(
      async (): Promise<{ ok: true } | { ok: false; reason: string; message: string }> => ({
        ok: true
      })
    )
  };
  const owner = coreMemoryRunEvidenceAuthorizer(memory, runs);
  return { run, materials, memory, runs, evidence, owner };
}

describe('current Run core memory receipt authorization', () => {
  it('keeps authorized conversation receipts after an update without serving them as current memory', async () => {
    const f = await fixture();
    const memory = {
      readMaterials: f.memory.readMaterials,
      authorizeHistory: vi.fn(async () => true)
    };
    memory.readMaterials.mockResolvedValue({ ...f.materials, materials: [] });
    const history = coreMemoryRunEvidenceAuthorizer(memory, f.runs, undefined, true);
    await expect(history.authorize(f.run, f.evidence)).resolves.toBeUndefined();
    expect(memory.authorizeHistory).toHaveBeenCalledTimes(2);
    await expect(
      coreMemoryRunEvidenceAuthorizer(memory, f.runs).authorize(f.run, f.evidence)
    ).rejects.toThrow('source_changed_or_denied');
    memory.authorizeHistory.mockResolvedValue(false);
    await expect(history.authorize(f.run, f.evidence)).rejects.toThrow('source_denied');
  });
  it('supports standalone memory with the current principal and no fabricated Session', async () => {
    const f = await fixture('text');
    delete f.run.input.sessionContext;
    const current = { ...f.materials, scope: { ...f.materials.scope, sessionId: null } };
    f.memory.readMaterials.mockResolvedValue(current);
    const evidence = {
      ...f.evidence,
      result: { content: JSON.stringify(current), encoding: 'text' as const }
    };
    f.runs.readToolEvidence.mockResolvedValue(evidence);
    await expect(f.owner.authorize(f.run, evidence)).resolves.toBeUndefined();
    expect(f.runs.revalidateSessionRun).not.toHaveBeenCalled();
    expect(f.memory.readMaterials).toHaveBeenCalledWith({
      runId: f.run.id,
      tenantId: 'tenant',
      userId: 'owner',
      sessionId: null
    });
  });

  it('rechecks legacy context ownership instead of treating the reference as a Session ID', async () => {
    const f = await fixture('text');
    delete f.run.input.sessionContext;
    f.run.input.context = { kind: 'collaboration', id: 'outer', digest: 'sealed' };
    const contexts = {
      getOuterRun: vi.fn(async () => ({
        tenantId: f.run.tenantId,
        workspaceId: f.run.workspaceId,
        principal: {
          subjectKind: 'user' as const,
          subjectId: 'owner',
          source: 'http-session' as const
        },
        collaborationId: f.materials.scope.sessionId!
      }))
    };
    const owner = coreMemoryRunEvidenceAuthorizer(f.memory, f.runs, contexts);
    await owner.authorize(f.run, f.evidence);
    expect(contexts.getOuterRun).toHaveBeenCalledWith('outer');
    contexts.getOuterRun.mockResolvedValue({
      tenantId: 'foreign',
      workspaceId: f.run.workspaceId,
      principal: { subjectKind: 'user', subjectId: 'owner', source: 'http-session' },
      collaborationId: f.materials.scope.sessionId!
    });
    await expect(owner.authorize(f.run, f.evidence)).rejects.toThrow('owner mismatch');
  });

  it('requires current Session revalidation even when material bytes are unchanged', async () => {
    const f = await fixture();
    const owner = coreMemoryRunEvidenceAuthorizer(f.memory, {
      getRun: f.runs.getRun,
      readToolEvidence: f.runs.readToolEvidence
    });
    await expect(owner.authorize(f.run, f.evidence)).rejects.toThrow(
      'session_authorization_revoked'
    );
    expect(f.memory.readMaterials).not.toHaveBeenCalled();
  });

  it.each(['text', 'stored-json'] as const)(
    'preserves complete %s receipt bytes and sealed Session scope',
    async (encoding) => {
      const f = await fixture(encoding);
      const target = new NativeAgentTools({
        store: f.runs as unknown as RunStore,
        memory: () => f.memory
      });
      try {
        const result = await target.invokeTool(
          'agent.result',
          { callId: 'alias', maxCharacters: f.evidence.result.content.length },
          f.run
        );
        expect(result['content']).toBe(f.evidence.result.content);
        expect(result['totalCharacters']).toBeGreaterThan(96000);
        expect(result['encoding']).toBe(encoding);
        expect(f.runs.readToolEvidence).toHaveBeenLastCalledWith(f.run.id, 'tool:canonical');
        expect(f.memory.readMaterials).toHaveBeenCalledTimes(2);
        expect(f.memory.readMaterials).toHaveBeenCalledWith({
          runId: f.run.id,
          tenantId: 'tenant',
          userId: 'owner',
          sessionId: f.run.input.sessionContext!.sessionId,
          signal: expect.any(AbortSignal)
        });
      } finally {
        await target.close();
      }
    }
  );

  it.each(['principal', 'binding', 'session', 'generation', 'status', 'reference'] as const)(
    'rejects changed Run %s before reading memory',
    async (kind) => {
      const f = await fixture();
      const current = structuredClone(f.run);
      if (kind === 'principal')
        current.input.principal = {
          ...current.input.principal!,
          subject: { kind: 'user', id: 'other' }
        };
      if (kind === 'binding') current.binding = { ...current.binding!, tools: [] };
      if (kind === 'session') current.input.sessionContext!.sessionId = 'other';
      if (kind === 'generation') current.leaseGeneration++;
      if (kind === 'status') current.status = 'canceled';
      if (kind === 'reference')
        current.input.context = { kind: 'collaboration', id: 'other', digest: 'sealed' };
      f.runs.getRun.mockResolvedValue(current);
      await expect(f.owner.authorize(f.run, f.evidence)).rejects.toThrow('context_changed');
      expect(f.memory.readMaterials).not.toHaveBeenCalled();
    }
  );

  it.each(['revision', 'body', 'visibility', 'missing', 'scope', 'denied'] as const)(
    'rejects current source %s drift',
    async (kind) => {
      const f = await fixture();
      const material = f.materials.materials[0]!;
      if (kind === 'denied')
        f.memory.readMaterials.mockRejectedValue(new Error('memory_access_denied'));
      else
        f.memory.readMaterials.mockResolvedValue({
          ...f.materials,
          ...(kind === 'scope' ? { scope: { ...f.materials.scope, userId: 'other' } } : {}),
          materials:
            kind === 'missing'
              ? []
              : [
                  {
                    ...material,
                    ...(kind === 'revision'
                      ? { source: { ...material.source, revision: '3' } }
                      : {}),
                    ...(kind === 'body'
                      ? {
                          text: 'new',
                          source: { ...material.source, digest: memoryMaterialDigest('new') }
                        }
                      : {}),
                    ...(kind === 'visibility' ? { visibility: 'private' } : {})
                  }
                ]
        });
      await expect(f.owner.authorize(f.run, f.evidence)).rejects.toThrow(
        kind === 'denied'
          ? 'memory_access_denied'
          : kind === 'scope'
            ? 'scope mismatch'
            : 'source_changed_or_denied'
      );
    }
  );

  it.each(['erase', 'replace', 'membership', 'source', 'run', 'cancel'] as const)(
    'detects concurrent %s changes before returning',
    async (kind) => {
      const f = await fixture();
      const controller = new AbortController();
      f.runs.readToolEvidence.mockImplementationOnce(async () => {
        if (kind === 'erase') return null;
        if (kind === 'replace') return { ...f.evidence, arguments: null };
        if (kind === 'membership')
          f.runs.revalidateSessionRun.mockResolvedValue({
            ok: false,
            reason: 'revoked',
            message: 'revoked'
          });
        if (kind === 'source')
          f.memory.readMaterials.mockResolvedValue({ ...f.materials, materials: [] });
        if (kind === 'run') f.runs.getRun.mockResolvedValue({ ...f.run, status: 'canceled' });
        if (kind === 'cancel') controller.abort(new Error('canceled'));
        return f.evidence;
      });
      await expect(f.owner.authorize(f.run, f.evidence, controller.signal)).rejects.toThrow(
        kind === 'erase' || kind === 'replace'
          ? 'changed_or_unavailable'
          : kind === 'membership'
            ? 'session_authorization_revoked'
            : kind === 'source'
              ? 'source_changed_or_denied'
              : kind === 'run'
                ? 'context_changed'
                : 'canceled'
      );
    }
  );

  it.each(['result', 'arguments'] as const)(
    'revalidates every %s page even with a valid digest',
    async (part) => {
      const f = await fixture();
      const target = new NativeAgentTools({
        store: f.runs as unknown as RunStore,
        memory: () => f.memory
      });
      try {
        const first = await target.invokeTool(
          'agent.result',
          { callId: 'alias', part, maxCharacters: 1 },
          f.run
        );
        const second = await target.invokeTool(
          'agent.result',
          {
            callId: 'tool:canonical',
            part,
            offset: 1,
            maxCharacters: first['totalCharacters'],
            expectedDigest: first['contentDigest']
          },
          f.run
        );
        expect(`${first['content']}${second['content']}`).toBe(f.evidence[part]!.content);
        f.memory.readMaterials.mockRejectedValue(new Error('memory_access_denied'));
        await expect(
          target.invokeTool(
            'agent.result',
            { callId: 'tool:canonical', part, offset: 1, expectedDigest: first['contentDigest'] },
            f.run
          )
        ).rejects.toThrow('memory_access_denied');
      } finally {
        await target.close();
      }
    }
  );

  it.each([
    { content: 'unversioned legacy memory', encoding: 'text' as const },
    { content: '{', encoding: 'stored-json' as const },
    { content: '{"text":"","extra":"unauthorized"}', encoding: 'stored-json' as const },
    { content: '{"text":42}', encoding: 'stored-json' as const }
  ])('rejects unsupported receipts without fallback: $content', async (result) => {
    const f = await fixture();
    await expect(f.owner.authorize(f.run, { ...f.evidence, result })).rejects.toThrow(
      'unsupported'
    );
    expect(f.memory.readMaterials).not.toHaveBeenCalled();
  });

  it('checks empty receipts against the current authorized empty collection', async () => {
    const f = await fixture('text');
    const empty = { ...f.evidence, result: { content: '', encoding: 'text' as const } };
    f.runs.readToolEvidence.mockResolvedValue(empty);
    f.memory.readMaterials.mockResolvedValue({ ...f.materials, materials: [] });
    await expect(f.owner.authorize(f.run, empty)).resolves.toBeUndefined();
    f.memory.readMaterials.mockResolvedValue(f.materials);
    await expect(f.owner.authorize(f.run, empty)).rejects.toThrow('source_changed_or_denied');
  });

  it('fails closed when the domain owner or canonical ledger port is unavailable', async () => {
    const f = await fixture();
    const target = new NativeAgentTools({ store: f.runs as unknown as RunStore });
    try {
      await expect(target.invokeTool('agent.result', { callId: 'alias' }, f.run)).rejects.toThrow(
        'resource_evidence_unavailable'
      );
    } finally {
      await target.close();
    }
    const owner = coreMemoryRunEvidenceAuthorizer(f.memory, {
      getRun: f.runs.getRun,
      revalidateSessionRun: f.runs.revalidateSessionRun
    });
    await expect(owner.authorize(f.run, f.evidence)).rejects.toThrow('context_required');
    expect(f.memory.readMaterials).not.toHaveBeenCalled();
  });
});
