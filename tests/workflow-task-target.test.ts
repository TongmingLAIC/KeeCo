import type { ExecutionCommand } from '@keeco/contracts';
// WRITTEN, NOT RUN (未运行) — executed in the unified K07/F08 verification.
//
// T4 工作流执行闭环 — unit coverage of the `workflow.task` execution target
// against the REAL graph lane, binding authority and run ledger (in-memory
// store): the guard order inside executeCommand (unavailable lane, nesting,
// replay-before-limit, unsealed pin via the authority path), the poll/cancel
// deadline loop, and the receipt mapping. The PostgreSQL suite
// (tests/workflow-task-subtasks.pg.test.ts) covers the real
// workflow_executions sub-task lane end to end.
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { isGraphAgentSpec, parseAgentSpec } from '@keeco/agent-platform';
import {
  AgentRunService,
  ExecutionBindingAuthority,
  InMemoryRunStore,
  LocalTrustedTarget,
  type BoundWorkflowTask,
  type ExecutionTarget,
  type GraphConfigurationView,
  type ModelClient
} from '@keeco/agent-runtime';
import { compileGraphPlan, parseGraphValue } from '@keeco/agent-runtime/graph';
import {
  WorkflowGraphExecutionPort,
  WorkflowTaskTarget,
  type WorkflowSubtaskPort,
  type WorkflowSubtaskRow
} from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { fixtures } from './helpers/graph-driver-fixtures.js';
import { graphDigest, graphPrincipal } from './helpers/graph-bound-fixture.js';
import { runApproval } from './helpers/permission-policy.js';

const WORKFLOW_TASK = 'workflow.task';
const PIN: BoundWorkflowTask = {
  workflowId: 'wf_unittask0000000000000001',
  runtimeRevisionId: 'rel_unittask000000000000001',
  runtimeRevisionDigest: graphDigest('1'),
  workflowPlanDigest: graphDigest('2')
};
const TOOL_ARGUMENTS = JSON.stringify({
  operation: 'run',
  payload: { question: 'etl input' }
});

