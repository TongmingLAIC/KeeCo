/**
 * H-2/H-3 of the four-module separation §8 换 Harness row
 * (docs/plans/2026-10-08-harness-context-memory-model-module-design.md):
 * one Session's Runs must survive swapping the executor form between the
 * ordinary AgentRunService ledger loop and the native HarnessBootstrap
 * bridge loop — the Session snapshot, not the executor, is the identity
 * chain. WRITTEN, NOT RUN — the unified verification phase executes these.
 *
 *  - H-2 both directions: ordinary Run 1 → native Run 2 and native Run 1 →
 *    ordinary Run 2, asserting the standard ledger events are complete, the
 *    tool receipt maps through the session notice trace (history_ ids), and
 *    private loop state never crosses the swap;
 *  - H-3 cancel: an ordinary run canceled mid-tool converges canceled with
 *    the half-way receipt landed as fact; a divergent late receipt is
 *    archived without resurrecting it; a native bridged run stopped through
 *    cancelBridgedRun releases its fence while the durable facts survive.
 */
import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  buildExecutionBinding,
  validateModelDispatch,
  type DriverTranscriptEntry,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type ModelGenerateRequest,
  type RunSessionContext,
  type RunStore
} from '@keeco/agent-runtime';
import {
  AgentRunOrchestrator,
  HarnessBootstrap,
  createRunToolApprovalPolicy,
  defineNativeToolDefinitions,
  nativeCurrentRunContext,
  nativeSessionHistoryContext
} from '@keeco/execution-plane';
import { evidenceFixture } from './fixtures/session-evidence.js';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor
} from './fixtures/dsh-run-path/helpers.js';
import { permissionControl, runApproval } from './helpers/permission-policy.js';

const PRINCIPAL: ExecutionPrincipal = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  subject: { kind: 'user', id: 'owner' },
  source: 'http-session',
  delegatedBy: null
};

/** The governed invocation principal both loops derive from the same run row. */
const INVOCATION_PRINCIPAL = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  subjectId: 'owner',
  subjectKind: 'user',
  source: 'http-session'
} as const;

function swapApprovals(
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>
): NonNullable<ConstructorParameters<typeof AgentRunOrchestrator>[0]['approvals']> {
  const unexpectedAsk = async (): Promise<never> => {
    throw new Error('Unexpected approval for explicitly authorized swap fixture');
  };
  return {
    policy: createRunToolApprovalPolicy(
      runs,
      { waiver: async () => null },
      undefined,
      permissionControl
    ),
    port: {
      recordPendingApproval: unexpectedAsk,
      awaitApproval: unexpectedAsk,
      decideApproval: unexpectedAsk,
      listApprovals: async () => [],
      cancelPendingApprovals: async () => 0
    }
  };
}

const FIRST_INPUT: RunSessionContext = {
  sessionId: 'session',
  policyRevision: 1,
  digest: 'digest-swap-1',
  sourceInputSeq: 1,
  sections: [{ role: 'input', text: 'first request', inputId: 'in-1' }]
};

const CANCEL_SNAPSHOT: RunSessionContext = {
  sessionId: 'session',
  policyRevision: 1,
  digest: 'digest-cancel-1',
  sourceInputSeq: 1,
  sections: [{ role: 'input', text: 'cancel me halfway', inputId: 'in-c1' }]
};

/** The one sealed composition both executor forms seal for the Session. */
function swapBinding(): ExecutionBinding {
  return buildExecutionBinding({
    principal: PRINCIPAL,
    agent: null,
    model: null,
    tools: [{ capability: 'office.use', capabilityVersion: '1.0.0', plugin: null, operations: [] }],
    skills: [],
    budget: { maxCalls: 20, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 },
    compilerVersion: 'swap-test/v1',
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
  });
}

type ScriptedTurn = {
  content: string | null;
  toolCalls: { id: string; name: string; arguments: string }[];
};

