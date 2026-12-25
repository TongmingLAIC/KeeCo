import { RuntimeContextProjection } from '@keeco/harness/runtime/agent-loop';
import { Context } from '@keeco/cordis';
import { describe, expect, it, vi } from 'vitest';
import { modelContextStatisticsSchema } from '@keeco/contracts';
import { measureModelInputSize } from '@keeco/agent-protocol';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import {
  sessionContextTranscript,
  assertContextPackInput,
  renderHistoryTranscript,
  type ModelGenerateRequest,
  type AgentHistoryAdoption
} from '@keeco/agent-runtime';
import {
  GovernedLlmAdapter,
  NativeAgentTools,
  nativeSessionHistoryContext,
  officeHistoryStrategy,
  officeHistoryInspectionStrategy,
  officeHistoryFactsStrategy
} from '@keeco/execution-plane';
import {
  HarnessBootstrap,
  AgentRunOrchestrator,
  defineNativeToolDefinitions
} from '@keeco/execution-plane';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver,
  ScriptedGovernedClient,
  invocationFor
} from './fixtures/dsh-run-path/helpers.js';
import {
  renderContextSnapshot,
  renderContextSections,
  joinContextSections,
  type SystemPrompt
} from '@keeco/harness/runtime/context';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
  type Message
} from '@keeco/harness/runtime/types';
import { assembleContextFor, type AgentRegistry } from '@keeco/harness/runtime/agent';
import { Session, SessionId } from '@keeco/harness/runtime/session';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { preparedGeneration } from './fixtures/dsh-run-path/helpers.js';

