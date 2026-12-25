import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  AgentRunService,
  SqliteRunStore,
  buildExecutionBinding,
  createPluginTarget,
  executionValueDigest,
  externalEffectUnknown,
  type PluginOperationContext
} from '@keeco/agent-runtime';
import { graphObject, parseGraphValue } from '@keeco/agent-runtime/graph';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  baseNode,
  compile,
  definition,
  edge,
  end,
  start
} from './helpers/graph-driver-fixtures.js';
import { principal } from './helpers/run-connection-binding.js';

it('keeps an unknown write across workflow restarts until its pinned check proves non-execution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-operation-'));
  const file = join(dir, 'ledger.sqlite');
  let db = await SqliteDatabase.open(file);
  const capability = 'plugin.orders';
  const operations = ['place', 'cancel', 'lookup'];
  const budget = { maxCalls: 4, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
  const digest = 'sha256:' + 'a'.repeat(64);
  const installationId = newEntityId();
  const binding = (plan: ReturnType<typeof compile>) =>
    buildExecutionBinding({
      principal,
      agentDebug: { agentId: newEntityId(), snapshotId: newEntityId(), behaviorDigest: digest },
      agent: null,
      model: null,
      skills: [],
      budget,
      graph: {
        version: 'execution-graph/v1',
        planDigest: plan.digest,
        definitionDigest: plan.definitionDigest,
        artifactRevisionDigest: digest,
        models: [],
        nodes: []
      },
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1',
      tools: [
        {
          capability,
          capabilityVersion: '1.0.0',
          operations,
          plugin: {
            installationId,
            installationControlVersion: 1,
            packageKey: 'orders',
            packageVersion: '1.0.0',
            packageDigest: digest
          }
        }
      ]
    });
  const writes: PluginOperationContext['businessOperation'][] = [];
  let proof: PluginOperationContext['businessOperation'];
  const target = createPluginTarget([
    {
      pluginKey: 'orders',
      version: '1.0.0',
      wrappedArguments: true,
      inputSchema: { type: 'object', properties: { arguments: { type: 'object' } } },
      operations: operations.map((name) => ({
        name,
        sideEffect: 'external-unknown' as const,
        businessOperationForTool: () => ({
          scope: 'order',
          objectFields: ['orderId'],
          checkTool: 'orders.lookup',
          ...(name === 'lookup' ? { check: true as const } : {})
        }),
        operationEvidence: () =>
          proof && { ...proof, status: 'not_applied' as const, noLateEffect: true as const },
        async handler(ctx) {
          if (name === 'lookup') return { checked: ctx.businessOperation };
          writes.push(ctx.businessOperation);
          return writes.length === 1 ? externalEffectUnknown('lost response') : { accepted: true };
        }
      }))
    }
  ]);
  const execute = async (operation: string, note: string) => {
    const spec = definition(
      [
        start(),
        {
          ...baseNode('order'),
          kind: 'PluginCall',
          config: { pluginCall: { pluginBindingId: 'orders', operation } }
        },
        end()
      ],
      [edge('start', 'order'), edge('order', 'end')]
    );
    spec.dependencyRequirements = [{ id: 'orders-plugin', kind: 'plugin', revisionDigest: digest }];
    spec.pluginBindings = [{ id: 'orders', pluginDependencyId: 'orders-plugin', operations }];
    const plan = compile(spec);
    const store = await SqliteRunStore.open(db);
    const service = new AgentRunService({
      store,
      targets: [target],
      scope: principal,
      authority: 'fixture',
      approvalPolicy: { decide: async () => ({ kind: 'allow' }) },
      graph: {
        load: async () => ({ plan, input: parseGraphValue('"order"') }),
        prepare: async () => ({
          kind: 'tool',
          capabilityId: capability,
          capabilityVersion: '1.0.0',
          input: { operation, arguments: { orderId: 'order-1', note } },
          sideEffect: 'external-unknown',
          deadlineAt: null
        }),
        decode: () => ({ port: 'success', outputs: graphObject([]) })
      }
    });
    const submitted = await service.submit(
      {
        idempotencyKey: newEntityId(),
        prompt: 'order',
        tools: [capability],
        budget
      },
      { principal, existingBinding: binding(plan) }
    );
    if (submitted.outcome !== 'created') throw new Error('submission failed');
    await service.drain();
    return (await store.listCalls(submitted.run.id))[0];
  };
  try {
    expect(await execute('place', 'initial')).toMatchObject({ status: 'unknown' });
    expect(writes[0]).toMatchObject({
      inputDigest: executionValueDigest({ orderId: 'order-1', note: 'initial' })
    });
    await db.close();
    db = await SqliteDatabase.open(file);
    expect(await execute('place', 'changed')).toMatchObject({
      error: { code: 'prior_effect_unconfirmed' }
    });
    proof = { ...writes[0]!, inputDigest: 'wrong' };
    expect(await execute('lookup', 'check')).toMatchObject({
      sideEffect: 'none',
      result: { checked: writes[0] }
    });
    expect(await execute('place', 'changed')).toMatchObject({
      error: { code: 'prior_effect_unconfirmed' }
    });
    proof = writes[0];
    expect(await execute('lookup', 'check')).toMatchObject({ status: 'succeeded' });
    expect(await execute('place', 'changed')).toMatchObject({ result: { accepted: true } });
    expect(await execute('place', 'changed')).toMatchObject({ result: { alreadyApplied: true } });
    expect(await execute('cancel', 'changed')).toMatchObject({
      error: { code: 'business_operation_confirmation_required' }
    });
    expect(await execute('place', 'new terms')).toMatchObject({
      error: { code: 'business_operation_confirmation_required' }
    });
    expect(writes).toHaveLength(2);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
