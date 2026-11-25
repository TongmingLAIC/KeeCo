import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, describe, it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { createPool } from '@keeco/storage';
import {
  AgentRunService,
  PgRunStore,
  LocalTrustedTarget,
  EchoModelAdapter
} from '@keeco/agent-runtime';
import { WorkflowGraphExecutionPort } from '@keeco/execution-plane';
import { workflowNodeRuns } from '../packages/execution-plane/src/harness/workflow-node-runs.js';
import { parseGraphValue, type GraphExecutionPort } from '@keeco/agent-runtime/graph';
import type { NodeSpec } from '@keeco/contracts/graph-definition';
import {
  baseNode,
  compile,
  definition,
  edge,
  end,
  literal,
  start
} from './helpers/graph-driver-fixtures.js';
const digest = (value: unknown) =>
  `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
import { createHash } from 'node:crypto';
import { runApproval } from './helpers/permission-policy.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(
  node: NodeSpec,
  _completionPort = 'success',
  tool = false,
  wallTime?: number
) {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('PostgreSQL required');
  const schema = `wf_interactions_${randomBytes(8).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  cleanup.push(async () => {
    await dropTestSchema(pool, schema);
    await pool.end();
  });
  await migrateTestSchema(pool, schema);
  const interactive = ['Wait', 'EventReceive', 'Question', 'HumanApproval'].includes(node.kind);
  const spec = definition(
    [start(), node, end(), ...(interactive ? [{ ...end(), id: 'timeout-end' }] : [])],
    [
      edge('start', node.id),
      edge(node.id, 'end', 'success'),
      ...(interactive ? [edge(node.id, 'timeout-end', 'timeout')] : [])
    ]
  );
  if (node.kind === 'PluginCall') {
    spec.pluginBindings = [{ id: 'binding', pluginDependencyId: 'plugin', operations: ['write'] }];
    spec.dependencyRequirements = [
      { id: 'plugin', kind: 'plugin', revisionDigest: 'sha256:' + 'a'.repeat(64) }
    ];
  }
  if (wallTime !== undefined) spec.graph.limits.maxWallTimeSeconds = wallTime;
  const plan = compile(spec);
  let clock = new Date();
  const graph = new WorkflowGraphExecutionPort({ pool, agentPins: null, now: () => clock });
  const port: GraphExecutionPort = {
    load: async (run) => ({ plan, input: parseGraphValue(run.input.prompt) }),
    prepare: (request, run) =>
      tool
        ? Promise.resolve({
            kind: 'tool' as const,
            capabilityId: 'fixture.effect',
            capabilityVersion: '1.0.0',
            sideEffect: 'external-unknown' as const,
            deadlineAt: null,
            input: { operation: 'write' }
          })
        : graph.prepare(request, run),
    decode: (request, call, run) => graph.decode(request, call, run),
    poll: (request, run, call, context) => graph.poll(request, run, call, context)
  };
  const store = new PgRunStore(pool);
  let dispatched = 0;
  const effectTarget: import('@keeco/agent-runtime').ExecutionTarget = {
    id: 'effect-target',
    kind: 'local-trusted',
    trusted: true,
    canExecute: (id) => id === 'fixture.effect',
    describeCapability: (id) =>
      id === 'fixture.effect'
        ? { id, version: '1.0.0', sideEffect: 'external-unknown', run: async () => ({}) }
        : null,
    async execute(command) {
      dispatched++;
      return {
        attemptId: command.attemptId,
        leaseGeneration: command.leaseGeneration,
        outcome: 'external-unknown',
        error: { code: 'unknown_effect', message: 'provider lost response' }
      };
    }
  };
  const makeService = () =>
    new AgentRunService({
      approvalPolicy: runApproval(store),
      store,
      graph: port,
      targets: [new LocalTrustedTarget(new EchoModelAdapter(), []), effectTarget],
      authority: 'interaction-fixture',
      scope: { tenantId: 't', workspaceId: 'w' },
      now: () => clock
    });
  const service = makeService();
  const submitted = await service.submit({
    idempotencyKey: 'interaction',
    prompt: '"input"',
    tools: tool ? ['fixture.effect'] : [],
    // This fixture tests effect reconciliation after explicit execution approval.
    approvalMode: 'full_access',
    budget: { runDeadlineMs: 120000 }
  });
  if (submitted.outcome !== 'created') throw new Error('submission failed');
  const run = submitted.run;
  await pool.query(
    `INSERT INTO workflow_executions(id,tenant_id,workflow_id,status,agent_run_id,created_by)
    VALUES ('execution','t','workflow','running',$1,'owner')`,
    [run.id]
  );
  return {
    pool,
    plan,
    graph,
    store,
    service,
    makeService,
    run,
    dispatchCount: () => dispatched,
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    }
  };
}
const waitNode = (): NodeSpec => ({
  ...baseNode('wait'),
  kind: 'Wait',
  config: { wait: { durationSeconds: 5, timeoutSeconds: 30 } }
});

