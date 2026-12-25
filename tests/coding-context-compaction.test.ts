import { Context } from '@keeco/cordis';
import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentContextService,
  agentContextConfigSchema,
  automaticContextPressure
} from '@keeco/agent-context';
import {
  assertHistoryAdoption,
  historyContentDigest,
  workingRunIdentity,
  type AgentContextAssemblyRequest,
  type DriverTranscriptEntry,
  type RunToolEvidence,
  type RunWorkingSnapshot
} from '@keeco/agent-runtime';
import {
  automaticCodingContextStrategy,
  budgetedRunResultView,
  codingResultView,
  NativeAgentTools
} from '@keeco/execution-plane';
import { initialRunResultView } from '../packages/execution-plane/src/tool-result-preview.js';
import { visibleFileReads } from '../packages/execution-plane/src/harness/project-operations.js';
import { encodeEntries, wireTools } from '../packages/execution-plane/src/harness/wire.js';
import { evidenceFixture } from './fixtures/session-evidence.js';

async function fixture(strategy = 'auto', maxCharacters?: number) {
  const f = await evidenceFixture();
  f.run.status = 'running';
  const entries = new Map<string, RunToolEvidence>();
  const transcript: DriverTranscriptEntry[] = [
    { role: 'user', content: 'Keep the exported names; diagnose the failed test before editing.' }
  ];
  for (let i = 0; i < 4; i++) {
    const callId = `read-${i}`;
    const args = JSON.stringify({ path: `src/file-${i}.ts` });
    const value = {
      file: { path: `src/file-${i}.ts`, version: 3, contentDigest: 'a'.repeat(64) },
      text: '测试😀'.repeat(3000),
      totalCharacters: 12000,
      nextOffset: null
    };
    const content = JSON.stringify(value);
    const source: RunToolEvidence = {
      callId: `ledger-${i}`,
      tool: 'workspace.files.read',
      arguments: { content: args, encoding: 'stored-json' },
      result: { content, encoding: 'stored-json' }
    };
    entries.set(callId, source);
    entries.set(source.callId, source);
    transcript.push(
      {
        role: 'assistant',
        content: 'Inspect the source',
        toolCalls: [{ id: callId, name: source.tool, arguments: args }]
      },
      { role: 'tool', toolCallId: callId, content }
    );
  }
  const runs = {
    getRun: vi.fn(async () => structuredClone(f.run)),
    getWorkingSnapshot: vi.fn(async (): Promise<RunWorkingSnapshot> => ({
      run: workingRunIdentity(f.run),
      prompt: 'task',
      inputAdoption: { coverage: 'unavailable', adopted: [], pending: [] },
      calls: []
    })),
    readToolEvidence: vi.fn(async (_run: string, id: string) =>
      structuredClone(entries.get(id) ?? null)
    ),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const native = new NativeAgentTools({ store: runs as never });
  const tool = native.toolSpecs().find((tool) => tool.id === 'agent.result')!;
  await native.close();
  const composer = new AgentContextService(
    new Context(),
    agentContextConfigSchema.parse({
      strategy,
      ...(maxCharacters === undefined ? {} : { maxCharacters })
    })
  );
  composer.addStrategy(automaticCodingContextStrategy(runs));
  const request: AgentContextAssemblyRequest = {
    runId: f.run.id,
    iteration: 4,
    sessionId: 'session',
    principal: f.run.input.principal!,
    scope: { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId },
    transcript,
    tools: [{ id: tool.id, description: tool.description, inputSchema: tool.schema }]
  };
  return { ...f, entries, transcript, runs, composer, request };
}

describe('automatic recoverable Coding context', () => {
  it('excludes a complete file receipt once its text leaves the model request', async () => {
    const f = await fixture();
    const source = f.entries.get('read-0')!;
    const page = {
      ...JSON.parse(source.result.content),
      projectId: 'project',
      fileId: 'file',
      folderRevision: 1,
      formatClass: 'text'
    };
    const content = JSON.stringify(page);
    const evidence = { ...source, result: { ...source.result, content } };
    f.entries.set('read-0', evidence);
    f.entries.set(source.callId, evidence);
    f.transcript[2]!.content = content;
    const target = { path: page.file.path, expectedVersion: page.file.version };
    const projected = await f.composer.projectHistory(f.request);
    for (const call of [
      { name: 'workspace.files.write', arguments: JSON.stringify({ ...target, content: 'new' }) },
      {
        name: 'workspace.files.edit',
        arguments: JSON.stringify({ ...target, oldString: page.text, newString: 'new' })
      }
    ]) {
      expect(visibleFileReads(f.transcript, [call])).toMatchObject([{ callId: 'tool:read-0' }]);
      expect(visibleFileReads(projected.transcript, [call])).toBeUndefined();
    }
  });

  it('finds a file receipt whose text the request carries after it', () => {
    const page = {
      formatClass: 'text',
      fileId: 'file',
      folderRevision: 1,
      file: { path: 'a.ts', version: 2 },
      text: 'const a = "1";\n\n'.repeat(60)
    };
    const read = { role: 'tool' as const, toolCallId: 'read', content: JSON.stringify(page) };
    const call = { name: 'workspace.files.edit', arguments: '{"path":"a.ts","expectedVersion":2}' };
    const written = encodeEntries([read], wireTools([]));
    expect(written[0]!.content).toContain('(below)');
    expect(visibleFileReads(written, [call])).toEqual(visibleFileReads([read], [call]));
    expect(visibleFileReads(written, [call])).toHaveLength(1);
  });

  it.each([false, true])(
    'keeps distinct search locations when the source reports truncated=%s',
    (truncated) => {
      const hits = Array.from({ length: 150 }, (_, i) => ({
        path: i < 18 ? 'lib/select.ts' : 'tests/select.test.ts',
        line: i + 1,
        column: 1,
        excerpt: 'select' + '文'.repeat(121) + '😀' + 'x'.repeat(120)
      }));
      const caller = { path: 'bin/cli.ts', line: 48, column: 7, excerpt: 'print(select(options))' };
      hits.splice(18, 0, caller);
      const value = { projectId: 'p', hits, scannedFiles: 12, truncated };
      const content = JSON.stringify(value);
      const tool = 'workspace.files.search';
      const evidence: RunToolEvidence = {
        tool,
        callId: 'tool:find',
        arguments: { content: '{"query":"select","limit":50}', encoding: 'stored-json' },
        result: { content, encoding: 'stored-json' }
      };
      const initial = initialRunResultView(tool, 'find', value, content)!;
      expect(budgetedRunResultView(evidence)).toBe(initial);
      const history = codingResultView({ ...evidence, tool: 'project.files.search' })!;
      for (const [text, limit] of [
        [initial, SESSION_TOOL_RESULT_BYTES],
        [history, 4096]
      ] as const) {
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(limit);
        const view = JSON.parse(text);
        expect(view.retained ?? view).toMatchObject({
          projectId: 'p',
          scannedFiles: 12,
          truncated
        });
        const { items, omittedHits } = view.searchPreview;
        expect(items[0].excerpt).toMatch(/^select文+(?:😀x*)?$/u);
        expect(items[1]).toEqual(caller);
        expect(items[2].path).toBe('tests/select.test.ts');
        expect(omittedHits).toBeGreaterThan(0);
        expect(omittedHits + items.length).toBe(hits.length);
        expect(view.historicalEvidence.read).toMatchObject({
          tool: 'agent.result',
          callId: evidence.callId,
          expectedDigest: historyContentDigest(content)
        });
      }
      expect(JSON.stringify(value)).toBe(content);
    }
  );

  it.each(['local', 'managed', 'history'])(
    'offloads nested %s logs while retaining source, sync and lookup metadata',
    async (kind) => {
      const execution = {
        id: 'old-execution',
        status: 'completed',
        sourceCurrent: false,
        sourceDigest: 'source-before-edit',
        sourceSnapshotVersion: 'managed-code-tree-v1',
        result: {
          exitCode: 0,
          timedOut: false,
          canceled: false,
          stdout: { text: 'large output'.repeat(1000), totalBytes: 12000, truncated: true },
          stderr: { text: 'sync requires review', truncated: false },
          workspace: {
            conflicts: [{ path: 'src/a.ts', reason: 'version changed' }],
            rejected: [],
            scanTruncated: true
          }
        }
      };
      const value =
        kind === 'local'
          ? execution
          : kind === 'managed'
            ? { ...execution.result, execution }
            : {
                sourceDigest: 'current-source',
                executions: [
                  execution,
                  { id: 'interrupted', status: 'interrupted', sourceCurrent: null, result: null }
                ],
                nextCursor: 'older-page'
              };
      const f = await fixture();
      const source: RunToolEvidence = {
        ...f.entries.get('ledger-0')!,
        tool: kind === 'history' ? 'project.process.review' : 'project.process.run',
        arguments: { content: '{}', encoding: 'stored-json' },
        result: { content: JSON.stringify(value), encoding: 'stored-json' }
      };
      f.entries.set('ledger-0', source);
      f.entries.set('read-0', source);
      f.transcript[1]!.toolCalls![0] = { id: 'read-0', name: source.tool, arguments: '{}' };
      f.transcript[2]!.content = source.result.content;
      const output = await f.composer.projectHistory(f.request);
      await f.composer.validateHistory(f.request, output.historyAdoption!);
      const projected = JSON.parse(output.transcript[2]!.content);
      const retained =
        kind === 'local'
          ? projected
          : kind === 'managed'
            ? projected.execution
            : projected.executions[0];
      expect(retained).toEqual({
        ...execution,
        ...(kind === 'local' ? { historicalEvidence: projected.historicalEvidence } : {}),
        result: { ...execution.result, stdout: { totalBytes: 12000, truncated: true } }
      });
      expect(projected.historicalEvidence.read).toMatchObject({
        callId: source.callId,
        tool: 'agent.result',
        expectedDigest: historyContentDigest(source.result.content)
      });
      if (kind === 'history') {
        expect(projected.nextCursor).toBe('older-page');
        expect(projected.executions[1]).toEqual({
          id: 'interrupted',
          status: 'interrupted',
          sourceCurrent: null,
          result: null
        });
      }
      if (kind === 'managed') expect(projected.stdout.text).toBeUndefined();
      expect(JSON.parse(source.result.content)).toEqual(value);
    }
  );

  it.each(['workspace.files.read', 'plugins.search'])(
    'budgets the first oversized %s result on the next model request, even with ample context',
    async (tool) => {
      const f = await fixture('auto', 1_000_000);
      const source = f.entries.get('read-0')!;
      const content = JSON.stringify({ path: 'unicode.txt', text: '😀'.repeat(9000) });
      const evidence = { ...source, tool, result: { ...source.result, content } };
      f.entries.set('read-0', evidence);
      f.entries.set(evidence.callId, evidence);
      f.transcript[1]!.toolCalls![0]!.name = tool;
      f.transcript[2]!.content = content;
      f.request.transcript = f.transcript.slice(0, 3);
      const result = await f.composer.projectHistory(f.request);
      expect(result.compactedEntryCount).toBe(1);
      expect(result.transcript.slice(0, 2)).toEqual(f.request.transcript.slice(0, 2));
      const compact = JSON.parse(result.transcript[2]!.content);
      expect(compact.preview.head).toContain('😀');
      expect(compact.preview.tail).toContain('😀');
      expect(compact.historicalEvidence.read).toMatchObject({
        tool: 'agent.result',
        callId: evidence.callId,
        part: 'result',
        expectedDigest: historyContentDigest(content)
      });
      expect(Buffer.byteLength(result.transcript[2]!.content)).toBeLessThan(4096);
      await f.composer.validateHistory(f.request, result.historyAdoption!);
      expect(f.entries.get('read-0')!.result.content).toBe(content);
      f.request.tools = [];
      expect((await f.composer.projectHistory(f.request)).transcript).toEqual(f.request.transcript);
    }
  );

  it.each([6, 30])(
    'retains selectable names and IDs from %i catalog rows within the inline budget',
    async (count) => {
      const f = await fixture('auto', 1_000_000);
      const source = f.entries.get('read-0')!;
      const templates = Array.from({ length: count }, (_, i) => ({
        id: `item-${i}`,
        revisionId: `revision-${i}`,
        name: `Name ${i}`,
        manifest: '样式'.repeat(3000)
      }));
      const content = JSON.stringify({ templates });
      const evidence = { ...source, tool: 'plugins.search', result: { ...source.result, content } };
      f.entries.set('read-0', evidence);
      f.entries.set(evidence.callId, evidence);
      f.transcript[1]!.toolCalls![0]!.name = evidence.tool;
      f.transcript[2]!.content = content;
      f.request.transcript = f.transcript.slice(0, 3);
      const out = await f.composer.projectHistory(f.request);
      const result = out.transcript[2]!.content;
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(4096);
      const list = JSON.parse(result).lists.templates;
      expect(list.total).toBe(count);
      expect(list.items).toEqual(
        templates
          .slice(0, Math.min(count, 12))
          .map(({ id, revisionId, name }) => ({ id, revisionId, name }))
      );
      await f.composer.validateHistory(f.request, out.historyAdoption!);
    }
  );

  it.each(['failure', 'derived', 'protected', 'media'])(
    'retains the entire oversized %s result',
    async (kind) => {
      const f = await fixture('auto', 1_000_000);
      const source = f.entries.get('read-0')!;
      const tool =
        kind === 'failure'
          ? 'project.process.run'
          : kind === 'derived'
            ? 'agent.result'
            : kind === 'protected'
              ? 'memory.read'
              : 'catalog.read';
      const content = JSON.stringify({
        exitCode: kind === 'failure' ? 1 : 0,
        stdout: { text: 'x'.repeat(40_000) }
      });
      const evidence = { ...source, tool, result: { ...source.result, content } };
      f.entries.set('read-0', evidence);
      f.entries.set(evidence.callId, evidence);
      f.transcript[1]!.toolCalls![0]!.name = tool;
      f.transcript[2]!.content = content;
      if (kind === 'media')
        f.transcript[2]!.contentParts = [
          {
            type: 'file',
            source: {
              kind: 'attachment',
              attachmentId: 'attachment',
              mediaType: 'application/octet-stream'
            }
          }
        ];
      f.request.transcript = f.transcript.slice(0, 3);
      const result = await f.composer.projectHistory(f.request);
      expect(result.historyAdoption).toBeUndefined();
      expect(result.transcript).toEqual(f.request.transcript);
    }
  );

  it('shrinks only older output, preserving exact user instructions, calls and recent exchanges', async () => {
    const f = await fixture();
    const before = structuredClone(f.transcript);
    const output = await f.composer.projectHistory(f.request);
    expect(output.compactedEntryCount).toBe(2);
    expect(Buffer.byteLength(JSON.stringify(output.transcript))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(before)) * 0.6
    );
    expect(f.transcript).toEqual(before);
    expect(output.transcript[0]).toEqual(before[0]);
    expect(output.transcript.slice(-4)).toEqual(before.slice(-4));
    expect(output.transcript[1]).toEqual(before[1]);
    const receipt = JSON.parse(output.transcript[2]!.content);
    expect(receipt.file.version).toBe(3);
    expect(receipt.text).toBeUndefined();
    expect(receipt.historicalEvidence.read).toMatchObject({
      tool: 'agent.result',
      callId: 'ledger-0',
      expectedDigest: historyContentDigest(before[2]!.content)
    });
    assertHistoryAdoption(f.request, output.historyAdoption!, output.transcript, f.request.tools);
    await f.composer.validateHistory(f.request, output.historyAdoption!);
    const restarted = new AgentContextService(new Context(), agentContextConfigSchema.parse({}));
    restarted.addStrategy(automaticCodingContextStrategy(f.runs));
    expect((await restarted.projectHistory(f.request)).transcript).toEqual(output.transcript);
    expect(f.entries.get('ledger-0')!.result.content).toBe(before[2]!.content);
  });

  it('keeps earlier current-run messages intact when results were budgeted at entry', async () => {
    const f = await fixture();
    const before = structuredClone(f.transcript);
    const output = await f.composer.projectHistory({ ...f.request, sessionContinuityVersion: 1 });
    expect(output.transcript).toEqual(before);
    expect(output.historyAdoption).toBeUndefined();
    expect((await f.composer.projectHistory(f.request)).compactedEntryCount).toBeGreaterThan(0);
  });

  it('keeps explicit full mode and below-pressure requests untouched', async () => {
    const f = await fixture('full');
    expect((await f.composer.projectHistory(f.request)).transcript).toEqual(f.transcript);
    const automatic = await fixture('auto', 1_000_000);
    automatic.request.capacity = {
      modelId: 'm',
      routeId: 'r',
      protocol: 'openai.chat',
      upstreamModelId: 'm',
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 1000
    };
    expect((await automatic.composer.projectHistory(automatic.request)).compactedEntryCount).toBe(
      0
    );
  });

  it('counts instruction/tool overhead and reserved output when planning pressure', () => {
    const config = agentContextConfigSchema.parse({});
    const request: AgentContextAssemblyRequest = {
      runId: 'r',
      iteration: 1,
      transcript: [],
      capacity: {
        modelId: 'm',
        routeId: 'r',
        protocol: 'openai.chat',
        upstreamModelId: 'm',
        contextWindowTokens: 16000,
        maxOutputTokens: 8000
      }
    };
    expect(automaticContextPressure(request, config)).toBe(false);
    expect(automaticContextPressure({ ...request, instructions: ['x'.repeat(6000)] }, config)).toBe(
      false
    );
    expect(
      automaticContextPressure({ ...request, instructions: ['x'.repeat(24000)] }, config)
    ).toBe(true);
    // Unicode source weighs more than the same number of ASCII characters.
    expect(
      automaticContextPressure({ ...request, instructions: ['测试'.repeat(4000)] }, config)
    ).toBe(true);
  });

  it('keeps the character pressure signal for large-context connected models without treating bytes as tokens', () => {
    const config = agentContextConfigSchema.parse({ maxCharacters: 65536 });
    const request: AgentContextAssemblyRequest = {
      runId: 'r',
      iteration: 1,
      transcript: [{ role: 'user', content: 'a'.repeat(70000) }],
      capacity: {
        modelId: 'm',
        routeId: 'r',
        protocol: 'openai.chat',
        upstreamModelId: 'm',
        contextWindowTokens: 1000000,
        maxOutputTokens: 8192
      }
    };
    expect(automaticContextPressure(request, config)).toBe(true);
    expect(
      automaticContextPressure(
        { ...request, transcript: [{ role: 'user', content: 'short' }] },
        config
      )
    ).toBe(false);
  });

  it('keeps unknown-capacity character limits separate from token reservations', () => {
    const request: AgentContextAssemblyRequest = {
      runId: 'r',
      iteration: 1,
      transcript: [{ role: 'user', content: '要求'.repeat(1200) }]
    };
    const config = agentContextConfigSchema.parse({
      maxCharacters: 10000,
      reservedOutputTokens: 8000
    });
    expect(automaticContextPressure(request, config)).toBe(false);
    expect(automaticContextPressure({ ...request, instructions: ['x'.repeat(5000)] }, config)).toBe(
      true
    );
    // An explicitly supplied token ceiling still reserves output capacity.
    expect(automaticContextPressure(request, { ...config, maxInputTokens: 10000 })).toBe(true);
  });

  it('does not offload without the readback schema or across an incomplete exchange', async () => {
    const f = await fixture();
    expect((await f.composer.projectHistory({ ...f.request, tools: [] })).compactedEntryCount).toBe(
      0
    );
    f.transcript.push({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'pending', name: 'workspace.files.read', arguments: '{}' }]
    });
    expect((await f.composer.projectHistory(f.request)).compactedEntryCount).toBe(0);
  });

  it('refuses changed sources and revoked authority at dispatch-time validation', async () => {
    const f = await fixture();
    const output = await f.composer.projectHistory(f.request);
    const saved = f.entries.get('ledger-0')!;
    f.entries.set('ledger-0', { ...saved, result: { ...saved.result, content: '{}' } });
    await expect(f.composer.validateHistory(f.request, output.historyAdoption!)).rejects.toThrow(
      'coding_context_evidence_changed'
    );
    f.entries.set('ledger-0', saved);
    f.run.status = 'canceled';
    await expect(f.composer.validateHistory(f.request, output.historyAdoption!)).rejects.toThrow(
      'coding_context_unauthorized'
    );
  });

  it('retains failing command status and output truncation without claiming execution succeeded', () => {
    const value = {
      exitCode: 1,
      canceled: false,
      timedOut: false,
      stdout: { text: 'x'.repeat(6000), truncated: true, totalBytes: 12000 },
      stderr: { text: 'test failed' },
      workspace: { conflicts: ['src/a.ts'] }
    };
    const result = codingResultView({
      callId: 'failed-command',
      tool: 'project.process.run',
      arguments: { content: '{"command":["npm","test"]}', encoding: 'stored-json' },
      result: { content: JSON.stringify(value), encoding: 'stored-json' }
    });
    expect(JSON.parse(result!)).toMatchObject({
      exitCode: 1,
      stdout: { truncated: true, totalBytes: 12000 },
      stderr: { text: 'test failed' },
      workspace: { conflicts: ['src/a.ts'] }
    });
    expect(JSON.parse(result!).outcome).toBeUndefined();
  });
});
