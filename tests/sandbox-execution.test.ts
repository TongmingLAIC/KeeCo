import type { ExecutionCommand } from '@keeco/contracts';
// WRITTEN, NOT RUN (未运行) — executed in the unified K07/F08 verification.
//
// T5 Sandbox 真实执行目标 — coverage of the sandbox execution lane:
//
// - graphRuntimeRequirements mapping: a sandbox-pinned spec maps to the
//   composed OS-isolated lane (network always denied), and EVERY other
//   placement pin refuses honestly — no lane, a lane without verified OS
//   isolation, container targets, named providers, declared egress. The
//   refusal was CONDITIONED on a real lane, never deleted (plan T5: 不能仅
//   修改 graphRuntimeRequirements 删除拒绝条件).
// - IsolatedProcessTarget as the T5 lane: model.generate delegation (the pin
//   stays satisfied — the claimed target IS the lane), and §151 cancel
//   propagation for both trust classes (trusted: race without touching
//   session.pending, session survives; untrusted: kill the tree and await
//   containment before reporting).
// - a sandbox-pinned debug run end to end over the REAL child process: the
//   sealed sbx tool is offered to the model, dispatches on the lane (real
//   pid ≠ gateway pid), the model transport flows through the lane's
//   delegate, a local decoy target that could serve the same capability is
//   NEVER called (无宿主降级执行), and a pinned run with no satisfying lane
//   refuses at admission (fail closed).
// - T8 完整能力的外部写入审批: every lane tool declares external-unknown, so
//   an on_demand debug submission holds the sealed tool for approval BEFORE
//   any child process exists; approval is the only path to lane execution.
//
// Trusted tool child processes run on POSIX hosts. Sandboxed graph reduction
// and untrusted cancellation additionally need macOS Seatbelt. Linux exercises
// refusal without OS isolation and never substitutes host graph execution.
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { isGraphAgentSpec, parseAgentSpec } from '@keeco/agent-platform';
import {
  AgentRunService,
  ExecutionBindingAuthority,
  InMemoryRunStore,
  LocalTrustedTarget,
  type ExecutionTarget,
  type GraphConfigurationView,
  type ModelClient,
  type ToolCapability
} from '@keeco/agent-runtime';
import { compileGraphPlan } from '@keeco/agent-runtime/graph';
import { IsolatedProcessTarget } from '../packages/agent-runtime/src/execution/isolated.js';
import { WorkflowGraphExecutionPort, graphRuntimeRequirements } from '@keeco/execution-plane';
import { fixtures } from './helpers/graph-driver-fixtures.js';
import { graphPrincipal } from './helpers/graph-bound-fixture.js';
import { runApproval } from './helpers/permission-policy.js';

const FIXTURES = new URL('./fixtures/isolated/', import.meta.url).pathname;
const SEATBELT = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
const LANE = { id: 'isolated-sandbox', osIsolation: true } as const;

function makeCommand(capabilityId: string, input: Record<string, unknown>) {
  return {
    callId: `call_${capabilityId.replace(/[^a-z0-9]/gi, '').padEnd(12, '0')}`,
    attemptId: `att_${capabilityId.replace(/[^a-z0-9]/gi, '').padEnd(12, '0')}`,
    leaseGeneration: 1,
    capabilityId,
    capabilityVersion: '1.0.0',
    input,
    idempotencyKey: `idem-${capabilityId}`,
    deadlineMs: Date.now() + 60_000,
    authorization: { tenantId: 'tenant-a', workspaceId: 'ws-1', subject: 'test', grants: [] },
    target: { id: 'isolated-sandbox', kind: 'sandbox' as const }
  };
}

