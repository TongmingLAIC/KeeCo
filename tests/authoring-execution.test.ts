import { describe, expect, it, vi } from 'vitest';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import {
  executeAuthoringTools,
  combineAuthoringExecutions,
  authoringEvidenceMissing,
  type AuthoringExecutionPort
} from '../packages/execution-plane/src/authoring-execution.js';
import { createAuthoringCodingExecution } from '../packages/execution-plane/src/authoring-coding.js';
import { createAuthoringResearchExecution } from '../packages/execution-plane/src/authoring-research.js';
import type { ResearchTools } from '@keeco/plugins/research';
import { authoringExecutionSchema } from '@keeco/contracts';
import { canonicalSkillManifest, sha256Digest } from '@keeco/skills';

const actor = () => ({ tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() });
const signal = () => AbortSignal.timeout(5000);
const policy = { tools: ['browser.open', 'browser.act'], maxToolCalls: 3 };
function fixture() {
  const close = vi.fn(async () => {}),
    invoke = vi.fn(async () => ({ ok: true }));
  const tools = policy.tools.map((id) => ({ id }));
  const validate = vi.fn(async () => {});
  const port: AuthoringExecutionPort = {
    catalog: async () => ({ tools, limitations: [] }),
    validate,
    open: async () => ({ id: newEntityId(), tools, invoke, close })
  };
  return { port, close, invoke, validate };
}
const result = (toolCalls: { id: string; name: string; arguments: string }[] = []) => ({
  content: toolCalls.length ? '' : '完成',
  totalTokens: 4,
  modelFingerprint: 'pinned',
  toolCalls
});

