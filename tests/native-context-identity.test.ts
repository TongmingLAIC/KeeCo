import { describe, expect, it, vi } from 'vitest';
import type { AgentRegistry } from '@keeco/harness/runtime/agent';
import { assembleContextFor } from '@keeco/harness/runtime/agent';
import type { SystemPrompt } from '@keeco/harness/runtime/context';
import { SessionId } from '@keeco/harness/runtime/session';
import { createReferenceAssembly } from '@keeco/agent-protocol';
import {
  nativeReferenceInstructions,
  registerReferenceComposer
} from '../packages/execution-plane/src/harness/context.js';
import {
  nativeReferenceRequest,
  registerReferenceContributor,
  measureAssembly
} from '@keeco/execution-plane';
import { preparedGeneration } from './fixtures/dsh-run-path/helpers.js';
import { evidenceFixture } from './fixtures/session-evidence.js';

async function fixture() {
  const { host, generation } = await preparedGeneration('native-context');
  const ctx = generation.internalContext();
  const agents = ctx.get('agents') as AgentRegistry;
  const first = await agents.create({ sessionId: SessionId('first') });
  const second = await agents.create({ sessionId: SessionId('second') });
  const { run } = await evidenceFixture();
  run.status = 'running';
  const other = structuredClone(run);
  other.id = 'other-run';
  other.input.principal = {
    ...other.input.principal!,
    subject: { kind: 'user', id: 'other-user' }
  };
  other.binding = { ...other.binding!, principal: other.input.principal };
  other.input.sessionContext!.sessionId = 'other-session';
  const runs = new Map([
    ['first', run],
    ['second', other]
  ]);
  const runFor = vi.fn(async ({ runtimeSessionId }: { runtimeSessionId: string | null }) => {
    const found = runtimeSessionId ? runs.get(runtimeSessionId) : undefined;
    if (!found) throw new Error('revoked');
    return found;
  });
  return {
    host,
    ctx,
    first,
    second,
    run,
    runs,
    runFor,
    requestFor: nativeReferenceRequest(runFor),
    prompt: ctx.get('systemPrompt') as SystemPrompt
  };
}

