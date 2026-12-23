import { z } from 'zod';
import { assetLocalization } from '@keeco/contracts';
import type { WorkflowSpec as GraphWorkflowSpec } from '@keeco/contracts/graph-definition';
import { WORKFLOW_NATIVE_NODE_KINDS } from '@keeco/contracts/graph-definition';
import { isGraphWorkflowSpec, graphWorkflowSpecSchema } from './graph-definition/index.js';
import { AgentPlatformError } from './types.js';
import type { WorkflowSpec } from './workflow-spec.js';

// Graph-local symbols, not persisted entity IDs. Resource identities are
// allocated by their owners; editing never creates an account or resource ID.
const symbol = z.string().min(1).max(128);
const object = z.record(z.string(), z.unknown());
const endpoint = z.strictObject({ nodeId: symbol, port: symbol });
const edge = z.strictObject({ from: endpoint, to: endpoint });
export const workflowPatchSchema = z
  .array(
    z.discriminatedUnion('op', [
      z.strictObject({ op: z.literal('add_node'), node: object }),
      z.strictObject({ op: z.literal('replace_node'), nodeId: symbol, node: object }),
      z.strictObject({ op: z.literal('remove_node'), nodeId: symbol }),
      z.strictObject({ op: z.literal('set_input'), nodeId: symbol, input: object }),
      z.strictObject({ op: z.literal('connect'), edge }),
      z.strictObject({ op: z.literal('disconnect'), edge }),
      z.strictObject({ op: z.literal('set_entry'), nodeId: symbol }),
      z.strictObject({ op: z.literal('upsert_schema'), schema: object }),
      z.strictObject({ op: z.literal('remove_schema'), name: symbol }),
      z.strictObject({ op: z.literal('describe'), description: z.string().max(8000) })
    ])
  )
  .min(1)
  .max(64);

export type WorkflowPatch = z.infer<typeof workflowPatchSchema>;

const invalid = (message: string): never => {
  throw new AgentPlatformError('workflow_patch_invalid', message);
};

/** Apply on a private copy; only the fully parsed result can reach the CAS
 * save. Intermediate incomplete graphs are allowed within one patch. */
export function applyWorkflowPatch(current: WorkflowSpec, input: unknown): GraphWorkflowSpec {
  if (!isGraphWorkflowSpec(current))
    throw new AgentPlatformError(
      'workflow_patch_graph_required',
      '增量编辑需要 Graph 工作流草稿。'
    );
  const operations = workflowPatchSchema.safeParse(input);
  if (!operations.success) return invalid(operations.error.message);
  if (JSON.stringify(input).length > 256_000) return invalid('工作流修改超过大小限制。');
  const next = structuredClone(current);
  const nodeIndex = (id: string) => {
    const index = next.graph.nodes.findIndex((node) => node.id === id);
    if (index < 0) return invalid(`节点不存在：${id}`);
    return index;
  };
  const sameEdge = (a: z.infer<typeof edge>, b: z.infer<typeof edge>) =>
    a.from.nodeId === b.from.nodeId &&
    a.from.port === b.from.port &&
    a.to.nodeId === b.to.nodeId &&
    a.to.port === b.to.port;
  for (const change of operations.data) {
    switch (change.op) {
      case 'add_node': {
        const id = symbol.safeParse(change.node.id);
        if (!id.success) return invalid('新增节点需要有效的图内 id。');
        if (next.graph.nodes.some((node) => node.id === id.data))
          return invalid(`节点已存在：${id.data}`);
        // The strict graph parser below owns the complete node grammar.
        next.graph.nodes.push(
          change.node as unknown as GraphWorkflowSpec['graph']['nodes'][number]
        );
        break;
      }
      case 'replace_node':
        if (change.node.id !== change.nodeId) return invalid('替换节点不能改变节点 id。');
        next.graph.nodes[nodeIndex(change.nodeId)] =
          change.node as unknown as GraphWorkflowSpec['graph']['nodes'][number];
        break;
      case 'remove_node':
        next.graph.nodes.splice(nodeIndex(change.nodeId), 1);
        next.graph.controlEdges = next.graph.controlEdges.filter(
          (item) => item.from.nodeId !== change.nodeId && item.to.nodeId !== change.nodeId
        );
        break;
      case 'set_input': {
        const node = next.graph.nodes[nodeIndex(change.nodeId)]!;
        const index = node.inputs.findIndex((item) => item.name === change.input.name);
        if (index < 0) return invalid('输入端口不存在；新增端口须替换节点定义。');
        node.inputs[index] = change.input as unknown as (typeof node.inputs)[number];
        break;
      }
      case 'connect':
        nodeIndex(change.edge.from.nodeId);
        nodeIndex(change.edge.to.nodeId);
        if (next.graph.controlEdges.some((item) => sameEdge(item, change.edge)))
          return invalid('控制边已存在。');
        next.graph.controlEdges.push(change.edge);
        break;
      case 'disconnect': {
        const index = next.graph.controlEdges.findIndex((item) => sameEdge(item, change.edge));
        if (index < 0) return invalid('控制边不存在。');
        next.graph.controlEdges.splice(index, 1);
        break;
      }
      case 'set_entry':
        nodeIndex(change.nodeId);
        next.graph.entryNodeId = change.nodeId;
        break;
      case 'upsert_schema': {
        const name = symbol.safeParse(change.schema.name);
        if (!name.success) return invalid('schema 需要有效名称。');
        const index = next.graph.schemas.findIndex((item) => item.name === name.data);
        const value = change.schema as unknown as GraphWorkflowSpec['graph']['schemas'][number];
        if (index < 0) next.graph.schemas.push(value);
        else next.graph.schemas[index] = value;
        break;
      }
      case 'remove_schema': {
        const index = next.graph.schemas.findIndex((item) => item.name === change.name);
        if (index < 0) return invalid('schema 不存在。');
        next.graph.schemas.splice(index, 1);
        break;
      }
      case 'describe':
        next.metadata.description = change.description;
        break;
    }
  }
  const parsed = graphWorkflowSpecSchema.safeParse(next);
  if (!parsed.success) return invalid(parsed.error.message);
  return parsed.data;
}

