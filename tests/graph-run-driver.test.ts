import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setImmediate } from 'node:timers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  AgentRunService,
  InMemoryRunStore,
  PgRunStore,
  LocalTrustedTarget,
  EchoModelAdapter,
  createContextPackManifest,
  ReferenceMaterialChangedError,
  type AgentContextComposer,
  type DriverTranscriptEntry,
  type ModelToolSpec,
  type RunRecord,
  type RunStore,
  type ExecutionPrincipal,
  type ToolCapability,
  type ModelContentPart,
  prepareToolInput,
  type ModelClient,
  type ServiceObservation
} from '@keeco/agent-runtime';
import {
  GraphDriver,
  SandboxedGraphRuntime,
  compileGraphPlan,
  graphObject,
  parseGraphValue,
  encodeGraphValue,
  nextAgentStepDecision,
  adoptedGraphSteerInputIds,
  type GraphDriverState,
  type GraphExecutionPort,
  type GraphPlan
} from '@keeco/agent-runtime/graph';
import { parseAgentSpec, isGraphAgentSpec } from '@keeco/agent-platform';
import {
  baseNode,
  branching,
  compile,
  definition,
  edge,
  end,
  fixtures,
  literal,
  looping,
  ref,
  start,
  transform
} from './helpers/graph-driver-fixtures.js';
import { runApproval } from './helpers/permission-policy.js';