/**
 * The ordinary executor: the AgentRunService ledger loop over the in-memory
 * store with a scripted model target — the same shape the office suites
 * drive. Session-context dispatches need the revalidate stub the Pg port
 * provides in production.
 */
function makeOrdinaryLoop(script: {
  generate: (request: ModelGenerateRequest) => Promise<ScriptedTurn> | ScriptedTurn;
  tool?: (
    input: Record<string, unknown>
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}) {
  const store = new InMemoryRunStore();
  vi.spyOn(store, 'revalidateSessionRun').mockResolvedValue({ ok: true });
  const seen: ModelGenerateRequest[] = [];
  const service = new AgentRunService({
    approvalPolicy: runApproval(store),
    store,
    scope: { tenantId: 'tenant', workspaceId: 'workspace' },
    authority: 'swap-ordinary',
    targets: [
      new LocalTrustedTarget(
        {
          id: 'scripted',
          generate: async (request: ModelGenerateRequest) => {
            await validateModelDispatch(request);
            seen.push(request);
            return await script.generate(request);
          }
        },
        script.tool
          ? [
              {
                id: 'office.use',
                description: 'Write the document',
                version: '1.0.0',
                sideEffect: 'idempotent' as const,
                inputSchema: { type: 'object' },
                run: async (input: Record<string, unknown>) => await script.tool!(input)
              }
            ]
          : []
      )
    ],
    resolver: {
      resolveForSubmission: async ({ submission }) => ({
        ok: true,
        binding: buildExecutionBinding({
          principal: PRINCIPAL,
          agent: null,
          model: null,
          tools: (submission.tools ?? []).map((capability) => ({
            capability,
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: []
          })),
          skills: [],
          budget: { maxCalls: 20, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 },
          compilerVersion: 'swap-test/v1',
          targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
        })
      })
    },
    revalidator: { revalidateForDispatch: async () => ({ ok: true }) }
  });
  return { service, store, seen };
}

const orderOf = (events: readonly string[], type: string): number => events.indexOf(type);

async function waitFor(check: () => Promise<boolean>, attempts = 300): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Condition was not reached in time');
}

/** The Session snapshot Run 2 inherits: Run 1's transcript plus its tool trace. */
function continuationSnapshot(options: {
  digest: string;
  parentRunId: string;
  inputSection: { role: 'input'; text: string; inputId: string | null };
  answerText: string;
  trace: {
    runId: string;
    callId: string;
    tool: string;
    outcome: 'succeeded';
    result: Record<string, unknown>;
    invocation: { id: string; name: string; arguments: string };
  };
}): RunSessionContext {
  return {
    sessionId: 'session',
    policyRevision: 2,
    digest: options.digest,
    sourceInputSeq: 2,
    parentRunId: options.parentRunId,
    continuationRunId: options.parentRunId,
    sections: [
      options.inputSection,
      { role: 'agent', text: options.answerText, inputId: null },
      {
        role: 'notice',
        inputId: null,
        text: JSON.stringify({
          traceReference: `call:${options.trace.runId}:${options.trace.callId}`,
          trace: options.trace,
          truncated: false
        })
      }
    ]
  };
}