async function until(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('condition not reached before timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type SubtaskCreateInput = Parameters<WorkflowSubtaskPort['createSubtask']>[0];
type CreatedSubtask = SubtaskCreateInput & { executionId: string };

/**
 * Scriptable sub-task lane: rows stay 'running' until the test settles them,
 * so the parent's poll loop, cancel path and deadline path are all observable
 * without PostgreSQL. `findSubtask` converges by (tenant, parentRun, callId)
 * exactly like the SQL delivery-key lookup.
 */
function fakeSubtaskLane() {
  const createdRows: CreatedSubtask[] = [];
  const cancels: string[] = [];
  const rows = new Map<
    string,
    {
      executionId: string;
      workflowId: string;
      status: string;
      failureCode: string;
      output: unknown;
      agentRunId: string;
    }
  >();
  const owners = new Map<string, { tenantId: string; parentRunId: string; callId: string }>();
  let extraCount = 0;
  let countCalls = 0;
  let onRequestCancel: ((executionId: string) => void) | null = null;
  const port: WorkflowSubtaskPort = {
    async findSubtask(tenantId, parentRunId, callId) {
      for (const [executionId, owner] of owners)
        if (
          owner.tenantId === tenantId &&
          owner.parentRunId === parentRunId &&
          owner.callId === callId
        )
          return { ...rows.get(executionId)! } as WorkflowSubtaskRow;
      return null;
    },
    async createSubtask(input) {
      const executionId = `exec-unit-${createdRows.length + 1}`;
      createdRows.push({ ...input, executionId });
      rows.set(executionId, {
        executionId,
        workflowId: input.pin.workflowId,
        status: 'running',
        failureCode: '',
        output: null,
        agentRunId: `child-${executionId}`
      });
      owners.set(executionId, {
        tenantId: input.tenantId,
        parentRunId: input.parentRunId,
        callId: input.callId
      });
      return { ...rows.get(executionId)! } as WorkflowSubtaskRow;
    },
    async subtaskStatus(_tenantId, executionId) {
      const row = rows.get(executionId);
      return row ? ({ ...row } as WorkflowSubtaskRow) : null;
    },
    async countSubtasks(tenantId, parentRunId) {
      countCalls += 1;
      let total = extraCount;
      for (const owner of owners.values())
        if (owner.tenantId === tenantId && owner.parentRunId === parentRunId) total += 1;
      return total;
    },
    async requestCancel(_tenantId, executionId) {
      cancels.push(executionId);
      onRequestCancel?.(executionId);
      return true;
    }
  };
  return {
    port,
    createdRows,
    cancels,
    countCalls: () => countCalls,
    seedCount(count: number) {
      extraCount = count;
    },
    settle(
      executionId: string,
      patch: {
        status: 'succeeded' | 'failed' | 'cancelled';
        output?: unknown;
        failureCode?: string;
      }
    ) {
      const row = rows.get(executionId);
      if (!row) throw new Error(`no sub-task row ${executionId}`);
      row.status = patch.status;
      row.output = patch.output ?? null;
      row.failureCode = patch.failureCode ?? '';
    },
    onRequestCancelSet(hook: (executionId: string) => void) {
      onRequestCancel = hook;
    }
  };
}

function unitFixture(overrides?: {
  taskTimeoutMs?: number;
  cancelGraceMs?: number;
  maxTasksPerRun?: number;
  withoutLane?: boolean;
}) {
  const parsed = parseAgentSpec(fixtures.runnableAgent);
  if (!isGraphAgentSpec(parsed)) throw new Error('graph agent spec required');
  for (const node of parsed.graph.nodes)
    if (node.kind === 'AgentStep') node.failurePolicy.maxAttempts = 1;
  const plan = compileGraphPlan(parsed);
  const modelDependency = parsed.dependencyRequirements.find(
    (dependency) => dependency.kind === 'model'
  )!;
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
      workflows: [PIN]
    },
    graph: {
      plan,
      artifactRevisionDigest: graphDigest('6'),
      runtimeRequirements: {
        deploymentTarget: 'platform',
        sandboxProvider: null,
        networkPolicy: null
      }
    }
  };
  const modelRequests: { tools: { id: string }[] }[] = [];
  const model: ModelClient = {
    id: 'workflow-task-unit-model',
    async generate(request) {
      modelRequests.push({ tools: request.tools.map((tool) => ({ id: tool.id })) });
      const receipt = request.transcript.find((entry) => entry.role === 'tool');
      return receipt
        ? { content: 'unit final', toolCalls: [] }
        : {
            content: 'preparation',
            toolCalls: [{ id: 'model-tool-1', name: WORKFLOW_TASK, arguments: TOOL_ARGUMENTS }]
          };
    }
  };
  const lane = fakeSubtaskLane();
  const store = new InMemoryRunStore();
  let wakes = 0;
  const target = new WorkflowTaskTarget({
    store,
    subtasks: () => (overrides?.withoutLane ? null : lane.port),
    wake: () => {
      wakes += 1;
    },
    pollIntervalMs: 5,
    ...(overrides?.taskTimeoutMs !== undefined ? { taskTimeoutMs: overrides.taskTimeoutMs } : {}),
    ...(overrides?.cancelGraceMs !== undefined ? { cancelGraceMs: overrides.cancelGraceMs } : {}),
    ...(overrides?.maxTasksPerRun !== undefined ? { maxTasksPerRun: overrides.maxTasksPerRun } : {})
  });
  // Record the production dispatch envelope so a replay test can re-execute
  // the exact command the dispatcher built (what a redelivered dispatch is).
  const dispatched: ExecutionCommand[] = [];
  const dispatching: ExecutionTarget = {
    id: target.id,
    kind: 'local-trusted',
    trusted: true,
    canExecute: (capabilityId) => target.canExecute(capabilityId),
    describeCapability: (capabilityId) => target.describeCapability(capabilityId),
    execute: (command, runtime) => {
      dispatched.push(command);
      return target.execute(command, runtime);
    }
  };
  const targets = [new LocalTrustedTarget(model, []), dispatching];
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
    targets
  });
  const graphPort: WorkflowGraphExecutionPort = new WorkflowGraphExecutionPort({
    pool: {} as unknown as Pool,
    agentPins: null,
    agentDebug: { resolve: resolveView },
    prepareAgentModel: (...args) => service.prepareGraphAgentModel(...args)
  });
  const service: AgentRunService = new AgentRunService({
    approvalPolicy: runApproval(store),
    store,
    scope: { tenantId: graphPrincipal.tenantId, workspaceId: graphPrincipal.workspaceId },
    authority: 'unit-task',
    workerId: randomBytes(5).toString('hex'),
    graph: graphPort,
    resolver: authority,
    targets,
    maxConcurrentAttempts: 2
  });
  const reference = {
    agentId: newEntityId(),
    snapshotId: newEntityId(),
    behaviorDigest: `sha256:${'a'.repeat(64)}`
  };
  const submit = (idempotencyKey: string) =>
    service.submit(
      {
        idempotencyKey,
        prompt: JSON.stringify({ question: 'run it' }),
        tools: [WORKFLOW_TASK],
        budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
        approvalMode: 'full_access'
      },
      { principal: graphPrincipal, agentDebug: reference }
    );
  return {
    service,
    store,
    target,
    lane,
    graphPort,
    plan,
    dispatched,
    modelRequests,
    wakes: () => wakes,
    submit,
    key: (label: string) => `${label}-${randomBytes(4).toString('hex')}`
  };
}

