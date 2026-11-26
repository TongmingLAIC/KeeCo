import { Context } from '@keeco/cordis';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentContextService,
  agentContextConfigSchema,
  workingSetStrategy
} from '@keeco/agent-context';
import {
  assertHistoryAdoption,
  mergeHistoryAdoptions,
  sessionContextTranscript,
  sessionToolEvidence,
  referenceRequestFacts,
  historyContentDigest,
  workingRunIdentity,
  validateModelDispatch,
  assertContextPackInput,
  type AgentContextAssemblyRequest,
  type AgentHistoryAdoption,
  type DriverTranscriptEntry,
  type RunToolEvidence,
  type ModelGenerateRequest
} from '@keeco/agent-runtime';
import {
  NativeAgentTools,
  automaticCodingContextStrategy,
  GovernedLlmAdapter,
  nativeSessionHistoryContext,
  nativeCurrentRunContext,
  officeCombinedStrategy
} from '@keeco/execution-plane';
import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage,
  ToolCallId,
  SessionId
} from '@keeco/harness/runtime/types';
import { joinContextSections } from '@keeco/harness/runtime/context';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { invocationFor } from './fixtures/dsh-run-path/helpers.js';

async function fixture(
  version: 'office-combined-v1' | 'office-combined-v2' | 'working-set-v1' = 'office-combined-v1'
) {
  const f = await evidenceFixture('Old arguments {{literal}} 😀'.repeat(1000));
  f.run.status = 'running';
  const current: DriverTranscriptEntry[] = [{ role: 'user', content: '保留用户约束' }];
  const entries = new Map<string, RunToolEvidence>();
  for (let index = 0; index < 4; index++) {
    const id = `live-${index}`,
      callId = `canonical-${index}`;
    const arguments_ = JSON.stringify({
      operation: 'compose',
      arguments: {
        documentId: 'document',
        plan: { kind: 'docx', blocks: [{ type: 'paragraph', text: 'New body 😀'.repeat(1000) }] }
      }
    });
    const content = JSON.stringify({ ...f.trace.result, version: index + 3 });
    const evidence: RunToolEvidence = {
      callId,
      tool: 'session.office',
      arguments: { content: arguments_, encoding: 'recorded-json' },
      result: { content, encoding: 'stored-json' }
    };
    entries.set(id, evidence);
    entries.set(callId, evidence);
    current.push(
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id, name: evidence.tool, arguments: arguments_ }]
      },
      { role: 'tool', toolCallId: id, toolName: evidence.tool, content }
    );
  }
  const runs = {
    getRun: vi.fn(async () => structuredClone(f.run)),
    getWorkingSnapshot: async () => ({
      run: workingRunIdentity(f.run),
      prompt: 'task',
      inputAdoption: { coverage: 'unavailable' as const, adopted: [], pending: [] },
      calls: []
    }),
    readToolEvidence: vi.fn(async (_run: string, callId: string) =>
      structuredClone(entries.get(callId) ?? null)
    ),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const authorizeCurrent = vi.fn(async () => {});
  const composer = new AgentContextService(
    new Context(),
    agentContextConfigSchema.parse({ strategy: version })
  );
  const domain = officeCombinedStrategy(
    runs,
    f.reader,
    { authorize: authorizeCurrent },
    version === 'working-set-v1' ? 'office-combined-v2' : version
  );
  composer.addStrategy(version === 'working-set-v1' ? workingSetStrategy([domain]) : domain);
  const target = new NativeAgentTools({ store: runs as never });
  const tools = target
    .toolSpecs()
    .filter((tool) => ['agent.result', 'session.evidence.read'].includes(tool.id))
    .map((tool) => ({ id: tool.id, inputSchema: tool.schema, description: tool.description }));
  await target.close();
  const request: AgentContextAssemblyRequest = {
    runId: f.run.id,
    iteration: 4,
    principal: f.run.input.principal!,
    scope: { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId },
    sessionId: 'session',
    transcript: [...sessionContextTranscript([f.section]), ...current],
    historicalEvidence: [f.evidence],
    tools
  };
  const history = nativeSessionHistoryContext(runs, composer);
  return { ...f, runs, current, entries, authorizeCurrent, composer, request, history };
}