describe('native executor swap within one Session (H-2/H-3)', () => {
  it('continues an ordinary Run into a native bridged Run (H-2)', async () => {
    const f = await evidenceFixture();
    const composer = new AgentContextService(
      new Context(),
      agentContextConfigSchema.parse({ strategy: 'full' })
    );
    let ordinaryWrites = 0;
    const ordinary = makeOrdinaryLoop({
      generate: async () =>
        ordinaryWrites === 0
          ? {
              content: null,
              toolCalls: [
                {
                  id: 'ordinary-write-0',
                  name: 'office.use',
                  arguments: f.trace.invocation.arguments
                }
              ]
            }
          : { content: 'ordinary final answer', toolCalls: [] },
      tool: async () => ({ ...f.trace.result, version: ++ordinaryWrites })
    });
    const submitted = await ordinary.service.submit(
      { idempotencyKey: 'h2-ordinary-first', prompt: 'first request', tools: ['office.use'] },
      { principal: PRINCIPAL, sessionContext: FIRST_INPUT, approvalMode: 'full_access' }
    );
    if (submitted.outcome !== 'created') throw new Error('ordinary submission failed');
    const run1Id = submitted.run.id;
    await ordinary.service.dispatchAll();

    // Run 1 ledger: the complete standard event chain, terminal output, tool fact.
    expect((await ordinary.store.getRun(run1Id))?.status).toBe('succeeded');
    expect((await ordinary.store.getRun(run1Id))?.output).toBe('ordinary final answer');
    const events1 = (await ordinary.store.listEvents(run1Id, 0, 1000)).events.map(
      (row) => row.type
    );
    expect(orderOf(events1, 'run.created')).toBeGreaterThan(-1);
    expect(orderOf(events1, 'run.started')).toBeGreaterThan(orderOf(events1, 'run.created'));
    expect(orderOf(events1, 'call.settled')).toBeGreaterThan(orderOf(events1, 'run.started'));
    expect(orderOf(events1, 'run.succeeded')).toBeGreaterThan(orderOf(events1, 'call.settled'));
    const toolCall1 = (await ordinary.store.listCalls(run1Id)).find(
      (call) => call.kind === 'tool'
    )!;
    expect(toolCall1.status).toBe('succeeded');
    expect(toolCall1.result).toMatchObject({ documentId: 'document' });

    const swapSnapshot = continuationSnapshot({
      digest: 'digest-swap-2',
      parentRunId: run1Id,
      inputSection: { role: 'input', text: 'first request', inputId: 'in-1' },
      answerText: 'ordinary final answer',
      trace: {
        runId: run1Id,
        callId: toolCall1.id,
        tool: 'office.use',
        outcome: 'succeeded',
        result: toolCall1.result as Record<string, unknown>,
        invocation: {
          id: 'ordinary-write-0',
          name: 'office.use',
          arguments: f.trace.invocation.arguments
        }
      }
    });

    const table = new FixtureSessionTable();
    const ledger: MemoryRunLedger = new MemoryRunLedger({ table });
    const nativeRunId = 'swap-native-2';
    ledger.seedRun(nativeRunId);
    const nativeRun = structuredClone(f.run);
    nativeRun.id = nativeRunId;
    nativeRun.status = 'running';
    nativeRun.executionKind = 'harness';
    nativeRun.input.principal = PRINCIPAL;
    nativeRun.input.sessionContext = structuredClone(swapSnapshot);
    nativeRun.barrier = { active: false, reason: null, targetCheckpointId: null };
    nativeRun.approvalPolicy = {
      mode: 'full_access',
      revision: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: PRINCIPAL.subject.id
    };
    const nativeBinding = swapBinding();
    nativeRun.binding = nativeBinding;
    const runsStub: Pick<RunStore, 'getRun' | 'revalidateSessionRun'> = {
      getRun: async (runId) => (runId === nativeRunId ? structuredClone(nativeRun) : null),
      revalidateSessionRun: async () => ({ ok: true as const })
    };

    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'swap-owner' });
    const orchestrator = new AgentRunOrchestrator({
      bootstrap,
      ledger,
      approvals: swapApprovals(runsStub)
    });
    const nativeSeen: ModelGenerateRequest[] = [];
    let nativeWrites = 0;
    try {
      const generation = await bootstrap.mount({
        role: 'api',
        publicationId: 'swap-publication',
        ownerId: 'swap-owner',
        entries: [{ id: 'swap-persistence', name: 'swap-persistence' }],
        moduleResolver: fixtureResolver(
          new Map([
            ['swap-persistence', createMemoryPersistencePlugin('swap-persistence', [], table)]
          ])
        )
      });
      bootstrap.registerGovernedRoutes({
        routes: { route: { name: 'swap-fixture' } },
        clientFor: () => ({
          id: 'scripted',
          generate: async (request: ModelGenerateRequest) => {
            await validateModelDispatch(request);
            nativeSeen.push(request);
            return nativeWrites === 0
              ? {
                  content: null,
                  toolCalls: [
                    {
                      id: 'native-write-0',
                      name: 'office.use',
                      arguments: f.trace.invocation.arguments
                    }
                  ]
                }
              : { content: 'native final answer', toolCalls: [] };
          }
        }),
        historyProjection: nativeCurrentRunContext(runsStub, () => composer),
        resolveInvocation: async (input) => {
          const ownership = await ledger.resolveRunForSession(input.sessionId ?? '');
          if (!ownership) return null;
          return {
            ...invocationFor(ownership, input.callId),
            bindingDigest: nativeBinding.closureDigest,
            principal: INVOCATION_PRINCIPAL
          };
        }
      });
      bootstrap.registerCapabilityTools(
        defineNativeToolDefinitions({
          specs: [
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
          runFor: async () => nativeRun,
          invoke: async (id) => {
            if (id !== 'office.use') throw new Error(`unexpected tool ${id}`);
            nativeWrites += 1;
            return { ...f.trace.result, version: 20 + nativeWrites };
          }
        })
      );
      const selected = await orchestrator.selectOrCreate({
        sessionContext: structuredClone(swapSnapshot),
        historyContext: nativeSessionHistoryContext(runsStub, composer),
        executionBinding: nativeBinding,
        ownership: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          conversationId: 'conversation',
          runId: nativeRunId,
          runtimeSessionId: 'swap-native-r2',
          publicationId: 'swap-publication',
          generationId: generation.id,
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'route', model: 'fixture' },
        resume: false
      });
      if (selected.path !== 'bridge') throw new Error('expected the bridge path');
      expect(await orchestrator.deliver(nativeRunId, 'initial', 'second request')).toBe(true);
      await selected.run.whenIdle();

      // Run 2 executed the same capability under its own authority.
      expect(nativeWrites).toBe(1);
      expect(nativeSeen).toHaveLength(2);
      const first = JSON.stringify(nativeSeen[0]!);
      expect(first).toContain('first request');
      expect(first).toContain('ordinary final answer');
      expect(first).toContain('second request');
      // The model gets a stable history tool reference without internal call IDs.
      const historicalId = first.match(/"id":"(history_[a-f0-9]+)","name":"office\.use"/)?.[1];
      expect(historicalId).toBeDefined();
      expect(first).toContain(`"toolCallId":"${historicalId}"`);
      expect(first).not.toContain(toolCall1.id);
      // Private ordinary-loop state never crosses the executor boundary.
      expect(first).not.toContain('pendingTools');
      expect(first).not.toContain('modelRetryCount');
      const toolRows = (await ledger.loadCorrelations(nativeRunId)).filter(
        (row) => row.kind === 'tool'
      );
      expect(toolRows).toHaveLength(1);
      expect(toolRows[0]!.receipt?.outcome).toBe('succeeded');
      expect(JSON.stringify(table.peek('swap-native-r2'))).toContain('second request');
    } finally {
      await orchestrator.dispose().then(
        () => undefined,
        () => undefined
      );
      await bootstrap.close();
      composer.release();
    }
  });

  it('continues a native bridged Run into an ordinary Run (H-2)', async () => {
    const f = await evidenceFixture();
    const composer = new AgentContextService(
      new Context(),
      agentContextConfigSchema.parse({ strategy: 'full' })
    );
    const table = new FixtureSessionTable();
    const ledger: MemoryRunLedger = new MemoryRunLedger({ table });
    const nativeRunId = 'swap-native-1';
    ledger.seedRun(nativeRunId);
    const nativeRun = structuredClone(f.run);
    nativeRun.id = nativeRunId;
    nativeRun.status = 'running';
    nativeRun.executionKind = 'harness';
    nativeRun.input.principal = PRINCIPAL;
    nativeRun.input.sessionContext = structuredClone(FIRST_INPUT);
    nativeRun.barrier = { active: false, reason: null, targetCheckpointId: null };
    nativeRun.approvalPolicy = {
      mode: 'full_access',
      revision: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: PRINCIPAL.subject.id
    };
    const nativeBinding = swapBinding();
    nativeRun.binding = nativeBinding;
    const runsStub: Pick<RunStore, 'getRun' | 'revalidateSessionRun'> = {
      getRun: async (runId) => (runId === nativeRunId ? structuredClone(nativeRun) : null),
      revalidateSessionRun: async () => ({ ok: true as const })
    };

    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'swap-owner' });
    const orchestrator = new AgentRunOrchestrator({
      bootstrap,
      ledger,
      approvals: swapApprovals(runsStub)
    });
    let nativeWrites = 0;
    try {
      const generation = await bootstrap.mount({
        role: 'api',
        publicationId: 'swap-publication',
        ownerId: 'swap-owner',
        entries: [{ id: 'swap-persistence', name: 'swap-persistence' }],
        moduleResolver: fixtureResolver(
          new Map([
            ['swap-persistence', createMemoryPersistencePlugin('swap-persistence', [], table)]
          ])
        )
      });
      bootstrap.registerGovernedRoutes({
        routes: { route: { name: 'swap-fixture' } },
        clientFor: () => ({
          id: 'scripted',
          generate: async () =>
            nativeWrites === 0
              ? {
                  content: null,
                  toolCalls: [
                    {
                      id: 'native-write-0',
                      name: 'office.use',
                      arguments: f.trace.invocation.arguments
                    }
                  ]
                }
              : { content: 'native first answer', toolCalls: [] }
        }),
        historyProjection: nativeCurrentRunContext(runsStub, () => composer),
        resolveInvocation: async (input) => {
          const ownership = await ledger.resolveRunForSession(input.sessionId ?? '');
          if (!ownership) return null;
          return {
            ...invocationFor(ownership, input.callId),
            bindingDigest: nativeBinding.closureDigest,
            principal: INVOCATION_PRINCIPAL
          };
        }
      });
      bootstrap.registerCapabilityTools(
        defineNativeToolDefinitions({
          specs: [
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
          runFor: async () => nativeRun,
          invoke: async (id) => {
            if (id !== 'office.use') throw new Error(`unexpected tool ${id}`);
            nativeWrites += 1;
            return { ...f.trace.result, version: 10 + nativeWrites };
          }
        })
      );
      const selected = await orchestrator.selectOrCreate({
        sessionContext: structuredClone(FIRST_INPUT),
        historyContext: nativeSessionHistoryContext(runsStub, composer),
        executionBinding: nativeBinding,
        ownership: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          conversationId: 'conversation',
          runId: nativeRunId,
          runtimeSessionId: 'swap-native-r1',
          publicationId: 'swap-publication',
          generationId: generation.id,
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'route', model: 'fixture' },
        resume: false
      });
      if (selected.path !== 'bridge') throw new Error('expected the bridge path');
      expect(await orchestrator.deliver(nativeRunId, 'initial', 'native side first request')).toBe(
        true
      );
      await selected.run.whenIdle();
      const nativeTool = (await ledger.loadCorrelations(nativeRunId)).find(
        (row) => row.kind === 'tool'
      )!;
      expect(nativeTool.receipt?.outcome, JSON.stringify(nativeTool.receipt)).toBe('succeeded');
      const nativeToolResult = (nativeTool.receipt?.result as { value: Record<string, unknown> })
        .value;

      const mirrorSnapshot = continuationSnapshot({
        digest: 'digest-mirror-2',
        parentRunId: nativeRunId,
        inputSection: { role: 'input', text: 'native side first request', inputId: 'in-n1' },
        answerText: 'native first answer',
        trace: {
          runId: nativeRunId,
          callId: nativeTool.callId,
          tool: 'office.use',
          outcome: 'succeeded',
          result: nativeToolResult,
          invocation: {
            id: 'native-write-0',
            name: 'office.use',
            arguments: f.trace.invocation.arguments
          }
        }
      });

      const ordinary = makeOrdinaryLoop({
        generate: async () => ({ content: 'mirror final answer', toolCalls: [] })
      });
      const submitted = await ordinary.service.submit(
        { idempotencyKey: 'h2-ordinary-mirror', prompt: 'mirror second request', tools: [] },
        { principal: PRINCIPAL, sessionContext: mirrorSnapshot }
      );
      if (submitted.outcome !== 'created') throw new Error('mirror submission failed');
      await ordinary.service.dispatchAll();
      const run2 = await ordinary.store.getRun(submitted.run.id);
      expect(run2?.status).toBe('succeeded');
      expect(run2?.output).toBe('mirror final answer');
      const events2 = (await ordinary.store.listEvents(submitted.run.id, 0, 1000)).events.map(
        (row) => row.type
      );
      expect(orderOf(events2, 'run.created')).toBeGreaterThan(-1);
      expect(orderOf(events2, 'run.started')).toBeGreaterThan(orderOf(events2, 'run.created'));
      expect(orderOf(events2, 'call.settled')).toBeGreaterThan(orderOf(events2, 'run.started'));
      expect(orderOf(events2, 'run.succeeded')).toBeGreaterThan(orderOf(events2, 'call.settled'));

      // The inherited snapshot rides the ordinary request verbatim; the native
      // tool receipt reappears as a namespaced history tool entry.
      expect(ordinary.seen).toHaveLength(1);
      const serialized = JSON.stringify(ordinary.seen[0]!);
      expect(serialized).toContain('native side first request');
      expect(serialized).toContain('native first answer');
      expect(serialized).toContain('mirror second request');
      const transcript = ordinary.seen[0]!.transcript as DriverTranscriptEntry[];
      const historyTool = transcript.filter((entry) => entry.role === 'tool');
      expect(historyTool).toHaveLength(1);
      expect(historyTool[0]!.toolCallId!.startsWith('history_')).toBe(true);
      expect(historyTool[0]!.content).toContain('documentId');
    } finally {
      await orchestrator.dispose().then(
        () => undefined,
        () => undefined
      );
      await bootstrap.close();
      composer.release();
    }
  });

  it('converges an ordinary run canceled mid-tool; the half-way receipt lands (H-3)', async () => {
    const f = await evidenceFixture();
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((resolve) => {
      releaseTool = resolve;
    });
    const ordinary = makeOrdinaryLoop({
      generate: async () => ({
        content: null,
        toolCalls: [
          {
            id: 'gated-write-0',
            name: 'office.use',
            arguments: f.trace.invocation.arguments
          }
        ]
      }),
      tool: async () => {
        await toolGate;
        return { ...f.trace.result, version: 7 };
      }
    });
    const submitted = await ordinary.service.submit(
      { idempotencyKey: 'h3-midtool-cancel', prompt: 'gated request', tools: ['office.use'] },
      { principal: PRINCIPAL, sessionContext: FIRST_INPUT, approvalMode: 'full_access' }
    );
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    const runId = submitted.run.id;
    const drained = ordinary.service.dispatchAll();
    // Wait for the TOOL call to be dispatched — the model call dispatches
    // first, and canceling before the tool round even exists would test a
    // different boundary than the mid-tool window.
    await waitFor(async () =>
      (await ordinary.store.listCalls(runId, ['dispatched'])).some((call) => call.kind === 'tool')
    );

    const cancel = await ordinary.service.cancel(runId);
    expect(cancel.outcome).toBe('canceling');
    releaseTool();
    await drained;

    // Cancel was requested before the receipt; convergence follows the receipt.
    const run = await ordinary.store.getRun(runId);
    expect(run?.status).toBe('canceled');
    const toolCall = (await ordinary.store.listCalls(runId)).find((call) => call.kind === 'tool')!;
    const rows = (await ordinary.store.listEvents(runId, 0, 1000)).events;
    const events = rows.map((row) => row.type);
    // Target the TOOL call's settled event — the model call also settles
    // before it, and comparing against that index would prove nothing about
    // the half-way tool receipt.
    const toolSettledAt = rows.findIndex(
      (row) =>
        row.type === 'call.settled' && (row.payload as { callId?: string }).callId === toolCall.id
    );
    expect(toolSettledAt).toBeGreaterThan(-1);
    expect(orderOf(events, 'run.cancel_requested')).toBeGreaterThan(-1);
    expect(toolSettledAt).toBeGreaterThan(orderOf(events, 'run.cancel_requested'));
    expect(orderOf(events, 'run.canceled')).toBeGreaterThan(toolSettledAt);
    expect(toolCall.status).toBe('succeeded');
    expect(toolCall.result).toMatchObject({ version: 7 });
  });

  it('archives a divergent late receipt on a canceled run (H-3)', async () => {
    const store = new InMemoryRunStore();
    const service = new AgentRunService({
      approvalPolicy: runApproval(store),
      store,
      scope: { tenantId: 'tenant', workspaceId: 'workspace' },
      authority: 'swap-ordinary',
      targets: []
    });
    const submitted = await service.submit(
      { idempotencyKey: 'h3-late-receipt', prompt: 'late receipt run', tools: [] },
      { principal: PRINCIPAL, sessionContext: FIRST_INPUT, approvalMode: 'full_access' }
    );
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    const runId = submitted.run.id;
    // A foreign holder claimed the model call and lost the race with the user.
    const claim = await store.claimDispatch({
      workerId: 'h3-holder',
      leaseTtlMs: 60_000,
      now: new Date()
    });
    if (!claim) throw new Error('claim failed');
    expect(claim.run.id).toBe(runId);
    expect((await service.cancel(runId)).outcome).toBe('canceling');

    const settled = await store.applyReceipt({
      attemptId: claim.attempt.id,
      receipt: {
        attemptId: claim.attempt.id,
        leaseGeneration: claim.attempt.generation,
        outcome: 'succeeded',
        output: { content: 'half-way answer', toolCalls: [] }
      },
      now: new Date()
    });
    expect(settled.result).toBe('settled');
    expect((await store.getRun(runId))?.status).toBe('canceled');

    const late = await store.applyReceipt({
      attemptId: claim.attempt.id,
      receipt: {
        attemptId: claim.attempt.id,
        leaseGeneration: claim.attempt.generation,
        outcome: 'failed',
        error: { code: 'provider_cancelled', message: 'wire aborted after cancel' }
      },
      now: new Date()
    });
    expect(late.result).toBe('archived');

    const events = (await store.listEvents(runId, 0, 1000)).events.map((row) => row.type);
    expect(orderOf(events, 'run.cancel_requested')).toBeGreaterThan(-1);
    expect(orderOf(events, 'call.settled')).toBeGreaterThan(
      orderOf(events, 'run.cancel_requested')
    );
    expect(events).toContain('attempt.late_receipt_archived');
    expect(events.filter((type) => type === 'run.canceled')).toHaveLength(1);
    expect((await store.getRun(runId))?.status).toBe('canceled');
    expect((await store.listCalls(runId))[0]!.status).toBe('succeeded');
  });

  it('stops a native bridged run on cancel: fence released, durable facts kept (H-3)', async () => {
    const f = await evidenceFixture();
    const table = new FixtureSessionTable();
    const ledger: MemoryRunLedger = new MemoryRunLedger({
      table,
      runStatusOf: (runId: string) => ledger.runFacts(runId)?.status
    });
    const nativeRunId = 'swap-native-3';
    ledger.seedRun(nativeRunId);
    const nativeRun = structuredClone(f.run);
    nativeRun.id = nativeRunId;
    nativeRun.status = 'running';
    nativeRun.executionKind = 'harness';
    nativeRun.input.principal = PRINCIPAL;
    nativeRun.input.sessionContext = structuredClone(CANCEL_SNAPSHOT);
    const nativeBinding = swapBinding();
    nativeRun.binding = nativeBinding;
    const runsStub: Pick<RunStore, 'getRun' | 'revalidateSessionRun'> = {
      getRun: async (runId) => (runId === nativeRunId ? structuredClone(nativeRun) : null),
      revalidateSessionRun: async () => ({ ok: true as const })
    };

    const composer = new AgentContextService(
      new Context(),
      agentContextConfigSchema.parse({ strategy: 'full' })
    );
    const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'swap-owner' });
    const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
    let entered!: () => void;
    const generateEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let abortedByCancel = false;
    try {
      const generation = await bootstrap.mount({
        role: 'api',
        publicationId: 'swap-publication',
        ownerId: 'swap-owner',
        entries: [{ id: 'swap-persistence', name: 'swap-persistence' }],
        moduleResolver: fixtureResolver(
          new Map([
            ['swap-persistence', createMemoryPersistencePlugin('swap-persistence', [], table)]
          ])
        )
      });
      bootstrap.registerGovernedRoutes({
        routes: { route: { name: 'swap-fixture' } },
        clientFor: () => ({
          id: 'cancellable',
          generate: (request: ModelGenerateRequest) => {
            entered();
            return new Promise((_resolve, reject) => {
              const abort = () => {
                abortedByCancel = true;
                reject(new Error('provider_cancelled'));
              };
              if (request.signal?.aborted) return abort();
              const bail = setTimeout(
                () => reject(new Error('native cancel did not abort the model call')),
                4_000
              );
              request.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(bail);
                  abort();
                },
                { once: true }
              );
            });
          }
        }),
        historyProjection: nativeCurrentRunContext(runsStub, () => composer),
        resolveInvocation: async (input) => {
          const ownership = await ledger.resolveRunForSession(input.sessionId ?? '');
          if (!ownership) return null;
          return {
            ...invocationFor(ownership, input.callId),
            bindingDigest: nativeBinding.closureDigest,
            principal: INVOCATION_PRINCIPAL
          };
        }
      });
      bootstrap.registerCapabilityTools(
        defineNativeToolDefinitions({
          specs: [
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
          runFor: async () => nativeRun,
          invoke: async () => {
            throw new Error('the canceled run must not reach its tool');
          }
        })
      );
      const selected = await orchestrator.selectOrCreate({
        sessionContext: structuredClone(CANCEL_SNAPSHOT),
        historyContext: nativeSessionHistoryContext(runsStub, composer),
        executionBinding: nativeBinding,
        ownership: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          conversationId: 'conversation',
          runId: nativeRunId,
          runtimeSessionId: 'swap-native-r3',
          publicationId: 'swap-publication',
          generationId: generation.id,
          createdAt: new Date().toISOString()
        },
        agentOptions: { provider: 'route', model: 'fixture' },
        resume: false
      });
      if (selected.path !== 'bridge') throw new Error('expected the bridge path');
      expect(await orchestrator.deliver(nativeRunId, 'initial', 'still working')).toBe(true);
      await generateEntered;
      // The durable row settled directly; the bridge then converges.
      ledger.seedRun(nativeRunId, { status: 'canceled' });
      expect(await orchestrator.cancelBridgedRun(nativeRunId)).toBe(true);

      expect(abortedByCancel).toBe(true);
      expect(ledger.claimFacts('swap-native-r3')?.released).toBe(true);
      expect(ledger.runFacts(nativeRunId)?.status).toBe('canceled');
      expect(JSON.stringify(table.peek('swap-native-r3'))).toContain('still working');
      expect(orchestrator.bridgedRunIds()).not.toContain(nativeRunId);
    } finally {
      await orchestrator.dispose().then(
        () => undefined,
        () => undefined
      );
      await bootstrap.close();
      composer.release();
    }
  });
});