/** A typed, dependency-free starting point. This is a draft, not a release
 * or a claim of executable host capabilities. Historical defaults stay intact. */
export function emptyGraphWorkflow(name: string): GraphWorkflowSpec {
  const value = { type: 'string', enum: [], properties: [], required: [] };
  const base = { kindVersion: 'v1', failurePolicy: { mode: 'fail' } };
  return graphWorkflowSpecSchema.parse({
    apiVersion: 'workflow.tlaic.io/v1alpha1',
    kind: 'Workflow',
    metadata: { key: 'workflow', ...assetLocalization({ name, description: '' }), tags: [] },
    interface: { inputSchemaRef: '#/schemas/Text', outputSchemaRef: '#/schemas/Text' },
    graph: {
      schemaVersion: 'workflow.tlaic.io/v1alpha1',
      entryNodeId: 'start',
      nodes: [
        {
          ...base,
          id: 'start',
          kind: 'Start',
          inputs: [],
          outputs: [{ name: 'value', schemaRef: '#/schemas/Text' }],
          config: {}
        },
        {
          ...base,
          id: 'end',
          kind: 'End',
          inputs: [
            {
              name: 'result',
              schemaRef: '#/schemas/Text',
              expression: { kind: 'ref', ref: { reference: 'start.value' } }
            }
          ],
          outputs: [],
          config: {}
        }
      ],
      controlEdges: [
        { from: { nodeId: 'start', port: 'success' }, to: { nodeId: 'end', port: 'control' } }
      ],
      schemas: [{ name: 'Text', schema: value }],
      limits: { maxNodeRuns: 0, maxWallTimeSeconds: 300 }
    },
    pluginBindings: [],
    stateContract: { slots: [] },
    triggerContract: {
      triggers: [{ id: 'manual', kind: 'manual', inputSchemaRef: '#/schemas/Text' }]
    },
    executionRequirements: { maxNodeRuns: 0, maxWallTimeSeconds: 300, networkPolicy: 'denied' },
    evaluationPolicy: { requiredSuites: [] },
    observabilityPolicy: { traceLevel: 'node', logRetentionDays: 30, metrics: [] },
    dependencyRequirements: []
  });
}

export function workflowEditingCatalog() {
  return {
    scope: 'draft-authoring',
    nodeKinds: [...WORKFLOW_NATIVE_NODE_KINDS],
    patchSchema: z.toJSONSchema(workflowPatchSchema),
    example: emptyGraphWorkflow('文本处理'),
    limitations: [
      '工作流是智能体的可选能力；能直接完成任务时无需创建工作流。',
      '节点目录表示定义语法，不代表宿主已装配执行器；须检查完整草稿。',
      '增量修改原子保存，expectedVersion 必须来自读取；删除节点会删除关联控制边，数据引用需显式修复。',
      '保存、结构校验和编译均不代表实际运行、发布或准入通过。'
    ]
  };
}