const now = new Date('2026-09-23T00:00:00Z');
const principal: ExecutionPrincipal = {
  tenantId: 'personal',
  workspaceId: 'personal',
  subject: { kind: 'user', id: 'person' },
  source: 'http-session',
  delegatedBy: null
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const modelPlan = () => {
  const source = definition(
    [
      start(),
      {
        ...baseNode('model'),
        kind: 'ModelCall',
        config: { modelCall: { modelDependencyId: 'model' } },
        inputs: [{ name: 'input', schemaRef: '#/schemas/text', expression: ref('start.value') }],
        outputs: [{ name: 'value', schemaRef: '#/schemas/text' }]
      },
      end(ref('model.value'))
    ],
    [edge('start', 'model'), edge('model', 'end')]
  );
  source.dependencyRequirements = [
    { id: 'model', kind: 'model', revisionDigest: `sha256:${'a'.repeat(64)}` }
  ];
  return compile(source);
};

for (const backend of ['memory', 'pg'] as const) {
  const suite =
    backend === 'pg' && !existsSync('.local/test-database.yaml') ? describe.skip : describe;
  suite(`${backend} graph execution through the existing Run service`, () => {
    let store: RunStore, fresh: RunStore;
    let currentTime: Date;
    const cleanup: (() => Promise<unknown>)[] = [];
    beforeEach(async () => {
      currentTime = new Date(now);
      if (backend === 'memory') {
        store = fresh = new InMemoryRunStore();
        return;
      }
      const config = await loadConfig('.local/test-database.yaml');
      if (!config.database) throw new Error('Database required');
      const schema = `graph_run_${randomBytes(8).toString('hex')}`,
        database = { ...config.database, schema };
      const pool = createPool(database, () => {});
      cleanup.push(async () => {
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
        }
      });
      await migrateTestSchema(pool, schema);
      const other = createPool(database, () => {});
      cleanup.push(() => other.end());
      store = new PgRunStore(pool);
      fresh = new PgRunStore(other);
    });
    afterEach(async () => {
      for (const close of cleanup.splice(0).reverse()) await close();
    });

    /** Adapter is explicitly a fixture: no credential, release approval or provider claim. */
    function adapter(plan: GraphPlan): GraphExecutionPort {
      return {
        async load(run) {
          return {
            plan: JSON.parse(JSON.stringify(plan)),
            input: parseGraphValue(run.input.prompt)
          };
        },
        async prepare(request) {
          const decoded = JSON.parse(encodeGraphValue(request.input));
          const text =
            typeof decoded === 'string' ? decoded : (decoded.messages?.[0]?.content ?? 'fixture');
          return {
            kind: 'model',
            capabilityId: 'model.generate',
            capabilityVersion: '1.0.0',
            sideEffect: 'none',
            deadlineAt: null,
            input: { transcript: [{ role: 'user', content: text }], tools: [], round: 0 }
          };
        },
        decode(request, call) {
          const text = String(call.result?.content);
          const value =
            request.node.kind === 'AgentStep'
              ? parseGraphValue(JSON.stringify({ text, tool_calls: [] }))
              : parseGraphValue(JSON.stringify(text));
          return {
            port: 'success',
            outputs: graphObject([[request.node.outputs[0]!.name, value]])
          };
        }
      };
    }
    function service(
      port: GraphExecutionPort,
      targetStore = store,
      model: ModelClient = new EchoModelAdapter(),
      tools: ToolCapability[] = [],
      context?: AgentContextComposer,
      observations?: ServiceObservation[]
    ) {
      return new AgentRunService({
        approvalPolicy: runApproval(targetStore),
        store: targetStore,
        scope: principal,
        authority: 'fixture',
        workerId: randomBytes(5).toString('hex'),
        now: () => currentTime,
        graph: port,
        ...(context ? { context } : {}),
        ...(observations ? { onObservation: (observation) => observations.push(observation) } : {}),
        targets: [new LocalTrustedTarget(model, tools)],
        maxConcurrentAttempts: 2
      });
    }

    function referenceFixture(base: GraphExecutionPort) {
      let revision = 1;
      const composer = new AgentContextService(
        new Context(),
        agentContextConfigSchema.parse({ contributorTimeoutMs: 5000 })
      );
      composer.addContributor({
        id: 'memory',
        version: '1',
        contribute: async () => `memory-${revision}`,
        async validate(_request, content) {
          if (content !== `memory-${revision}`) throw new ReferenceMaterialChangedError('memory');
        }
      });
      cleanup.push(async () => composer.release());
      const decorate = async (
        input: Record<string, unknown>,
        run: RunRecord,
        signal?: AbortSignal
      ) => {
        const tools = input.tools as ModelToolSpec[];
        const assembled = await composer.assemble({
          runId: run.id,
          iteration: Number(input.round),
          transcript: input.transcript as DriverTranscriptEntry[],
          tools,
          principal: run.input.principal ?? null,
          scope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
          ...(signal ? { signal } : {})
        });
        return {
          ...input,
          transcript: assembled.transcript,
          instructions: assembled.instructions,
          context: {
            pack: createContextPackManifest(
              { transcript: assembled.transcript, instructions: assembled.instructions, tools },
              {
                strategyVersion: assembled.strategyVersion,
                ...(assembled.references ? { references: assembled.references } : {})
              }
            )
          }
        };
      };
      const port: GraphExecutionPort = {
        ...base,
        async prepare(request, run, context) {
          const prepared = await base.prepare(request, run, context);
          return prepared.kind === 'model'
            ? { ...prepared, input: await decorate(prepared.input, run, context?.signal) }
            : prepared;
        },
        ...(base.advance
          ? {
              async advance(request, run, calls, context) {
                const result = await base.advance!(request, run, calls, context);
                return result?.kind === 'call' && result.call.kind === 'model'
                  ? {
                      ...result,
                      call: {
                        ...result.call,
                        input: await decorate(result.call.input, run, context?.signal)
                      }
                    }
                  : result;
              }
            }
          : {})
      };
      return {
        composer,
        port,
        change: () => {
          revision++;
        }
      };
    }

    function multiCallFixture(
      maxAttempts = 1,
      maxWallTimeSeconds?: number,
      override?: { model?: ModelClient; tool?: ToolCapability; tools?: ToolCapability[] }
    ) {
      const parsed = parseAgentSpec(fixtures.runnableAgent);
      if (!isGraphAgentSpec(parsed)) throw new Error('Graph required');
      if (maxWallTimeSeconds !== undefined)
        parsed.graph.limits.maxWallTimeSeconds = maxWallTimeSeconds;
      for (const node of parsed.graph.nodes)
        if (node.kind === 'AgentStep') node.failurePolicy.maxAttempts = maxAttempts;
      const plan = compileGraphPlan(parsed);
      let effects = 0;
      const tool: ToolCapability = override?.tool ?? {
        id: 'fixture.lookup',
        version: '1.0.0',
        sideEffect: 'external-unknown',
        async run(input) {
          effects++;
          return { value: input.value };
        }
      };
      const model: ModelClient = override?.model ?? {
        id: 'fixture-agent-step',
        async generate(request) {
          const receipt = request.transcript.find((entry) => entry.role === 'tool');
          return receipt
            ? { content: `fixture final: ${receipt.content}`, toolCalls: [] }
            : {
                content: 'fixture preparation',
                toolCalls: [
                  { id: 'actual-model-tool-id', name: tool.id, arguments: '{"value":42}' }
                ]
              };
        }
      };
      const base = adapter(plan);
      const port: GraphExecutionPort = {
        ...base,
        async advance(request, run, calls) {
          const next = nextAgentStepDecision(
            [{ role: 'user', content: 'fixture request' }],
            calls,
            ((run.driverState as GraphDriverState).steers ?? []).filter(
              (entry) => entry.requestKey === request.key
            )
          );
          if (next.kind === 'complete')
            return {
              kind: 'ready',
              outcome: 'succeeded',
              port: 'success',
              outputs: graphObject([
                [
                  request.node.outputs[0]!.name,
                  parseGraphValue(JSON.stringify({ text: next.output, tool_calls: [] }))
                ]
              ])
            };
          if (next.kind === 'failed' || next.kind === 'unknown')
            return { kind: 'ready', outcome: next.kind, code: next.code, message: next.message };
          if (next.kind === 'waiting') return next;
          if (next.kind === 'model')
            return {
              kind: 'call',
              sequence: next.sequence,
              call: {
                ...(await base.prepare(request, run)),
                input: {
                  transcript: next.transcript,
                  tools: [{ id: tool.id }],
                  round: next.round,
                  ...(next.steerInputs?.length ? { steerInputs: next.steerInputs } : {})
                }
              }
            };
          return {
            kind: 'call',
            sequence: next.sequence,
            call: {
              kind: 'tool',
              capabilityId: next.tool.name,
              capabilityVersion: tool.version,
              sideEffect: tool.sideEffect,
              deadlineAt: null,
              input: prepareToolInput(next.tool, next.round).input
            }
          };
        }
      };
      return { port, model, tools: override?.tools ?? [tool], effects: () => effects };
    }

    it('rebuilds a graph AgentStep from original node input and receipts without replaying tools', async () => {
      const f = multiCallFixture();
      const refs = referenceFixture(f.port);
      const commit = store.commitDriver.bind(store);
      vi.spyOn(store, 'commitDriver').mockImplementation(async (input) => {
        const result = await commit(input);
        if (result.outcome === 'committed' && result.calls.some((c) => c.kind === 'model'))
          refs.change();
        return result;
      });
      const api = service(refs.port, store, f.model, f.tools, refs.composer);
      try {
        const run = await submit(api, '{"question":"fixture"}', 10, 1, ['fixture.lookup'], false);
        await api.dispatchAll();
        expect((await fresh.getRun(run.id))?.status).toBe('succeeded');
        expect(f.effects()).toBe(1);
        const calls = await fresh.listCalls(run.id);
        expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
        expect(calls.every((call) => call.attemptCount === 1)).toBe(true);
        expect(
          calls.filter((call) => call.kind === 'model').map((call) => call.input.modelDispatch)
        ).toEqual([
          expect.objectContaining({ started: true, revisions: 1 }),
          expect.objectContaining({ started: true, revisions: 1 })
        ]);
        expect(JSON.stringify(calls[2]!.input.transcript)).toContain('actual-model-tool-id');
        expect(
          (await fresh.listEvents(run.id, 0, 100)).events.filter(
            (event) => event.type === 'context.input_reassembled'
          )
        ).toHaveLength(2);
      } finally {
        await api.quiesce();
      }
    });

    it('refreshes without adopting a queued supplement before its tool boundary', async () => {
      const f = multiCallFixture(),
        refs = referenceFixture(f.port);
      const api = service(refs.port, store, f.model, f.tools, refs.composer);
      const generate = vi.spyOn(f.model, 'generate');
      try {
        const run = await submit(api, '{"question":"fixture"}', 10, 1, ['fixture.lookup'], false);
        expect(
          await api.steerInput(run.id, { inputId: 'changed-node', text: 'new constraint' })
        ).toMatchObject({ outcome: 'appended' });
        refs.change();
        await api.dispatchAll();
        expect(generate).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(generate.mock.calls[0]![0].transcript)).not.toContain(
          'new constraint'
        );
        expect(generate.mock.calls[1]![0].transcript).toContainEqual({
          role: 'user',
          content: 'new constraint'
        });
        expect(f.effects()).toBe(1);
        expect((await fresh.getRun(run.id))?.status).toBe('succeeded');
        expect(
          (await fresh.listEvents(run.id, 0, 100)).events.filter(
            (event) => event.type === 'context.input_reassembled'
          )
        ).toHaveLength(1);
      } finally {
        await api.quiesce();
      }
    });

    it.each(['refresh', 'begin'] as const)(
      'refuses %s when the pending node input changes after preparation',
      async (phase) => {
        const f = multiCallFixture(),
          refs = referenceFixture(f.port);
        const api = service(refs.port, store, f.model, f.tools, refs.composer);
        const generate = vi.spyOn(f.model, 'generate');
        try {
          const run = await submit(api, '{"question":"fixture"}', 10, 1, ['fixture.lookup'], false);
          const current = (await store.getRun(run.id))!;
          const state = structuredClone(current.driverState) as GraphDriverState;
          // Simulate a concurrent replacement of the source node, not an unrelated branch.
          state.pending[0]!.input = parseGraphValue('{"question":"changed"}');
          expect(
            await store.advanceDriver(
              run.id,
              current.driverVersion,
              { driverState: state },
              currentTime
            )
          ).toMatchObject({ driverVersion: current.driverVersion + 1 });
          if (phase === 'refresh') refs.change();
          await api.dispatchAll();
          expect(generate).not.toHaveBeenCalled();
          expect(f.effects()).toBe(0);
          expect((await fresh.listCalls(run.id))[0]).toMatchObject({
            status: 'failed',
            error: { code: 'context_predispatch_refused' }
          });
        } finally {
          await api.quiesce();
        }
      }
    );

    it.each(['claimed', 'revised', 'entered'] as const)(
      'recovers a %s post-tool graph input from durable proof without replaying the tool',
      async (phase) => {
        const f = multiCallFixture(2),
          refs = referenceFixture(f.port);
        const generate = vi.spyOn(f.model, 'generate');
        const api = service(refs.port, store, f.model, f.tools, refs.composer);
        let restarted: AgentRunService | undefined;
        try {
          const run = await submit(api, '{"question":"fixture"}', 10, 2, ['fixture.lookup'], false);
          expect(await api.dispatchAll(2)).toBe(2);
          expect(f.effects()).toBe(1);
          const claim = (await store.claimDispatch({
            workerId: 'crashed-worker',
            leaseTtlMs: 1000,
            now: currentTime
          }))!;
          expect(claim.call.input.graphRequest).toMatchObject({ sequence: 2, maxAttempts: 2 });
          let saved = claim.call;
          const fence = {
            attemptId: claim.attempt.id,
            generation: claim.attempt.generation,
            driverVersion: claim.run.driverVersion,
            now: currentTime
          };
          if (phase === 'revised') {
            const { modelDispatch: _dispatch, ...input } = saved.input;
            saved = (await store.transitionModelInput!({
              ...fence,
              expectedInput: saved.input,
              action: { kind: 'replace', sourceId: 'memory', input }
            }))!;
          } else if (phase === 'entered') {
            saved = (await store.transitionModelInput!({
              ...fence,
              expectedInput: saved.input,
              action: { kind: 'begin' }
            }))!;
          }
          expect(saved).not.toBeNull();
          await api.quiesce();
          refs.change();
          currentTime = new Date(currentTime.getTime() + 1200);
          restarted = service(refs.port, fresh, f.model, f.tools, refs.composer);
          expect(await fresh.recoverExpired({ now: currentTime, limit: 10 })).toContainEqual({
            action: 're-dispatched',
            runId: run.id,
            callId: saved.id
          });
          expect(
            await fresh.transitionModelInput!({
              ...fence,
              now: currentTime,
              expectedInput: saved.input,
              action: { kind: 'begin' }
            })
          ).toBeNull();
          await restarted.dispatchAll();
          const calls = await fresh.listCalls(run.id);
          expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
          expect(f.effects()).toBe(1);
          const recovered = calls.find((call) => call.id === saved.id)!;
          expect(recovered.attemptCount).toBe(2);
          if (phase === 'entered') {
            expect(generate).toHaveBeenCalledTimes(1);
            expect((await fresh.getRun(run.id))?.status).toBe('failed');
            expect(recovered.error?.code).toBe('context_predispatch_refused');
          } else {
            expect(generate).toHaveBeenCalledTimes(2);
            expect((await fresh.getRun(run.id))?.status).toBe('succeeded');
            const last = generate.mock.calls[1]![0].transcript;
            expect(JSON.stringify(last)).toContain('memory-2');
            expect(JSON.stringify(last)).not.toContain('memory-1');
            expect(last).toContainEqual(
              expect.objectContaining({
                role: 'tool',
                toolCallId: 'actual-model-tool-id'
              })
            );
            expect(recovered.input.modelDispatch).toMatchObject({
              started: true,
              revisions: phase === 'revised' ? 2 : 1
            });
          }
        } finally {
          await restarted?.quiesce();
          await api.quiesce();
        }
      }
    );

    it('resumes a multi-call node across workers without repeating its completed tool', async () => {
      const f = multiCallFixture();
      const api = service(f.port, store, f.model, f.tools);
      const run = await submit(api, '{"question":"fixture"}', 10, 1, ['fixture.lookup']);
      expect(await api.dispatchAll(1)).toBe(1);
      expect((await fresh.getRun(run.id))?.status).toBe('running');
      const restarted = service(f.port, fresh, f.model, f.tools);
      await Promise.all([restarted.recover(), api.recover()]);
      expect(await restarted.dispatchAll(1)).toBe(1);
      expect(f.effects()).toBe(1);
      expect((await fresh.getRun(run.id))?.status).toBe('running');
      await Promise.all([restarted.recover(), api.recover()]);
      expect(await restarted.dispatchAll()).toBe(1);
      expect((await fresh.getRun(run.id))?.output).toContain('fixture final:');
      const calls = await fresh.listCalls(run.id);
      expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
      expect(
        calls.map((call) => (call.input.graphRequest as { sequence: number }).sequence)
      ).toEqual([0, 1, 2]);
      expect(calls.every((call) => call.attemptCount === 1)).toBe(true);
      expect(calls[2]?.input.transcript).toEqual([
        { role: 'user', content: 'fixture request' },
        {
          role: 'assistant',
          content: 'fixture preparation',
          toolName: 'fixture.lookup',
          toolCalls: [
            { id: 'actual-model-tool-id', name: 'fixture.lookup', arguments: '{"value":42}' }
          ]
        },
        {
          role: 'tool',
          content: '{"value":42}',
          toolCallId: 'actual-model-tool-id',
          toolName: 'fixture.lookup'
        }
      ]);
      const mismatched = structuredClone(calls);
      mismatched[1]!.input.toolCallId = 'another-call';
      expect(
        nextAgentStepDecision([{ role: 'user', content: 'fixture request' }], mismatched)
      ).toMatchObject({ kind: 'failed', code: 'graph_receipt_invalid' });
      expect(f.effects()).toBe(1);
      const transitions = (await fresh.listEvents(run.id, 0, 100)).events.flatMap((event) =>
        Array.isArray(event.payload.nodeTransitions) ? event.payload.nodeTransitions : []
      );
      expect(
        transitions.filter((item) => item.nodeId === 'agent-step').map((item) => item.status)
      ).toEqual(['running', 'succeeded']);
    });

    it.each([true, false])(
      'waits for a later tool start before adopting a supplement (later tool: %s)',
      async (beforeTool) => {
        const f = multiCallFixture();
        const entered = deferred<void>();
        const release = deferred<void>();
        const original = f.model.generate.bind(f.model);
        const supplement = { inputId: 'steer-one', text: 'Include the verified filename.' };
        const model: ModelClient = {
          id: 'steer-fixture',
          async generate(request) {
            if (
              request.transcript.some(
                (entry) => entry.role === 'user' && entry.content === supplement.text
              )
            )
              return { content: 'Fixture final with verified filename.', toolCalls: [] };
            if (request.transcript.some((entry) => entry.role === 'tool') !== beforeTool) {
              entered.resolve();
              await release.promise;
            }
            return original(request);
          }
        };
        const api = service(f.port, store, model, f.tools);
        const run = await submit(api, '{"question":"fixture"}', 10, 1, ['fixture.lookup']);
        expect(await api.supportsGraphSteerInput(run.id)).toBe(true);
        if (!beforeTool) {
          await api.dispatchAll(1);
          await api.dispatchAll(1);
        }
        const sampling = api.dispatchAll(1);
        await entered.promise;
        const restarted = service(f.port, fresh, model, f.tools);
        try {
          const receipts = await Promise.all([
            api.steerInput(run.id, supplement),
            restarted.steerInput(run.id, supplement)
          ]);
          expect(receipts.every((receipt) => receipt.outcome === 'appended')).toBe(true);
          const current = (await fresh.getRun(run.id))!;
          expect((current.driverState as GraphDriverState).steers).toHaveLength(1);
          const calls = await fresh.listCalls(run.id);
          expect(calls).toHaveLength(beforeTool ? 1 : 3);
          expect(calls.at(-1)!.input.transcript).not.toContainEqual({
            role: 'user',
            content: supplement.text
          });
          expect(adoptedGraphSteerInputIds(current, calls)).toEqual([]);
        } finally {
          release.resolve();
        }
        await sampling;
        await Promise.all([api.recover(), restarted.recover()]);
        expect(await restarted.dispatchAll()).toBe(beforeTool ? 2 : 0);
        const completed = (await fresh.getRun(run.id))!;
        const calls = await fresh.listCalls(run.id);
        expect(completed.status).toBe('succeeded');
        expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
        expect(adoptedGraphSteerInputIds(completed, calls)).toEqual(
          beforeTool ? [supplement.inputId] : []
        );
        if (beforeTool) {
          expect(completed.output).toContain('Fixture final with verified filename.');
          expect(calls[2]!.input.steerInputs).toEqual([supplement]);
          const failedCalls = structuredClone(calls);
          failedCalls[2]!.status = 'failed';
          expect(adoptedGraphSteerInputIds(completed, failedCalls)).toEqual([]);
        } else {
          expect(calls[2]!.input.steerInputs).toBeUndefined();
          expect(completed.output).toContain('fixture final:');
        }
        expect(await restarted.steerInput(run.id, supplement)).toMatchObject({
          outcome: 'appended'
        });
        expect(await restarted.steerInput(run.id, { ...supplement, text: '' })).toMatchObject({
          outcome: 'steer_conflict'
        });
        expect(
          await restarted.steerInput(run.id, { ...supplement, text: 'different' })
        ).toMatchObject({ outcome: 'steer_conflict' });
        expect(await restarted.dispatchAll()).toBe(0);
        expect(f.effects()).toBe(1);
        expect(
          (await fresh.listEvents(run.id, 0, 100)).events.filter(
            (event) => event.type === 'input.steered'
          )
        ).toHaveLength(1);
      }
    );

    it('delivers steer attachment parts and proves adoption by parts identity', async () => {
      const f = multiCallFixture();
      const entered = deferred<void>();
      const release = deferred<void>();
      const original = f.model.generate.bind(f.model);
      const parts: ModelContentPart[] = [
        {
          type: 'image',
          source: {
            kind: 'attachment',
            attachmentId: 'att_graph',
            mediaType: 'image/png',
            byteSize: 8,
            digest: 'sha256:att_graph'
          },
          name: 'att_graph.png'
        }
      ];
      const supplement = {
        inputId: 'steer-with-parts',
        text: '看这张截图再收尾',
        parts
      };
      const model: ModelClient = {
        id: 'steer-parts-fixture',
        async generate(request) {
          if (
            request.transcript.some(
              (entry) => entry.role === 'user' && entry.content === supplement.text
            )
          )
            return { content: 'Fixture final with attachment supplement.', toolCalls: [] };
          entered.resolve();
          await release.promise;
          return original(request);
        }
      };
      const api = service(f.port, store, model, f.tools);
      const run = await submit(api, '{"question":"fixture"}', 10, 1, ['fixture.lookup']);
      const sampling = api.dispatchAll(1);
      await entered.promise;
      const restarted = service(f.port, fresh, model, f.tools);
      try {
        // Receipts from both workers converge on one row carrying the parts.
        const receipts = await Promise.all([
          api.steerInput(run.id, supplement),
          restarted.steerInput(run.id, supplement)
        ]);
        expect(receipts.every((receipt) => receipt.outcome === 'appended')).toBe(true);
        const current = (await fresh.getRun(run.id))!;
        expect((current.driverState as GraphDriverState).steers).toEqual([
          expect.objectContaining({ inputId: supplement.inputId, text: supplement.text, parts })
        ]);
      } finally {
        release.resolve();
      }
      await sampling;
      await Promise.all([api.recover(), restarted.recover()]);
      await restarted.dispatchAll();
      const completed = (await fresh.getRun(run.id))!;
      expect(completed.status).toBe('succeeded');
      const calls = await fresh.listCalls(run.id);
      expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
      // The delivered model call carries the parts twice-over: on the steer
      // receipt and as a multimodal transcript message.
      expect(calls[2]!.input.steerInputs).toEqual([supplement]);
      expect(calls[2]!.input.transcript).toContainEqual({
        role: 'user',
        content: supplement.text,
        contentParts: parts
      });
      expect(adoptedGraphSteerInputIds(completed, calls)).toEqual([supplement.inputId]);
      // Parts dropped from the receipt → not delivered as accepted.
      const noReceiptParts = structuredClone(calls);
      (noReceiptParts[2]!.input.steerInputs as { parts?: unknown }[])[0]!.parts = undefined;
      expect(adoptedGraphSteerInputIds(completed, noReceiptParts)).toEqual([]);
      // Parts dropped from the transcript message → not delivered as accepted.
      const noTranscriptParts = structuredClone(calls);
      const message = (noTranscriptParts[2]!.input.transcript as { contentParts?: unknown }[]).find(
        (entry) => entry.contentParts !== undefined
      )!;
      message.contentParts = undefined;
      expect(adoptedGraphSteerInputIds(completed, noTranscriptParts)).toEqual([]);
      // Replay dedupes on the exact parts; any divergence conflicts.
      expect(await restarted.steerInput(run.id, supplement)).toMatchObject({ outcome: 'appended' });
      expect(await restarted.steerInput(run.id, { ...supplement, parts: [] })).toMatchObject({
        outcome: 'steer_conflict'
      });
      await expect(
        restarted.steerInput(run.id, {
          ...supplement,
          parts: [
            {
              type: 'image',
              source: { kind: 'url', url: 'https://test.invalid/x.png', mediaType: 'image/png' }
            }
          ] as unknown as ModelContentPart[]
        })
      ).rejects.toThrow('steer_parts_invalid');
      expect(f.effects()).toBe(1);
    });

    it.each([false, true])(
      'refuses supplements to a fixed workflow, including after recovery (parallel: %s)',
      async (parallel) => {
        const source = branching(true);
        source.dependencyRequirements = [
          { id: 'model', kind: 'model', revisionDigest: `sha256:${'a'.repeat(64)}` }
        ];
        source.graph.nodes = source.graph.nodes.map((node) =>
          node.id === 'left' || node.id === 'right'
            ? {
                ...baseNode(node.id),
                kind: 'ModelCall' as const,
                config: { modelCall: { modelDependencyId: 'model' } },
                inputs: [
                  { name: 'input', schemaRef: '#/schemas/text', expression: literal(node.id) }
                ],
                outputs: [{ name: 'value', schemaRef: '#/schemas/text' }]
              }
            : node
        );
        const plan = parallel ? compile(source) : modelPlan();
        const api = service(adapter(plan));
        const run = await submit(api);
        const supplement = { inputId: 'fixed-workflow-supplement', text: 'include sources' };
        expect(await api.supportsGraphSteerInput(run.id)).toBe(false);
        expect(await api.steerInput(run.id, supplement)).toEqual({
          outcome: 'steer_not_supported'
        });
        await api.dispatchAll(1);
        const restarted = service(adapter(plan), fresh);
        await restarted.recover();
        expect(await restarted.steerInput(run.id, supplement)).toEqual({
          outcome: 'steer_not_supported'
        });
        await restarted.dispatchAll();
        expect((await fresh.getRun(run.id))!.status).toBe('succeeded');
        expect((await fresh.getRun(run.id))!.driverState).not.toHaveProperty('steers');
        const calls = await fresh.listCalls(run.id);
        expect(calls).toHaveLength(parallel ? 2 : 1);
        expect(
          calls.every(
            (call) =>
              !(call.input.transcript as { content: string }[]).some(
                (message) => message.content === supplement.text
              )
          )
        ).toBe(true);
        expect(adoptedGraphSteerInputIds((await fresh.getRun(run.id))!, calls)).toEqual([]);
      }
    );

    it('applies the existing call budget to every call inside a multi-call node', async () => {
      const f = multiCallFixture();
      const api = service(f.port, store, f.model, f.tools);
      const run = await submit(api, '{"question":"fixture"}', 2, 1, ['fixture.lookup']);
      await api.dispatchAll();
      expect((await fresh.getRun(run.id))?.failure?.code).toBe('budget_exhausted');
      expect(await fresh.listCalls(run.id)).toHaveLength(2);
      expect(f.effects()).toBe(1);
      await service(f.port, fresh, f.model, f.tools).recover();
      expect(await api.dispatchAll()).toBe(0);
    });

    it('reports assistant progress and unfinished plan steps with a budget-exhausted failure', async () => {
      const steps = [
        { text: 'step one', status: 'in_progress' },
        { text: 'step two', status: 'pending' }
      ];
      const f = multiCallFixture(1, undefined, {
        tool: {
          id: 'agent.plan',
          version: '1.0.0',
          sideEffect: 'none',
          async run() {
            return { steps };
          }
        },
        model: {
          id: 'fixture-plan-agent',
          async generate(request) {
            return request.transcript.some((entry) => entry.role === 'tool')
              ? { content: 'fixture final', toolCalls: [] }
              : {
                  content: 'fixture preparation',
                  toolCalls: [
                    {
                      id: 'plan-update',
                      name: 'agent.plan',
                      arguments: JSON.stringify({ steps })
                    }
                  ]
                };
          }
        }
      });
      const api = service(f.port, store, f.model, f.tools);
      const run = await submit(api, '{"question":"fixture"}', 2, 1, ['agent.plan']);
      await api.dispatchAll();
      expect((await fresh.getRun(run.id))?.failure?.code).toBe('budget_exhausted');
      expect((await fresh.listEvents(run.id, 0, 100)).events.at(-1)).toMatchObject({
        type: 'run.failed',
        payload: {
          code: 'budget_exhausted',
          assistantSummary: 'fixture preparation',
          unfinishedSteps: steps
        }
      });
    });

    it('reports assistant progress when a run deadline ends a graph run', async () => {
      const f = multiCallFixture();
      const api = service(f.port, store, f.model, f.tools);
      const submitted = await api.submit(
        {
          idempotencyKey: randomBytes(8).toString('hex'),
          prompt: '{"question":"fixture"}',
          tools: ['fixture.lookup'],
          approvalMode: 'full_access',
          budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 1000 }
        },
        { principal }
      );
      if (submitted.outcome !== 'created') throw new Error('Expected new run');
      await api.dispatchAll(1);
      currentTime = new Date(now.getTime() + 1500);
      await api.recover();
      expect((await fresh.getRun(submitted.run.id))?.failure?.code).toBe('budget_exhausted');
      const failed = (await fresh.listEvents(submitted.run.id, 0, 100)).events.at(-1);
      expect(failed).toMatchObject({
        type: 'run.failed',
        payload: { code: 'budget_exhausted', assistantSummary: 'fixture preparation' }
      });
      expect(failed?.payload.unfinishedSteps).toBeUndefined();
    });

    it('does not continue the model or repeat an unknown multi-call tool effect', async () => {
      const f = multiCallFixture();
      const api = service(f.port, store, f.model, f.tools);
      const run = await submit(api, '{"question":"fixture"}', 10, 1, ['fixture.lookup']);
      await api.dispatchAll(1);
      const claim = await fresh.claimDispatch({ workerId: 'lost-tool', leaseTtlMs: 1000, now });
      if (!claim) throw new Error('Expected pending tool');
      await fresh.applyReceipt({
        attemptId: claim.attempt.id,
        now,
        receipt: {
          attemptId: claim.attempt.id,
          leaseGeneration: claim.attempt.generation,
          outcome: 'external-unknown',
          error: { code: 'fixture_lost_receipt', message: 'Fixture completion unknown' }
        }
      });
      await service(f.port, fresh, f.model, f.tools).recover();
      expect((await fresh.getRun(run.id))?.failure?.code).toBe('unknown_side_effect');
      expect((await fresh.getRun(run.id))?.output).toBeNull();
      expect(await api.dispatchAll()).toBe(0);
      expect(await fresh.listCalls(run.id)).toHaveLength(2);
    });

    it('feeds an actual failed tool receipt back to the model without claiming tool success', async () => {
      const f = multiCallFixture();
      const tools = [
        {
          ...f.tools[0]!,
          async run(): Promise<Record<string, unknown>> {
            throw new Error('fixture tool refused');
          }
        }
      ];
      const api = service(f.port, store, f.model, tools);
      const run = await submit(api, '{"question":"fixture"}', 10, 1, ['fixture.lookup']);
      await api.dispatchAll();
      const calls = await fresh.listCalls(run.id);
      expect(calls.map((call) => call.status)).toEqual(['succeeded', 'failed', 'succeeded']);
      expect((await fresh.getRun(run.id))?.output).toContain('fixture tool refused');
      expect((await fresh.getRun(run.id))?.status).toBe('succeeded');
    });
    async function submit(
      api: AgentRunService,
      prompt = '"hello"',
      maxCalls = 10,
      maxAttempts = 1,
      tools: string[] = [],
      withPrincipal = true
    ) {
      const result = await api.submit(
        {
          idempotencyKey: randomBytes(8).toString('hex'),
          prompt,
          tools,
          approvalMode: 'full_access',
          budget: { maxCalls, maxAttemptsPerCall: maxAttempts, runDeadlineMs: 60_000 }
        },
        withPrincipal ? { principal } : undefined
      );
      if (result.outcome !== 'created') throw new Error('Expected new run');
      return result.run;
    }

    it('runs the unchanged runnable Agent graph through actual ledger dispatch and output projection', async () => {
      const parsed = parseAgentSpec(fixtures.runnableAgent);
      if (!isGraphAgentSpec(parsed)) throw new Error('Graph required');
      const plan = compileGraphPlan(parsed),
        api = service(adapter(plan));
      const run = await submit(api, '{"question":"个人的报告"}');
      expect((await fresh.getRun(run.id))?.status).toBe('running');
      expect(await api.dispatchAll()).toBe(1);
      const finished = await fresh.getRun(run.id);
      expect(finished?.status).toBe('succeeded');
      expect(finished?.output).toContain('echo: 个人的报告');
      expect(finished?.input.principal).toEqual(principal);
      expect((await fresh.listCalls(run.id))[0]?.input.graphRequest).toMatchObject({
        nodeId: 'agent-step',
        planDigest: plan.digest
      });
    });

    it('adopts a committed receipt through a new worker without redispatching the model', async () => {
      const plan = modelPlan(),
        run = await submit(service(adapter(plan)));
      const claim = await fresh.claimDispatch({ workerId: 'crashed', leaseTtlMs: 1000, now });
      if (!claim) throw new Error('Missing model');
      await fresh.applyReceipt({
        attemptId: claim.attempt.id,
        receipt: {
          attemptId: claim.attempt.id,
          leaseGeneration: 1,
          outcome: 'succeeded',
          output: { content: 'persisted answer', toolCalls: [] }
        },
        now
      });
      const restarted = service(adapter(plan), fresh);
      expect(await restarted.supportsGraphSteerInput(run.id)).toBe(false);
      await Promise.all([restarted.recover(), service(adapter(plan), store).recover()]);
      expect((await fresh.getRun(run.id))?.output).toBe('"persisted answer"');
      expect(await restarted.dispatchAll()).toBe(0);
      expect((await fresh.listCalls(run.id))[0]?.attemptCount).toBe(1);
      const events = (await fresh.listEvents(run.id, 0, 100)).events;
      const transitions = events.flatMap((event) =>
        Array.isArray(event.payload.nodeTransitions) ? event.payload.nodeTransitions : []
      );
      expect(transitions.map((row) => [row.nodeId, row.status])).toEqual([
        ['start', 'running'],
        ['start', 'succeeded'],
        ['model', 'running'],
        ['model', 'succeeded'],
        ['end', 'running'],
        ['end', 'succeeded']
      ]);
      expect(events.at(-1)).toMatchObject({
        type: 'run.succeeded',
        payload: {
          planDigest: plan.digest,
          generation: 1,
          nodeTransitions: [
            { nodeId: 'end', status: 'running' },
            { nodeId: 'end', status: 'succeeded' }
          ]
        }
      });
      await restarted.recover();
      expect((await fresh.listEvents(run.id, 0, 100)).events).toEqual(events);
    });

    it('commits a Checkpoint node with its next position and resumes at it after rewind', async () => {
      const spec = definition(
        [
          start(),
          {
            ...baseNode('checkpoint'),
            kind: 'Checkpoint',
            config: { checkpoint: { name: 'before-model' } }
          },
          {
            ...baseNode('model'),
            kind: 'ModelCall',
            config: { modelCall: { modelDependencyId: 'model' } },
            inputs: [
              { name: 'input', schemaRef: '#/schemas/text', expression: ref('start.value') }
            ],
            outputs: [{ name: 'value', schemaRef: '#/schemas/text' }]
          },
          end(ref('model.value'))
        ],
        [edge('start', 'checkpoint'), edge('checkpoint', 'model'), edge('model', 'end')]
      );
      spec.dependencyRequirements = [
        { id: 'model', kind: 'model', revisionDigest: `sha256:${'a'.repeat(64)}` }
      ];
      const plan = compile(spec),
        api = service(adapter(plan)),
        run = await submit(api);
      const checkpoint = (await fresh.listCheckpoints(run.id)).find(
        (cp) => cp.reason === 'before-model'
      )!;
      expect(checkpoint).toBeDefined();
      expect(await service(adapter(plan), fresh).rewind(run.id, checkpoint.id)).toMatchObject({
        outcome: 'rewound'
      });
      const calls = await fresh.listCalls(run.id);
      expect(calls.map((c) => c.generation).sort()).toEqual([1, 2]);
      expect(calls.find((c) => c.generation === 1)?.status).toBe('canceled');
      await service(adapter(plan), fresh).dispatchAll();
      expect((await fresh.getRun(run.id))?.status).toBe('succeeded');
    });

    it('fences asynchronous node preparation if another worker rewinds first', async () => {
      const plan = modelPlan(),
        base = adapter(plan),
        entered = deferred<string>(),
        release = deferred<void>();
      let first = true;
      const api = service({
        ...base,
        async prepare(request, run) {
          if (first) {
            first = false;
            entered.resolve(run.id);
            await release.promise;
          }
          return base.prepare(request, run);
        }
      });
      const submitting = submit(api);
      const id = await entered.promise;
      try {
        const [initial] = await fresh.listCheckpoints(id);
        expect(await service(adapter(plan), fresh).rewind(id, initial!.id)).toMatchObject({
          outcome: 'rewound'
        });
      } finally {
        release.resolve();
      }
      await submitting;
      const calls = await fresh.listCalls(id);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.generation).toBe(2);
      await api.dispatchAll();
      expect((await fresh.getRun(id))?.status).toBe('succeeded');
    });

    it('isolates repeated loop model nodes by iteration even after worker replacement', async () => {
      const source = looping();
      source.graph.nodes = source.graph.nodes.map((node) =>
        node.id === 'body'
          ? {
              ...node,
              kind: 'ModelCall',
              config: { modelCall: { modelDependencyId: 'model' } },
              inputs: [{ name: 'input', schemaRef: '#/schemas/text', expression: ref('item') }]
            }
          : node
      );
      source.dependencyRequirements = [
        { id: 'model', kind: 'model', revisionDigest: `sha256:${'a'.repeat(64)}` }
      ];
      const plan = compile(source),
        api = service(adapter(plan)),
        run = await submit(api, '["first","second"]');
      await api.dispatchAll(1);
      await service(adapter(plan), fresh).recover();
      await service(adapter(plan), fresh).dispatchAll();
      expect((await fresh.getRun(run.id))?.output).toBe('["echo: first","echo: second"]');
      const calls = await fresh.listCalls(run.id);
      expect(calls).toHaveLength(2);
      expect(new Set(calls.map((c) => c.idempotencyKey)).size).toBe(2);
      expect(calls.every((c) => c.attemptCount === 1)).toBe(true);
    });

    // Both sizes pass the 64 transitions one step() call used to stop at. Every transition
    // re-validates the whole growing state, so 1000 items take minutes on a shared runner:
    // the in-memory backend carries that case and PostgreSQL repeats the multi-slice path smaller.
    const loopSizes = backend === 'memory' ? [70, 1000] : [70, 300];
    const loopTimeout = backend === 'memory' ? 300_000 : 120_000;
    it.each(loopSizes)(
      'runs a pure-data loop of %i items to completion without the recovery tick',
      async (count) => {
        const api = service(adapter(compile(looping())));
        const items = Array.from({ length: count }, (_, index) => `item ${index}`);
        // Counts event loop turns: a data-only run has no receipt to wait for, so step
        // must neither stop early nor starve everything else while it keeps going.
        let turns = 0;
        let alive = true;
        const tick = () => {
          turns++;
          if (alive) setImmediate(tick);
        };
        setImmediate(tick);
        try {
          const run = await submit(api, JSON.stringify(items));
          expect(turns).toBeGreaterThan(0);
          expect(await api.dispatchAll()).toBe(0);
          expect(await fresh.getRun(run.id)).toMatchObject({
            status: 'succeeded',
            output: JSON.stringify(items),
            driverState: { transitions: count + 3 }
          });
        } finally {
          alive = false;
        }
      },
      loopTimeout
    );

    it.each(loopSizes)(
      'reaches the call after a pure-data loop of %i items without the recovery tick',
      async (count) => {
        const source = looping();
        source.interface.outputSchemaRef = '#/schemas/text';
        source.graph.nodes = [
          ...source.graph.nodes.slice(0, 3),
          {
            ...baseNode('model'),
            kind: 'ModelCall',
            config: { modelCall: { modelDependencyId: 'model' } },
            inputs: [
              { name: 'input', schemaRef: '#/schemas/list', expression: ref('loop.values') }
            ],
            outputs: [{ name: 'value', schemaRef: '#/schemas/text' }]
          },
          end(ref('model.value'))
        ];
        source.graph.controlEdges = [
          edge('start', 'loop'),
          edge('loop', 'body', 'body'),
          edge('body', 'loop', 'success', 'continue'),
          edge('loop', 'model', 'done'),
          edge('model', 'end')
        ];
        source.dependencyRequirements = [
          { id: 'model', kind: 'model', revisionDigest: `sha256:${'a'.repeat(64)}` }
        ];
        const base = adapter(compile(source));
        let received: unknown;
        const api = service({
          ...base,
          async prepare(request, run, context) {
            received = JSON.parse(encodeGraphValue(request.input));
            return base.prepare(request, run, context);
          }
        });
        const items = Array.from({ length: count }, (_, index) => `item ${index}`);
        const run = await submit(api, JSON.stringify(items));
        expect(await fresh.getRun(run.id)).toMatchObject({
          status: 'running',
          driverState: { transitions: count + 3, pending: [{ token: { nodeId: 'model' } }] }
        });
        expect(await fresh.listCalls(run.id)).toHaveLength(1);
        expect(received).toEqual(items);
        expect(await api.dispatchAll()).toBe(1);
        expect(await fresh.getRun(run.id)).toMatchObject({
          status: 'succeeded',
          output: '"echo: fixture"'
        });
      },
      loopTimeout
    );

    it('carries a value near the byte limit from one node to the next', async () => {
      const plan = compile(
        definition(
          [start(), transform('echo', ref('start.value')), end(ref('echo.value'))],
          [edge('start', 'echo'), edge('echo', 'end')]
        )
      );
      const api = service(adapter(plan));
      const text = JSON.stringify('x'.repeat(1_500_000));
      const run = await submit(api, text);
      expect(await api.dispatchAll()).toBe(0);
      expect(await fresh.getRun(run.id)).toMatchObject({ status: 'succeeded', output: text });
    });

    it('delivers a value near the byte limit to the model node that binds it', async () => {
      const base = adapter(modelPlan());
      let received: unknown;
      const api = service({
        ...base,
        async prepare(request, run, context) {
          received = JSON.parse(encodeGraphValue(request.input));
          return base.prepare(request, run, context);
        }
      });
      const payload = 'x'.repeat(1_500_000);
      const run = await submit(api, JSON.stringify(payload));
      expect(received).toBe(payload);
      expect(await api.dispatchAll()).toBe(1);
      expect(await fresh.getRun(run.id)).toMatchObject({
        status: 'succeeded',
        output: JSON.stringify(`echo: ${payload}`)
      });
    });

    it('stops stepping after repeated stale writes instead of spinning, then resumes', async () => {
      const api = service(adapter(compile(looping())));
      const commit = store.commitDriver.bind(store);
      let attempts = 0;
      const stale = (): ReturnType<RunStore['commitDriver']> =>
        Promise.resolve({ outcome: 'rejected', reason: 'version-conflict' });
      // The initial checkpoint commits; every later transition loses to a competing writer.
      const competing = vi
        .spyOn(store, 'commitDriver')
        .mockImplementation((input) => (++attempts === 1 ? commit(input) : stale()));
      const run = await submit(api, JSON.stringify(['one', 'two']));
      competing.mockRestore();
      expect(attempts).toBeGreaterThan(1);
      expect(attempts).toBeLessThanOrEqual(65);
      expect(await fresh.getRun(run.id)).toMatchObject({ status: 'running' });
      expect(await fresh.listCalls(run.id)).toHaveLength(0);
      await api.step(run.id);
      expect(await fresh.getRun(run.id)).toMatchObject({
        status: 'succeeded',
        output: '["one","two"]'
      });
    });

    it('lets existing cancellation stop graph calls without completing the graph', async () => {
      const plan = modelPlan(),
        api = service(adapter(plan)),
        run = await submit(api);
      expect(await api.cancel(run.id)).toMatchObject({ outcome: 'canceled' });
      await service(adapter(plan), fresh).recover();
      expect(await api.dispatchAll()).toBe(0);
      expect((await fresh.getRun(run.id))?.status).toBe('canceled');
      expect((await fresh.getRun(run.id))?.output).toBeNull();
    });

    it('keeps a node refresh valid while another parallel branch advances the global driver', async () => {
      const source = branching(true);
      source.graph.nodes = source.graph.nodes.map((node) =>
        ['left', 'right'].includes(node.id)
          ? {
              ...node,
              kind: 'ModelCall',
              config: { modelCall: { modelDependencyId: 'model' } },
              inputs: [{ name: 'input', schemaRef: '#/schemas/text', expression: literal(node.id) }]
            }
          : node
      );
      source.dependencyRequirements = [
        { id: 'model', kind: 'model', revisionDigest: `sha256:${'a'.repeat(64)}` }
      ];
      const refs = referenceFixture(adapter(compile(source)));
      const entered = deferred<void>(),
        release = deferred<void>();
      let armed = false,
        blocked = false;
      const validate = refs.composer.validateInput.bind(refs.composer);
      vi.spyOn(refs.composer, 'validateInput').mockImplementation(async (...args) => {
        const result = await validate(...args);
        if (armed && !blocked && args[0].transcript.some((entry) => entry.content === 'right')) {
          blocked = true;
          entered.resolve();
          await release.promise;
        }
        return result;
      });
      const generate = vi.fn(async (request: Parameters<ModelClient['generate']>[0]) => ({
        content: request.transcript.at(-1)!.content,
        toolCalls: []
      }));
      const api = service(
        refs.port,
        store,
        { id: 'parallel-refresh', generate },
        [],
        refs.composer
      );
      try {
        const run = await submit(api, undefined, 10, 1, [], false);
        const version = (await fresh.getRun(run.id))!.driverVersion;
        refs.change();
        armed = true;
        const dispatch = api.dispatchAll();
        try {
          await entered.promise;
          await expect
            .poll(
              async () =>
                (await fresh.listCalls(run.id)).find(
                  (call) => (call.input.graphRequest as { nodeId: string }).nodeId === 'left'
                )?.status
            )
            .toBe('succeeded');
          // The call result can commit before the graph driver records it.
          await expect
            .poll(async () => (await fresh.getRun(run.id))!.driverVersion)
            .toBeGreaterThan(version);
        } finally {
          release.resolve();
        }
        await dispatch;
        expect((await fresh.getRun(run.id))?.status).toBe('succeeded');
        expect(generate).toHaveBeenCalledTimes(2);
        expect(
          (await fresh.listCalls(run.id)).every(
            (call) => call.status === 'succeeded' && call.attemptCount === 1
          )
        ).toBe(true);
        expect(
          (await fresh.listEvents(run.id, 0, 100)).events.filter(
            (event) => event.type === 'context.input_reassembled'
          )
        ).toHaveLength(2);
      } finally {
        release.resolve();
        await api.quiesce();
      }
    });

    it('dispatches parallel branches concurrently and joins their declared outputs', async () => {
      const source = branching(true);
      source.graph.nodes = source.graph.nodes.map((node) =>
        ['left', 'right'].includes(node.id)
          ? {
              ...node,
              kind: 'ModelCall',
              config: { modelCall: { modelDependencyId: 'model' } },
              inputs: [{ name: 'input', schemaRef: '#/schemas/text', expression: literal(node.id) }]
            }
          : node
      );
      source.dependencyRequirements = [
        { id: 'model', kind: 'model', revisionDigest: `sha256:${'a'.repeat(64)}` }
      ];
      const plan = compile(source),
        entered = deferred<void>(),
        release = deferred<void>();
      const started: string[] = [];
      const echo = new EchoModelAdapter();
      const api = service(adapter(plan), store, {
        id: 'parallel-graph-fixture',
        async generate(request) {
          started.push(request.transcript[0]!.content!);
          if (started.length === 2) entered.resolve();
          await release.promise;
          return echo.generate(request);
        }
      });
      const run = await submit(api);
      const dispatch = api.dispatchAll();
      try {
        await entered.promise;
        expect(started.sort()).toEqual(['left', 'right']);
        expect((await fresh.getRun(run.id))?.status).toBe('running');
      } finally {
        release.resolve();
      }
      await dispatch;
      expect((await fresh.getRun(run.id))?.output).toBe('"echo: left"');
      expect((await fresh.listCalls(run.id)).every((call) => call.attemptCount === 1)).toBe(true);
    });

    it('rekeys a checkpoint waiting for a model when another worker rewinds it', async () => {
      const plan = modelPlan(),
        run = await submit(service(adapter(plan)));
      const before = (await fresh.getRun(run.id))!;
      const driver = new GraphDriver(plan);
      const original = driver.pendingRequests(before.driverState)[0]!;
      await fresh.saveCheckpoint({
        id: 'waiting',
        runId: run.id,
        generation: before.leaseGeneration,
        state: before.driverState,
        reason: 'waiting-model',
        now
      });
      const restarted = service(adapter(plan), fresh);
      expect(await restarted.rewind(run.id, 'waiting')).toMatchObject({ outcome: 'rewound' });
      const after = (await fresh.getRun(run.id))!;
      const resumed = driver.pendingRequests(after.driverState)[0]!;
      expect(resumed.key).not.toBe(original.key);
      expect(resumed.path).toEqual(original.path);
      expect(resumed.generation).toBe(2);
      await restarted.dispatchAll();
      expect((await fresh.getRun(run.id))?.output).toBe('"echo: hello"');
      expect((await fresh.listCalls(run.id)).map((call) => call.status).sort()).toEqual([
        'canceled',
        'succeeded'
      ]);
    });

    it('retries a safe failed node within both node and run attempt limits', async () => {
      const source = structuredClone(modelPlan().definition);
      source.graph.nodes.find((node) => node.id === 'model')!.failurePolicy = { maxAttempts: 2 };
      const plan = compileGraphPlan(source),
        echo = new EchoModelAdapter();
      let attempts = 0;
      const api = service(adapter(plan), store, {
        id: 'retry-graph-fixture',
        async generate(request) {
          if (++attempts === 1) throw new Error('transient model failure');
          return echo.generate(request);
        }
      });
      const run = await submit(api, '"hello"', 10, 2);
      await api.dispatchAll();
      expect(attempts).toBe(2);
      expect((await fresh.getRun(run.id))?.output).toBe('"echo: hello"');
      const calls = await fresh.listCalls(run.id);
      expect(calls).toHaveLength(2);
      expect(calls.map((call) => call.status).sort()).toEqual(['failed', 'succeeded']);
      expect((await fresh.getRun(run.id))?.driverState).toMatchObject({
        failures: [expect.objectContaining({ nodeId: 'model' })]
      });
    });

    it('does not redispatch a lost lease beyond the graph node attempt limit', async () => {
      const plan = modelPlan(),
        api = service(adapter(plan));
      const run = await submit(api, '"hello"', 10, 3);
      const claim = await fresh.claimDispatch({ workerId: 'lost', leaseTtlMs: 1000, now });
      expect(claim).not.toBeNull();
      currentTime = new Date(now.getTime() + 1500);
      await service(adapter(plan), fresh).recover();
      expect(await api.dispatchAll()).toBe(0);
      expect((await fresh.getRun(run.id))?.status).toBe('failed');
      expect((await fresh.listCalls(run.id))[0]?.attemptCount).toBe(1);
    });

    it('carries the remaining run attempt allowance across node retry and lease recovery', async () => {
      const source = structuredClone(modelPlan().definition);
      source.graph.nodes.find((node) => node.id === 'model')!.failurePolicy = { maxAttempts: 5 };
      const plan = compileGraphPlan(source);
      const api = service(adapter(plan), store, {
        id: 'mixed-retry-fixture',
        async generate() {
          throw new Error('first call failed');
        }
      });
      const run = await submit(api, '"hello"', 10, 2);
      await api.dispatchAll(1);
      const claim = await fresh.claimDispatch({ workerId: 'lost', leaseTtlMs: 1000, now });
      expect(claim?.call.input.graphRequest).toMatchObject({ maxAttempts: 1 });
      currentTime = new Date(now.getTime() + 1500);
      await service(adapter(plan), fresh).recover();
      expect(await api.dispatchAll()).toBe(0);
      expect((await fresh.getRun(run.id))?.status).toBe('failed');
      expect(
        (await fresh.listCalls(run.id)).reduce((sum, call) => sum + call.attemptCount, 0)
      ).toBe(2);
    });

    it('survives approval waits and a worker restart, then executes exactly once with time left', async () => {
      const f = multiCallFixture(1, 2);
      const api = service(f.port, store, f.model, f.tools);
      const submitted = await api.submit(
        {
          idempotencyKey: randomBytes(8).toString('hex'),
          prompt: '{"question":"fixture"}',
          tools: ['fixture.lookup'],
          approvalMode: 'on_demand',
          budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: null }
        },
        { principal }
      );
      if (submitted.outcome !== 'created') throw new Error('Expected new run');
      const run = submitted.run;
      currentTime = new Date(now.getTime() + 500);
      await api.dispatchAll(1);
      const waiting = (await fresh.listCalls(run.id)).find(
        (call) => call.approval?.status === 'pending'
      )!;
      expect(waiting).toBeDefined();
      currentTime = new Date(now.getTime() + 600_000);
      const restarted = service(f.port, fresh, f.model, f.tools);
      await restarted.recover();
      expect((await fresh.getRun(run.id))?.status).toBe('running');
      expect(await restarted.dispatchAll()).toBe(0);
      const decision = {
        runId: run.id,
        callId: waiting.id,
        requestDigest: waiting.approval!.requestDigest,
        decision: 'approved' as const,
        principal,
        now: currentTime
      };
      expect((await fresh.decideApproval(decision)).outcome).toBe('decided');
      const extended = (await fresh.listCalls(run.id)).find((call) => call.id === waiting.id)!;
      expect(extended.deadlineAt!.getTime() - currentTime.getTime()).toBe(1500);
      expect(
        (await fresh.decideApproval({ ...decision, now: new Date(currentTime.getTime() + 100) }))
          .outcome
      ).toBe('duplicate');
      expect(
        (await fresh.listCalls(run.id)).find((call) => call.id === waiting.id)!.deadlineAt
      ).toEqual(extended.deadlineAt);
      await restarted.dispatchAll();
      expect(f.effects()).toBe(1);
      expect((await fresh.getRun(run.id))?.status).toBe('succeeded');
      expect((await fresh.listCalls(run.id)).map((call) => call.status)).toEqual([
        'succeeded',
        'succeeded',
        'succeeded'
      ]);
    });

    async function approvalRewindFixture() {
      const f = multiCallFixture(1, 2);
      const api = service(f.port, store, f.model, f.tools);
      const result = await api.submit(
        {
          idempotencyKey: randomBytes(8).toString('hex'),
          prompt: '{"question":"fixture"}',
          tools: ['fixture.lookup'],
          approvalMode: 'on_demand',
          budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: null }
        },
        { principal }
      );
      if (result.outcome !== 'created') throw new Error('Missing run');
      const checkpoint = (await fresh.listCheckpoints(result.run.id))[0]!;
      currentTime = new Date(now.getTime() + 500);
      await api.dispatchAll(1);
      expect(
        (await fresh.listCalls(result.run.id)).some((c) => c.approval?.status === 'pending')
      ).toBe(true);
      return { f, api, run: result.run, checkpoint };
    }
    it('preserves elapsed approval suspension when rewinding after a long wait', async () => {
      const { api, run, checkpoint } = await approvalRewindFixture();
      currentTime = new Date(now.getTime() + 600_000);
      await api.recover();
      expect((await fresh.getRun(run.id))?.status).toBe('running');
      await api.rewind(run.id, checkpoint.id);
      expect((await fresh.getRun(run.id))?.status).toBe('running');
      await api.dispatchAll(1);
      const pending = (await fresh.listCalls(run.id)).find(
        (call) => call.generation === 2 && call.approval?.status === 'pending'
      )!;
      expect(pending).toBeDefined();
      expect(
        (
          await fresh.decideApproval({
            runId: run.id,
            callId: pending.id,
            requestDigest: pending.approval!.requestDigest,
            decision: 'approved',
            principal,
            now: currentTime
          })
        ).outcome
      ).toBe('decided');
      await api.dispatchAll();
      expect((await fresh.getRun(run.id))?.status).toBe('succeeded');
    });

    it('keeps a hard run deadline during approval and clears terminal pending calls', async () => {
      const f = multiCallFixture(1, 2);
      const api = service(f.port, store, f.model, f.tools);
      const submitted = await api.submit(
        {
          idempotencyKey: randomBytes(8).toString('hex'),
          prompt: '{"question":"fixture"}',
          tools: ['fixture.lookup'],
          approvalMode: 'on_demand',
          budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 1000 }
        },
        { principal }
      );
      if (submitted.outcome !== 'created') throw new Error('Expected new run');
      await api.dispatchAll(1);
      currentTime = new Date(now.getTime() + 1500);
      await api.recover();
      expect((await fresh.getRun(submitted.run.id))?.status).toBe('failed');
      const pending = (await fresh.listCalls(submitted.run.id)).find(
        (call) => call.kind === 'tool'
      )!;
      expect(pending.status).toBe('canceled');
      expect(
        await fresh.decideApproval({
          runId: submitted.run.id,
          callId: pending.id,
          requestDigest: pending.approval!.requestDigest,
          decision: 'approved',
          principal,
          now: currentTime
        })
      ).toEqual({ outcome: 'rejected', reason: 'stale' });
      expect(await api.dispatchAll()).toBe(0);
      expect(f.effects()).toBe(0);
    });

    it('enforces a shorter graph wall deadline before dispatching pending work', async () => {
      const source = structuredClone(modelPlan().definition);
      source.graph.limits.maxWallTimeSeconds = 1;
      const plan = compileGraphPlan(source),
        api = service(adapter(plan));
      const run = await submit(api);
      currentTime = new Date(now.getTime() + 2000);
      await service(adapter(plan), fresh).recover();
      expect(await api.dispatchAll()).toBe(0);
      expect(await fresh.getRun(run.id)).toMatchObject({
        status: 'failed',
        output: null,
        failure: { code: 'budget_exhausted' }
      });
      // No receipts yet: the payload stays a bare code with no progress fields.
      expect((await fresh.listEvents(run.id, 0, 100)).events.at(-1)?.payload).toEqual({
        code: 'budget_exhausted'
      });
    });

    it('refuses an expired graph call even when dispatch runs before recovery', async () => {
      const source = structuredClone(modelPlan().definition);
      source.graph.limits.maxWallTimeSeconds = 1;
      const plan = compileGraphPlan(source);
      let invocations = 0;
      const api = service(adapter(plan), store, {
        id: 'deadline-fixture',
        async generate() {
          invocations++;
          return { content: 'late', toolCalls: [] };
        }
      });
      const run = await submit(api);
      currentTime = new Date(now.getTime() + 2000);
      await api.dispatchAll();
      expect(invocations).toBe(0);
      expect(await fresh.getRun(run.id)).toMatchObject({
        status: 'failed',
        output: null,
        failure: { code: 'budget_exhausted' }
      });
    });

    it('fails an expanding checkpoint once and preserves its last persistable state', async () => {
      const branches = Array.from({ length: 20 }, (_, index) => `branch${index}`);
      const plan = compile(
        definition(
          [
            start(),
            {
              ...baseNode('fork'),
              kind: 'Parallel',
              config: { parallel: { branches, joinNodeId: 'join' } }
            },
            ...branches.map((name) => transform(name)),
            {
              ...baseNode('join'),
              kind: 'Join',
              config: { join: { sourceNodeId: 'fork', mode: 'all', branches, merges: [] } }
            },
            end()
          ],
          [
            edge('start', 'fork'),
            ...branches.flatMap((name) => [
              edge('fork', name, name),
              edge(name, 'join', 'success', name)
            ]),
            edge('join', 'end')
          ]
        )
      );
      const api = service(adapter(plan));
      const run = await submit(api, JSON.stringify('x'.repeat(300_000)));
      const failed = (await fresh.getRun(run.id))!;
      expect(failed).toMatchObject({
        status: 'failed',
        failure: { code: 'budget_exhausted' },
        output: null
      });
      expect((await fresh.listEvents(run.id, 0, 100)).events.at(-1)?.payload).toEqual({
        code: 'graph_state_budget'
      });
      await service(adapter(plan), fresh).recover();
      expect((await fresh.getRun(run.id))?.driverVersion).toBe(failed.driverVersion);
      expect(await api.dispatchAll()).toBe(0);
    });

    it('fails an unknown external effect even if the node declares a default value', async () => {
      const source = definition(
        [
          start(),
          {
            ...baseNode('model'),
            kind: 'ModelCall',
            config: { modelCall: { modelDependencyId: 'model' } },
            outputs: [{ name: 'value', schemaRef: '#/schemas/text' }],
            failurePolicy: {
              mode: 'defaultValue',
              defaults: [{ output: 'value', value: { kind: 'string', string: 'fake success' } }]
            }
          },
          end(ref('model.value'))
        ],
        [edge('start', 'model'), edge('model', 'end')]
      );
      source.dependencyRequirements = [
        { id: 'model', kind: 'model', revisionDigest: `sha256:${'a'.repeat(64)}` }
      ];
      const plan = compile(source),
        base = adapter(plan),
        port = {
          ...base,
          async prepare(...args: Parameters<GraphExecutionPort['prepare']>) {
            return { ...(await base.prepare(...args)), sideEffect: 'external-unknown' as const };
          }
        };
      const api = service(port),
        run = await submit(api);
      const claim = await fresh.claimDispatch({ workerId: 'lost', leaseTtlMs: 1000, now });
      if (!claim) throw new Error('Missing call');
      await api.submitReceipt(claim.attempt.id, {
        attemptId: claim.attempt.id,
        leaseGeneration: 1,
        outcome: 'external-unknown',
        error: { code: 'lost', message: 'remote completion unknown' }
      });
      expect(await fresh.getRun(run.id)).toMatchObject({
        status: 'failed',
        failure: { code: 'unknown_side_effect' },
        output: null
      });
    });

    it('refuses a changed graph plan on restart instead of interpreting old state under it', async () => {
      const plan = modelPlan(),
        run = await submit(service(adapter(plan)));
      const changed = structuredClone(plan.definition);
      changed.graph.nodes.find((node) => node.kind === 'End')!.inputs[0]!.expression =
        literal('changed');
      const port = adapter(compileGraphPlan(changed));
      const observations: ServiceObservation[] = [];
      await service(port, fresh, undefined, undefined, undefined, observations).recover();
      expect((await fresh.getRun(run.id))?.status).toBe('running');
      expect((await fresh.listCalls(run.id))[0]?.attemptCount).toBe(0);
      expect(observations).toContainEqual(
        expect.objectContaining({
          name: 'run.recovery_failed',
          level: 'error',
          runId: run.id,
          message: expect.stringContaining('plan')
        })
      );
    });

    /** The workflow port maps a model response onto declared outputs without a size check. */
    function oversizedReceiptPort(plan: GraphPlan, sandbox?: SandboxedGraphRuntime) {
      const base = adapter(plan);
      let oversized: string | null = null;
      const port: GraphExecutionPort = {
        ...base,
        ...(sandbox ? { driver: (current: GraphPlan) => sandbox.driver(current) } : {}),
        decode: (request, call, run) =>
          run.id === oversized
            ? {
                port: 'success',
                outputs: graphObject([
                  [
                    request.node.outputs[0]!.name,
                    { kind: 'string', value: 'x'.repeat(2 * 1024 * 1024) }
                  ]
                ])
              }
            : base.decode(request, call, run)
      };
      return { port, mark: (runId: string) => (oversized = runId) };
    }

    /** Claims the next model calls and records their receipts as a worker that
     * died before it could continue the runs. */
    async function crashedWorkerReceipts(contents: readonly string[], at = now) {
      const claims: NonNullable<Awaited<ReturnType<RunStore['claimDispatch']>>>[] = [];
      for (const content of contents) {
        const claim = await fresh.claimDispatch({ workerId: 'crashed', leaseTtlMs: 1000, now: at });
        if (!claim) throw new Error('Missing model call');
        claims.push(claim);
        await fresh.applyReceipt({
          attemptId: claim.attempt.id,
          receipt: {
            attemptId: claim.attempt.id,
            leaseGeneration: 1,
            outcome: 'succeeded',
            output: { content, toolCalls: [] }
          },
          now: at
        });
      }
      return claims;
    }

    it('fails a run whose receipt the reducer rejects and keeps stepping the runs after it', async () => {
      const fixture = oversizedReceiptPort(modelPlan());
      const api = service(fixture.port);
      const broken = await submit(api);
      fixture.mark(broken.id);
      const healthy = await submit(api);
      await crashedWorkerReceipts(['oversized', 'healthy']);
      const queued = await submit(api);
      expect(await api.recover()).toBe(0);
      const failed = (await fresh.getRun(broken.id))!;
      expect(failed).toMatchObject({
        status: 'failed',
        output: null,
        failure: {
          code: 'internal_error',
          message: expect.stringContaining('graph_state_invalid')
        }
      });
      expect((await fresh.listEvents(broken.id, 0, 100)).events.at(-1)).toMatchObject({
        type: 'run.failed',
        payload: { code: 'graph_state_invalid' }
      });
      expect((await fresh.getRun(healthy.id))?.status).toBe('succeeded');
      expect(await api.dispatchAll()).toBe(1);
      expect((await fresh.getRun(queued.id))?.status).toBe('succeeded');
      await api.recover();
      expect((await fresh.getRun(broken.id))?.driverVersion).toBe(failed.driverVersion);
    });

    it('fails a run whose input the first reduction rejects instead of retrying it on every recovery', async () => {
      const base = adapter(modelPlan());
      let invalid: string | null = null;
      const port: GraphExecutionPort = {
        ...base,
        async load(run) {
          const loaded = await base.load(run);
          return loaded && run.id === invalid
            ? { ...loaded, input: parseGraphValue('42') }
            : loaded;
        }
      };
      const api = service(port);
      // The workflow lane defers initialization to its next tick.
      const deferred = await api.submit(
        {
          idempotencyKey: randomBytes(8).toString('hex'),
          prompt: '"hello"',
          tools: [],
          approvalMode: 'full_access',
          budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 }
        },
        { principal, deferInitialization: true }
      );
      if (deferred.outcome !== 'created') throw new Error('Expected new run');
      invalid = deferred.run.id;
      const healthy = await submit(api);
      expect(await api.recover()).toBe(0);
      expect(await fresh.getRun(deferred.run.id)).toMatchObject({
        status: 'failed',
        failure: {
          code: 'internal_error',
          message: expect.stringContaining('graph_schema_mismatch')
        }
      });
      expect(await api.dispatchAll()).toBe(1);
      expect((await fresh.getRun(healthy.id))?.status).toBe('succeeded');
    });

    it.runIf(process.platform === 'darwin')(
      'fails the same run when the reducer runs in the OS sandbox',
      async () => {
        const sandbox = new SandboxedGraphRuntime();
        const fixture = oversizedReceiptPort(modelPlan(), sandbox);
        const api = service(fixture.port);
        try {
          const broken = await submit(api);
          fixture.mark(broken.id);
          const healthy = await submit(api);
          await crashedWorkerReceipts(['oversized', 'healthy']);
          expect(await api.recover()).toBe(0);
          expect(await fresh.getRun(broken.id)).toMatchObject({
            status: 'failed',
            output: null,
            failure: {
              code: 'internal_error',
              message: expect.stringContaining('graph_state_invalid')
            }
          });
          expect((await fresh.getRun(healthy.id))?.status).toBe('succeeded');
        } finally {
          await api.quiesce();
          await sandbox.close();
        }
      },
      60_000
    );

    it('keeps stepping later runs and scanning leases when one run fails to recover', async () => {
      const base = adapter(modelPlan());
      let unavailable: string | null = null;
      const port: GraphExecutionPort = {
        ...base,
        async load(run) {
          if (run.id === unavailable) throw new Error('fixture plan storage unavailable');
          return base.load(run);
        }
      };
      const observations: ServiceObservation[] = [];
      const api = service(port, store, undefined, undefined, undefined, observations);
      const broken = await submit(api);
      const settled = await crashedWorkerReceipts([broken.id], currentTime);
      unavailable = broken.id;
      const adopted = await submit(api);
      await crashedWorkerReceipts([adopted.id], currentTime);
      const leased = await submit(api, '"hello"', 10, 2);
      const claimed = await fresh.claimDispatch({
        workerId: 'crashed',
        leaseTtlMs: 1000,
        now: currentTime
      });
      expect([settled[0]?.run.id, claimed?.run.id]).toEqual([broken.id, leased.id]);
      currentTime = new Date(currentTime.getTime() + 2000);
      expect(await api.recover()).toBe(1);
      expect((await fresh.getRun(adopted.id))?.status).toBe('succeeded');
      expect((await fresh.getRun(broken.id))?.status).toBe('running');
      expect(observations).toContainEqual(
        expect.objectContaining({
          name: 'run.recovery_failed',
          level: 'error',
          runId: broken.id,
          message: 'fixture plan storage unavailable'
        })
      );
      // The expired lease was still scanned, and its run stepped after the scan.
      expect(await fresh.listCalls(leased.id)).toMatchObject([
        { status: 'failed', error: { code: 'attempt_budget' }, attemptCount: 1 }
      ]);
      expect((await fresh.getRun(leased.id))?.status).toBe('failed');
    });

    it('fails the node when its tool receipts cannot be reduced instead of throwing on every step', async () => {
      const f = multiCallFixture();
      const tool: ToolCapability = {
        ...f.tools[0]!,
        async run() {
          return { modelContentParts: 'not an array' };
        }
      };
      const api = service(f.port, store, f.model, [tool]);
      try {
        const run = await submit(api, '{"question":"fixture"}', 10, 1, ['fixture.lookup']);
        expect(await api.dispatchAll()).toBe(2);
        const failed = (await fresh.getRun(run.id))!;
        expect(failed).toMatchObject({
          status: 'failed',
          output: null,
          failure: {
            code: 'internal_error',
            message: expect.stringContaining('invalid_tool_media')
          }
        });
        await api.recover();
        expect((await fresh.getRun(run.id))?.driverVersion).toBe(failed.driverVersion);
      } finally {
        await api.quiesce();
      }
    });
  });
}