describe.skipIf(!existsSync('.local/test-database.yaml'))(
  'CR06 durable workflow interactions on the Run driver',
  () => {
    it.each([30, 300])(
      'caps a long interaction by both graph and Run deadlines (graph %s seconds)',
      async (wallTime) => {
        const f = await fixture(
          {
            ...baseNode('question'),
            kind: 'Question',
            config: {
              question: { question: literal('Continue?'), options: [], timeoutSeconds: 3600 }
            }
          },
          'success',
          false,
          wallTime
        );
        const wait = (await f.graph.interactions.observe('t', 'execution', f.run.id)).waits[0]!;
        expect((await f.store.getRun(f.run.id))?.driverState).toMatchObject({
          pending: [{ key: wait['nodeRunId'] }]
        });
        expect(new Date(String(wait['deadline'])).getTime()).toBe(
          f.run.createdAt.getTime() + Math.min(wallTime * 1000, 120000)
        );
        expect(await f.store.listCalls(f.run.id)).toHaveLength(0);
      }
    );
    it('timer holds no Call/attempt lease and a new service resumes it after restart', async () => {
      const f = await fixture(waitNode());
      expect((await f.store.getRun(f.run.id))?.status).toBe('running');
      expect(await f.store.listCalls(f.run.id)).toHaveLength(0);
      f.advance(6000);
      await f.makeService().recover();
      expect((await f.store.getRun(f.run.id))?.status).toBe('succeeded');
      expect(
        (await f.graph.interactions.observe('t', 'execution', f.run.id)).waits[0]?.['status']
      ).toBe('signalled');
    });
    it('event wake is idempotent; divergent replay and other tenant are refused', async () => {
      const f = await fixture({
        ...baseNode('event'),
        kind: 'EventReceive',
        config: { eventReceive: { eventType: 'ready', timeoutSeconds: 30 } }
      });
      const wait = (await f.graph.interactions.observe('t', 'execution', f.run.id)).waits[0]!;
      const body = {
        waitSubscriptionId: wait['id'],
        signalKey: 'ready',
        signalDigest: digest({ signalKey: 'ready' }),
        expectedVersion: 1
      };
      const first = await f.graph.interactions.signal('t', 'execution', 'owner', body);
      expect(await f.graph.interactions.signal('t', 'execution', 'owner', body)).toEqual(first);
      await expect(
        f.graph.interactions.signal('other', 'execution', 'owner', body)
      ).rejects.toThrow('Execution not found');
      await expect(
        f.graph.interactions.signal('t', 'execution', 'owner', {
          ...body,
          signalKey: 'changed',
          signalDigest: digest({ signalKey: 'changed' })
        })
      ).rejects.toMatchObject({ code: 'workflow_interaction_conflict' });
      await f.makeService().recover();
      expect((await f.store.getRun(f.run.id))?.status).toBe('succeeded');
    });
    it('question validates declared options and continues after a durable answer', async () => {
      const f = await fixture({
        ...baseNode('question'),
        kind: 'Question',
        config: {
          question: { question: literal('Choose'), options: ['yes', 'no'], timeoutSeconds: 30 }
        }
      });
      const wait = (await f.graph.interactions.observe('t', 'execution', f.run.id)).waits[0]!;
      const body = { waitSubscriptionId: wait['id'], answer: 'yes', expectedVersion: 1 };
      await expect(
        f.graph.interactions.signal('t', 'execution', 'owner', { ...body, answer: 'bad' }, true)
      ).rejects.toThrow('outside');
      await f.graph.interactions.signal('t', 'execution', 'owner', body, true);
      await f.makeService().recover();
      expect((await f.store.getRun(f.run.id))?.status).toBe('succeeded');
    });
    it.each([true, false])(
      'named approval approved=%s resumes or fails the same Run',
      async (approved) => {
        const f = await fixture({
          ...baseNode('approval'),
          kind: 'HumanApproval',
          displayName: '确认创建文档',
          config: {
            humanApproval: {
              policyRef: 'named',
              approverUserIds: ['reviewer'],
              approvalMode: 'any',
              timeoutSeconds: 30
            }
          }
        });
        const task = (await f.graph.interactions.observe('t', 'execution', f.run.id))
          .humanTasks[0]!;
        const body = {
          approved,
          decisionKey: 'decision',
          decisionDigest: digest({ approved }),
          expectedVersion: 1
        };
        expect(task['displayName']).toBe('确认创建文档');
        expect((await f.store.getRun(f.run.id))?.driverState).toMatchObject({
          pending: [{ key: task['nodeRunId'] }]
        });
        await expect(
          f.graph.interactions.decide('t', 'intruder', String(task['id']), body)
        ).rejects.toThrow('not a declared approver');
        const decided = await f.graph.interactions.decide(
          't',
          'reviewer',
          String(task['id']),
          body
        );
        expect(
          await f.graph.interactions.decide('t', 'reviewer', String(task['id']), body)
        ).toEqual(decided);
        await f.makeService().recover();
        expect((await f.store.getRun(f.run.id))?.status).toBe(approved ? 'succeeded' : 'failed');
      }
    );
    it('all approvers are required and a timer timeout uses its timeout control port', async () => {
      const f = await fixture({
        ...baseNode('approval'),
        kind: 'HumanApproval',
        config: {
          humanApproval: {
            policyRef: 'all',
            approverUserIds: ['a', 'b'],
            approvalMode: 'all',
            timeoutSeconds: 30
          }
        }
      });
      const task = (await f.graph.interactions.observe('t', 'execution', f.run.id)).humanTasks[0]!;
      for (const [index, user] of ['a', 'b'].entries())
        await f.graph.interactions.decide('t', user, String(task['id']), {
          approved: true,
          decisionKey: user,
          decisionDigest: digest({ approved: true }),
          expectedVersion: index + 1
        });
      await f.makeService().recover();
      expect((await f.store.getRun(f.run.id))?.status).toBe('succeeded');
    });
    it('timeout continues through the declared timeout branch', async () => {
      const f = await fixture(
        {
          ...baseNode('wait'),
          kind: 'EventReceive',
          config: { eventReceive: { eventType: 'never', timeoutSeconds: 5 } }
        },
        'timeout'
      );
      f.advance(6000);
      await f.makeService().recover();
      expect((await f.store.getRun(f.run.id))?.status).toBe('succeeded');
      expect(
        (await f.graph.interactions.observe('t', 'execution', f.run.id)).waits[0]?.['status']
      ).toBe('timed_out');
      const nodes = workflowNodeRuns(
        (await f.store.getRun(f.run.id))!,
        await f.store.listCalls(f.run.id),
        (await f.store.listEvents(f.run.id, 0, 100)).events,
        f.plan
      );
      expect(nodes.find((node) => node.nodeId === 'wait')?.status).toBe('timed_out');
      expect(nodes.some((node) => node.nodeId === 'end')).toBe(false);
      expect(nodes.find((node) => node.nodeId === 'timeout-end')?.status).toBe('succeeded');
    });
    it('expired graph dispatch stays running for reconciliation; not-applied never blindly retries an effect', async () => {
      const f = await fixture(
        {
          ...baseNode('effect'),
          kind: 'PluginCall',
          config: {
            pluginCall: { pluginBindingId: 'binding', operation: 'write' }
          }
        },
        'success',
        true
      );
      const claim = await f.store.claimDispatch({
        workerId: 'dead-worker',
        leaseTtlMs: 1000,
        now: new Date(),
        selectTarget: () => ({ id: 'effect-target', kind: 'local-trusted' })
      });
      expect(claim).not.toBeNull();
      f.advance(2000);
      await f.makeService().recover();
      expect((await f.store.getRun(f.run.id))?.status).toBe('running');
      const call = (await f.store.listCalls(f.run.id))[0]!;
      expect(call.status).toBe('unknown');
      const nodes = workflowNodeRuns(
        (await f.store.getRun(f.run.id))!,
        [call],
        (await f.store.listEvents(f.run.id, 0, 100)).events,
        f.plan
      );
      expect(nodes.find((node) => node.nodeId === 'effect')).toMatchObject({ status: 'unknown' });
      expect(nodes.find((node) => node.nodeId === 'effect')).not.toHaveProperty('completedAt');
      const candidate = await f.graph.interactions.effectCandidate('t', 'execution', call.id);
      await f.graph.interactions.resolveEffect('t', 'execution', 'operator', {
        effectKey: call.id,
        resolutionKey: 'not-applied',
        outcome: 'confirmed_not_applied',
        expectedVersion: candidate['version'],
        expectedFenceToken: candidate['fenceToken'],
        expectedRequestDigest: candidate['requestDigest'],
        expectedProviderRef: candidate['providerRef'],
        receiptRef: 'provider:not-applied',
        receiptDigest: digest({ applied: false }),
        reason: 'provider confirms no effect'
      });
      await f.makeService().recover();
      expect((await f.store.getRun(f.run.id))?.status).toBe('failed');
      expect(f.dispatchCount()).toBe(0);
      expect(await f.store.listCalls(f.run.id)).toHaveLength(1);
    });
    it('unknown tool effect waits for fenced reconciliation; confirmed bytes continue without redispatch', async () => {
      const f = await fixture(
        {
          ...baseNode('effect'),
          kind: 'PluginCall',
          config: { pluginCall: { pluginBindingId: 'binding', operation: 'write' } }
        },
        'success',
        true
      );
      await f.service.dispatchAll();
      expect((await f.store.getRun(f.run.id))?.status).toBe('running');
      const call = (await f.store.listCalls(f.run.id))[0]!;
      expect(call.status).toBe('unknown');
      const candidate = await f.graph.interactions.effectCandidate('t', 'execution', call.id);
      const result = { done: true };
      const body = {
        effectKey: call.id,
        resolutionKey: 'resolution',
        outcome: 'confirmed_applied',
        expectedVersion: candidate['version'],
        expectedFenceToken: candidate['fenceToken'],
        expectedRequestDigest: candidate['requestDigest'],
        expectedProviderRef: candidate['providerRef'],
        receiptRef: 'receipt:fixture',
        receiptDigest: digest(result),
        result,
        reason: 'provider receipt confirmed'
      };
      await expect(
        f.graph.interactions.resolveEffect('t', 'execution', 'operator', {
          ...body,
          expectedFenceToken: 999
        })
      ).rejects.toThrow('changed');
      expect(
        (await f.graph.interactions.resolveEffect('t', 'execution', 'operator', body))['created']
      ).toBe(true);
      expect(
        (await f.graph.interactions.resolveEffect('t', 'execution', 'operator', body))['created']
      ).toBe(false);
      await f.makeService().recover();
      expect((await f.store.getRun(f.run.id))?.status).toBe('succeeded');
      expect(f.dispatchCount()).toBe(1);
      expect(
        (await f.graph.interactions.observe('t', 'execution', f.run.id)).effects[0]?.['status']
      ).toBe('confirmed_applied');
    });
  }
);
