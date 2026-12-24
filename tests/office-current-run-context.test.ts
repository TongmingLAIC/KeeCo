import { Context } from '@keeco/cordis';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import {
  assertContextPackInput,
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  buildExecutionBinding,
  createContextPackManifest,
  OpenAIChatModelAdapter,
  generateWithEmptyCompletionRetry,
  nativeToolEvidence,
  historyContentDigest,
  workingRunIdentity,
  type RunWorkingSnapshot,
  assertHistoryAdoption,
  referenceRequestFacts,
  validateModelDispatch,
  type AgentContextAssemblyRequest,
  type DriverTranscriptEntry,
  type ModelGenerateRequest,
  type RunToolEvidence
} from '@keeco/agent-runtime';
import {
  createAssistantMessage,
  createToolResultMessage,
  ToolCallId,
  createUserMessage
} from '@keeco/harness/runtime/types';
import { SessionId } from '@keeco/harness/runtime/session';
import {
  GovernedLlmAdapter,
  automaticCodingContextStrategy,
  NativeAgentTools,
  nativeCurrentRunContext,
  officeCurrentRunStrategy,
  officeCombinedStrategy,
  nativeSessionHistoryContext,
  olderSettledToolResults,
  HarnessBootstrap,
  AgentRunOrchestrator,
  defineNativeToolDefinitions
} from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';
import {
  invocationFor,
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver
} from './fixtures/dsh-run-path/helpers.js';
import { runApproval } from './helpers/permission-policy.js';

async function fixture(native = false, strategy = 'office-current-run-v1') {
  const f = await evidenceFixture('PAYLOAD {{literal}} 😀'.repeat(2000));
  f.run.status = 'running';
  f.run.executionKind = native ? 'harness' : 'legacy';
  const entries = new Map<string, RunToolEvidence>();
  const transcript: DriverTranscriptEntry[] = [
    { role: 'user', content: '保留所有约束，只改第二页。' }
  ];
  for (let i = 0; i < 4; i++) {
    const id = `call-${i}`;
    const result = { ...f.trace.result, version: i + 1 };
    const content = JSON.stringify(result);
    const args = f.trace.invocation.arguments;
    const evidence: RunToolEvidence = {
      callId: `canonical-${i}`,
      tool: 'office.use',
      arguments: {
        content: native ? JSON.stringify(JSON.parse(args), null, 2) : args,
        encoding: native ? 'stored-json' : 'recorded-json'
      },
      result: {
        content: native ? JSON.stringify(result, null, 2) : content,
        encoding: 'stored-json'
      }
    };
    entries.set(id, evidence);
    entries.set(evidence.callId, evidence);
    transcript.push(
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id, name: 'office.use', arguments: args }]
      },
      { role: 'tool', content, toolCallId: id, ...(native ? {} : { toolName: 'office.use' }) }
    );
  }
  const runs = {
    getWorkingSnapshot: vi.fn(async (): Promise<RunWorkingSnapshot> => ({
      run: workingRunIdentity(f.run),
      prompt: 'task',
      inputAdoption: { coverage: 'unavailable', adopted: [], pending: [] },
      calls: []
    })),
    getRun: vi.fn(async () => structuredClone(f.run)),
    readToolEvidence: vi.fn(async (_run: string, id: string) =>
      structuredClone(entries.get(id) ?? null)
    ),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const authorize = vi.fn(async () => {});
  const composer = new AgentContextService(
    new Context(),
    agentContextConfigSchema.parse({ strategy })
  );
  const remove = composer.addStrategy(
    strategy === 'auto'
      ? automaticCodingContextStrategy(runs, [
          officeCombinedStrategy(runs, f.reader, { authorize }, 'office-combined-v2')
        ])
      : strategy === 'office-combined-v1'
        ? officeCombinedStrategy(runs, f.reader, { authorize })
        : officeCurrentRunStrategy(runs, { authorize })
  );
  const nativeTools = new NativeAgentTools({ store: runs as never });
  const tool = nativeTools.toolSpecs().find((tool) => tool.id === 'agent.result')!;
  await nativeTools.close();
  const request: AgentContextAssemblyRequest = {
    runId: f.run.id,
    iteration: 4,
    scope: { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId },
    principal: f.run.input.principal!,
    sessionId: 'session',
    transcript,
    tools: [{ id: tool.id, description: tool.description, inputSchema: tool.schema }]
  };
  return { ...f, entries, transcript, runs, authorize, composer, request, remove };
}