describe('native reference retrieval isolation', () => {
  it('selects only registered instruction text for the current live assembly and run', async () => {
    const h = await fixture();
    try {
      const source = { id: 'preferences', version: '1' };
      let key = 'known';
      const dispose = registerReferenceComposer(
        h.ctx,
        {
          async assembleReferences(request) {
            return createReferenceAssembly(request, [{ ...source, content: key }]);
          }
        },
        {
          requestFor: h.requestFor,
          instructions: {
            name: 'test-format',
            source,
            choices: { known: 'fixed' },
            select: (text) => text
          }
        }
      );
      const assemble = async () =>
        (await h.prompt.assemble(assembleContextFor(h.first.agent))).contexts;
      const first = await assemble();
      expect(nativeReferenceInstructions(first, h.run.id)).toEqual({
        name: 'test-format',
        text: 'fixed'
      });
      expect(nativeReferenceInstructions(first, 'other-run')).toBeUndefined();
      const replay = first.map((entry) => ({
        ...entry,
        evidence: structuredClone(entry.evidence)
      }));
      expect(nativeReferenceInstructions(replay, h.run.id)).toBeUndefined();
      key = 'constructor';
      expect(nativeReferenceInstructions(await assemble(), h.run.id)).toBeUndefined();
      dispose();
      expect(nativeReferenceInstructions(await assemble(), h.run.id)).toBeUndefined();
    } finally {
      await h.host.close();
    }
  });

  it('retrieves concurrently for the sealed Run and never serves another Run or an old reference', async () => {
    const h = await fixture();
    try {
      const seen: string[] = [];
      const dispose = registerReferenceContributor(
        h.ctx,
        {
          id: 'memory',
          version: '1',
          contribute: async (request) => {
            seen.push(request.runId);
            await Promise.resolve();
            return `${request.principal!.subject.id}:${request.sessionId}`;
          }
        },
        { requestFor: h.requestFor }
      );
      expect(seen).toEqual([]); // Registration performs no ambient recall.
      const [first, second] = await Promise.all([
        h.prompt.assemble(assembleContextFor(h.first.agent)),
        h.prompt.assemble(assembleContextFor(h.second.agent))
      ]);
      expect(JSON.stringify(first.contexts)).toContain('owner:session');
      expect(JSON.stringify(first.contexts)).not.toContain('other-user');
      expect(JSON.stringify(second.contexts)).toContain('other-user:other-session');
      expect(seen.sort()).toEqual(['current', 'other-run']);
      h.runs.delete('first');
      expect(
        JSON.stringify((await h.prompt.assemble(assembleContextFor(h.first.agent))).contexts)
      ).not.toContain('owner:session');
      expect(JSON.stringify((await h.prompt.assemble()).contexts)).not.toContain('other-user');
      dispose();
      expect((await h.prompt.assemble()).contexts.map((entry) => entry.name)).not.toContain(
        'keeco-context:memory'
      );
    } finally {
      await h.host.close();
    }
  });

  it('rejects mismatched scope, principal and stopped Run before retrieval; isolates returned identity', async () => {
    const h = await fixture();
    try {
      const signal = new AbortController().signal;
      const assembly = assembleContextFor(h.first.agent);
      await expect(h.requestFor({ ...assembly, scope: h.second.agent }, signal)).rejects.toThrow(
        'native_context_agent_required'
      );
      expect(h.runFor).not.toHaveBeenCalled();
      const request = await h.requestFor(assembly, signal);
      Object.assign(request!.principal!.subject, { id: 'mutated' });
      expect(h.run.input.principal!.subject.id).toBe('owner');
      h.run.input.principal = { ...h.run.input.principal!, workspaceId: 'foreign' };
      await expect(h.requestFor(assembly, signal)).rejects.toThrow(
        'native_context_principal_required'
      );
      h.run.input.principal = structuredClone(h.run.binding!.principal);
      h.run.status = 'succeeded';
      await expect(h.requestFor(assembly, signal)).rejects.toThrow(
        'native_context_principal_required'
      );
    } finally {
      await h.host.close();
    }
  });

  it('skips reference retrieval for a consultation without blocking assembly', async () => {
    const h = await fixture();
    try {
      h.run.binding = { ...h.run.binding!, catalogConsultation: true };
      const contribute = vi.fn(async () => 'private memory');
      registerReferenceContributor(
        h.ctx,
        { id: 'memory', version: '1', contribute },
        { requestFor: h.requestFor, required: true }
      );
      const result = await h.prompt.assemble(assembleContextFor(h.first.agent));
      expect(contribute).not.toHaveBeenCalled();
      expect(result.contexts.every((entry) => entry.text !== 'private memory')).toBe(true);
    } finally {
      await h.host.close();
    }
  });

  it('bounds a stuck identity resolver, without invoking the memory provider', async () => {
    const h = await fixture();
    try {
      const contribute = vi.fn(async () => 'private');
      registerReferenceContributor(
        h.ctx,
        { id: 'memory', version: '1', contribute },
        {
          requestFor: async () => new Promise(() => {}),
          timeoutMs: 10,
          required: true
        }
      );
      await expect(h.prompt.assemble(assembleContextFor(h.first.agent))).rejects.toThrow(
        'required context contributor memory failed'
      );
      expect(contribute).not.toHaveBeenCalled();
    } finally {
      await h.host.close();
    }
  });

  it.each(['cancel', 'dispose', 'generation'] as const)(
    'ends an uncooperative optional retrieval on %s',
    async (mode) => {
      const h = await fixture();
      try {
        let entered!: () => void;
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        let signal: AbortSignal | undefined;
        const dispose = registerReferenceContributor(
          h.ctx,
          {
            id: 'memory',
            version: '1',
            contribute: async (request) => {
              signal = request.signal;
              entered();
              return new Promise(() => {});
            }
          },
          { requestFor: h.requestFor }
        );
        const controller = new AbortController();
        const assembled = h.prompt.assemble(assembleContextFor(h.first.agent, controller.signal));
        const refused = expect(assembled).rejects.toThrow(
          mode === 'cancel' ? 'stopped' : 'Context contributor released'
        );
        await started;
        if (mode === 'cancel') controller.abort(new Error('stopped'));
        else if (mode === 'dispose') dispose();
        else await h.host.close();
        await refused;
        expect(signal?.aborted).toBe(true);
      } finally {
        await h.host.close();
      }
    }
  );

  it('surfaces a failed optional contributor as exclusion evidence, never a silent empty drop (C-2)', async () => {
    const h = await fixture();
    try {
      registerReferenceContributor(
        h.ctx,
        {
          id: 'memory',
          version: '1',
          contribute: async () => {
            throw new Error('memory backend unreachable');
          }
        },
        { requestFor: h.requestFor, required: false }
      );
      const assembled = await h.prompt.assemble(assembleContextFor(h.first.agent));
      const dropped = assembled.contexts.find((entry) => entry.name === 'keeco-context:memory');
      expect(dropped?.text).toBe('');
      expect(dropped?.evidence).toEqual({
        kind: 'keeco.context-exclusions',
        value: { source: 'memory', reason: 'memory backend unreachable' }
      });
      expect(assembled.evidence).toContainEqual({
        kind: 'keeco.context-exclusions',
        value: { source: 'memory', reason: 'memory backend unreachable' }
      });
    } finally {
      await h.host.close();
    }
  });
});

it('counts native assembly text in UTF-8 bytes, without claiming tokens or wire framing', () => {
  const facts = measureAssembly({
    sections: [{ text: '中文' }],
    contexts: [{ text: '😀' }],
    tools: []
  });
  expect(facts).toEqual({ sectionsBytes: 6, contextsBytes: 4, toolsBytes: 0, totalBytes: 10 });
});