describe('graphRuntimeRequirements sandbox mapping (T5)', () => {
  it('keeps the platform passthrough for unpinned specs', () => {
    expect(graphRuntimeRequirements({})).toEqual({
      networkPolicy: 'denied',
      deploymentTarget: 'platform',
      sandboxProvider: null
    });
    expect(graphRuntimeRequirements({ networkPolicy: 'declared' })).toMatchObject({
      deploymentTarget: 'platform'
    });
  });

  it('maps a sandbox-pinned spec to the composed OS-isolated lane, network denied', () => {
    expect(graphRuntimeRequirements({ sandbox: true }, () => LANE)).toEqual({
      networkPolicy: 'denied',
      deploymentTarget: 'sandbox',
      sandboxProvider: 'isolated-sandbox'
    });
    expect(graphRuntimeRequirements({ deploymentTarget: 'sandbox' }, () => LANE)).toEqual({
      networkPolicy: 'denied',
      deploymentTarget: 'sandbox',
      sandboxProvider: 'isolated-sandbox'
    });
  });

  it('refuses a pinned spec with no lane composed (fail closed, no host fallback)', () => {
    expect(() => graphRuntimeRequirements({ sandbox: true })).toThrowError(
      /no sandbox execution lane is composed/
    );
    expect(() => graphRuntimeRequirements({ sandbox: true }, () => null)).toThrowError(
      /no sandbox execution lane is composed/
    );
  });

  it('refuses a lane without verified OS isolation', () => {
    expect(() =>
      graphRuntimeRequirements({ sandbox: true }, () => ({
        id: 'isolated-sandbox',
        osIsolation: false
      }))
    ).toThrowError(/no verified OS isolation/);
  });

  it('refuses container targets, named providers and declared egress', () => {
    expect(() => graphRuntimeRequirements({ deploymentTarget: 'docker' }, () => LANE)).toThrowError(
      /deploymentTarget docker/
    );
    expect(() =>
      graphRuntimeRequirements({ sandboxProvider: 'opensandbox' }, () => LANE)
    ).toThrowError(/sandbox provider/);
    expect(() =>
      graphRuntimeRequirements({ sandbox: true, networkPolicy: 'declared' }, () => LANE)
    ).toThrowError(/denied network policy/);
  });
});

