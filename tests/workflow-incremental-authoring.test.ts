import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  InMemoryAgentPlatformStore,
  WorkflowAuthoringService,
  emptyGraphWorkflow,
  applyWorkflowPatch,
  isGraphWorkflowSpec,
  workflowEditingCatalog,
  type AgentPlatformStore,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  compileGraphSource,
  GraphDriver,
  parseGraphValue,
  encodeGraphValue
} from '@keeco/agent-runtime/graph';
import type { RunRecord } from '@keeco/agent-runtime';
import { workflowAuthoringTools } from '@keeco/plugins/workflows';

const actor = newEntityId(),
  tenantId = newEntityId();
const setup = async (store: AgentPlatformStore = new InMemoryAgentPlatformStore()) => {
  const service = new WorkflowAuthoringService(store);
  const { workflow } = await service.createWorkflow({
    tenantId,
    actor,
    name: 'Optional step',
    spec: emptyGraphWorkflow('Optional step')
  });
  return { service, workflow, store };
};

describe('workflow incremental authoring', () => {
  it('creates a typed scaffold that compiles and executes with the existing driver', () => {
    const spec = emptyGraphWorkflow('Text');
    const result = compileGraphSource(spec);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const driver = new GraphDriver(result.plan);
    const initial = driver.initial({
      runId: newEntityId(),
      generation: 1,
      value: parseGraphValue('"hello"')
    });
    let completed = initial;
    for (let i = 0; i < 8 && completed.status === 'running'; i++)
      completed = driver.advance(completed).state;
    expect(completed.status).toBe('succeeded');
    expect(encodeGraphValue(completed.output!)).toBe('"hello"');
    expect(workflowEditingCatalog().scope).toBe('draft-authoring');
  });

  it('applies an atomic change, keeps entity IDs/layout and rejects a stale intent', async () => {
    const { service, workflow } = await setup();
    const previous = await service.getDraft(tenantId, workflow.id);
    const editor = await service.getEditorDocument(tenantId, workflow.id);
    const updated = await service.patchDraft({
      tenantId,
      actor,
      workflowId: workflow.id,
      expectedVersion: 1,
      operations: [
        { op: 'describe', description: 'Only use for stable subtasks.' },
        {
          op: 'set_input',
          nodeId: 'end',
          input: {
            name: 'result',
            schemaRef: '#/schemas/Text',
            expression: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: 'changed' } }
            }
          }
        }
      ]
    });
    expect(updated.id).toBe(previous.id);
    expect(updated.version).toBe(2);
    expect(updated.digest).not.toBe(previous.digest);
    expect(await service.getEditorDocument(tenantId, workflow.id)).toEqual(editor);
    await expect(
      service.patchDraft({
        tenantId,
        actor,
        workflowId: workflow.id,
        expectedVersion: 1,
        operations: [{ op: 'describe', description: 'stale' }]
      })
    ).rejects.toMatchObject({ code: 'agent_version_conflict' });
    expect(await service.getDraft(tenantId, workflow.id)).toEqual(updated);
  });

  it('inserts and removes a processing stage without replacing the whole graph', async () => {
    const { service, workflow } = await setup();
    const edge = (from: string, to: string) => ({
      from: { nodeId: from, port: 'success' },
      to: { nodeId: to, port: 'control' }
    });
    const input = (reference: string) => ({
      name: 'result',
      schemaRef: '#/schemas/Text',
      expression: { kind: 'ref', ref: { reference } }
    });
    const added = await service.patchDraft({
      tenantId,
      actor,
      workflowId: workflow.id,
      expectedVersion: 1,
      operations: [
        {
          op: 'add_node',
          node: {
            id: 'process',
            kind: 'Transform',
            kindVersion: 'v1',
            inputs: [],
            outputs: [{ name: 'value', schemaRef: '#/schemas/Text' }],
            failurePolicy: { mode: 'fail' },
            config: {
              transform: {
                expression: {
                  kind: 'literal',
                  literal: { value: { kind: 'string', string: 'processed' } }
                }
              }
            }
          }
        },
        { op: 'disconnect', edge: edge('start', 'end') },
        { op: 'connect', edge: edge('start', 'process') },
        { op: 'connect', edge: edge('process', 'end') },
        { op: 'set_input', nodeId: 'end', input: input('process.value') }
      ]
    });
    if (!isGraphWorkflowSpec(added.spec)) throw new Error('Expected Graph draft');
    const plan = compileGraphSource(added.spec);
    if (!plan.ok) throw new Error(JSON.stringify(plan.diagnostics));
    const driver = new GraphDriver(plan.plan);
    let state = driver.initial({
      runId: newEntityId(),
      generation: 1,
      value: parseGraphValue('"hello"')
    });
    for (let i = 0; i < 12 && state.status === 'running'; i++) state = driver.advance(state).state;
    expect(state.status).toBe('succeeded');
    expect(encodeGraphValue(state.output!)).toBe('"processed"');
    const removed = await service.patchDraft({
      tenantId,
      actor,
      workflowId: workflow.id,
      expectedVersion: 2,
      operations: [
        { op: 'remove_node', nodeId: 'process' },
        { op: 'connect', edge: edge('start', 'end') },
        { op: 'set_input', nodeId: 'end', input: input('start.value') }
      ]
    });
    expect(removed.spec).toEqual(emptyGraphWorkflow('Optional step'));
    expect(removed.version).toBe(3);
  });

  it('never persists the first operation when a later operation or strict expression is invalid', async () => {
    const { service, workflow } = await setup();
    const previous = await service.getDraft(tenantId, workflow.id);
    for (const last of [
      { op: 'remove_node', nodeId: 'absent' },
      {
        op: 'set_input',
        nodeId: 'end',
        input: {
          name: 'result',
          schemaRef: '#/schemas/Text',
          expression: { kind: 'eval', source: 'process.env' }
        }
      },
      { op: 'describe', description: 'x', actor: newEntityId() }
    ]) {
      await expect(
        service.patchDraft({
          tenantId,
          actor,
          workflowId: workflow.id,
          expectedVersion: 1,
          operations: [{ op: 'describe', description: 'partial' }, last]
        })
      ).rejects.toMatchObject({ code: 'workflow_patch_invalid' });
      expect(await service.getDraft(tenantId, workflow.id)).toEqual(previous);
    }
  });

  it('allows exactly one concurrent writer and preserves the winning content', async () => {
    const { service, workflow } = await setup();
    const results = await Promise.allSettled(
      ['a', 'b'].map((description) =>
        service.patchDraft({
          tenantId,
          actor,
          workflowId: workflow.id,
          expectedVersion: 1,
          operations: [{ op: 'describe', description }]
        })
      )
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason.code).toBe('agent_version_conflict');
    expect((await service.getDraft(tenantId, workflow.id)).version).toBe(2);
  });

  it('refuses legacy editing and protects stable node IDs and patch limits', () => {
    expect(() => applyWorkflowPatch({} as never, [{ op: 'describe', description: 'x' }])).toThrow(
      'Graph'
    );
    const spec = emptyGraphWorkflow('Text');
    expect(() =>
      applyWorkflowPatch(spec, [
        { op: 'replace_node', nodeId: 'end', node: { ...spec.graph.nodes[1], id: 'other' } }
      ])
    ).toThrow('id');
    expect(() =>
      applyWorkflowPatch(spec, Array(65).fill({ op: 'describe', description: 'x' }))
    ).toThrow();
  });

  it('reports compiler diagnostics instead of claiming invalid references ran successfully', async () => {
    const { service, workflow } = await setup();
    await service.patchDraft({
      tenantId,
      actor,
      workflowId: workflow.id,
      expectedVersion: 1,
      operations: [
        {
          op: 'set_input',
          nodeId: 'end',
          input: {
            name: 'result',
            schemaRef: '#/schemas/Text',
            expression: { kind: 'ref', ref: { reference: 'missing.value' } }
          }
        }
      ]
    });
    const tools = workflowAuthoringTools({
      workflows: service,
      actor: async () => ({ tenantId, actor })
    });
    const checked = await tools
      .find((t) => t.id === 'workflow-authoring.check')!
      .run({ id: workflow.id }, {} as RunRecord);
    expect(checked).toMatchObject({
      compiled: false,
      executionStatus: 'not_run',
      publicationStatus: 'not_checked',
      version: 2
    });
    expect(checked.issues).not.toEqual([]);
  });

  it('narrows all resource operations and lists to the owner', async () => {
    const { service, workflow } = await setup();
    const tools = workflowAuthoringTools({
      workflows: service,
      actor: async () => ({ tenantId, actor: newEntityId() }),
      canAccess: (who, record) => who.actor === record.createdBy
    });
    const run = {} as RunRecord;
    expect(await tools.find((t) => t.id === 'workflow-authoring.list')!.run({}, run)).toEqual({
      items: []
    });
    for (const op of ['read', 'snapshot', 'validate', 'check'])
      await expect(
        tools.find((t) => t.id === `workflow-authoring.${op}`)!.run({ id: workflow.id }, run)
      ).rejects.toMatchObject({ code: 'workflow_not_found' });
    await expect(
      tools
        .find((t) => t.id === 'workflow-authoring.patch')!
        .run(
          {
            id: workflow.id,
            expectedVersion: 1,
            operations: [{ op: 'describe', description: 'hijack' }]
          },
          run
        )
    ).rejects.toMatchObject({ code: 'workflow_not_found' });
    expect((await service.getDraft(tenantId, workflow.id)).version).toBe(1);
  });

  it('persists to isolated SQLite and restores the same draft after reopening', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-authoring-'));
    let db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    try {
      const { service, workflow } = await setup(await openSqliteAgentPlatformStore(db));
      await service.patchDraft({
        tenantId,
        actor,
        workflowId: workflow.id,
        expectedVersion: 1,
        operations: [{ op: 'describe', description: 'restored' }]
      });
      const expected = await service.getDraft(tenantId, workflow.id);
      await db.close();
      db = await SqliteDatabase.open(join(root, 'test.sqlite'));
      const restored = new WorkflowAuthoringService(await openSqliteAgentPlatformStore(db));
      expect(await restored.getDraft(tenantId, workflow.id)).toEqual(expected);
      await expect(restored.getDraft(newEntityId(), workflow.id)).rejects.toMatchObject({
        code: 'workflow_not_found'
      });
      await expect(
        restored.patchDraft({
          tenantId,
          actor,
          workflowId: workflow.id,
          expectedVersion: 1,
          operations: [{ op: 'describe', description: 'stale after reboot' }]
        })
      ).rejects.toMatchObject({ code: 'agent_version_conflict' });
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