describe('current Run Office working window', () => {
  it.each([false, true])(
    'projects older settled exchanges and retains readback fidelity (native=%s)',
    async (native) => {
      const f = await fixture(native);
      try {
        const before = structuredClone(f.transcript);
        const output = await f.composer.assemble(f.request);
        expect(f.transcript).toEqual(before);
        expect(output.compactedEntryCount).toBe(2);
        expect(output.transcript[0]).toEqual(before[0]);
        expect(output.transcript.slice(-4)).toEqual(before.slice(-4));
        expect(output.transcript).toHaveLength(7);
        const fact = JSON.parse(JSON.parse(output.transcript[1]!.content.split('\n')[1]!).content);
        expect(fact.receipt).toMatchObject({ documentId: 'document', version: 1 });
        expect(fact.receipt.metadata).not.toHaveProperty('text');
        expect(fact.invocationSummary).not.toHaveProperty('commands');
        expect(fact.invocationSummary.readRecordedArguments).toMatchObject({
          tool: 'agent.result',
          callId: 'canonical-0',
          part: 'arguments',
          encoding: native ? 'stored-json' : 'recorded-json'
        });
        expect(output.assembledCharacterCount).toBeLessThan(output.sourceCharacterCount);
        expect(JSON.stringify(output.historyAdoption)).not.toContain('PAYLOAD');
        assertHistoryAdoption(
          referenceRequestFacts(f.request),
          output.historyAdoption!,
          output.transcript,
          f.request.tools
        );
        await f.composer.validateHistory(
          referenceRequestFacts(f.request),
          JSON.parse(JSON.stringify(output.historyAdoption))
        );
        expect(f.authorize).toHaveBeenCalledTimes(6);
      } finally {
        f.composer.release();
      }
    }
  );

  it.each([
    ['matching receipt', 'tool:call-0', 'call-0', 1, true],
    ['different receipt locator', 'tool:call-0', 'other-call', 1, false],
    ['different ledger call', 'tool:other-call', 'call-0', 1, false],
    ['different result value', 'tool:call-0', 'call-0', 99, false]
  ] as const)(
    'matches the native receipt against current run evidence (%s)',
    async (_caseName, ledgerId, locatorId, version, adopted) => {
      const current = await fixture(true);
      try {
        const evidence = { ...current.entries.get('call-0')!, callId: ledgerId };
        current.entries.set('call-0', evidence);
        current.entries.set(ledgerId, evidence);
        const receipt = JSON.stringify({ ...current.trace.result, version });
        const toolResult = current.transcript[2]!;
        toolResult.content = `${receipt}Receipt callId: ${JSON.stringify(locatorId)}`;

        const output = await current.composer.assemble(current.request);
        const entry = output.historyAdoption?.entries.find((item) => item.toolCallId === 'call-0');
        if (adopted) {
          expect(entry).toMatchObject({
            reference: ledgerId,
            digest: historyContentDigest(evidence.result.content)
          });
          await current.composer.validateHistory(
            referenceRequestFacts(current.request),
            output.historyAdoption!
          );
        } else {
          expect(entry).toBeUndefined();
          expect(output.transcript).toContainEqual(toolResult);
        }
      } finally {
        current.composer.release();
      }
    }
  );

  it('compacts native create and inspect receipts with exact ledger readback, retaining the newest exchanges', async () => {
    const f = await fixture(true);
    try {
      for (const [index, entry] of f.transcript.entries()) {
        const call = entry.toolCalls?.[0];
        if (!call) continue;
        const evidence = f.entries.get(call.id)!;
        const name = index === 1 ? 'office.create' : 'office.inspect';
        const args = {
          arguments:
            name === 'office.create'
              ? { format: 'docx', title: '稿件' }
              : { documentId: 'document' }
        };
        call.name = name;
        call.arguments = JSON.stringify(args);
        const value = JSON.parse(evidence.result.content);
        const native: RunToolEvidence = {
          ...evidence,
          tool: name,
          arguments: { ...evidence.arguments!, content: JSON.stringify(args) },
          result: {
            ...evidence.result,
            content: JSON.stringify({
              isError: false,
              value,
              content: [{ type: 'text', text: JSON.stringify(value) }]
            })
          }
        };
        f.entries.set(call.id, native);
        f.entries.set(native.callId, native);
        f.transcript[index + 1]!.content = native.result.content;
      }
      const newest = structuredClone(f.transcript.slice(-4));
      const result = await f.composer.assemble(f.request);
      expect(result.compactedEntryCount).toBe(2);
      expect(result.transcript.slice(-4)).toEqual(newest);
      const view = JSON.parse(result.transcript.find((entry) => entry.role === 'tool')!.content);
      expect(view).toMatchObject({ documentId: 'document', version: 1 });
      expect(view.metadata).not.toHaveProperty('text');
      expect(view.historicalEvidence.read.expectedDigest).toBe(
        historyContentDigest(f.entries.get('call-0')!.result.content)
      );
      expect(result.assembledCharacterCount).toBeLessThan(result.sourceCharacterCount);
      await f.composer.validateHistory(referenceRequestFacts(f.request), result.historyAdoption!);
    } finally {
      f.composer.release();
    }
  });

  it.each(['pending', 'orphan', 'duplicate', 'interleaved', 'wrong-name'] as const)(
    'does not cross %s exchanges',
    async (mode) => {
      const f = await fixture();
      try {
        const transcript = f.transcript;
        if (mode === 'pending') transcript.pop();
        if (mode === 'orphan')
          transcript.push({ role: 'tool', content: '{}', toolCallId: 'unknown' });
        if (mode === 'duplicate') transcript.push(...structuredClone(transcript.slice(1, 3)));
        if (mode === 'interleaved') transcript.splice(2, 0, { role: 'user', content: 'STOP' });
        if (mode === 'wrong-name') transcript[2]!.toolName = 'other';
        const output = await f.composer.assemble(f.request);
        expect(output.transcript).toEqual(transcript);
        expect(output.compactedEntryCount).toBe(0);
        expect(f.runs.readToolEvidence).not.toHaveBeenCalled();
      } finally {
        f.composer.release();
      }
    }
  );

  it.each(['pending', 'running', 'unknown'] as const)(
    'keeps full context for an unrepresented %s ledger call',
    async (status) => {
      const f = await fixture();
      try {
        const snapshot = await f.runs.getWorkingSnapshot();
        f.runs.getWorkingSnapshot.mockResolvedValue({
          ...snapshot,
          calls: [
            {
              callId: 'not-in-transcript',
              tool: 'write',
              status,
              generation: 1,
              recordedAt: new Date(0).toISOString()
            }
          ]
        });
        const output = await f.composer.assemble(f.request);
        expect(output.transcript).toEqual(f.transcript);
        expect(output.historyAdoption).toBeUndefined();
        expect(f.authorize).not.toHaveBeenCalled();
      } finally {
        f.composer.release();
      }
    }
  );

  it.each(['run', 'arguments', 'digest', 'validator'] as const)(
    'rejects unbound strategy-owned %s evidence',
    async (mode) => {
      const f = await fixture();
      try {
        f.remove();
        f.composer.addStrategy({
          id: 'office-current-run-v1',
          version: 'office-current-run-v1',
          ...(mode !== 'validator' ? { validate: async () => {} } : {}),
          project: async () => [
            {
              toolCallId: 'call-0',
              expectedContent: f.transcript[2]!.content,
              content: 'replacement',
              source: {
                digest: mode === 'digest' ? 'invalid' : historyContentDigest('source'),
                evidence: {
                  runId: mode === 'run' ? 'other' : f.run.id,
                  reference: 'source',
                  callId: 'source',
                  toolCallId: 'call-0',
                  tool: 'office.use',
                  content: f.transcript[2]!.content,
                  digest: historyContentDigest(f.transcript[2]!.content),
                  arguments: mode === 'arguments' ? '{}' : f.trace.invocation.arguments
                }
              }
            }
          ]
        });
        await expect(f.composer.assemble(f.request)).rejects.toThrow();
      } finally {
        f.composer.release();
      }
    }
  );

  it('preserves batched invocation structure and reduces only a supported large receipt', async () => {
    const f = await fixture(true);
    try {
      const transcript = [...f.transcript];
      transcript[1] = {
        ...transcript[1]!,
        toolCalls: [...transcript[1]!.toolCalls!, { id: 'read', name: 'read', arguments: '{}' }]
      };
      transcript.splice(3, 0, { role: 'tool', toolCallId: 'read', content: 'diagnostic' });
      const output = await f.composer.assemble({ ...f.request, transcript });
      expect(output.transcript[1]).toEqual(transcript[1]);
      expect(output.transcript[2]!.role).toBe('tool');
      expect(output.transcript[3]).toEqual(transcript[3]);
      expect(JSON.parse(output.transcript[2]!.content).historicalEvidence.read).toMatchObject({
        callId: 'canonical-0',
        part: 'result'
      });
    } finally {
      f.composer.release();
    }
  });

  it('recovers old Word write arguments without losing explanations, neighboring calls or corrections', async () => {
    const f = await fixture(true, 'auto');
    try {
      const [first, second] = [f.transcript[1]!, f.transcript[3]!];
      first.content = '先补齐第二章。';
      first.reasoning = 'private';
      second.content = '再补第三章。';
      const before = { id: 'before', name: 'office.inspect', arguments: '{"arguments":{}}' };
      const after = { ...before, id: 'after' };
      second.toolCalls = [before, ...second.toolCalls!, after];
      const left = { role: 'tool' as const, toolCallId: 'before', content: 'other receipt' };
      const right = { ...left, toolCallId: 'after', content: 'another receipt' };
      const feedback = { role: 'user' as const, content: '保留原有表格。' };
      f.transcript.splice(4, 1, left, f.transcript[4]!, right, feedback);
      const original = structuredClone(f.transcript);
      const output = await f.composer.assemble(f.request);
      expect(f.transcript).toEqual(original);
      expect(output.transcript).toEqual([
        original[0],
        { role: 'assistant', content: first.content, reasoning: first.reasoning },
        expect.objectContaining({ role: 'assistant' }),
        { role: 'assistant', content: second.content, toolCalls: [before] },
        left,
        expect.objectContaining({ role: 'assistant' }),
        { role: 'assistant', content: '', toolCalls: [after] },
        right,
        feedback,
        ...original.slice(-4)
      ]);
      expect(JSON.stringify(output.transcript.slice(0, -4))).not.toContain('PAYLOAD');
      const fact = JSON.parse(JSON.parse(output.transcript[5]!.content.split('\n')[1]!).content);
      expect(fact.invocationSummary.readRecordedArguments).toMatchObject({
        tool: 'agent.result',
        part: 'arguments',
        callId: 'canonical-1',
        expectedDigest: historyContentDigest(f.entries.get('call-1')!.arguments!.content)
      });
      const adoption = output.historyAdoption!;
      assertHistoryAdoption(
        referenceRequestFacts(f.request),
        adoption,
        output.transcript,
        f.request.tools
      );
      await f.composer.validateHistory(referenceRequestFacts(f.request), adoption);
      f.authorize.mockRejectedValue(new Error('source_denied'));
      await expect(
        f.composer.validateHistory(referenceRequestFacts(f.request), adoption)
      ).rejects.toThrow('source_denied');
    } finally {
      f.composer.release();
    }
  });

  it.each(['docx', 'xlsx', 'pptx'] as const)(
    'keeps grouped %s write receipts in order even when only their arguments are large',
    async (format) => {
      const f = await fixture(true, 'auto');
      try {
        const first = f.transcript[1]!;
        first.toolCalls!.push(...f.transcript[3]!.toolCalls!);
        f.transcript.splice(3, 1);
        for (const result of f.transcript.slice(2, 4)) {
          const evidence = f.entries.get(result.toolCallId!)!;
          const compact = {
            ...JSON.parse(evidence.result.content),
            format,
            sourceName: '稿件.' + format,
            metadata: {}
          };
          result.content = JSON.stringify(compact);
          const call = first.toolCalls!.find((item) => item.id === result.toolCallId)!;
          const input = JSON.parse(call.arguments);
          const text = input.arguments.commands[0].text;
          if (format === 'xlsx')
            input.arguments.commands = [
              { type: 'setTableCell', sheetId: 's1', cell: 'A1', value: text }
            ];
          if (format === 'pptx') {
            input.operation = 'generatepage';
            input.arguments = {
              documentId: compact.documentId,
              pageIndex: compact.version,
              plan: { title: '稿件', body: [text] }
            };
          }
          call.arguments = JSON.stringify(input);
          const revised = {
            ...evidence,
            arguments: { ...evidence.arguments!, content: call.arguments },
            result: { ...evidence.result, content: result.content }
          };
          f.entries.set(result.toolCallId!, revised);
          f.entries.set(evidence.callId, revised);
        }
        const output = await f.composer.assemble(f.request);
        const old = output.transcript.slice(1, -4);
        expect(old.map((entry) => JSON.parse(entry.content.split('\n')[1]!).reference)).toEqual([
          'canonical-0',
          'canonical-1'
        ]);
        expect(JSON.stringify(old)).not.toContain('PAYLOAD');
        await f.composer.validateHistory(referenceRequestFacts(f.request), output.historyAdoption!);
      } finally {
        f.composer.release();
      }
    }
  );

  it.each(['reordered', 'media', 'failure', 'no-readback'] as const)(
    'keeps the original grouped Word arguments for %s',
    async (mode) => {
      const f = await fixture(true, 'auto');
      try {
        const entry = f.transcript[1]!;
        entry.content = '保持说明。';
        entry.toolCalls!.push({ id: 'other', name: 'office.inspect', arguments: '{}' });
        if (mode === 'media')
          entry.contentParts = [
            {
              type: 'image',
              source: { kind: 'attachment', attachmentId: 'media', mediaType: 'image/png' }
            }
          ];
        if (mode === 'failure') f.transcript[2]!.isError = true;
        if (mode === 'no-readback') f.request.tools = [];
        f.transcript.splice(mode === 'reordered' ? 2 : 3, 0, {
          role: 'tool',
          toolCallId: 'other',
          content: 'receipt'
        });
        const output = await f.composer.assemble(f.request);
        expect(output.transcript[1]).toEqual(entry);
      } finally {
        f.composer.release();
      }
    }
  );

  it.each([
    'full',
    'failed',
    'unknown',
    'arguments-changed',
    'result-changed',
    'unsupported',
    'missing-readback'
  ] as const)('retains originals for %s', async (mode) => {
    const f = await fixture(false, mode === 'full' ? 'full' : undefined);
    try {
      if (mode === 'failed' || mode === 'unknown') f.runs.readToolEvidence.mockResolvedValue(null);
      if (mode === 'arguments-changed' || mode === 'result-changed') {
        for (const [id, value] of f.entries)
          f.entries.set(
            id,
            mode === 'arguments-changed'
              ? { ...value, arguments: { content: '{}', encoding: 'recorded-json' } }
              : { ...value, result: { content: '{}', encoding: 'stored-json' } }
          );
      }
      if (mode === 'unsupported')
        f.authorize.mockRejectedValue(new Error('office_run_evidence_unsupported'));
      if (mode === 'missing-readback') f.request.tools = [];
      const output = await f.composer.assemble(f.request);
      expect(output.transcript).toEqual(f.transcript);
      expect(output.compactedEntryCount).toBe(0);
    } finally {
      f.composer.release();
    }
  });

  it.each(['revoked', 'changed', 'strategy-removed', 'principal', 'pending-tool'] as const)(
    'refuses %s between assembly and adoption',
    async (mode) => {
      const f = await fixture();
      try {
        const output = await f.composer.assemble(f.request);
        if (mode === 'revoked') f.authorize.mockRejectedValue(new Error('source_denied'));
        if (mode === 'changed') f.entries.delete('canonical-0');
        if (mode === 'strategy-removed') f.remove();
        if (mode === 'pending-tool')
          f.runs.getWorkingSnapshot.mockImplementation(async () => ({
            run: workingRunIdentity(f.run),
            prompt: 'task',
            inputAdoption: { coverage: 'unavailable', adopted: [], pending: [] },
            calls: [
              {
                callId: 'unseen-pending',
                tool: 'write',
                status: 'pending',
                recordedAt: new Date(0).toISOString(),
                generation: 1
              }
            ]
          }));
        if (mode === 'principal')
          f.request.principal = { ...f.request.principal!, subject: { kind: 'user', id: 'other' } };
        await expect(
          f.composer.validateHistory(referenceRequestFacts(f.request), output.historyAdoption!)
        ).rejects.toThrow();
      } finally {
        f.composer.release();
      }
    }
  );

  it('revalidates the projected native request immediately before provider dispatch', async () => {
    const f = await fixture(true);
    try {
      const invocation = invocationFor({ runId: f.run.id } as never, 'model');
      Object.assign(invocation, {
        bindingDigest: f.run.binding!.closureDigest,
        principal: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          subjectKind: 'user',
          subjectId: 'owner',
          source: 'http-session'
        },
        modelIdentifier: null
      });
      let seen: ModelGenerateRequest | undefined;
      let revoke = false;
      const client = {
        id: 'test',
        generate: async (request: ModelGenerateRequest) => {
          if (revoke) f.authorize.mockRejectedValue(new Error('source_denied'));
          await validateModelDispatch(request);
          seen = request;
          return { content: 'done', toolCalls: [] };
        }
      };
      const adapter = new GovernedLlmAdapter(
        { route: { name: 'fixture' } },
        () => client,
        async () => invocation,
        nativeCurrentRunContext(f.runs, () => f.composer)
      );
      const messages = f.transcript.map((entry) =>
        entry.role === 'user'
          ? createUserMessage({
              source: { kind: 'user' },
              content: [{ type: 'text', text: entry.content }]
            })
          : entry.role === 'assistant'
            ? createAssistantMessage({
                source: { provider: 'route', model: 'test' },
                content: entry.toolCalls!.map((call) => ({
                  type: 'tool-call' as const,
                  ...call,
                  id: ToolCallId(call.id)
                }))
              })
            : createToolResultMessage({
                callId: ToolCallId(entry.toolCallId!),
                content: [{ type: 'text', text: entry.content }],
                isError: false
              })
      );
      const options = {
        provider: 'route',
        model: 'test',
        sessionId: SessionId('runtime-session'),
        messages,
        tools: f.request.tools!.map((tool) => ({
          name: tool.id,
          description: 'read',
          parameters: tool.inputSchema!
        }))
      };
      for await (const _chunk of adapter.stream(options)) {
        /* consume */
      }
      expect(seen?.transcript).toHaveLength(7);
      expect(seen?.contextPack?.historyAdoption?.entries).toHaveLength(2);
      assertContextPackInput(seen!, seen!.contextPack!);
      expect(messages).toHaveLength(9);
      revoke = true;
      await expect(
        (async () => {
          for await (const _chunk of adapter.stream(options)) {
            /* consume */
          }
        })()
      ).rejects.toThrow('source_denied');
    } finally {
      f.composer.release();
    }
  });

  it('blocks explicit HTTP retry after a selected current-Run source is revoked', async () => {
    const f = await fixture();
    let received = 0;
    const server = createServer((_request, response) => {
      received++;
      f.authorize.mockRejectedValue(new Error('source_denied'));
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing server');
      const assembled = await f.composer.assemble(f.request);
      const request: ModelGenerateRequest = {
        transcript: assembled.transcript,
        tools: [...f.request.tools!],
        beforeDispatch: async () =>
          f.composer.validateHistory(referenceRequestFacts(f.request), assembled.historyAdoption!)
      };
      request.contextPack = createContextPackManifest(request, {
        strategyVersion: assembled.strategyVersion,
        historyAdoption: assembled.historyAdoption!
      });
      const adapter = new OpenAIChatModelAdapter({
        baseUrl: `http://127.0.0.1:${address.port}`,
        model: 'fixture',
        apiKey: 'fixture',
        timeoutMs: 1000
      });
      await expect(
        generateWithEmptyCompletionRetry((input) => adapter.generate(input), request)
      ).rejects.toMatchObject({ code: 'provider_empty_completion' });
      expect(received).toBe(1);
      await expect(
        generateWithEmptyCompletionRetry((input) => adapter.generate(input), request)
      ).rejects.toThrow('source_denied');
      expect(received).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      f.composer.release();
    }
  });

  it.each(['office-current-run-v1', 'office-combined-v1'])(
    'drives the real legacy loop without repeating writes: %s',
    async (strategy) => {
      const f = await fixture();
      const combined = strategy === 'office-combined-v1';
      const store = new InMemoryRunStore();
      if (combined) vi.spyOn(store, 'revalidateSessionRun').mockResolvedValue({ ok: true });
      const composer = new AgentContextService(
        new Context(),
        agentContextConfigSchema.parse({ strategy })
      );
      composer.addStrategy(
        combined
          ? officeCombinedStrategy(store, f.reader, { authorize: async () => {} })
          : officeCurrentRunStrategy(store, { authorize: async () => {} })
      );
      const native = new NativeAgentTools({ store });
      let writes = 0;
      const seen: ModelGenerateRequest[] = [];
      const principal = f.run.input.principal!;
      const service = new AgentRunService({
        approvalPolicy: runApproval(store),
        store,
        context: composer,
        scope: { tenantId: 'tenant', workspaceId: 'workspace' },
        authority: 'test',
        targets: [
          new LocalTrustedTarget(
            {
              id: 'scripted',
              generate: async (request) => {
                await validateModelDispatch(request);
                seen.push(request);
                return writes < 4
                  ? {
                      content: null,
                      toolCalls: [
                        {
                          id: `write-${writes}`,
                          name: 'office.use',
                          arguments: f.trace.invocation.arguments
                        }
                      ]
                    }
                  : { content: 'done', toolCalls: [] };
              }
            },
            [
              {
                id: 'office.use',
                version: '1.0.0',
                sideEffect: 'idempotent',
                inputSchema: { type: 'object' },
                run: async () => ({ ...f.trace.result, version: ++writes })
              }
            ]
          ),
          native
        ],
        resolver: {
          resolveForSubmission: async ({ submission }) => ({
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
          })
        },
        revalidator: { revalidateForDispatch: async () => ({ ok: true }) }
      });
      try {
        const submitted = await service.submit(
          {
            idempotencyKey: 'current-window',
            prompt: '保留用户约束',
            tools: ['agent.result', 'office.use', ...(combined ? ['session.evidence.read'] : [])]
          },
          // This fixture authorizes its four in-memory writes; approval behavior has its own suite.
          {
            principal,
            approvalMode: 'full_access',
            ...(combined ? { sessionContext: f.run.input.sessionContext! } : {})
          }
        );
        if (submitted.outcome !== 'created') throw new Error('submit failed');
        await service.dispatchAll();
        expect((await store.getRun(submitted.run.id))?.status).toBe('succeeded');
        expect(writes).toBe(4);
        expect(seen).toHaveLength(5);
        expect(seen[4]!.contextPack?.historyAdoption?.entries).toHaveLength(combined ? 3 : 2);
        const calls = (await store.listCalls(submitted.run.id)).filter(
          (call) => call.kind === 'tool'
        );
        expect(calls).toHaveLength(4);
        for (const call of calls) {
          expect(call.input['rawArguments']).toBe(f.trace.invocation.arguments);
          expect(call.result).toHaveProperty('metadata.text');
          expect(
            (await store.readToolEvidence(submitted.run.id, call.id))?.arguments?.content
          ).toBe(f.trace.invocation.arguments);
        }
      } finally {
        await native.close();
        composer.release();
        f.composer.release();
      }
    }
  );

  it.each(['office-current-run-v1', 'office-combined-v1'])(
    'resumes the real native loop and rolls back to full context: %s',
    async (strategy) => {
      const f = await fixture(true, strategy);
      const combined = strategy === 'office-combined-v1';
      const table = new FixtureSessionTable();
      const ledger = new MemoryRunLedger({ table });
      ledger.seedRun(f.run.id);
      const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'current-owner' });
      let orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
      const full = new AgentContextService(
        new Context(),
        agentContextConfigSchema.parse({ strategy: 'full' })
      );
      let selectedComposer = f.composer;
      f.runs.readToolEvidence.mockImplementation(async (runId, callId) => {
        const rows = await ledger.loadCorrelations(runId);
        const row =
          rows.find((row) => row.callId === callId) ??
          rows.find((row) => row.callId === `tool:${callId}`);
        if (!row || row.kind !== 'tool' || row.receipt?.outcome !== 'succeeded') return null;
        return nativeToolEvidence({
          callId: row.callId,
          tool: row.providerOrTool,
          arguments: row.intent?.arguments,
          value: (row.receipt.result as { value: unknown }).value
        });
      });
      const tools = new NativeAgentTools({ store: f.runs as never });
      const specs = tools
        .toolSpecs()
        .filter(
          (spec) => spec.id === 'agent.result' || (combined && spec.id === 'session.evidence.read')
        );
      f.run.binding = {
        ...f.run.binding!,
        tools: ['agent.result', 'office.use', ...(combined ? ['session.evidence.read'] : [])].map(
          (capability) => ({
            capability,
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: []
          })
        )
      };
      let writes = 0;
      const seen: ModelGenerateRequest[] = [];
      try {
        const generation = await bootstrap.mount({
          role: 'api',
          publicationId: 'current-publication',
          ownerId: 'current-owner',
          entries: [{ id: 'persistence', name: 'current-persistence' }],
          moduleResolver: fixtureResolver(
            new Map([
              [
                'current-persistence',
                createMemoryPersistencePlugin('current-persistence', [], table)
              ]
            ])
          )
        });
        // Explicitly authorize only this in-memory context/replay fixture's tools.
        // The test exercises context persistence, not model behavior or user approval.
        generation.internalContext().provide('approval', {
          check: async (execution) =>
            ['office.use', 'session.evidence.read', 'agent.result'].includes(execution.name)
              ? { kind: 'allow' as const }
              : { kind: 'deny' as const, reason: 'outside Office context fixture grant' },
          request: async () => {
            throw new Error('No approval interaction expected');
          }
        });
        bootstrap.registerGovernedRoutes({
          routes: { route: { name: 'fixture' } },
          clientFor: () => ({
            id: 'scripted',
            generate: async (request) => {
              await validateModelDispatch(request);
              seen.push(request);
              return writes < 4
                ? {
                    content: null,
                    toolCalls: [
                      {
                        id: `native-write-${writes}`,
                        name: 'office.use',
                        arguments: f.trace.invocation.arguments
                      }
                    ]
                  }
                : { content: 'done', toolCalls: [] };
            }
          }),
          historyProjection: nativeCurrentRunContext(f.runs, () => selectedComposer),
          resolveInvocation: async (input) => {
            const ownership = await ledger.resolveRunForSession(input.sessionId!);
            if (!ownership) return null;
            return {
              ...invocationFor(ownership, input.callId),
              bindingDigest: f.run.binding!.closureDigest,
              principal: {
                tenantId: 'tenant',
                workspaceId: 'workspace',
                subjectId: 'owner',
                subjectKind: 'user',
                source: 'http-session'
              }
            };
          }
        });
        bootstrap.registerCapabilityTools(
          defineNativeToolDefinitions({
            specs: [
              ...specs,
              {
                id: 'office.use',
                description: 'Office fixture',
                sideEffect: 'idempotent',
                schema: {
                  type: 'object',
                  properties: { operation: { type: 'string' }, arguments: { type: 'object' } }
                }
              }
            ],
            runFor: async () => f.run,
            invoke: async (id) => {
              if (id !== 'office.use') throw new Error('unexpected read');
              return { ...f.trace.result, version: ++writes };
            }
          })
        );
        const start = {
          ...(combined
            ? {
                sessionContext: f.run.input.sessionContext!,
                historyContext: nativeSessionHistoryContext(f.runs, {
                  projectHistory: (request) => selectedComposer.projectHistory(request),
                  validateHistory: (request, adoption) =>
                    selectedComposer.validateHistory(request, adoption)
                })
              }
            : {}),
          executionBinding: f.run.binding!,
          ownership: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            conversationId: 'conversation',
            runId: f.run.id,
            runtimeSessionId: 'native-current',
            publicationId: 'current-publication',
            generationId: generation.id,
            createdAt: new Date().toISOString()
          },
          agentOptions: { provider: 'route', model: 'fixture' },
          resume: false
        };
        let selected = await orchestrator.selectOrCreate(start);
        if (selected.path !== 'bridge') throw new Error('Expected native loop');
        await orchestrator.deliver(f.run.id, 'initial', '保留用户约束');
        await selected.run.whenIdle();
        expect(writes).toBe(4);
        expect(seen).toHaveLength(5);
        expect(seen[4]!.contextPack?.historyAdoption?.entries).toHaveLength(combined ? 3 : 2);
        const originalJournal = JSON.stringify(table.peek('native-current'));
        expect(originalJournal).toContain('PAYLOAD');
        await orchestrator.dispose();
        orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
        selected = await orchestrator.selectOrCreate({ ...start, resume: true });
        if (selected.path !== 'bridge') throw new Error('Expected resumed loop');
        await orchestrator.deliver(f.run.id, 'resume', '继续，保留第二页');
        await selected.run.whenIdle();
        expect(seen.at(-1)!.contextPack?.historyAdoption?.entries).toHaveLength(combined ? 3 : 2);
        expect(JSON.stringify(seen.at(-1)!.transcript)).toContain('继续，保留第二页');
        selectedComposer = full;
        await orchestrator.deliver(f.run.id, 'full', '核对原文');
        await selected.run.whenIdle();
        const final = seen.at(-1)!;
        expect(final.contextPack?.historyAdoption).toBeUndefined();
        const toolResults = final.transcript.filter((entry) => entry.role === 'tool');
        expect(
          toolResults.filter((entry) => entry.toolCallId?.startsWith('native-write-'))
        ).toHaveLength(4);
        expect(
          toolResults.filter((entry) => entry.toolCallId?.startsWith('history_'))
        ).toHaveLength(combined ? 1 : 0);
        expect(writes).toBe(4);
        expect(
          (await ledger.loadCorrelations(f.run.id)).filter((row) => row.kind === 'tool')
        ).toHaveLength(4);
      } finally {
        await orchestrator.dispose();
        await bootstrap.close();
        await tools.close();
        full.release();
        f.composer.release();
      }
    }
  );

  it('recognizes a fully settled out-of-order batch without dropping its pairs', () => {
    const entries: DriverTranscriptEntry[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'a', name: 'a', arguments: '{}' },
          { id: 'b', name: 'b', arguments: '{}' }
        ]
      },
      { role: 'tool', toolCallId: 'b', content: 'b' },
      { role: 'tool', toolCallId: 'a', content: 'a' }
    ];
    expect([...olderSettledToolResults(entries)]).toEqual([]);
  });
});