describe('shared authoring tool execution', () => {
  it('keeps research URL evidence private to each example when composed with core tools', async () => {
    const seen: string[][] = [];
    const research = {
      availability: () => ({ webFetch: true, htmlReports: true }),
      invoke: async (
        _policy: unknown,
        _actor: unknown,
        tool: string,
        _args: unknown,
        _key: unknown,
        _signal: unknown,
        urls: readonly string[]
      ) => {
        seen.push([...urls]);
        return tool === 'research.fetch'
          ? { ok: true, url: 'https://example.org/source' }
          : { saved: true };
      }
    } as unknown as ResearchTools;
    const port = createAuthoringResearchExecution({
      research,
      policy: {
        sources: [{ url: 'https://example.org/source', scope: 'page' }],
        htmlReports: true
      },
      operationId: newEntityId(),
      authorize: async () => {}
    });
    const input = {
      actor: actor(),
      policy: { tools: ['research.fetch', 'report.html'], maxToolCalls: 4 },
      signal: signal()
    };
    const first = await port.open(input);
    await first.invoke(
      'research.fetch',
      { url: 'https://example.org/source' },
      'read',
      input.signal
    );
    await first.invoke('report.html', {}, 'report', input.signal);
    await first.close();
    const second = await port.open(input);
    await second.invoke('report.html', {}, 'report', input.signal);
    await second.close();
    expect(seen).toEqual([[], ['https://example.org/source'], []]);
    await expect(second.invoke('report.html', {}, 'after-close', input.signal)).rejects.toThrow(
      'closed'
    );
  });
  it('executes real adapter calls, carries receipts to the next turn and cleans up', async () => {
    const f = fixture();
    const call = vi
      .fn()
      .mockResolvedValueOnce(result([{ id: 'open', name: 'browser.open', arguments: '{}' }]))
      .mockResolvedValueOnce(result([{ id: 'act', name: 'browser.act', arguments: '{}' }]))
      .mockResolvedValueOnce(result());
    const value = await executeAuthoringTools({
      port: f.port,
      actor: actor(),
      policy,
      prompt: '测试',
      signal: signal(),
      call
    });
    expect(value.totalTokens).toBe(12);
    expect(value.toolEvidence).toHaveLength(2);
    expect(authoringEvidenceMissing(policy, value.toolEvidence)).toEqual([]);
    expect(call.mock.calls[1]![0].transcript.at(-1).role).toBe('tool');
    expect(f.close).toHaveBeenCalledOnce();
  });
  it('refuses undeclared calls, oversized batches and revoked grants before effects', async () => {
    for (const mode of ['undeclared', 'budget', 'revoked'] as const) {
      const f = fixture();
      if (mode === 'revoked')
        f.validate.mockImplementationOnce(async () => {}).mockRejectedValue(new Error('revoked'));
      await expect(
        executeAuthoringTools({
          port: f.port,
          actor: actor(),
          policy: { ...policy, maxToolCalls: 1 },
          prompt: 'test',
          signal: signal(),
          call: async () =>
            result(
              mode === 'budget'
                ? [
                    { id: 'a', name: 'browser.open', arguments: '{}' },
                    { id: 'b', name: 'browser.open', arguments: '{}' }
                  ]
                : [
                    {
                      id: 'a',
                      name: mode === 'undeclared' ? 'computer.act' : 'browser.open',
                      arguments: '{}'
                    }
                  ]
            )
        })
      ).rejects.toThrow();
      expect(f.invoke).not.toHaveBeenCalled();
      expect(f.close).toHaveBeenCalledOnce();
    }
  });
  it('cannot turn absent, failed or withheld actions into successful evidence', async () => {
    const f = fixture();
    f.invoke.mockResolvedValue({ ok: true, withheld: true } as { ok: boolean });
    let n = 0;
    const value = await executeAuthoringTools({
      port: f.port,
      actor: actor(),
      policy,
      prompt: 'test',
      signal: signal(),
      call: async () =>
        n++ ? result() : result([{ id: 'a', name: 'browser.act', arguments: '{}' }])
    });
    expect(value.toolEvidence[0]!.ok).toBe(false);
    expect(authoringEvidenceMissing(policy, value.toolEvidence)).toContain('browser.act');
    expect(
      authoringEvidenceMissing(
        { tools: ['workspace.files.write', 'project.process.run'], maxToolCalls: 4 },
        [{ tool: 'workspace.files.write', ok: true }]
      )
    ).toContain('project.process.run');
  });
  it('cleans up on cancellation and model failure; cleanup failure prevents success', async () => {
    const f = fixture(),
      controller = new AbortController();
    await expect(
      executeAuthoringTools({
        port: f.port,
        actor: actor(),
        policy,
        prompt: 'test',
        signal: controller.signal,
        call: async () => {
          controller.abort();
          return result([{ id: 'a', name: 'browser.open', arguments: '{}' }]);
        }
      })
    ).rejects.toThrow();
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledOnce();
    const g = fixture();
    g.close.mockRejectedValue(new Error('cleanup failed'));
    await expect(
      executeAuthoringTools({
        port: g.port,
        actor: actor(),
        policy,
        prompt: 'test',
        signal: signal(),
        call: async () => result()
      })
    ).rejects.toThrow('cleanup failed');
  });
  it('rejects ambiguous plugin/core names and cleans opened components when a later open fails', async () => {
    const f = fixture();
    await expect(
      combineAuthoringExecutions([f.port, f.port]).validate(actor(), policy)
    ).rejects.toThrow('ambiguous');
    const broken: AuthoringExecutionPort = {
      catalog: async () => ({ tools: [{ id: 'computer.open' }], limitations: [] }),
      validate: async () => {},
      open: async () => {
        throw new Error('unavailable');
      }
    };
    await expect(
      combineAuthoringExecutions([f.port, broken]).open({
        actor: actor(),
        policy: { ...policy, tools: [...policy.tools, 'computer.open'] },
        signal: signal()
      })
    ).rejects.toThrow('unavailable');
    expect(f.close).toHaveBeenCalledOnce();
  });
});