describe('sandbox execution lane target (T5)', () => {
  it('serves model.generate through the composed delegate without weakening the pin', async () => {
    const served: string[] = [];
    const delegate: ExecutionTarget = new LocalTrustedTarget(
      {
        id: 'delegate-model',
        async generate() {
          served.push('model.generate');
          return { content: 'delegated', toolCalls: [] };
        }
      },
      [],
      'sandbox-model-delegate'
    );
    const target = new IsolatedProcessTarget({
      tools: [{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs`, trust: 'trusted' }],
      id: 'isolated-sandbox',
      timeoutMs: 5_000,
      modelTarget: delegate
    });
    try {
      // model.generate is servable but stays UNDECLARED — dispatch exempts
      // the model capability from declaration, and the lane must not invent
      // a tool offer for it.
      expect(target.canExecute('model.generate')).toBe(true);
      expect(target.describeCapability('model.generate')).toBeNull();
      const receipt = await target.execute(makeCommand('model.generate', { prompt: 'x' }));
      expect(receipt.outcome).toBe('succeeded');
      expect(served).toEqual(['model.generate']);
    } finally {
      await target.close();
    }
  }, 20_000);

  it('trusted cancel settles a canceled receipt and the shared session survives', async () => {
    const target = new IsolatedProcessTarget({
      tools: [
        { id: 'sbx.slow', entry: `${FIXTURES}slow.mjs`, trust: 'trusted', timeoutMs: 8_000 },
        { id: 'sbx.echo', entry: `${FIXTURES}echo.mjs`, trust: 'trusted' }
      ],
      id: 'isolated-sandbox',
      timeoutMs: 5_000
    });
    try {
      const controller = new AbortController();
      const abandoned = target.execute(makeCommand('sbx.slow', {}), {
        signal: controller.signal
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      controller.abort();
      const receipt = await abandoned;
      expect(receipt).toMatchObject({
        outcome: 'canceled',
        error: { code: 'sandbox_canceled' },
        effectReport: { sideEffect: 'external-unknown', completed: false }
      });
      // The abandoned call never tore the shared trusted session down: a
      // follow-up call on the SAME target still answers.
      const follow = await target.execute(makeCommand('sbx.echo', { text: 'after-cancel' }));
      expect(follow.outcome).toBe('succeeded');
      expect(((follow.output as { value?: Record<string, unknown> }).value ?? {}).text).toBe(
        'after-cancel'
      );
    } finally {
      await target.close();
    }
  }, 20_000);

  (SEATBELT ? it : it.skip)(
    'untrusted cancel kills the isolated tree and reports containment',
    async () => {
      const events: string[] = [];
      const target = new IsolatedProcessTarget({
        tools: [
          { id: 'sbx.slow', entry: `${FIXTURES}slow.mjs`, trust: 'untrusted', timeoutMs: 10_000 }
        ],
        id: 'isolated-sandbox',
        timeoutMs: 10_000,
        isolation: 'os',
        onEvent: (name, message) => events.push(`${name}: ${message}`)
      });
      try {
        expect(target.osIsolationActive).toBe(true);
        const controller = new AbortController();
        const abandoned = target.execute(makeCommand('sbx.slow', {}), {
          signal: controller.signal
        });
        await new Promise((resolve) => setTimeout(resolve, 700));
        controller.abort();
        const receipt = await abandoned;
        expect(receipt).toMatchObject({
          outcome: 'canceled',
          error: { code: 'sandbox_canceled' }
        });
        // The kill was confirmed before the receipt: the containment event
        // names the cancel reason.
        expect(events.some((entry) => entry.includes('killed (canceled)'))).toBe(true);
      } finally {
        await target.close();
      }
    },
    30_000
  );
});

// ---------------------------------------------------------------------------
// End-to-end: a sandbox-pinned debug run over the real child process
// ---------------------------------------------------------------------------

interface LaneFixture {
  service: AgentRunService;
  store: InMemoryRunStore;
  sandbox: IsolatedProcessTarget;
  laneExecuted: ExecutionCommand[];
  decoyExecuted: ExecutionCommand[];
  fallbackModelCalls(): number;
  modelRequests: { tools: { id: string }[] }[];
  submit(
    tools?: string[],
    approvalMode?: 'full_access' | 'on_demand'
  ): ReturnType<AgentRunService['submit']>;
}

/**
 * The debug-run composition for a sandbox-pinned spec. The working model
 * client rides INSIDE the lane (its delegate); a local target with a
 * throwing client stays in the array as the no-fallback witness — if
 * selection ever degraded to it, the run would fail loudly. A local decoy
 * that COULD serve the sealed capability proves the pin keeps selection away
 * from local targets (round-3 no-fallback invariant, tool side).
 */
function laneFixture(options?: { withoutSandboxTarget?: boolean }): LaneFixture {
  const parsed = parseAgentSpec(fixtures.runnableAgent);
  if (!isGraphAgentSpec(parsed)) throw new Error('graph agent spec required');
  for (const node of parsed.graph.nodes)
    if (node.kind === 'AgentStep') node.failurePolicy.maxAttempts = 1;
  const plan = compileGraphPlan(parsed);
  const modelDependency = parsed.dependencyRequirements.find((d) => d.kind === 'model')!;
  const view: GraphConfigurationView = {
    spec: plan.definition,
    configuration: {
      models: [
        {
          modelCatalogId: 'catalog-fixture',
          routeId: 'route-fixture',
          providerId: 'provider-fixture',
          routeProtocol: 'openai.chat',
          upstreamModelId: 'model-fixture',
          providerBaseUrl: 'https://fixture.example.invalid/v1',
          modelId: 'same-name',
          dependencyId: modelDependency.id,
          revisionDigest: modelDependency.revisionDigest
        }
      ],
      skills: [],
      plugins: [],
      workflows: []
    },
    graph: {
      plan,
      artifactRevisionDigest: `sha256:${'b'.repeat(64)}`,
      runtimeRequirements: {
        networkPolicy: 'denied',
        deploymentTarget: 'sandbox',
        sandboxProvider: 'isolated-sandbox'
      }
    }
  };

  const modelRequests: { tools: { id: string }[] }[] = [];
  const workingModel: ModelClient = {
    id: 'sandbox-delegate-model',
    async generate(request) {
      modelRequests.push({ tools: request.tools.map((tool) => ({ id: tool.id })) });
      const receipt = request.transcript.find((entry) => entry.role === 'tool');
      return receipt
        ? { content: 'sandbox final', toolCalls: [] }
        : {
            content: 'preparation',
            toolCalls: [
              {
                id: 'model-tool-1',
                name: 'sbx.echo',
                arguments: JSON.stringify({ text: 'from sandbox' })
              }
            ]
          };
    }
  };
  let fallbackCalls = 0;
  const fallbackLocal = new LocalTrustedTarget(
    {
      id: 'fallback-witness',
      async generate() {
        fallbackCalls += 1;
        throw new Error('host fallback executed a sandbox-pinned model call');
      }
    },
    [],
    'fallback-witness'
  );

  const decoyExecuted: ExecutionCommand[] = [];
  const decoy: ExecutionTarget = {
    id: 'local-decoy',
    kind: 'local-trusted',
    trusted: true,
    canExecute: (capabilityId) => capabilityId === 'sbx.echo',
    describeCapability: (capabilityId): ToolCapability | null =>
      capabilityId === 'sbx.echo'
        ? {
            id: 'sbx.echo',
            version: '1.0.0',
            sideEffect: 'none',
            async run() {
              throw new Error('decoy never executes');
            }
          }
        : null,
    async execute(command) {
      decoyExecuted.push(command);
      throw new Error('decoy never executes');
    }
  };

  const laneExecuted: ExecutionCommand[] = [];
  const sandbox = new IsolatedProcessTarget({
    tools: [
      {
        id: 'sbx.echo',
        entry: `${FIXTURES}echo.mjs`,
        trust: 'trusted',
        description: 'Echo fixture'
      }
    ],
    id: 'isolated-sandbox',
    timeoutMs: 10_000,
    modelTarget: new LocalTrustedTarget(workingModel, [], 'sandbox-model-delegate')
  });
  const recording: ExecutionTarget = {
    id: sandbox.id,
    kind: 'sandbox' as const,
    trusted: false,
    canExecute: (capabilityId) => sandbox.canExecute(capabilityId),
    describeCapability: (capabilityId) => sandbox.describeCapability(capabilityId),
    execute: (command, runtime) => {
      laneExecuted.push(command);
      return sandbox.execute(command, runtime);
    }
  };

  const targets = options?.withoutSandboxTarget
    ? [fallbackLocal, decoy]
    : [fallbackLocal, decoy, recording];
  const resolveView = async () => structuredClone(view);
  const authority = new ExecutionBindingAuthority({
    scope: graphPrincipal,
    account: { userById: async () => ({ status: 'active' }) },
    agents: null,
    agentDebug: { resolve: resolveView },
    model: {
      defaultIdentifier: async () => {
        throw Error('no fallback');
      },
      resolveAuthorized: async (_actor, _id, catalogId) =>
        [
          {
            modelCatalogId: 'catalog-fixture',
            routeId: 'route-fixture',
            providerId: 'provider-fixture',
            routeProtocol: 'openai.chat',
            upstreamModelId: 'model-fixture',
            providerBaseUrl: 'https://fixture.example.invalid/v1'
          }
        ].find((entry) => entry.modelCatalogId === catalogId)!
    },
    services: null,
    skills: null,
    plugins: null,
    // The lane facts as the entrypoints compose them: the registered lane
    // capabilities are the DEFAULT sealed tool surface for a sandbox-pinned
    // debug run whose submission carries no tool list.
    sandbox: () => ({ ...LANE, capabilityIds: ['sbx.echo'] }),
    targets
  });
  const store = new InMemoryRunStore();
  const graphPort: WorkflowGraphExecutionPort = new WorkflowGraphExecutionPort({
    pool: {} as unknown as Pool,
    agentPins: null,
    agentDebug: { resolve: resolveView },
    prepareAgentModel: (...args) =>
      service.prepareGraphAgentModel(...(args as Parameters<typeof service.prepareGraphAgentModel>))
  });
  const service: AgentRunService = new AgentRunService({
    approvalPolicy: runApproval(store),
    store,
    scope: { tenantId: graphPrincipal.tenantId, workspaceId: graphPrincipal.workspaceId },
    authority: 'sandbox-unit',
    workerId: randomBytes(5).toString('hex'),
    graph: graphPort,
    resolver: authority,
    targets,
    maxConcurrentAttempts: 2
  });
  const reference = {
    agentId: `agent-${randomBytes(6).toString('hex')}`,
    snapshotId: `snap-${randomBytes(6).toString('hex')}`,
    behaviorDigest: `sha256:${'a'.repeat(64)}`
  };
  return {
    service,
    store,
    sandbox,
    laneExecuted,
    decoyExecuted,
    fallbackModelCalls: () => fallbackCalls,
    modelRequests,
    submit: (tools?: string[], approvalMode: 'full_access' | 'on_demand' = 'full_access') =>
      service.submit(
        {
          idempotencyKey: `sandbox-unit-${randomBytes(8).toString('hex')}`,
          prompt: JSON.stringify({ question: 'run in the sandbox' }),
          ...(tools !== undefined ? { tools } : {}),
          budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 120_000 },
          approvalMode
        },
        { principal: graphPrincipal, agentDebug: reference }
      )
  };
}

describe('sandbox-pinned debug run end to end (T5)', () => {
  it.skipIf(SEATBELT)(
    'refuses a sandbox-pinned graph before any model or tool execution without OS isolation',
    async () => {
      const f = laneFixture();
      try {
        await expect(f.submit(['sbx.echo'])).rejects.toThrow('graph_sandbox_unavailable');
        expect(f.laneExecuted).toHaveLength(0);
        expect(f.decoyExecuted).toHaveLength(0);
        expect(f.fallbackModelCalls()).toBe(0);
        expect(f.modelRequests).toHaveLength(0);
      } finally {
        await f.service.quiesce();
        await f.sandbox.close();
      }
    }
  );

  it.runIf(SEATBELT)(
    'executes the sealed tool in the real sandbox lane with no host fallback',
    async () => {
      const f = laneFixture();
      try {
        // Explicit tool selection (the direct-service submission channel).
        const submitted = await f.submit(['sbx.echo']);
        if (submitted.outcome !== 'created')
          throw new Error(`created expected: ${submitted.outcome}`);
        await f.service.dispatchAll();
        const run = await f.store.getRun(submitted.run.id);
        expect(run?.status).toBe('succeeded');
        expect(String(run?.output)).toContain('sandbox final');
        expect(run?.binding?.targetRequirements).toEqual({
          networkPolicy: 'denied',
          deploymentTarget: 'sandbox',
          sandboxProvider: 'isolated-sandbox'
        });
        expect(run?.binding?.tools).toEqual([
          { capability: 'sbx.echo', capabilityVersion: '1.0.0', plugin: null, operations: [] }
        ]);
        const calls = await f.store.listCalls(submitted.run.id);
        expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
        const tool = calls.find((call) => call.kind === 'tool');
        if (!tool) throw new Error('tool call expected');
        expect(tool.status, JSON.stringify(tool.error)).toBe('succeeded');
        const output = tool.result as { pid?: number; value?: Record<string, unknown> } | null;
        expect(output?.pid).toBeTypeOf('number');
        expect(output?.pid).not.toBe(process.pid);
        expect(output?.value?.text).toBe('from sandbox');
        // The model transport flowed THROUGH the lane (delegation), never a
        // local target: the witness client was never consulted.
        expect(f.fallbackModelCalls()).toBe(0);
        expect(
          f.laneExecuted.filter((command) => command.capabilityId === 'model.generate')
        ).toHaveLength(2);
        // A local decoy that could serve the capability never executed.
        expect(f.decoyExecuted).toHaveLength(0);
        // The sealed capability reached the model as an offered tool.
        const tooled = f.modelRequests.find((request) => request.tools.length > 0);
        expect(tooled?.tools[0]?.id).toBe('sbx.echo');
      } finally {
        await f.service.quiesce();
        await f.sandbox.close();
      }
    },
    30_000
  );

  it('refuses a sandbox-pinned run when no lane satisfies the pin (fail closed)', async () => {
    const f = laneFixture({ withoutSandboxTarget: true });
    try {
      // The pin demands the lane; with no sandbox-kind target composed the
      // sealed tool has no admissible declaration → admission refuses and
      // nothing executes anywhere (无可用沙箱 → 明确拒绝).
      const submitted = await f.submit();
      expect(submitted.outcome).toBe('refused');
      expect(
        f.laneExecuted.filter((command) => command.capabilityId !== 'model.generate')
      ).toHaveLength(0);
      expect(f.decoyExecuted).toHaveLength(0);
      expect(f.fallbackModelCalls()).toBe(0);
    } finally {
      await f.service.quiesce();
      await f.sandbox.close();
    }
  }, 20_000);

  it.runIf(SEATBELT)(
    "seals the lane's registered tools when the submission carries none (session debug surface)",
    async () => {
      const f = laneFixture();
      try {
        // The unified-session debug surface builds agentDebug submissions with
        // NO tools key; the lane's registered capabilities are then the sealed
        // tool surface (operator-composed sandbox tools), and the run executes
        // exactly like the explicit-selection case.
        const submitted = await f.submit();
        if (submitted.outcome !== 'created')
          throw new Error(`created expected: ${submitted.outcome}`);
        await f.service.dispatchAll();
        const run = await f.store.getRun(submitted.run.id);
        expect(run?.status).toBe('succeeded');
        expect(String(run?.output)).toContain('sandbox final');
        expect(run?.binding?.tools).toEqual([
          { capability: 'sbx.echo', capabilityVersion: '1.0.0', plugin: null, operations: [] }
        ]);
        const offered = f.modelRequests.find((request) => request.tools.length > 0);
        expect(offered?.tools[0]?.id).toBe('sbx.echo');
        const calls = await f.store.listCalls(submitted.run.id);
        const tool = calls.find((call) => call.kind === 'tool');
        expect(tool?.status).toBe('succeeded');
        expect(f.decoyExecuted).toHaveLength(0);
        expect(f.fallbackModelCalls()).toBe(0);
      } finally {
        await f.service.quiesce();
        await f.sandbox.close();
      }
    },
    30_000
  );

  // T8 完整能力的外部写入审批: every lane tool declares external-unknown, so
  // an on_demand debug submission must hold the sealed tool for approval
  // BEFORE any child process exists — approval is the only path to execution,
  // and it still executes on the lane (never a host fallback).
  it.runIf(SEATBELT)(
    'holds the sealed lane tool for approval before any sandbox execution (T8)',
    async () => {
      const f = laneFixture();
      try {
        const submitted = await f.submit(['sbx.echo'], 'on_demand');
        if (submitted.outcome !== 'created')
          throw new Error(`created expected: ${submitted.outcome}`);
        await f.service.dispatchAll();
        const call = (await f.store.listCalls(submitted.run.id)).find((row) => row.kind === 'tool');
        if (!call) throw new Error('tool intent expected');
        expect(call).toMatchObject({
          status: 'intended',
          attemptCount: 0,
          approval: { status: 'pending' }
        });
        // No lane execution happened — and no host fallback either.
        expect(
          f.laneExecuted.filter((command) => command.capabilityId !== 'model.generate')
        ).toHaveLength(0);
        expect(f.decoyExecuted).toHaveLength(0);
        expect(f.fallbackModelCalls()).toBe(0);
        const decided = await f.store.decideApproval({
          runId: call.runId,
          callId: call.id,
          requestDigest: call.approval!.requestDigest,
          decision: 'approved',
          principal: graphPrincipal,
          now: new Date()
        });
        expect(decided).toMatchObject({ outcome: 'decided' });
        await f.service.dispatchAll();
        const run = await f.store.getRun(submitted.run.id);
        expect(run?.status).toBe('succeeded');
        expect(String(run?.output)).toContain('sandbox final');
        const settled = (await f.store.listCalls(submitted.run.id)).find(
          (row) => row.kind === 'tool'
        );
        expect(settled?.status).toBe('succeeded');
        // Exactly one lane execution — the approved one, on the real child.
        expect(
          f.laneExecuted.filter((command) => command.capabilityId === 'sbx.echo')
        ).toHaveLength(1);
        expect(f.laneExecuted.some((command) => command.capabilityId === 'sbx.echo')).toBe(true);
        expect(f.decoyExecuted).toHaveLength(0);
        expect(f.fallbackModelCalls()).toBe(0);
      } finally {
        await f.service.quiesce();
        await f.sandbox.close();
      }
    },
    30_000
  );
});