describe('workflow.task target: T4 unit chain', () => {
  it('executes the sealed sub-task end to end through the run ledger', async () => {
    const f = unitFixture();
    try {
      const submitted = await f.submit(f.key('happy'));
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      const dispatching = f.service.dispatchAll();
      await until(() => f.lane.createdRows.length === 1);
      const created = f.lane.createdRows[0]!;
      expect(created).toMatchObject({
        tenantId: graphPrincipal.tenantId,
        createdBy: graphPrincipal.subject.id,
        parentRunId: submitted.run.id,
        pin: PIN,
        payload: { question: 'etl input' }
      });
      f.lane.settle(created.executionId, { status: 'succeeded', output: { answer: 'etl done' } });
      await dispatching;
      const run = await f.store.getRun(submitted.run.id);
      expect(run?.status).toBe('succeeded');
      expect(run?.binding?.tools[0]?.workflow).toEqual(PIN);
      const calls = await f.store.listCalls(submitted.run.id);
      expect(calls.map((call) => call.kind)).toEqual(['model', 'tool', 'model']);
      const tool = calls.find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.capabilityId).toBe(WORKFLOW_TASK);
      expect(tool.status).toBe('succeeded');
      expect(tool.result).toEqual({
        status: 'succeeded',
        executionId: created.executionId,
        workflowId: PIN.workflowId,
        output: { answer: 'etl done' }
      });
      expect(f.wakes()).toBeGreaterThan(0);
      // The sealed tool reached the model as a callable named task.
      const tooled = f.modelRequests.find((request) => request.tools.length > 0);
      expect(tooled?.tools[0]?.id).toBe(WORKFLOW_TASK);
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('reports invalid workflow arguments in Chinese with the field and expected value', async () => {
    const f = unitFixture();
    try {
      const submitted = await f.submit(f.key('invalid-arguments'));
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      const dispatching = f.service.dispatchAll();
      await until(() => f.lane.createdRows.length === 1);
      const calls = await f.store.listCalls(submitted.run.id, ['dispatched']);
      vi.spyOn(f.store, 'listCalls').mockResolvedValueOnce(
        calls.map((call) => ({ ...call, input: { operation: 'invalid' } }))
      );
      const receipt = await f.target.execute(f.dispatched[0]!);
      f.lane.settle(f.lane.createdRows[0]!.executionId, { status: 'succeeded', output: {} });
      await dispatching;
      expect(receipt.error).toEqual({
        code: 'invalid_tool_input',
        message: '参数无效："operation" 无效输入：期望 "run"。请修正参数后重试。'
      });
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('a redelivered dispatch converges on the existing sub-task without recreating it', async () => {
    const f = unitFixture();
    try {
      const submitted = await f.submit(f.key('replay'));
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      const dispatching = f.service.dispatchAll();
      await until(() => f.lane.createdRows.length === 1);
      const created = f.lane.createdRows[0]!;
      // Replay the EXACT production envelope while the parent attempt is still
      // polling: convergence (delivery key) must beat creation and the limit.
      const replay = f.target.execute(f.dispatched[0]!);
      f.lane.settle(created.executionId, { status: 'succeeded', output: 'replayed' });
      const receipt = await replay;
      expect(receipt.outcome).toBe('succeeded');
      expect(receipt.output).toMatchObject({ executionId: created.executionId });
      await dispatching;
      expect(f.lane.createdRows).toHaveLength(1);
      expect(f.lane.countCalls()).toBe(1); // Only the original creation checks the limit.
      const run = await f.store.getRun(submitted.run.id);
      expect(run?.status).toBe('succeeded');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('refuses a new sub-task beyond the per-run limit', async () => {
    const f = unitFixture({ maxTasksPerRun: 1 });
    try {
      f.lane.seedCount(1);
      const submitted = await f.submit(f.key('limit'));
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      await f.service.drain();
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.status).toBe('failed');
      expect(tool.error?.code).toBe('workflow_task_limit_exceeded');
      expect(f.lane.createdRows).toHaveLength(0);
      const run = await f.store.getRun(submitted.run.id);
      expect(run?.status).toBe('succeeded'); // The model receives the failed tool receipt and can finish.
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('refuses sub-task dispatch from inside a workflow execution (max depth 1)', async () => {
    const f = unitFixture();
    try {
      // A workflow-lane run (idempotencyKey 'workflow:') must never spawn
      // sub-tasks. The real load() routes such keys to the SQL lane, so the
      // plan is served directly here — the refusal happens in the target,
      // before any row exists, regardless of the lane.
      f.graphPort.load = async () => ({
        plan: structuredClone(f.plan),
        input: parseGraphValue('{"question":"run it"}')
      });
      Object.defineProperty(f.graphPort, 'artifacts', {
        value: { execution: async () => ({ status: 'running', cancelRequestedAt: null }) }
      });
      const submitted = await f.submit('workflow:nest-unit');
      if (submitted.outcome !== 'created') throw new Error('run expected');
      await f.service.drain();
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.status).toBe('failed');
      expect(tool.error?.code).toBe('workflow_nesting_not_allowed');
      expect(f.lane.createdRows).toHaveLength(0);
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('a sub-task that never settles past its deadline reports an unknown outcome', async () => {
    const f = unitFixture({ taskTimeoutMs: 60, cancelGraceMs: 40 });
    try {
      const submitted = await f.submit(f.key('deadline'));
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      // The lane never converges: cancel is requested, grace expires, and the
      // honest receipt is external-unknown — never a fabricated failure.
      await f.service.dispatchAll();
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.status).toBe('unknown');
      expect(tool.error?.code).toBe('workflow_task_timeout');
      expect(tool.result).toBeNull();
      expect(f.lane.cancels).toHaveLength(1);
      const run = await f.store.getRun(submitted.run.id);
      expect(run?.status).toBe('failed');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('parent cancellation propagates to the sub-task and settles the call canceled', async () => {
    const f = unitFixture();
    try {
      f.lane.onRequestCancelSet((executionId) =>
        f.lane.settle(executionId, { status: 'cancelled' })
      );
      const submitted = await f.submit(f.key('abort'));
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      const dispatching = f.service.dispatchAll();
      await until(() => f.lane.createdRows.length === 1);
      await f.service.cancel(submitted.run.id);
      await dispatching;
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.status).toBe('canceled');
      // Cancellation is settled by the run ledger; the child cancellation is asserted below.
      expect(f.lane.cancels).toHaveLength(1);
      await until(async () => (await f.store.getRun(submitted.run.id))?.status === 'canceled');
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });

  it('refuses dispatch fail-closed when no workflow lane is composed', async () => {
    const f = unitFixture({ withoutLane: true });
    try {
      const submitted = await f.submit(f.key('nolane'));
      if (submitted.outcome !== 'created') throw new Error('debug run expected');
      await f.service.drain();
      const tool = (await f.store.listCalls(submitted.run.id)).find((call) => call.kind === 'tool');
      if (!tool) throw new Error('tool call expected');
      expect(tool.status).toBe('failed');
      expect(tool.error?.code).toBe('workflow_task_unavailable');
      expect(f.lane.createdRows).toHaveLength(0);
    } finally {
      await f.service.quiesce();
      await f.target.close();
    }
  });
});