describe('Coding test environment', () => {
  it('uses isolated input files and the code sandbox, rejects traversal, cleans files', async () => {
    let directory = '';
    const port = createAuthoringCodingExecution({
      authorize: async () => {},
      ready: async () => true,
      sandbox: {
        recover: async () => {},
        run: async (input) => {
          directory = input.directory;
          expect(await readFile(join(directory, 'main.js'), 'utf8')).toBe('console.log(42)');
          expect(input.command).toEqual(['node', 'main.js']);
          return { exitCode: 0 } as never;
        }
      }
    });
    const session = await port.open({
      actor: actor(),
      policy: { tools: ['workspace.files.write', 'project.process.run'], maxToolCalls: 4 },
      signal: signal()
    });
    await expect(
      session.invoke('workspace.files.write', { path: '../secret', text: 'x' }, 'a', signal())
    ).rejects.toThrow();
    await session.invoke(
      'workspace.files.write',
      { path: 'main.js', text: 'console.log(42)' },
      'b',
      signal()
    );
    await session.invoke('project.process.run', { command: ['node', 'main.js'] }, 'c', signal());
    expect(directory).toContain('keeco-authoring-');
    await session.close();
    await expect(access(directory)).rejects.toThrow();
  });
  it('writes with the session-surface name (content) and the saved-example name (text) alike', async () => {
    const port = createAuthoringCodingExecution({
      authorize: async () => {},
      ready: async () => true,
      sandbox: { run: vi.fn(), recover: async () => {} }
    });
    const session = await port.open({
      actor: actor(),
      policy: { tools: ['workspace.files.write', 'workspace.files.read'], maxToolCalls: 16 },
      signal: signal()
    });
    const read = async (path: string) =>
      (await session.invoke('workspace.files.read', { path }, `read-${path}`, signal())) as {
        text: string;
      };
    await session.invoke(
      'workspace.files.write',
      { path: 'a.js', content: 'console.log(1)' },
      'w1',
      signal()
    );
    await session.invoke(
      'workspace.files.write',
      { path: 'b.js', text: 'console.log(2)' },
      'w2',
      signal()
    );
    expect((await read('a.js')).text).toBe('console.log(1)');
    expect((await read('b.js')).text).toBe('console.log(2)');
    // Both names is ambiguous and neither is empty: each is refused with a
    // readable reason instead of silently resolving to file contents.
    await expect(
      session.invoke(
        'workspace.files.write',
        { path: 'c.js', content: 'from-content', text: 'from-text' },
        'w3',
        signal()
      )
    ).rejects.toThrow('Supply exactly one of content or text.');
    await expect(read('c.js')).rejects.toThrow();
    await expect(
      session.invoke('workspace.files.write', { path: 'd.js' }, 'w4', signal())
    ).rejects.toThrow('Supply exactly one of content or text.');
    await session.close();
  });
  it('reports missing isolation instead of executing a host command', async () => {
    const run = vi.fn();
    const port = createAuthoringCodingExecution({
      authorize: async () => {},
      ready: async () => false,
      sandbox: { run, recover: async () => {} }
    });
    expect((await port.catalog(actor())).tools).toEqual([]);
    await expect(
      port.open({
        actor: actor(),
        policy: { tools: ['project.process.run'], maxToolCalls: 1 },
        signal: signal()
      })
    ).rejects.toThrow('sandbox_unavailable');
    expect(run).not.toHaveBeenCalled();
  });
});

it('includes tool policy and fixture bytes in Skill publication digests while preserving legacy hashes', () => {
  const base = {
    instructionTemplate: 'test',
    inputSchemaDigest: sha256Digest('{}'),
    outputSchemaDigest: sha256Digest('{}'),
    operations: ['execute']
  };
  const legacy = canonicalSkillManifest(base);
  expect(legacy.body).not.toContain('authoringExecution');
  const value = canonicalSkillManifest({
    ...base,
    authoringExecution: { ...policy, browserFixture: { html: '<h1>test</h1>' } }
  });
  expect(value.digest).not.toBe(legacy.digest);
  expect(canonicalSkillManifest(value.manifest).digest).toBe(value.digest);
  expect(
    authoringExecutionSchema.safeParse({ tools: ['browser.open', 'browser.open'] }).success
  ).toBe(false);
});