async function fixture(strategy = 'office-history-v2') {
  const f = await evidenceFixture('exact {{unbound_variable}} 😀 arguments\n'.repeat(1200));
  f.run.status = 'running';
  const sourceSnapshot = f.run.input.sessionContext!;
  sourceSnapshot.sections = [
    { role: 'input', text: 'Earlier question\n“原文”', inputId: 'earlier-input' },
    { role: 'agent', text: 'Earlier answer', inputId: null },
    ...sourceSnapshot.sections
  ];
  const snapshot = structuredClone(sourceSnapshot);
  const runs = {
    getRun: vi.fn(async () => f.run),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const composer = new AgentContextService(
    new Context(),
    agentContextConfigSchema.parse({ strategy })
  );
  composer.addStrategy(officeHistoryStrategy(runs, f.reader));
  composer.addStrategy(officeHistoryFactsStrategy(runs, f.reader));
  composer.addStrategy(officeHistoryInspectionStrategy(runs, f.reader));
  const nativeTools = new NativeAgentTools({ store: runs as never });
  const spec = nativeTools.describeCapability('session.evidence.read')!;
  const tools = [{ id: spec.id, description: spec.description!, inputSchema: spec.inputSchema! }];
  const source = nativeSessionHistoryContext(runs, composer);
  const { host, generation } = await preparedGeneration('history-context');
  const prompt = generation.internalContext().get('systemPrompt') as SystemPrompt;

  prompt.context({
    name: `keeco-session:transcript:${snapshot.digest}`,
    order: 400,
    interpolate: false,
    text: (assembly) =>
      source.assemble({
        runId: f.run.id,
        snapshot,
        tools,
        ...(assembly.signal ? { signal: assembly.signal } : {})
      })
  });
  const seen: ModelGenerateRequest[] = [];
  const generate = vi.fn(async (request: ModelGenerateRequest) => {
    seen.push(request);
    return { content: 'done', toolCalls: [] };
  });
  const adapter = new GovernedLlmAdapter({ route: { name: 'fixture' } }, () => ({
    id: 'fixture',
    generate
  }));
  return {
    ...f,
    runs,
    composer,
    source,
    snapshot,
    tools,
    prompt,
    seen,
    generate,
    adapter,
    close: async () => {
      await host.close();
      await nativeTools.close();
      composer.release();
    }
  };
}

function runtimeSnapshot(
  sections: ReturnType<typeof renderContextSections>,
  text = joinContextSections(sections)
) {
  return createUserMessage({
    source: { kind: 'runtime-context', form: 'snapshot', sections },
    content: [{ type: 'text', text }]
  });
}

describe('native shared history policy', () => {
  it('keeps completed tool batches in the governed prefix without moving a snapshot across user corrections', async () => {
    const seen: ModelGenerateRequest[] = [];
    const adapter = new GovernedLlmAdapter({ route: { name: 'fixture' } }, () => ({
      id: 'fixture',
      async generate(request) {
        seen.push(request);
        return { content: 'done', toolCalls: [] };
      }
    }));
    const send = async (messages: Message[]) => {
      for await (const _chunk of adapter.stream({
        provider: 'route',
        model: 'fixture',
        messages,
        system: 'stable',
        tools: [{ name: 'read', description: 'read', parameters: { type: 'object' } }]
      })) {
        /* drain */
      }
      const request = seen.at(-1)!;
      assertContextPackInput(request, request.contextPack!);
      return request;
    };
    const user = (text: string) =>
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text }]
      });
    const calls = [ToolCallId('a'), ToolCallId('b')];
    const reply = createAssistantMessage({
      source: { provider: 'route', model: 'fixture' },
      content: calls.map((id) => ({ type: 'tool-call', name: 'read', arguments: '{}', id }))
    });
    const results = calls.map((callId) =>
      createToolResultMessage({
        callId,
        isError: false,
        content: [{ type: 'text', text: 'evidence ' + callId }]
      })
    );
    const snapshot = (text: string) => runtimeSnapshot([{ name: 'project', text }]);
    const history = [user('compare'), snapshot('old project access'), reply, ...results];
    const before = await send(history);
    const changed = await send([...history, snapshot('current project access')]);
    expect(changed.instructions).toEqual(before.instructions);
    expect(changed.tools).toEqual(before.tools);
    expect(changed.transcript.slice(0, 4)).toEqual(before.transcript.slice(0, 4));
    expect(changed.transcript.map((entry) => entry.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user'
    ]);
    expect(changed.transcript.at(-1)?.content).toContain('current project access');
    expect(JSON.stringify(changed.transcript)).not.toContain('old project access');
    const correction = await send([...history, user('Only draft, never send.')]);
    expect(correction.transcript.at(-1)?.content).toBe('Only draft, never send.');
    const listed = (skills: string, project: string) =>
      runtimeSnapshot([
        { name: 'available_skills', text: skills },
        { name: 'project', text: project }
      ]);
    const [task, , ...work] = history;
    const started = [task!, listed('skill list', 'first folder state'), ...work];
    const moved = await send([...started, listed('skill list', 'second folder state')]);
    expect(moved.transcript[1]?.content).toContain('skill list');
    expect(moved.transcript.at(-1)?.content).toContain('second folder state');
    expect(moved.transcript.at(-1)?.content).not.toContain('skill list');
    expect(JSON.stringify(moved.transcript)).not.toContain('first folder state');
    const replaced = await send([...started, listed('new skill list', 'second folder state')]);
    expect(replaced.transcript.at(-1)?.content).toContain('new skill list');
    expect(JSON.stringify(replaced.transcript)).not.toContain('"skill list');
    expect(replaced.transcript).toHaveLength(5);
    const cleared = await send([
      ...history,
      createUserMessage({
        source: { kind: 'runtime-context' },
        content: [{ type: 'text', text: 'Current runtime context: none.' }]
      })
    ]);
    expect(JSON.stringify(cleared.transcript)).not.toContain('old project access');
    expect(history[1]?.source.kind).toBe('runtime-context');
  });

  it('refreshes a restored text snapshot when its history section gains native roles', async () => {
    const ctx = new Context();
    try {
      const session = Session.create(SessionId('restore-history'));
      const text = renderHistoryTranscript([{ role: 'assistant', content: 'Earlier answer' }]);
      const legacy = [{ name: 'keeco-session:old', text }];
      const structured = [{ name: 'keeco-session:transcript:old', text }];
      session.append('user/message', runtimeSnapshot(legacy), { surfaceOp: 'append' });
      const projection = new RuntimeContextProjection(ctx, session);
      expect(projection.project(joinContextSections(legacy), legacy)).toBeUndefined();
      expect(projection.project(joinContextSections(structured), structured)?.source).toEqual({
        kind: 'runtime-context',
        form: 'snapshot',
        sections: structured
      });
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('runs and resumes the real native loop with governed history evidence and changing runtime snapshots', async () => {
    const f = await fixture();
    const historyAssembly = vi.spyOn(f.source, 'assemble');
    const multiplexedSchema = {
      type: 'object',
      properties: { operation: { type: 'string', enum: ['read', 'write'] } },
      required: ['operation'],
      oneOf: ['read', 'write'].map((operation) => ({
        properties: { operation: { const: operation } }
      }))
    };
    const table = new FixtureSessionTable(),
      ledger = new MemoryRunLedger({ table });
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'history-owner' });
    let orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
    const client = new ScriptedGovernedClient(ledger.events);
    const fullComposer = new AgentContextService(
      new Context(),
      agentContextConfigSchema.parse({ strategy: 'full' })
    );
    try {
      const generation = await bootstrap.mount({
        role: 'api',
        publicationId: 'history-publication',
        ownerId: 'history-owner',
        entries: [{ id: 'persistence', name: 'history-persistence' }],
        moduleResolver: fixtureResolver(
          new Map([
            ['history-persistence', createMemoryPersistencePlugin('history-persistence', [], table)]
          ])
        )
      });
      bootstrap.registerGovernedRoutes({
        routes: { route: { name: 'fixture' } },
        clientFor: () => client,
        resolveInvocation: async (input) => {
          const ownership = await ledger.resolveRunForSession(input.sessionId!);
          if (!ownership) return null;
          const invocation = invocationFor(ownership, input.callId);
          return {
            ...invocation,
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
            {
              id: 'session.evidence.read',
              description: 'Read original evidence',
              schema: f.tools[0]!.inputSchema,
              sideEffect: 'none'
            },
            {
              id: 'test.operations',
              description: 'A multiplexed tool',
              schema: multiplexedSchema,
              sideEffect: 'none'
            },
            {
              id: 'test.fixed',
              description: 'A fixed read operation',
              schema: { type: 'object', properties: { query: { type: 'string' } } },
              sideEffect: 'none'
            }
          ],
          runFor: async () => f.run,
          invoke: async () => ({})
        }).map((definition) =>
          definition.name === 'test.fixed'
            ? { ...definition, executionPin: { capability: 'test.operations', operation: 'read' } }
            : definition
        )
      );
      let phase = 0;
      (generation.internalContext().get('systemPrompt') as SystemPrompt).context({
        name: 'changing-work-state',
        order: 500,
        text: () => `phase ${++phase}`
      });
      f.run.binding = {
        ...f.run.binding!,
        sessionGuidanceVersion: 2,
        tools: [
          {
            capability: 'office.use',
            capabilityVersion: '1.0.0',
            operations: [],
            plugin: null
          },
          {
            capability: 'session.evidence.read',
            capabilityVersion: '1.0.0',
            operations: [],
            plugin: null
          },
          {
            capability: 'test.operations',
            capabilityVersion: '1.0.0',
            operations: ['read'],
            plugin: null
          }
        ]
      };
      ledger.seedRun(f.run.id);
      const start = {
        executionBinding: f.run.binding!,
        sessionContext: f.snapshot,
        historyContext: f.source,
        ownership: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          conversationId: 'conversation',
          runId: f.run.id,
          runtimeSessionId: 'native-history-session',
          publicationId: 'history-publication',
          generationId: generation.id,
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'route', model: 'fixture' },
        resume: false
      };
      let selected = await orchestrator.selectOrCreate(start);
      if (selected.path !== 'bridge') throw new Error('Expected native loop');
      const child = await (generation.internalContext().get('agents') as AgentRegistry).create({
        sessionId: SessionId('history-child'),
        parentAgent: selected.run.agent
      });
      const childAssembly = await (
        generation.internalContext().get('systemPrompt') as SystemPrompt
      ).assemble(assembleContextFor(child.agent));
      // A parent's binding projection must not mutate the registry or install
      // its operation vocabulary into an inherited child scope.
      expect(
        childAssembly.tools.find((tool) => tool.name === 'test.operations')?.parameters
      ).toMatchObject(multiplexedSchema);
      ledger.seedRun('sibling-run');
      let historyTools: string[] | undefined;
      const sibling = await orchestrator.selectOrCreate({
        historyContext: {
          async assemble({ tools }) {
            historyTools = tools.map((tool) => tool.id);
            const parameters = tools.find((tool) => tool.id === 'test.operations')!.inputSchema!;
            const properties = parameters.properties as Record<string, unknown>;
            properties.operation = { enum: ['history-only'] };
            return { text: '', async validate() {} };
          }
        },
        agentOptions: start.agentOptions,
        sessionContext: start.sessionContext,
        resume: false,
        ownership: {
          ...start.ownership,
          runId: 'sibling-run',
          runtimeSessionId: 'sibling-session'
        },
        executionBinding: {
          ...start.executionBinding,
          tools: [
            {
              capability: 'test.operations',
              capabilityVersion: '1.0.0',
              operations: ['write'],
              plugin: null
            }
          ]
        }
      });
      if (sibling.path !== 'bridge') throw new Error('Expected sibling native loop');
      const siblingAssembly = await (
        generation.internalContext().get('systemPrompt') as SystemPrompt
      ).assemble(assembleContextFor(sibling.run.agent));
      expect(
        siblingAssembly.tools.find((tool) => tool.name === 'test.operations')?.parameters
      ).toMatchObject({ properties: { operation: { enum: ['write'] } } });
      expect(siblingAssembly.tools.some((tool) => tool.name === 'test.fixed')).toBe(false);
      expect(historyTools).toEqual(siblingAssembly.tools.map((tool) => tool.name));
      expect(historyTools).not.toContain('session.evidence.read');
      expect(
        childAssembly.contexts
          .filter((entry) => entry.name.startsWith('keeco-session:'))
          .every((entry) => entry.text === '')
      ).toBe(true);
      for (let turn = 0; turn < 2; turn++) {
        expect(await orchestrator.deliver(f.run.id, `input-${turn}`, `Continue step ${turn}`)).toBe(
          true
        );
        await selected.run.whenIdle();
      }
      await orchestrator.dispose();
      orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
      selected = await orchestrator.selectOrCreate({
        ...start,
        historyContext: nativeSessionHistoryContext(f.runs, fullComposer),
        resume: true
      });
      if (selected.path !== 'bridge') throw new Error('Expected recovered native loop');
      expect(
        await orchestrator.deliver(f.run.id, 'input-recovered', 'Continue after restart')
      ).toBe(true);
      await selected.run.whenIdle();
      expect(client.calls).toHaveLength(3);
      const measuredCalls = (await ledger.loadCorrelations(f.run.id)).filter(
        (call) => call.kind === 'model'
      );
      expect(measuredCalls).toHaveLength(3);
      const measuredSizes = measuredCalls.map((call) => {
        const statistics = modelContextStatisticsSchema.parse(
          (call.receipt?.result as { contextStatistics?: unknown })?.contextStatistics
        );
        // History adoption receipts must not overwrite display attribution.
        expect(statistics.categories.systemTools).toBeGreaterThan(0);
        expect(JSON.stringify(call.modelInput)).not.toContain('context-statistics');
        return Object.values(statistics.categories).reduce((sum, value) => sum + value, 0);
      });
      expect(measuredSizes.sort((a, b) => a - b)).toEqual(
        client.calls
          .map((request) => measureModelInputSize(request).totalBytes)
          .sort((a, b) => a - b)
      );
      for (const request of client.calls) {
        const guidance = request.instructions?.join('\n');
        expect(guidance).toContain('tools.load with names');
        expect(guidance).toContain('plugins.search');
        expect(guidance).toContain('Follow the returned use or setup action');
        expect(guidance).toContain('agent.finish after checking');
        expect(
          request.tools.find((tool) => tool.id === 'test.operations')?.inputSchema
        ).toMatchObject({
          properties: { operation: { enum: ['read'] } },
          oneOf: [{ properties: { operation: { const: 'read' } } }]
        });
        expect(() => assertContextPackInput(request, request.contextPack!)).not.toThrow();
        expect(request.transcript.slice(0, 2)).toEqual([
          { role: 'user', content: 'Earlier question\n“原文”' },
          { role: 'assistant', content: 'Earlier answer' }
        ]);
        expect(
          request.transcript.some((entry) =>
            entry.content.includes('End historical Session transcript.')
          )
        ).toBe(false);
        expect(request.tools.find((tool) => tool.id === 'test.fixed')?.inputSchema).toEqual({
          type: 'object',
          properties: { query: { type: 'string' } },
          additionalProperties: false
        });
      }
      expect(historyAssembly.mock.calls.length).toBeGreaterThanOrEqual(2);
      for (const [input] of historyAssembly.mock.calls) {
        expect(input.tools.find((tool) => tool.id === 'test.operations')?.inputSchema).toEqual(
          client.calls[0]!.tools.find((tool) => tool.id === 'test.operations')?.inputSchema
        );
      }
      expect(multiplexedSchema.properties.operation.enum).toEqual(['read', 'write']);
      for (const request of client.calls.slice(0, 2)) {
        expect(request.contextPack?.strategyVersion).toBe('office-history-v2');
        expect(request.contextPack?.historyAdoption?.entries[0]?.projection).toBe(
          'historical-fact'
        );
        expect(JSON.stringify(request.transcript)).not.toContain('exact {{unbound_variable}}');
        expect(
          request.transcript.filter(
            (entry) =>
              entry.role === 'assistant' && entry.content.startsWith('Historical tool fact')
          )
        ).toHaveLength(1);
      }
      expect(client.calls[2]!.contextPack!.strategyVersion).toBe('native-complete-v2');
      expect(client.calls[2]!.contextPack!.historyAdoption).toBeUndefined();
      expect(JSON.stringify(client.calls[2]!.transcript)).not.toContain('Historical tool fact');
      expect(client.calls[2]!.transcript.slice(2, 4)).toEqual(
        sessionContextTranscript([f.section])
      );
      expect(JSON.stringify(client.calls[2]!.transcript)).toContain('Continue step 0');
      expect(JSON.stringify(client.calls[2]!.transcript)).toContain('Continue after restart');
      expect(
        table.peek('native-history-session')!.filter((event) => event.type === 'user/message')
      ).toHaveLength(6);
    } finally {
      await orchestrator.dispose();
      await bootstrap.close();
      fullComposer.release();
      await f.close();
    }
  });

  it('projects the latest owned runtime snapshot across changing steps without dropping user messages or mutating the journal', async () => {
    const f = await fixture();
    try {
      const assembly = await f.prompt.assemble();
      const sections = renderContextSections(assembly);
      const quotedHistory = sections.find((s) =>
        s.name.startsWith('keeco-session:transcript:')
      )!.text;
      const messages = [
        runtimeSnapshot([...sections, { name: 'state', text: 'Previous dynamic state' }]),
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: quotedHistory }]
        }),
        runtimeSnapshot([...sections, { name: 'state', text: 'Current dynamic state' }])
      ];
      const original = structuredClone(messages);
      for await (const _chunk of f.adapter.stream({
        provider: 'route',
        model: 'fixture',
        tools: f.tools.map((tool) => ({
          name: tool.id,
          description: tool.description,
          parameters: tool.inputSchema
        })),
        messages,
        contextEvidence: assembly.evidence!,
        beforeDispatch: assembly.validate!
      })) {
        /* drain */
      }
      const sent = JSON.stringify(f.seen[0]!.transcript);
      expect(sent).not.toContain('Previous dynamic state');
      expect(sent).toContain('Current dynamic state');
      expect(f.seen[0]!.transcript.at(-2)).toEqual({ role: 'user', content: quotedHistory });
      expect(messages).toEqual(original);
      expect(
        f.seen[0]!.transcript.filter((entry) => entry.content === 'Earlier answer')
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  });

  it.each(['full', 'office-history-v1', 'office-history-v2', 'office-history-v3'])(
    'adopts %s without changing the durable Session or injecting references twice',
    async (strategy) => {
      const f = await fixture(strategy);
      try {
        const before = structuredClone(f.run.input.sessionContext);
        const retrieve = vi.fn(async () => 'must not be recalled by history projection');
        f.composer.addContributor({ id: 'separate-memory', version: '1', contribute: retrieve });
        const assembly = await f.prompt.assemble();
        const text = renderContextSnapshot(assembly);
        const section = assembly.contexts.find(
          (entry) => entry.name === `keeco-session:transcript:${f.snapshot.digest}`
        )!;
        const projected = await f.composer.projectHistory({
          runId: f.run.id,
          iteration: 1,
          principal: f.run.input.principal!,
          scope: { tenantId: 'tenant', workspaceId: 'workspace' },
          sessionId: 'session',
          transcript: sessionContextTranscript(f.snapshot.sections),
          historicalEvidence: [f.evidence],
          tools: f.tools
        });
        expect(section.text).toBe(renderHistoryTranscript(projected.transcript));
        expect(retrieve).not.toHaveBeenCalled();
        if (strategy === 'full' || strategy === 'office-history-v1')
          expect(text).toContain('{{unbound_variable}}');
        for (let step = 0; step < 2; step++) {
          for await (const _chunk of f.adapter.stream({
            provider: 'route',
            model: 'fixture',
            tools: f.tools.map((tool) => ({
              name: tool.id,
              description: tool.description,
              parameters: tool.inputSchema
            })),
            messages: [runtimeSnapshot(renderContextSections(assembly))],
            ...(assembly.evidence ? { contextEvidence: assembly.evidence } : {}),
            beforeDispatch: assembly.validate!
          })) {
            /* drain */
          }
        }
        expect(f.generate).toHaveBeenCalledTimes(2);
        expect(f.seen[0]!.transcript).toEqual(projected.transcript);
        expect(f.run.input.sessionContext).toEqual(before);
        expect(f.seen[0]!.contextPack!.strategyVersion).toBe(
          strategy === 'full' ? 'native-complete-v2' : strategy
        );
        if (strategy !== 'full') {
          const adoption = f.seen[0]!.contextPack!.historyAdoption!;
          expect(adoption.containerDigest).toBeUndefined();
          expect(adoption.entries).toEqual(projected.historyAdoption!.entries);
        }
      } finally {
        await f.close();
      }
    }
  );

  it.each([
    'revoked-source',
    'stopped-run',
    'snapshot-changed',
    'validator-missing',
    'container-changed',
    'container-duplicated',
    'adoption-duplicated',
    'tool-missing',
    'tool-schema-changed'
  ] as const)('refuses %s before model generation', async (mode) => {
    const f = await fixture();
    try {
      const assembly = await f.prompt.assemble();
      let text = renderContextSnapshot(assembly);
      if (mode === 'revoked-source') f.authorizeSource.mockResolvedValue(false);
      if (mode === 'stopped-run') f.run.status = 'succeeded';
      if (mode === 'snapshot-changed') f.run.input.sessionContext!.sections = [];
      if (mode === 'container-changed') text += ' '; // Alter inside the bound section, not harmless surrounding context.
      if (mode === 'container-changed')
        text = text.replace('Historical tool fact', 'Changed tool fact');
      if (mode === 'container-duplicated') text += `\n${text}`;
      const evidence =
        mode === 'adoption-duplicated'
          ? [...assembly.evidence!, ...assembly.evidence!]
          : assembly.evidence;
      const dispatch = async () => {
        for await (const _chunk of f.adapter.stream({
          provider: 'route',
          model: 'fixture',
          tools:
            mode === 'tool-missing'
              ? []
              : f.tools.map((tool) => ({
                  name: tool.id,
                  description: tool.description,
                  parameters: mode === 'tool-schema-changed' ? { type: 'object' } : tool.inputSchema
                })),
          messages: [runtimeSnapshot(renderContextSections(assembly), text)],
          contextEvidence: evidence!,
          ...(mode === 'validator-missing' ? {} : { beforeDispatch: assembly.validate! })
        })) {
          /* drain */
        }
      };
      await expect(dispatch()).rejects.toThrow();
      expect(f.generate).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it('rebuilds evidence on recovery and refuses a withdrawn strategy', async () => {
    const f = await fixture();
    try {
      const first = await f.source.assemble({
        runId: f.run.id,
        snapshot: f.snapshot,
        tools: f.tools
      });
      const replacement = new AgentContextService(
        new Context(),
        agentContextConfigSchema.parse({ strategy: 'office-history-v2' })
      );
      const remove = replacement.addStrategy(officeHistoryFactsStrategy(f.runs, f.reader));
      try {
        const restored = await nativeSessionHistoryContext(f.runs, replacement).assemble({
          runId: f.run.id,
          snapshot: JSON.parse(JSON.stringify(f.snapshot)),
          tools: f.tools
        });
        expect(restored.text).toBe(first.text);
        expect((restored.evidence!.value as { adoption: AgentHistoryAdoption }).adoption).toEqual(
          (first.evidence!.value as { adoption: AgentHistoryAdoption }).adoption
        );
        remove();
        await expect(restored.validate()).rejects.toThrow('validator_unavailable');
      } finally {
        replacement.release();
      }
    } finally {
      await f.close();
    }
  });

  it('bounds a stuck authority read and rejects an already cancelled projection', async () => {
    const f = await fixture();
    try {
      const input = { runId: f.run.id, snapshot: f.snapshot, tools: f.tools };
      f.runs.getRun.mockImplementation(async () => new Promise(() => {}));
      await expect(
        nativeSessionHistoryContext(f.runs, f.composer, 10).assemble(input)
      ).rejects.toThrow('timed_out');
      const controller = new AbortController();
      controller.abort(new Error('cancelled'));
      await expect(f.source.assemble({ ...input, signal: controller.signal })).rejects.toThrow(
        'cancelled'
      );
    } finally {
      await f.close();
    }
  });
});