describe('combined Office context policy', () => {
  it.each(['oversized', 'older'])(
    'replays %s generated-page results across a question boundary through the original Session reader',
    async (kind) => {
      const f = await fixture();
      const tool = 'office.generatepage';
      const receipt = {
        documentId: 'document',
        version: 3,
        digest: 'd'.repeat(64),
        format: 'pptx',
        metadata: {
          generation: {
            id: 'generation',
            pages: ['page text'.repeat(kind === 'older' ? 160 : 2500)]
          }
        }
      };
      const trace = {
        ...f.trace,
        callId: 'page-receipt',
        tool,
        invocation: {
          id: 'generate-one',
          name: tool,
          arguments: JSON.stringify({
            arguments: {
              documentId: 'document',
              generationId: 'generation',
              pageIndex: 0,
              plan: { title: 'Introduction' }
            }
          })
        },
        result: {
          isError: false,
          value: receipt,
          content: [{ type: 'text', text: JSON.stringify(receipt) }]
        }
      };
      const reference = 'call:previous:page-receipt';
      await f.store.foldItemEvent(f.scope, 'session', {
        ...f.fold,
        itemId: reference,
        payload: { ...f.fold.payload, callId: trace.callId, tool }
      });
      f.getCall.mockResolvedValue(trace);
      const section = {
        ...f.section,
        text: JSON.stringify({ traceReference: reference, trace: JSON.stringify(trace) })
      };
      f.run.input.sessionContext!.sections = [section];
      const composer = new AgentContextService(
        new Context(),
        agentContextConfigSchema.parse({
          maxCharacters: kind === 'older' ? 4096 : 1_000_000,
          summaryCharacters: 1024
        })
      );
      composer.addStrategy(
        automaticCodingContextStrategy(f.runs, [
          officeCombinedStrategy(
            f.runs,
            f.reader,
            { authorize: f.authorizeCurrent },
            'office-combined-v2'
          )
        ])
      );
      const previous = sessionContextTranscript([section]);
      const transcript = [
        ...previous,
        ...(kind === 'older'
          ? f.current
              .slice(-4)
              .map((entry) => (entry.role === 'tool' ? { ...entry, content: '{}' } : entry))
          : []),
        { role: 'user' as const, content: 'Use the blue theme' }
      ];
      const request = {
        ...f.request,
        transcript,
        historicalEvidence: sessionToolEvidence([section])
      };
      const out = await composer.projectHistory(request);
      expect(out.compactedEntryCount).toBe(1);
      expect(out.transcript[0]).toEqual(transcript[0]);
      expect(out.transcript.slice(2)).toEqual(transcript.slice(2));
      const view = JSON.parse(out.transcript[1]!.content);
      expect(view.retained).toMatchObject({
        documentId: 'document',
        version: 3,
        digest: receipt.digest
      });
      expect(view.historicalEvidence.read).toEqual({
        tool: 'session.evidence.read',
        reference,
        digest: historyContentDigest(previous[1]!.content),
        part: 'receipt'
      });
      expect(
        (await f.reader.read(f.run, reference, view.historicalEvidence.read.digest)).content
      ).toBe(previous[1]!.content);
      await composer.validateHistory(request, out.historyAdoption!);
      f.authorizeSource.mockResolvedValue('unsupported');
      expect((await composer.projectHistory(request)).transcript).toEqual(transcript);
      f.authorizeSource.mockResolvedValue(false);
      await expect(composer.validateHistory(request, out.historyAdoption!)).rejects.toThrow();
    }
  );

  it('revalidates working-set source ownership after reconstructing the native projection', async () => {
    const f = await fixture('working-set-v1');
    const restored = new AgentContextService(
      new Context(),
      agentContextConfigSchema.parse({ strategy: 'working-set-v1' })
    );
    restored.addStrategy(
      workingSetStrategy([
        officeCombinedStrategy(
          f.runs,
          f.reader,
          { authorize: f.authorizeCurrent },
          'office-combined-v2'
        )
      ])
    );
    try {
      const invocation = {
        ...invocationFor({ runId: f.run.id } as never, 'working-set-model'),
        bindingDigest: f.run.binding!.closureDigest,
        principal: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          subjectKind: 'user' as const,
          subjectId: 'owner',
          source: 'http-session' as const
        }
      };
      const projected = await nativeCurrentRunContext(f.runs, () => f.composer).project(
        invocation,
        {
          transcript: f.current,
          tools: [...f.request.tools!]
        }
      );
      expect(projected.adoption?.entries).toHaveLength(2);
      expect(
        projected.adoption?.entries.every(
          (entry) => entry.sourcePolicy?.id === 'office-combined-v2'
        )
      ).toBe(true);
      expect(projected.transcript.slice(-4)).toEqual(f.current.slice(-4));
      await projected.validate();
      const saved = JSON.parse(JSON.stringify(projected.adoption)) as AgentHistoryAdoption;
      await restored.validateHistory(saved.request, saved);
      f.authorizeCurrent.mockRejectedValue(new Error('current_source_denied'));
      await expect(restored.validateHistory(saved.request, saved)).rejects.toThrow(
        'current_source_denied'
      );
      await expect(projected.validate()).rejects.toThrow('current_source_denied');
    } finally {
      restored.release();
      f.composer.release();
    }
  });
  it.each(['office-combined-v1', 'office-combined-v2', 'working-set-v1'] as const)(
    'combines both source owners and keeps readback dependencies explicit: %s',
    async (version) => {
      const f = await fixture(version);
      try {
        const original = structuredClone(f.request);
        const result = await f.composer.assemble(f.request);
        expect(f.request).toEqual(original);
        expect(result.compactedEntryCount).toBe(3);
        expect(result.transcript.slice(-4)).toEqual(f.current.slice(-4));
        expect(result.transcript.some((entry) => entry.content === '保留用户约束')).toBe(true);
        expect(result.historyAdoption?.requiredTools?.map((tool) => tool.id)).toEqual([
          'session.evidence.read',
          'agent.result'
        ]);
        expect(result.historyAdoption?.entries.map((entry) => entry.reference)).toEqual([
          f.evidence.reference,
          'canonical-0',
          'canonical-1'
        ]);
        expect(result.historyAdoption?.entries.every((entry) => !entry.containerDigest)).toBe(true);
        await f.composer.validateHistory(
          referenceRequestFacts(f.request),
          JSON.parse(JSON.stringify(result.historyAdoption))
        );
        expect((await f.reader.read(f.run, f.evidence.reference, f.evidence.digest)).content).toBe(
          f.evidence.content
        );
        expect(
          (await f.runs.readToolEvidence(f.run.id, 'canonical-0'))?.arguments?.content
        ).toContain('New body');
      } finally {
        f.composer.release();
      }
    }
  );

  it.each(['agent.result', 'session.evidence.read', 'both'] as const)(
    'does not require the unused %s readback tool',
    async (missing) => {
      const f = await fixture();
      try {
        f.request.tools = f.request.tools!.filter(
          (tool) => missing !== 'both' && tool.id !== missing
        );
        const result = await f.composer.assemble(f.request);
        expect(result.compactedEntryCount).toBe(
          missing === 'both' ? 0 : missing === 'agent.result' ? 1 : 2
        );
        expect(result.historyAdoption?.requiredTools?.map((tool) => tool.id) ?? []).toEqual(
          missing === 'both'
            ? []
            : [missing === 'agent.result' ? 'session.evidence.read' : 'agent.result']
        );
      } finally {
        f.composer.release();
      }
    }
  );

  it.each(['history', 'current'] as const)(
    'refuses revoked %s sources after mixed assembly',
    async (owner) => {
      const f = await fixture();
      try {
        const result = await f.composer.assemble(f.request);
        if (owner === 'history') f.authorizeSource.mockResolvedValue(false);
        else f.authorizeCurrent.mockRejectedValue(new Error('current_source_denied'));
        await expect(
          f.composer.validateHistory(referenceRequestFacts(f.request), result.historyAdoption!)
        ).rejects.toThrow('source_denied');
      } finally {
        f.composer.release();
      }
    }
  );

  it('merges native container and live transcript adoption without weakening either final validator', async () => {
    const f = await fixture();
    try {
      const snapshot = f.run.input.sessionContext!;
      const historicalMedia = {
        role: 'input' as const,
        text: 'Earlier attachment',
        inputId: 'media-input',
        contentParts: [
          {
            type: 'image' as const,
            source: { kind: 'attachment' as const, attachmentId: 'earlier', mediaType: 'image/png' }
          }
        ]
      };
      snapshot.sections = [historicalMedia, ...snapshot.sections];
      f.run.input.materialParts = [
        {
          type: 'file',
          source: { kind: 'attachment', attachmentId: 'current', mediaType: 'text/plain' }
        }
      ];
      const history = await f.history.assemble({
        runId: f.run.id,
        snapshot: f.run.input.sessionContext!,
        tools: f.request.tools!
      });
      const historical = (history.evidence!.value as { adoption: AgentHistoryAdoption }).adoption;
      const live = await f.composer.projectHistory({
        ...f.request,
        transcript: f.current,
        historicalEvidence: []
      });
      const merged = mergeHistoryAdoptions([historical, live.historyAdoption!])!;
      const transcript: DriverTranscriptEntry[] = [
        { role: 'user', content: history.text },
        ...live.transcript
      ];
      expect(merged.containerDigest).toBeUndefined();
      expect(merged.entries[0]!.containerDigest).toBe(historical.containerDigest);
      expect(merged.entries.slice(1).every((entry) => !entry.containerDigest)).toBe(true);
      assertHistoryAdoption(merged.request, merged, transcript, f.request.tools);
      await f.composer.validateHistory(merged.request, merged);
      for (const mutation of [
        'missing-container',
        'duplicate-container',
        'wrong-placement',
        'tool-removed'
      ] as const) {
        const changed = structuredClone(transcript);
        const adoption = structuredClone(merged);
        if (mutation === 'missing-container') changed.shift();
        if (mutation === 'duplicate-container') changed.push(changed[0]!);
        if (mutation === 'wrong-placement')
          Object.assign(adoption.entries[1]!, { containerDigest: historical.containerDigest });
        expect(() =>
          assertHistoryAdoption(
            adoption.request,
            adoption,
            changed,
            mutation === 'tool-removed' ? f.request.tools!.slice(0, 1) : f.request.tools
          )
        ).toThrow();
      }
      const invocation = {
        ...invocationFor({ runId: f.run.id } as never, 'model'),
        bindingDigest: f.run.binding!.closureDigest,
        principal: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          subjectKind: 'user' as const,
          subjectId: 'owner',
          source: 'http-session' as const
        }
      };
      let sent: ModelGenerateRequest | undefined;
      let revokeOnDispatch: 'history' | 'current' | null = null;
      const adapter = new GovernedLlmAdapter(
        { route: { name: 'fixture' } },
        () => ({
          id: 'test',
          generate: async (request) => {
            if (revokeOnDispatch === 'history') f.authorizeSource.mockResolvedValue(false);
            if (revokeOnDispatch === 'current')
              f.authorizeCurrent.mockRejectedValue(new Error('current_source_denied'));
            await validateModelDispatch(request);
            sent = request;
            return { content: 'done', toolCalls: [] };
          }
        }),
        async () => invocation,
        nativeCurrentRunContext(f.runs, () => f.composer)
      );
      const sections = [
        { name: `keeco-session:transcript:${snapshot.digest}`, text: history.text }
      ];
      const options = {
        provider: 'route',
        model: 'fixture',
        sessionId: SessionId('runtime'),
        messages: [
          createUserMessage({
            source: { kind: 'runtime-context', form: 'snapshot', sections },
            content: [{ type: 'text', text: joinContextSections(sections) }]
          }),
          ...f.current.map((entry) =>
            entry.role === 'user'
              ? createUserMessage({
                  source: { kind: 'user' },
                  content: [{ type: 'text', text: entry.content }]
                })
              : entry.role === 'assistant'
                ? createAssistantMessage({
                    source: { provider: 'route', model: 'fixture' },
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
          )
        ],
        contextEvidence: [history.evidence!],
        beforeDispatch: history.validate,
        tools: f.request.tools!.map((tool) => ({
          name: tool.id,
          description: '',
          parameters: tool.inputSchema!
        }))
      };
      const consume = async () => {
        for await (const _chunk of adapter.stream(options)) {
          /* consume */
        }
      };
      await consume();
      expect(sent!.contextPack!.historyAdoption!.entries).toHaveLength(3);
      expect(
        sent!.contextPack!.historyAdoption!.entries.every((entry) => !entry.containerDigest)
      ).toBe(true);
      expect(
        sent!.transcript.filter((entry) => entry.contentParts).map((entry) => entry.contentParts)
      ).toEqual([historicalMedia.contentParts, f.run.input.materialParts]);
      assertContextPackInput(sent!, sent!.contextPack!);
      revokeOnDispatch = 'history';
      await expect(consume()).rejects.toThrow('source_denied');
      f.authorizeSource.mockResolvedValue(true);
      revokeOnDispatch = 'current';
      await expect(consume()).rejects.toThrow('source_denied');
    } finally {
      f.composer.release();
    }
  });

  it.each(['request', 'strategy', 'schema', 'duplicate', 'placement'] as const)(
    'rejects conflicting %s during adoption merge',
    async (field) => {
      const f = await fixture();
      try {
        const history = await f.history.assemble({
          runId: f.run.id,
          snapshot: f.run.input.sessionContext!,
          tools: f.request.tools!
        });
        const first = (history.evidence!.value as { adoption: AgentHistoryAdoption }).adoption;
        const second = (
          await f.composer.projectHistory({
            ...f.request,
            transcript: f.current,
            historicalEvidence: []
          })
        ).historyAdoption!;
        if (field === 'request') Object.assign(second.request, { runId: 'other' });
        if (field === 'strategy') Object.assign(second.strategy, { id: 'other' });
        if (field === 'schema')
          Object.assign(second, {
            requiredTools: [
              { id: 'session.evidence.read', schemaDigest: historyContentDigest('other') }
            ]
          });
        if (field === 'duplicate')
          Object.assign(second.entries[0]!, { reference: first.entries[0]!.reference });
        if (field === 'placement')
          Object.assign(first.entries[0]!, { containerDigest: historyContentDigest('wrong') });
        await expect(
          Promise.resolve().then(() => mergeHistoryAdoptions([first, second]))
        ).rejects.toThrow();
      } finally {
        f.composer.release();
      }
    }
  );
});
