import { describe, expect, it } from 'vitest';
import {
  WORKFLOW_NATIVE_NODE_KINDS,
  type WorkflowSpec,
  type Expression,
  type WorkflowNodeSpec
} from '@keeco/contracts/graph-definition';
import { fingerprintWorkflowSpecDraft } from '@keeco/shared/api/canonicalGraph';
import {
  createGuidedWorkflowSpec,
  createInitialWorkflowSpec,
  createNode,
  createCatalogNode
} from '../model/agentDraftFactory';
import { validateWorkflowGraph } from '../model/workflowValidation';
import { controlInputPorts, controlOutputPorts } from '../model/workflowPorts';
import { upsertWorkflowSchema } from '../model/workflowSchemaRegistry';
import { nodeCatalogKinds } from '../components/NodeCatalog';
import {
  WorkflowCanvasAdapter,
  autoLayoutNodeViews,
  createDefaultEditorDocument,
  ensureEndNodesBindWorkflowOutput,
  resolveSubcanvasNodeIds,
  type CanvasEngineDocument
} from './WorkflowCanvasAdapter';
import {
  FLOWGRAM_OUTPUT_SCHEMA_META_KEY,
  FLOWGRAM_SCHEMA_REGISTRY_META_KEY
} from './flowgramVariableSchema';
import { flowgramPortID } from './flowgramPorts';
import { FLOWGRAM_NODE_COLUMN_GAP } from './flowgramNodeLayout';

describe('WorkflowCanvasAdapter canonical boundary', () => {
  it('repairs a legacy End node with no output binding', () => {
    const initial = createInitialWorkflowSpec({
      key: 'repair-legacy-end',
      name: '修复结束节点',
      goal: '保存前补齐结束输出',
      sandbox: false
    });
    const legacy = {
      ...initial,
      graph: {
        ...initial.graph,
        nodes: initial.graph.nodes.map((node) =>
          node.kind === 'End' ? { ...node, inputs: [] } : node
        )
      }
    };

    const repaired = ensureEndNodesBindWorkflowOutput(legacy);

    expect(repaired.graph.nodes.find(({ kind }) => kind === 'End')?.inputs).toMatchObject([
      { name: 'result', schemaRef: '#/schemas/Response' }
    ]);
  });

  it('wraps a Text End binding into the workflow Response contract', () => {
    const spec = createInitialWorkflowSpec({
      key: 'wrap-text-end',
      name: '文本结束包装',
      goal: '将提示词文本包装为 Response',
      sandbox: false
    });
    const prompt = createNode('Prompt', 'prompt', {
      prompt: { template: '回答问题' }
    });
    const end = spec.graph.nodes.find(({ kind }) => kind === 'End')!;
    spec.graph.nodes = [spec.graph.nodes[0]!, prompt, end];
    end.inputs = [
      {
        name: 'result',
        schemaRef: '#/schemas/Text',
        expression: { kind: 'ref', ref: { reference: 'prompt.text' } }
      }
    ];
    const repaired = ensureEndNodesBindWorkflowOutput(spec);
    expect(repaired.graph.nodes.find(({ kind }) => kind === 'End')?.inputs[0]).toMatchObject({
      schemaRef: '#/schemas/Response',
      expression: {
        kind: 'object',
        object: {
          fields: [{ name: 'answer', value: { kind: 'ref', ref: { reference: 'prompt.text' } } }]
        }
      }
    });
  });

  it('does not silently convert an incompatible Request End binding', () => {
    const spec = createInitialWorkflowSpec({
      key: 'keep-request-end',
      name: '保留错误结束绑定',
      goal: '让不兼容绑定进入校验提示',
      sandbox: false
    });
    const end = spec.graph.nodes.find(({ kind }) => kind === 'End')!;
    end.inputs = [
      {
        name: 'result',
        schemaRef: '#/schemas/Request',
        expression: { kind: 'ref', ref: { reference: 'start.request' } }
      }
    ];
    const repaired = ensureEndNodesBindWorkflowOutput(spec);
    expect(repaired.graph.nodes.find(({ kind }) => kind === 'End')?.inputs[0]?.schemaRef).toBe(
      '#/schemas/Request'
    );
  });

  it('makes guided authoring and direct canvas commands produce the same canonical graph', () => {
    const guided = createGuidedWorkflowSpec({
      key: 'support-guide',
      name: '支持助手',
      goal: '准确回答企业支持问题',
      sandbox: false
    });
    const initial = createInitialWorkflowSpec({
      key: 'support-guide',
      name: '支持助手',
      goal: '准确回答企业支持问题',
      sandbox: false
    });
    const prompt = createNode('Prompt', 'compose-answer', {
      prompt: { template: '准确回答企业支持问题\n\n{{start.request.question}}' }
    });
    const canvas = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: prompt },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: prompt.id, port: 'control' }
        }
      },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: prompt.id, port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      }
    ]);

    expect(canvas.graph).toEqual(guided.graph);
  });

  it('enforces the same single-line port contract for semantic commands', () => {
    const spec = createInitialWorkflowSpec({
      key: 'safe-lines',
      name: '安全连线',
      goal: '防止出口被隐式分叉',
      sandbox: false
    });
    const prompt = createCatalogNode('Prompt', 'prompt');

    expect(() =>
      WorkflowCanvasAdapter.applySemanticCommands(spec, [
        { type: 'add-node', node: prompt },
        {
          type: 'connect-port',
          edge: {
            from: { nodeId: 'start', port: 'success' },
            to: { nodeId: prompt.id, port: 'control' }
          }
        }
      ])
    ).toThrow('出口已有连线');
    expect(() =>
      WorkflowCanvasAdapter.applySemanticCommands(spec, [
        { type: 'delete-nodes', nodeIds: ['end'] }
      ])
    ).toThrow('至少需要保留一个结束节点');
  });

  it('allows semantic deletion of an End node when another End node remains', () => {
    const spec = createInitialWorkflowSpec({
      key: 'delete-extra-end',
      name: '删除额外结束节点',
      goal: '结束节点可以有多个但至少保留一个',
      sandbox: false
    });
    spec.graph.nodes.push(createCatalogNode('End', 'end-extra'));

    const next = WorkflowCanvasAdapter.applySemanticCommands(spec, [
      { type: 'delete-nodes', nodeIds: ['end-extra'] }
    ]);

    expect(next.graph.nodes.some(({ id }) => id === 'end-extra')).toBe(false);
    expect(next.graph.nodes.filter(({ kind }) => kind === 'End')).toHaveLength(1);
  });

  it('restores the protected Text contract before a prompt node enters the graph', () => {
    const spec = createInitialWorkflowSpec({
      key: 'prompt-runtime-schema',
      name: '提示词运行契约',
      goal: '导入草稿缺少运行契约时仍可安全添加节点',
      sandbox: false
    });
    spec.graph.schemas = spec.graph.schemas.filter(({ name }) => name !== 'Text');

    const next = WorkflowCanvasAdapter.applySemanticCommands(spec, [
      { type: 'add-node', node: createCatalogNode('Prompt', 'prompt') }
    ]);

    expect(next.graph.schemas.find(({ name }) => name === 'Text')?.schema.type).toBe('string');
  });

  it('gives newly added Input and Output nodes the current workflow interface contracts', () => {
    const initial = createInitialWorkflowSpec({
      key: 'current-interface-contract',
      name: '当前接口契约',
      goal: '新增节点继承已配置的工作流输入输出',
      sandbox: false
    });
    const stringSchema = {
      type: 'string' as const,
      enum: [],
      properties: [],
      required: []
    };
    const inputSchema = {
      type: 'object' as const,
      enum: [],
      properties: [{ name: 'ticket_id', schema: stringSchema }],
      required: ['ticket_id']
    };
    const outputSchema = {
      type: 'object' as const,
      enum: [],
      properties: [{ name: 'resolution', schema: stringSchema }],
      required: ['resolution']
    };
    const withInput = upsertWorkflowSchema(
      initial,
      { name: 'WorkflowInput', schema: inputSchema },
      'Request'
    );
    const configured = upsertWorkflowSchema(
      withInput,
      { name: 'WorkflowOutput', schema: outputSchema },
      'Response'
    );

    const next = WorkflowCanvasAdapter.applySemanticCommands(configured, [
      { type: 'add-node', node: createCatalogNode('Input', 'input') },
      { type: 'add-node', node: createCatalogNode('Output', 'output') }
    ]);
    const input = next.graph.nodes.find(({ id }) => id === 'input');
    const output = next.graph.nodes.find(({ id }) => id === 'output');

    expect(input?.inputs[0]).toMatchObject({
      schemaRef: '#/schemas/WorkflowInput',
      expression: {
        kind: 'object',
        object: { fields: [{ name: 'ticket_id' }] }
      }
    });
    expect(input?.outputs[0]?.schemaRef).toBe('#/schemas/WorkflowInput');
    expect(output?.inputs[0]).toMatchObject({
      schemaRef: '#/schemas/WorkflowOutput',
      expression: {
        kind: 'object',
        object: { fields: [{ name: 'resolution' }] }
      }
    });
    expect(output?.outputs[0]?.schemaRef).toBe('#/schemas/WorkflowOutput');
  });

  it('binds the complete Prompt → ModelCall → Output → End data path from control lines', () => {
    const initial = createInitialWorkflowSpec({
      key: 'connected-model',
      name: '自动绑定模型',
      goal: '连线后即可运行',
      sandbox: false
    });
    const prompt = createCatalogNode('Prompt', 'prompt');
    const modelCall = createCatalogNode('ModelCall', 'model-call');
    const output = createCatalogNode('Output', 'output');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: prompt },
      { type: 'add-node', node: modelCall },
      { type: 'add-node', node: output },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: prompt.id, port: 'control' }
        }
      },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: prompt.id, port: 'success' },
          to: { nodeId: modelCall.id, port: 'control' }
        }
      },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: modelCall.id, port: 'success' },
          to: { nodeId: output.id, port: 'control' }
        }
      },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: output.id, port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      }
    ]);

    expect(connected.graph.nodes.find(({ id }) => id === modelCall.id)?.inputs).toEqual([
      {
        name: 'prompt',
        schemaRef: '#/schemas/Text',
        expression: {
          kind: 'ref',
          ref: { reference: `${prompt.id}.text` }
        }
      }
    ]);
    expect(connected.graph.nodes.find(({ id }) => id === output.id)?.inputs).toEqual([
      {
        name: 'result',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'object',
          object: {
            fields: [
              {
                name: 'answer',
                value: {
                  kind: 'ref',
                  ref: { reference: `${modelCall.id}.response.text` }
                }
              }
            ]
          }
        }
      }
    ]);
    expect(connected.graph.nodes.find(({ id }) => id === 'end')?.inputs).toEqual([
      {
        name: 'result',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'ref',
          ref: { reference: `${output.id}.result` }
        }
      }
    ]);
  });

  it('binds the only compatible field inside an upstream envelope into a model prompt', () => {
    const initial = createInitialWorkflowSpec({
      key: 'nested-model-input',
      name: '开始后直接生成',
      goal: '连上开始节点后直接使用用户问题',
      sandbox: false
    });
    const modelCall = createCatalogNode('ModelCall', 'model-call');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: modelCall },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: modelCall.id, port: 'control' }
        }
      }
    ]);

    expect(
      connected.graph.nodes.find(({ id }) => id === modelCall.id)?.inputs[0]?.expression
    ).toEqual({
      kind: 'ref',
      ref: { reference: 'start.request.question' }
    });
  });

  it('binds the generated text when one model is connected to another', () => {
    const initial = createInitialWorkflowSpec({
      key: 'chained-model-input',
      name: '连续模型生成',
      goal: '把上一步生成结果交给下一步',
      sandbox: false
    });
    const first = createCatalogNode('ModelCall', 'draft-answer');
    const second = createCatalogNode('ModelCall', 'review-answer');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: first },
      { type: 'add-node', node: second },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: first.id, port: 'success' },
          to: { nodeId: second.id, port: 'control' }
        }
      }
    ]);

    expect(connected.graph.nodes.find(({ id }) => id === second.id)?.inputs[0]?.expression).toEqual(
      {
        kind: 'ref',
        ref: { reference: `${first.id}.response.text` }
      }
    );
  });

  it('maps model text into a new transform without silently emitting an empty answer', () => {
    const initial = createInitialWorkflowSpec({
      key: 'model-transform-data',
      name: '模型结果转换',
      goal: '插入转换节点后保留模型结果',
      sandbox: false
    });
    const modelCall = createCatalogNode('ModelCall', 'draft-answer');
    const transform = createCatalogNode('Transform', 'shape-answer');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: modelCall },
      { type: 'add-node', node: transform },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: modelCall.id, port: 'success' },
          to: { nodeId: transform.id, port: 'control' }
        }
      }
    ]);

    const connectedTransform = connected.graph.nodes.find(({ id }) => id === transform.id);
    expect(
      connectedTransform?.kind === 'Transform'
        ? connectedTransform.config.transform.expression
        : undefined
    ).toEqual({
      kind: 'object',
      object: {
        fields: [
          {
            name: 'answer',
            value: {
              kind: 'ref',
              ref: { reference: `${modelCall.id}.response.text` }
            }
          }
        ]
      }
    });
  });

  it('binds a direct model result to End as the conversational answer', () => {
    const initial = createInitialWorkflowSpec({
      key: 'direct-model-answer',
      name: '模型直接回答',
      goal: '无需额外输出节点即可对话',
      sandbox: false
    });
    const model = createCatalogNode('ModelCall', 'model-call');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: model },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: model.id, port: 'control' }
        }
      },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: model.id, port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      }
    ]);

    expect(connected.graph.nodes.find(({ id }) => id === 'end')?.inputs[0]?.expression).toEqual({
      kind: 'object',
      object: {
        fields: [
          {
            name: 'answer',
            value: { kind: 'ref', ref: { reference: `${model.id}.response.text` } }
          }
        ]
      }
    });
  });

  it('resets End input bindings that reference a deleted node', () => {
    const initial = createInitialWorkflowSpec({
      key: 'remove-model-output-binding',
      name: '删除模型输出绑定',
      goal: '删除模型后结束节点不保留悬空引用',
      sandbox: false
    });
    const model = createCatalogNode('ModelCall', 'model-call');
    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: model },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: model.id, port: 'control' }
        }
      },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: model.id, port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      }
    ]);

    const afterDeletion = WorkflowCanvasAdapter.applySemanticCommands(connected, [
      { type: 'delete-nodes', nodeIds: [model.id] }
    ]);

    expect(afterDeletion.graph.nodes.find(({ id }) => id === 'end')?.inputs).toEqual([
      {
        name: 'result',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'object',
          object: {
            fields: [
              {
                name: 'answer',
                value: { kind: 'literal', literal: { value: { kind: 'string', string: '' } } }
              }
            ]
          }
        }
      }
    ]);
  });

  it('removes a deleted SubWorkflow dependency from the draft metadata', () => {
    const initial = createInitialWorkflowSpec({
      key: 'remove-subworkflow-dependency',
      name: '删除子工作流依赖',
      goal: '删除子工作流后不保留孤儿版本依赖',
      sandbox: false
    });
    const subWorkflow = createCatalogNode('SubWorkflow', 'child-workflow');
    if (subWorkflow.kind !== 'SubWorkflow') throw new Error('fixture requires SubWorkflow');
    subWorkflow.config.subWorkflow.workflowDependencyId = 'workflow-released';
    initial.graph.nodes.push(subWorkflow);
    initial.dependencyRequirements = [
      {
        id: 'workflow-released',
        kind: 'workflow',
        revisionDigest: `sha256:${'1'.repeat(64)}`
      },
      {
        id: 'workflow-stale',
        kind: 'workflow',
        revisionDigest: `sha256:${'2'.repeat(64)}`
      }
    ];

    const afterDeletion = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-nodes', nodeIds: [subWorkflow.id] }
    ]);

    expect(afterDeletion.graph.nodes.some(({ id }) => id === subWorkflow.id)).toBe(false);
    expect(afterDeletion.dependencyRequirements).toEqual([]);
  });

  it('maps a prompt result into the final response when it is the only text value', () => {
    const initial = createInitialWorkflowSpec({
      key: 'prompt-output-data',
      name: '提示词直接输出',
      goal: '最终结果不会留空',
      sandbox: false
    });
    const prompt = createCatalogNode('Prompt', 'compose-answer');
    const output = createCatalogNode('Output', 'output');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: prompt },
      { type: 'add-node', node: output },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: prompt.id, port: 'success' },
          to: { nodeId: output.id, port: 'control' }
        }
      }
    ]);

    expect(connected.graph.nodes.find(({ id }) => id === output.id)?.inputs[0]?.expression).toEqual(
      {
        kind: 'object',
        object: {
          fields: [
            {
              name: 'answer',
              value: {
                kind: 'ref',
                ref: { reference: `${prompt.id}.text` }
              }
            }
          ]
        }
      }
    );
  });

  it('preserves an explicit transform result when a serial line is connected', () => {
    const initial = createInitialWorkflowSpec({
      key: 'explicit-transform-data',
      name: '保留转换表达式',
      goal: '连线不能覆盖人工转换',
      sandbox: false
    });
    const modelCall = createCatalogNode('ModelCall', 'draft-answer');
    const transform = createCatalogNode('Transform', 'shape-answer');
    if (transform.kind !== 'Transform') throw new Error('fixture requires Transform');
    const explicit: Expression = {
      kind: 'object',
      object: {
        fields: [
          {
            name: 'answer',
            value: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: '保留人工设置' } }
            }
          }
        ]
      }
    };
    transform.config.transform.expression = explicit;

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: modelCall },
      { type: 'add-node', node: transform },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: modelCall.id, port: 'success' },
          to: { nodeId: transform.id, port: 'control' }
        }
      }
    ]);

    const connectedTransform = connected.graph.nodes.find(({ id }) => id === transform.id);
    expect(
      connectedTransform?.kind === 'Transform'
        ? connectedTransform.config.transform.expression
        : undefined
    ).toEqual(explicit);
  });

  it('does not guess a model prompt when an upstream envelope has multiple text fields', () => {
    const initial = createInitialWorkflowSpec({
      key: 'ambiguous-model-input',
      name: '多字段输入',
      goal: '候选不唯一时交给用户选择',
      sandbox: false
    });
    const request = initial.graph.schemas.find(({ name }) => name === 'Request');
    const text = initial.graph.schemas.find(({ name }) => name === 'Text');
    if (!request || !text) throw new Error('request and text schemas are required');
    request.schema.properties.push({
      name: 'context',
      schema: structuredClone(text.schema)
    });
    request.schema.required.push('context');
    const modelCall = createCatalogNode('ModelCall', 'model-call');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: modelCall },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: modelCall.id, port: 'control' }
        }
      }
    ]);

    expect(
      connected.graph.nodes.find(({ id }) => id === modelCall.id)?.inputs[0]?.expression
    ).toEqual({
      kind: 'literal',
      literal: { value: { kind: 'string', string: '' } }
    });
  });

  it('auto-binds a unique compatible data output on an ordinary serial connection', () => {
    const initial = createInitialWorkflowSpec({
      key: 'generic-connected-data',
      name: '通用串行传值',
      goal: '连线后自动传递同类型数据',
      sandbox: false
    });
    const source = createCatalogNode('PluginCall', 'plugin-call');
    const target = createCatalogNode('Transform', 'transform');
    target.inputs = [
      {
        name: 'payload',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'object',
          object: {
            fields: [
              {
                name: 'answer',
                value: { kind: 'literal', literal: { value: { kind: 'string', string: '' } } }
              }
            ]
          }
        }
      }
    ];

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: source },
      { type: 'add-node', node: target },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: source.id, port: 'control' }
        }
      },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: source.id, port: 'success' },
          to: { nodeId: target.id, port: 'control' }
        }
      }
    ]);

    expect(connected.graph.nodes.find(({ id }) => id === target.id)?.inputs[0]?.expression).toEqual(
      {
        kind: 'ref',
        ref: { reference: `${source.id}.result` }
      }
    );
  });

  it('does not overwrite an explicit value when a serial line is connected', () => {
    const initial = createInitialWorkflowSpec({
      key: 'preserve-connected-data',
      name: '保留人工映射',
      goal: '连线不能覆盖用户配置',
      sandbox: false
    });
    const source = createCatalogNode('PluginCall', 'plugin-call');
    const target = createCatalogNode('Transform', 'transform');
    target.inputs = [
      {
        name: 'payload',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'object',
          object: {
            fields: [
              {
                name: 'answer',
                value: {
                  kind: 'literal',
                  literal: { value: { kind: 'string', string: '保留这个值' } }
                }
              }
            ]
          }
        }
      }
    ];

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: source },
      { type: 'add-node', node: target },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: source.id, port: 'control' }
        }
      },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: source.id, port: 'success' },
          to: { nodeId: target.id, port: 'control' }
        }
      }
    ]);

    expect(connected.graph.nodes.find(({ id }) => id === target.id)?.inputs[0]?.expression).toEqual(
      target.inputs[0]!.expression
    );
  });

  it('fills the memory query from the only upstream text and keeps the recall limit', () => {
    const initial = createInitialWorkflowSpec({
      key: 'connected-memory-recall',
      name: '按用户问题召回记忆',
      goal: '连线后自动使用用户问题检索记忆',
      sandbox: false
    });
    const memoryRead = createCatalogNode('MemoryRead', 'recall-memory');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: memoryRead },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: memoryRead.id, port: 'control' }
        }
      }
    ]);

    expect(
      connected.graph.nodes.find(({ id }) => id === memoryRead.id)?.inputs[0]?.expression
    ).toEqual({
      kind: 'object',
      object: {
        fields: [
          {
            name: 'query',
            value: {
              kind: 'ref',
              ref: { reference: 'start.request.question' }
            }
          },
          {
            name: 'top_k',
            value: {
              kind: 'literal',
              literal: { value: { kind: 'integer', integer: 5 } }
            }
          }
        ]
      }
    });
  });

  it('uses the only upstream text as the knowledge search question', () => {
    const initial = createInitialWorkflowSpec({
      key: 'connected-knowledge-retrieval',
      name: '按用户问题检索知识',
      goal: '连线后自动使用用户问题查询知识',
      sandbox: false
    });
    const knowledge = createCatalogNode('KnowledgeRetrieve', 'retrieve-knowledge');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: knowledge },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: knowledge.id, port: 'control' }
        }
      }
    ]);

    expect(
      connected.graph.nodes.find(({ id }) => id === knowledge.id)?.inputs[0]?.expression
    ).toEqual({
      kind: 'ref',
      ref: { reference: 'start.request.question' }
    });
  });

  it('does not guess a knowledge search question when two upstream texts are available', () => {
    const initial = createInitialWorkflowSpec({
      key: 'ambiguous-knowledge-retrieval',
      name: '多字段知识查询',
      goal: '候选不唯一时由用户选择检索内容',
      sandbox: false
    });
    const request = initial.graph.schemas.find(({ name }) => name === 'Request');
    const text = initial.graph.schemas.find(({ name }) => name === 'Text');
    if (!request || !text) throw new Error('request and text schemas are required');
    request.schema.properties.push({
      name: 'context',
      schema: structuredClone(text.schema)
    });
    request.schema.required.push('context');
    const knowledge = createCatalogNode('KnowledgeRetrieve', 'retrieve-knowledge');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: knowledge },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: knowledge.id, port: 'control' }
        }
      }
    ]);

    expect(
      connected.graph.nodes.find(({ id }) => id === knowledge.id)?.inputs[0]?.expression
    ).toEqual(knowledge.inputs[0]!.expression);
  });

  it('fills only empty memory content and preserves the chosen message role', () => {
    const initial = createInitialWorkflowSpec({
      key: 'connected-memory-write',
      name: '保存智能体回答',
      goal: '把生成结果写入会话记忆',
      sandbox: false
    });
    const modelCall = createCatalogNode('ModelCall', 'draft-answer');
    const memoryWrite = createCatalogNode('MemoryWrite', 'remember-answer');
    memoryWrite.inputs[0]!.expression = {
      kind: 'object',
      object: {
        fields: [
          {
            name: 'role',
            value: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: 'assistant' } }
            }
          },
          {
            name: 'content',
            value: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: '' } }
            }
          }
        ]
      }
    };

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: modelCall },
      { type: 'add-node', node: memoryWrite },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: modelCall.id, port: 'success' },
          to: { nodeId: memoryWrite.id, port: 'control' }
        }
      }
    ]);

    expect(
      connected.graph.nodes.find(({ id }) => id === memoryWrite.id)?.inputs[0]?.expression
    ).toEqual({
      kind: 'object',
      object: {
        fields: [
          {
            name: 'role',
            value: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: 'assistant' } }
            }
          },
          {
            name: 'content',
            value: {
              kind: 'ref',
              ref: { reference: `${modelCall.id}.response.text` }
            }
          }
        ]
      }
    });
  });

  it('leaves the memory query empty when upstream offers multiple possible texts', () => {
    const initial = createInitialWorkflowSpec({
      key: 'ambiguous-memory-recall',
      name: '多字段记忆查询',
      goal: '候选不唯一时由用户选择查询内容',
      sandbox: false
    });
    const request = initial.graph.schemas.find(({ name }) => name === 'Request');
    const text = initial.graph.schemas.find(({ name }) => name === 'Text');
    if (!request || !text) throw new Error('request and text schemas are required');
    request.schema.properties.push({
      name: 'context',
      schema: structuredClone(text.schema)
    });
    request.schema.required.push('context');
    const memoryRead = createCatalogNode('MemoryRead', 'recall-memory');

    const connected = WorkflowCanvasAdapter.applySemanticCommands(initial, [
      { type: 'delete-edges', edgeIndexes: [0] },
      { type: 'add-node', node: memoryRead },
      {
        type: 'connect-port',
        edge: {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: memoryRead.id, port: 'control' }
        }
      }
    ]);

    expect(
      connected.graph.nodes.find(({ id }) => id === memoryRead.id)?.inputs[0]?.expression
    ).toEqual(memoryRead.inputs[0]!.expression);
  });

  it('never serializes editor engine history, selection, viewport, or plugin state into WorkflowSpec', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'boundary-agent',
      name: '边界智能体',
      goal: '验证序列化边界',
      sandbox: true
    });
    const editor = createDefaultEditorDocument(spec.graph);
    const projection = WorkflowCanvasAdapter.toCanvas(spec, editor);
    const engineDocument: CanvasEngineDocument = {
      ...projection,
      transient: {
        engine: 'internal',
        history: ['move:start', 'select:end'],
        pluginState: { flowgram: { selectionMode: 'box' } }
      }
    };

    const serialized = WorkflowCanvasAdapter.toWorkflowSpec(spec, engineDocument);
    const serializedRecord = serialized as unknown as Record<string, unknown>;

    expect(serialized).toEqual(spec);
    expect(serializedRecord.editor).toBeUndefined();
    expect(serializedRecord.history).toBeUndefined();
    expect(serializedRecord.pluginState).toBeUndefined();
  });

  it('persists node movement only in EditorDocument and leaves the behavior digest unchanged', async () => {
    const spec = createGuidedWorkflowSpec({
      key: 'layout-agent',
      name: '布局智能体',
      goal: '移动节点但不改变行为',
      sandbox: false
    });
    const before = await fingerprintWorkflowSpecDraft(spec);
    const editor = createDefaultEditorDocument(spec.graph);
    const moved = WorkflowCanvasAdapter.applyLayoutCommand(editor, {
      type: 'move-node',
      nodeId: 'compose-answer',
      position: { x: 620, y: 280 }
    });
    const after = await fingerprintWorkflowSpecDraft(
      WorkflowCanvasAdapter.toWorkflowSpec(spec, WorkflowCanvasAdapter.toCanvas(spec, moved))
    );

    expect(moved.nodeViews.find(({ nodeId }) => nodeId === 'compose-answer')).toMatchObject({
      x: 620,
      y: 280
    });
    expect(after.digest).toBe(before.digest);
  });

  it('makes room for a serial insertion without rearranging the upstream canvas', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'local-insertion-agent',
      name: '局部插入智能体',
      goal: '新增步骤时保留人工布局',
      sandbox: false
    });
    const editor = {
      ...createDefaultEditorDocument(spec.graph),
      nodeViews: autoLayoutNodeViews(spec.graph)
    };
    const inserted = createCatalogNode('Prompt', 'review-answer');
    const graph = structuredClone(spec.graph);
    graph.nodes.splice(2, 0, inserted);
    graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'compose-answer', port: 'control' }
      },
      {
        from: { nodeId: 'compose-answer', port: 'success' },
        to: { nodeId: inserted.id, port: 'control' }
      },
      {
        from: { nodeId: inserted.id, port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];
    const before = new Map(editor.nodeViews.map((view) => [view.nodeId, structuredClone(view)]));

    const next = WorkflowCanvasAdapter.applyLayoutCommand(editor, {
      type: 'insert-node',
      graph,
      nodeId: inserted.id,
      incomingNodeId: 'compose-answer',
      outgoingNodeId: 'end'
    });
    const views = new Map(next.nodeViews.map((view) => [view.nodeId, view]));

    expect(views.get('start')).toEqual(before.get('start'));
    expect(views.get('compose-answer')).toEqual(before.get('compose-answer'));
    expect(views.get(inserted.id)).toMatchObject({
      x: before.get('end')!.x,
      y: before.get('compose-answer')!.y
    });
    expect(views.get('end')).toMatchObject({
      x: before.get('end')!.x + FLOWGRAM_NODE_COLUMN_GAP,
      y: before.get('end')!.y
    });
    expect(editor.nodeViews.some(({ nodeId }) => nodeId === inserted.id)).toBe(false);
  });

  it('does not let stale layout records push a serial insertion onto another row', () => {
    const spec = createInitialWorkflowSpec({
      key: 'stale-layout-insertion',
      name: '清理失效布局',
      goal: '串行节点保持在主流程上',
      sandbox: false
    });
    const editor = {
      ...createDefaultEditorDocument(spec.graph),
      nodeViews: autoLayoutNodeViews(spec.graph)
    };
    const endBefore = structuredClone(editor.nodeViews.find(({ nodeId }) => nodeId === 'end')!);
    editor.nodeViews.push({
      ...structuredClone(endBefore),
      nodeId: 'deleted-node',
      x: endBefore.x + FLOWGRAM_NODE_COLUMN_GAP
    });

    const inserted = createCatalogNode('Prompt', 'prompt');
    const graph = structuredClone(spec.graph);
    graph.nodes.splice(1, 0, inserted);
    graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: inserted.id, port: 'control' }
      },
      {
        from: { nodeId: inserted.id, port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    const next = WorkflowCanvasAdapter.applyLayoutCommand(editor, {
      type: 'insert-node',
      graph,
      nodeId: inserted.id,
      incomingNodeId: 'start',
      outgoingNodeId: 'end'
    });
    const views = new Map(next.nodeViews.map((view) => [view.nodeId, view]));

    expect(views.has('deleted-node')).toBe(false);
    expect(views.get(inserted.id)).toMatchObject({
      x: endBefore.x,
      y: endBefore.y
    });
    expect(views.get('end')).toMatchObject({
      x: endBefore.x + FLOWGRAM_NODE_COLUMN_GAP,
      y: endBefore.y
    });
  });

  it('keeps repeated ReactFlow layout notifications as no-ops', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'stable-layout-agent',
      name: '稳定布局智能体',
      goal: '避免画布事件与受控属性形成更新环',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    const composeAnswer = editor.nodeViews.find(({ nodeId }) => nodeId === 'compose-answer')!;

    expect(
      WorkflowCanvasAdapter.applyLayoutCommand(editor, {
        type: 'move-node',
        nodeId: composeAnswer.nodeId,
        position: { x: composeAnswer.x, y: composeAnswer.y }
      })
    ).toBe(editor);
    expect(
      WorkflowCanvasAdapter.applyLayoutCommand(editor, {
        type: 'set-viewport',
        viewport: editor.viewport
      })
    ).toBe(editor);
    expect(
      WorkflowCanvasAdapter.applyLayoutCommand(editor, {
        type: 'select-elements',
        elementIds: editor.selectedElementIds
      })
    ).toBe(editor);

    const legacyEditor = {
      ...editor,
      selectedElementIds: null
    } as unknown as typeof editor;
    expect(
      WorkflowCanvasAdapter.applyLayoutCommand(legacyEditor, {
        type: 'select-elements',
        elementIds: []
      })
    ).toBe(legacyEditor);
  });

  it('updates only viewport state without invalidating the FlowGram node projection', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'viewport-layout-agent',
      name: '视口布局智能体',
      goal: '平移和缩放画布时不重建所有节点',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    const next = WorkflowCanvasAdapter.applyLayoutCommand(editor, {
      type: 'set-viewport',
      viewport: { x: 96, y: 128, zoom: 1.25 }
    });

    expect(next).not.toBe(editor);
    expect(next.viewport).toEqual({ x: 96, y: 128, zoom: 1.25 });
    expect(next.nodeViews).toBe(editor.nodeViews);
    expect(next.collapsedGroupIds).toBe(editor.collapsedGroupIds);
    expect(next.selectedElementIds).toBe(editor.selectedElementIds);
    expect(next.panel).toBe(editor.panel);
  });

  it('auto-layout follows canonical control flow rather than source array order', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'layout-order-agent',
      name: '自动布局智能体',
      goal: '按控制流排列节点',
      sandbox: false
    });
    const views = new Map(autoLayoutNodeViews(spec.graph).map((view) => [view.nodeId, view]));

    expect(views.get('start')!.x).toBeLessThan(views.get('compose-answer')!.x);
    expect(views.get('compose-answer')!.x).toBeLessThan(views.get('end')!.x);
  });

  it('projects and incrementally validates a 200-node 400-edge graph without editor leakage', () => {
    const spec = createInitialWorkflowSpec({
      key: 'complex-agent',
      name: '复杂智能体',
      goal: '复杂图性能验收',
      sandbox: true
    });
    const nodes: WorkflowNodeSpec[] = Array.from({ length: 200 }, (_, index) =>
      createNode('Prompt', `node-${index}`, {
        prompt: { template: `step ${index}` }
      })
    );
    const controlEdges = Array.from({ length: 400 }, (_, index) => {
      const fromIndex = index % nodes.length;
      const stride = Math.floor(index / nodes.length) + 1;
      const toIndex = (fromIndex + stride) % nodes.length;
      return {
        from: { nodeId: nodes[fromIndex]!.id, port: 'success' },
        to: { nodeId: nodes[toIndex]!.id, port: 'control' }
      };
    });
    const complex: WorkflowSpec = {
      ...spec,
      graph: {
        ...spec.graph,
        entryNodeId: nodes[0]!.id,
        nodes,
        controlEdges
      }
    };

    const projection = WorkflowCanvasAdapter.toCanvas(
      complex,
      createDefaultEditorDocument(complex.graph)
    );
    const validation = validateWorkflowGraph(complex.graph);

    expect(projection.nodes).toHaveLength(200);
    expect(projection.edges).toHaveLength(400);
    expect(validation.stats).toEqual({ nodes: 200, edges: 400 });
    expect(validation.issues.filter(({ code }) => code === 'missing_node')).toEqual([]);
  });

  it('locates duplicate IDs, dangling edges, bad ports, and out-of-scope references', () => {
    const spec = createInitialWorkflowSpec({
      key: 'invalid-agent',
      name: '错误定位智能体',
      goal: '定位工作流错误',
      sandbox: false
    });
    const invalid = structuredClone(spec.graph);
    invalid.nodes.push(structuredClone(invalid.nodes[0]!));
    invalid.controlEdges.push({
      from: { nodeId: 'missing', port: 'success' },
      to: { nodeId: 'end', port: 'unknown' }
    });
    const end = invalid.nodes.find(({ id }) => id === 'end');
    if (!end) throw new Error('fixture requires end node');
    end.inputs = [
      {
        name: 'result',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'ref',
          ref: { reference: 'future.answer' }
        }
      }
    ];

    const issues = validateWorkflowGraph(invalid).issues;

    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'duplicate_node_id', path: 'graph.nodes[2].id' }),
        expect.objectContaining({
          code: 'missing_node',
          path: 'graph.controlEdges[1].from.nodeId'
        }),
        expect.objectContaining({
          code: 'invalid_control_port',
          path: 'graph.controlEdges[1].to.port'
        }),
        expect.objectContaining({
          code: 'variable_out_of_scope',
          path: 'graph.nodes[1].inputs[0].expression'
        })
      ])
    );
  });

  it('explains nested variable lookup and schema type mismatches at the input path', () => {
    const spec = createInitialWorkflowSpec({
      key: 'typed-agent',
      name: '类型智能体',
      goal: '定位嵌套类型错误',
      sandbox: false
    });
    const end = spec.graph.nodes.find(({ id }) => id === 'end');
    if (!end) throw new Error('fixture requires end node');
    end.inputs = [
      {
        name: 'wrongType',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'ref',
          ref: { reference: 'start.request.question' }
        }
      },
      {
        name: 'missingField',
        schemaRef: '#/schemas/Text',
        expression: {
          kind: 'ref',
          ref: { reference: 'start.request.missing' }
        }
      }
    ];

    expect(validateWorkflowGraph(spec.graph).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'type_mismatch',
          path: 'graph.nodes[1].inputs[0].expression',
          nodeId: 'end'
        }),
        expect.objectContaining({
          code: 'variable_not_found',
          path: 'graph.nodes[1].inputs[1].expression',
          nodeId: 'end'
        })
      ])
    );
  });

  it('uses dominance and loop-local scopes instead of simple graph ancestry', () => {
    const spec = createInitialWorkflowSpec({
      key: 'scope-agent',
      name: '作用域智能体',
      goal: '验证分支支配关系和循环局部变量',
      sandbox: false
    });
    const condition = createCatalogNode('Condition', 'choose');
    const left = createNode('Prompt', 'left', { prompt: { template: 'left' } });
    const right = createNode('Prompt', 'right', { prompt: { template: 'right' } });
    const join = createCatalogNode('Join', 'merge');
    const end = structuredClone(spec.graph.nodes[1]!);
    if (condition.kind !== 'Condition' || join.kind !== 'Join') {
      throw new Error('structured node fixtures are required');
    }
    condition.config.condition.branches = [
      {
        name: 'left',
        predicate: {
          kind: 'literal',
          literal: { value: { kind: 'boolean', boolean: true } }
        }
      }
    ];
    condition.config.condition.defaultPort = 'right';
    join.config.join.sourceNodeId = condition.id;
    join.config.join.branches = ['left', 'right'];
    end.inputs = [
      {
        name: 'branchOnly',
        schemaRef: '#/schemas/Text',
        expression: { kind: 'ref', ref: { reference: 'left.text' } }
      }
    ];
    const branchGraph = {
      ...spec.graph,
      nodes: [spec.graph.nodes[0]!, condition, left, right, join, end],
      controlEdges: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: condition.id, port: 'control' }
        },
        {
          from: { nodeId: condition.id, port: 'left' },
          to: { nodeId: left.id, port: 'control' }
        },
        {
          from: { nodeId: condition.id, port: 'right' },
          to: { nodeId: right.id, port: 'control' }
        },
        {
          from: { nodeId: left.id, port: 'success' },
          to: { nodeId: join.id, port: 'left' }
        },
        {
          from: { nodeId: right.id, port: 'success' },
          to: { nodeId: join.id, port: 'right' }
        },
        {
          from: { nodeId: join.id, port: 'success' },
          to: { nodeId: end.id, port: 'control' }
        }
      ]
    };
    expect(validateWorkflowGraph(branchGraph).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'variable_out_of_scope',
          nodeId: 'end',
          path: 'graph.nodes[5].inputs[0].expression'
        })
      ])
    );

    const loop = createCatalogNode('Loop', 'each');
    const body = createNode('Prompt', 'body', { prompt: { template: '{{item}}' } });
    if (loop.kind !== 'Loop') throw new Error('Loop fixture is required');
    loop.config.loop.collection = {
      kind: 'array',
      array: {
        items: [
          {
            kind: 'literal',
            literal: { value: { kind: 'string', string: 'one' } }
          }
        ]
      }
    };
    body.inputs = [
      {
        name: 'current',
        schemaRef: '#/schemas/Text',
        expression: { kind: 'ref', ref: { reference: 'item' } }
      }
    ];
    const loopGraph = {
      ...spec.graph,
      nodes: [spec.graph.nodes[0]!, loop, body, spec.graph.nodes[1]!],
      controlEdges: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: loop.id, port: 'control' }
        },
        {
          from: { nodeId: loop.id, port: 'body' },
          to: { nodeId: body.id, port: 'control' }
        },
        {
          from: { nodeId: body.id, port: 'success' },
          to: { nodeId: loop.id, port: 'continue' }
        },
        {
          from: { nodeId: loop.id, port: 'done' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]
    };
    expect(
      validateWorkflowGraph(loopGraph).issues.filter(
        ({ code, nodeId }) => code === 'variable_out_of_scope' && nodeId === body.id
      )
    ).toEqual([]);
  });

  // One case per kind: a single loop stops at the first broken kind and leaves
  // every later kind unverified.
  it.each(WORKFLOW_NATIVE_NODE_KINDS)(
    'keeps the %s catalog material inside the closed WorkflowNodeSpec union',
    (kind) => {
      const spec = createInitialWorkflowSpec({
        key: 'catalog-agent',
        name: '物料智能体',
        goal: '验证平台原生节点物料',
        sandbox: false
      });

      expect(() =>
        WorkflowCanvasAdapter.applySemanticCommands(spec, [
          {
            type: 'add-node',
            node: createCatalogNode(kind, `catalog-${kind.toLowerCase()}`)
          }
        ])
      ).not.toThrow();
    }
  );

  it('offers exactly the platform-native kinds in the node catalog', () => {
    expect(new Set(nodeCatalogKinds)).toEqual(new Set(WORKFLOW_NATIVE_NODE_KINDS));
  });

  it('uses the same structured control ports as the canonical runtime contract', () => {
    const loop = createCatalogNode('Loop', 'loop');
    const wait = createCatalogNode('Wait', 'wait');
    const parallel = createCatalogNode('Parallel', 'parallel');
    const join = createCatalogNode('Join', 'join');
    if (parallel.kind !== 'Parallel' || join.kind !== 'Join') {
      throw new Error('structured node fixtures are required');
    }
    parallel.config.parallel.branches = ['left', 'right'];
    join.config.join.branches = ['left', 'right'];
    wait.failurePolicy.mode = 'errorPort';

    expect(controlInputPorts(loop)).toEqual(['control', 'continue']);
    expect(controlOutputPorts(loop)).toEqual(['body', 'done']);
    expect(controlOutputPorts(wait)).toEqual(['success', 'timeout', 'error']);
    expect(controlOutputPorts(parallel)).toEqual(['left', 'right']);
    expect(controlInputPorts(join)).toEqual(['left', 'right']);
  });

  it('connects stacked workflow steps vertically without changing their bindings', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'release-plan',
      name: '发布计划',
      goal: '整理发布说明',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    const stepById = new Map(spec.graph.nodes.map(({ id }, index) => [id, index + 1]));
    const arranged = WorkflowCanvasAdapter.applyLayoutCommand(editor, {
      type: 'auto-layout',
      graph: spec.graph,
      stack: { stepById, center: 360, top: 102, gap: 150 }
    });
    const previous = WorkflowCanvasAdapter.toWorkflowJSON(spec, editor);
    const next = WorkflowCanvasAdapter.toWorkflowJSON(spec, arranged);
    expect(next.edges).toEqual(previous.edges);
    expect(next.nodes.map((node) => node.meta?.position?.y)).toEqual([102, 252, 402]);
    expect(next.nodes[1]?.meta?.defaultPorts?.map((port) => port.location)).toEqual([
      'top',
      'bottom'
    ]);
  });

  it('gives every multi-port path a distinct FlowGram drag position', () => {
    const spec = createInitialWorkflowSpec({
      key: 'visible-ports',
      name: '可辨识端口',
      goal: '分开成功、超时和失败连线',
      sandbox: false
    });
    const wait = createCatalogNode('Wait', 'wait');
    wait.failurePolicy.mode = 'errorPort';
    spec.graph.nodes.push(wait);

    const json = WorkflowCanvasAdapter.toWorkflowJSON(
      spec,
      createDefaultEditorDocument(spec.graph)
    );
    const outputPorts =
      json.nodes
        .find(({ id }) => id === wait.id)
        ?.meta?.defaultPorts?.filter(({ type }) => type === 'output') ?? [];

    expect(outputPorts.map(({ locationConfig }) => locationConfig.top)).toEqual([
      '26%',
      '50%',
      '74%'
    ]);
    expect(new Set(outputPorts.map(({ locationConfig }) => locationConfig.top)).size).toBe(3);
    expect(outputPorts.every(({ locationConfig }) => locationConfig.right === 0)).toBe(true);
  });

  it('opens a design-time subcanvas over the same flat canonical graph', async () => {
    const spec = createInitialWorkflowSpec({
      key: 'subcanvas-agent',
      name: '子画布智能体',
      goal: '验证子画布不会产生第二种图',
      sandbox: false
    });
    const parallel = createCatalogNode('Parallel', 'fan-out');
    const left = createNode('Prompt', 'left', { prompt: { template: 'left' } });
    const right = createNode('Prompt', 'right', { prompt: { template: 'right' } });
    const join = createCatalogNode('Join', 'fan-in');
    if (parallel.kind !== 'Parallel' || join.kind !== 'Join') {
      throw new Error('structured node fixtures are required');
    }
    parallel.config.parallel.branches = ['left', 'right'];
    parallel.config.parallel.joinNodeId = join.id;
    join.config.join.sourceNodeId = parallel.id;
    join.config.join.branches = ['left', 'right'];
    const graph = {
      ...spec.graph,
      nodes: [spec.graph.nodes[0]!, parallel, left, right, join, spec.graph.nodes[1]!],
      controlEdges: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: parallel.id, port: 'control' }
        },
        {
          from: { nodeId: parallel.id, port: 'left' },
          to: { nodeId: left.id, port: 'control' }
        },
        {
          from: { nodeId: parallel.id, port: 'right' },
          to: { nodeId: right.id, port: 'control' }
        },
        {
          from: { nodeId: left.id, port: 'success' },
          to: { nodeId: join.id, port: 'left' }
        },
        {
          from: { nodeId: right.id, port: 'success' },
          to: { nodeId: join.id, port: 'right' }
        },
        {
          from: { nodeId: join.id, port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]
    };
    const canonical = { ...spec, graph };
    const before = await fingerprintWorkflowSpecDraft(canonical);

    expect([...resolveSubcanvasNodeIds(graph, parallel.id)].sort()).toEqual(
      ['fan-in', 'fan-out', 'left', 'right'].sort()
    );
    expect((await fingerprintWorkflowSpecDraft(canonical)).digest).toBe(before.digest);
  });

  it('round-trips WorkflowSpec/EditorDocument through FlowGram-aligned WorkflowJSON without remapping WorkflowNodeSpec', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'flowgram-align',
      name: '对齐工作流',
      goal: '严格对齐数据结构',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    const json = WorkflowCanvasAdapter.toWorkflowJSON(spec, editor);
    expect(json.nodes.map(({ data }) => data)).toEqual(spec.graph.nodes);
    expect(
      json.nodes.find(({ id }) => id === 'start')?.meta?.[FLOWGRAM_OUTPUT_SCHEMA_META_KEY]
    ).toMatchObject({
      type: 'object',
      required: ['request'],
      properties: {
        request: {
          type: 'object',
          required: ['question'],
          properties: {
            question: { type: 'string' }
          }
        }
      }
    });
    expect(
      json.nodes.find(({ id }) => id === 'compose-answer')?.meta?.[FLOWGRAM_OUTPUT_SCHEMA_META_KEY]
    ).toMatchObject({
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' }
      }
    });
    expect(
      json.nodes.find(({ id }) => id === 'compose-answer')?.meta?.[
        FLOWGRAM_SCHEMA_REGISTRY_META_KEY
      ]
    ).toMatchObject({
      '#/schemas/Request': { type: 'object' },
      '#/schemas/Response': { type: 'object' },
      '#/schemas/Text': { type: 'string' }
    });
    expect(json.nodes.map(({ type, id }) => ({ type, id }))).toEqual(
      spec.graph.nodes.map(({ kind, id }) => ({ type: kind, id }))
    );
    expect(json.edges).toEqual(
      spec.graph.controlEdges.map((edge) => ({
        sourceNodeID: edge.from.nodeId,
        targetNodeID: edge.to.nodeId,
        sourcePortID: flowgramPortID(edge.from.nodeId, 'output', edge.from.port),
        targetPortID: flowgramPortID(edge.to.nodeId, 'input', edge.to.port)
      }))
    );
    expect(
      json.nodes
        .flatMap(({ meta }) => meta?.defaultPorts ?? [])
        .map(({ portID }) => portID)
        .filter(Boolean)
    ).toHaveLength(
      new Set(
        json.nodes
          .flatMap(({ meta }) => meta?.defaultPorts ?? [])
          .map(({ portID }) => portID)
          .filter(Boolean)
      ).size
    );
    const roundTrip = WorkflowCanvasAdapter.fromWorkflowJSON(spec, editor, json);
    expect(roundTrip.spec.graph).toEqual(spec.graph);
    expect(roundTrip.editor.nodeViews.map(({ nodeId, x, y }) => ({ nodeId, x, y }))).toEqual(
      editor.nodeViews.map(({ nodeId, x, y }) => ({ nodeId, x, y }))
    );
  });

  it('auto-binds data when native FlowGram lines create a serial assistant path', () => {
    const spec = createInitialWorkflowSpec({
      key: 'native-line-data-binding',
      name: '原生连线数据绑定',
      goal: '拖拽端口后即可运行',
      sandbox: false
    });
    const prompt = createCatalogNode('Prompt', 'prompt');
    const modelCall = createCatalogNode('ModelCall', 'model-call');
    const output = createCatalogNode('Output', 'output');
    spec.graph.nodes = [spec.graph.nodes[0]!, prompt, modelCall, output, spec.graph.nodes[1]!];
    spec.graph.controlEdges = [];

    const editor = createDefaultEditorDocument(spec.graph);
    const json = WorkflowCanvasAdapter.toWorkflowJSON(spec, editor);
    json.edges = [
      {
        sourceNodeID: 'start',
        targetNodeID: prompt.id,
        sourcePortID: flowgramPortID('start', 'output', 'success'),
        targetPortID: flowgramPortID(prompt.id, 'input', 'control')
      },
      {
        sourceNodeID: prompt.id,
        targetNodeID: modelCall.id,
        sourcePortID: flowgramPortID(prompt.id, 'output', 'success'),
        targetPortID: flowgramPortID(modelCall.id, 'input', 'control')
      },
      {
        sourceNodeID: modelCall.id,
        targetNodeID: output.id,
        sourcePortID: flowgramPortID(modelCall.id, 'output', 'success'),
        targetPortID: flowgramPortID(output.id, 'input', 'control')
      },
      {
        sourceNodeID: output.id,
        targetNodeID: 'end',
        sourcePortID: flowgramPortID(output.id, 'output', 'success'),
        targetPortID: flowgramPortID('end', 'input', 'control')
      }
    ];

    const aligned = WorkflowCanvasAdapter.fromWorkflowJSON(spec, editor, json).spec;

    expect(
      aligned.graph.nodes.find(({ id }) => id === modelCall.id)?.inputs[0]?.expression
    ).toEqual({
      kind: 'ref',
      ref: { reference: `${prompt.id}.text` }
    });
    expect(aligned.graph.nodes.find(({ id }) => id === output.id)?.inputs[0]?.expression).toEqual({
      kind: 'object',
      object: {
        fields: [
          {
            name: 'answer',
            value: {
              kind: 'ref',
              ref: { reference: `${modelCall.id}.response.text` }
            }
          }
        ]
      }
    });
    expect(aligned.graph.nodes.find(({ id }) => id === 'end')?.inputs[0]?.expression).toEqual({
      kind: 'ref',
      ref: { reference: `${output.id}.result` }
    });
  });

  it('turns native Start → ModelCall → Output → End lines into a runnable data path', () => {
    const spec = createInitialWorkflowSpec({
      key: 'native-direct-model-path',
      name: '直接模型串行路径',
      goal: '用户只需要完成画布连线',
      sandbox: false
    });
    const modelCall = createCatalogNode('ModelCall', 'model-call');
    const output = createCatalogNode('Output', 'output');
    spec.graph.nodes = [spec.graph.nodes[0]!, modelCall, output, spec.graph.nodes[1]!];
    spec.graph.controlEdges = [];

    const editor = createDefaultEditorDocument(spec.graph);
    const json = WorkflowCanvasAdapter.toWorkflowJSON(spec, editor);
    json.edges = [
      {
        sourceNodeID: 'start',
        targetNodeID: modelCall.id,
        sourcePortID: flowgramPortID('start', 'output', 'success'),
        targetPortID: flowgramPortID(modelCall.id, 'input', 'control')
      },
      {
        sourceNodeID: modelCall.id,
        targetNodeID: output.id,
        sourcePortID: flowgramPortID(modelCall.id, 'output', 'success'),
        targetPortID: flowgramPortID(output.id, 'input', 'control')
      },
      {
        sourceNodeID: output.id,
        targetNodeID: 'end',
        sourcePortID: flowgramPortID(output.id, 'output', 'success'),
        targetPortID: flowgramPortID('end', 'input', 'control')
      }
    ];

    const aligned = WorkflowCanvasAdapter.fromWorkflowJSON(spec, editor, json).spec;

    expect(aligned.graph.controlEdges).toEqual([
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: modelCall.id, port: 'control' }
      },
      {
        from: { nodeId: modelCall.id, port: 'success' },
        to: { nodeId: output.id, port: 'control' }
      },
      {
        from: { nodeId: output.id, port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ]);
    expect(
      aligned.graph.nodes.find(({ id }) => id === modelCall.id)?.inputs[0]?.expression
    ).toEqual({
      kind: 'ref',
      ref: { reference: 'start.request.question' }
    });
    expect(aligned.graph.nodes.find(({ id }) => id === output.id)?.inputs[0]?.expression).toEqual({
      kind: 'object',
      object: {
        fields: [
          {
            name: 'answer',
            value: {
              kind: 'ref',
              ref: { reference: `${modelCall.id}.response.text` }
            }
          }
        ]
      }
    });
    expect(aligned.graph.nodes.find(({ id }) => id === 'end')?.inputs[0]?.expression).toEqual({
      kind: 'ref',
      ref: { reference: `${output.id}.result` }
    });
  });

  it('merges a subcanvas edit without replacing hidden workflow nodes or boundary edges', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'flowgram-subcanvas-merge',
      name: '局部编辑工作流',
      goal: '局部编辑不能破坏完整工作流',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    const json = WorkflowCanvasAdapter.toWorkflowJSON(spec, editor);
    const promptJSON = structuredClone(json.nodes.find(({ id }) => id === 'compose-answer')!);
    if (promptJSON.data.kind !== 'Prompt') {
      throw new Error('prompt fixture is required');
    }
    promptJSON.data.config.prompt.template = '子画布内更新后的提示词';
    promptJSON.meta = {
      ...promptJSON.meta,
      position: { x: 860, y: 420 }
    };

    const merged = WorkflowCanvasAdapter.fromWorkflowJSON(
      spec,
      editor,
      {
        nodes: [promptJSON],
        edges: []
      },
      { visibleNodeIds: new Set(['compose-answer']) }
    );

    expect(merged.spec.graph.nodes.map(({ id }) => id)).toEqual(
      spec.graph.nodes.map(({ id }) => id)
    );
    expect(merged.spec.graph.controlEdges).toEqual(spec.graph.controlEdges);
    expect(
      (
        merged.spec.graph.nodes.find(({ id }) => id === 'compose-answer') as Extract<
          WorkflowNodeSpec,
          { kind: 'Prompt' }
        >
      ).config.prompt.template
    ).toBe('子画布内更新后的提示词');
    expect(merged.editor.nodeViews.find(({ nodeId }) => nodeId === 'compose-answer')).toMatchObject(
      {
        x: 860,
        y: 420
      }
    );
    expect(merged.editor.nodeViews.find(({ nodeId }) => nodeId === 'start')).toEqual(
      editor.nodeViews.find(({ nodeId }) => nodeId === 'start')
    );
  });

  it('removes an edge when a dynamic branch no longer exposes its control port', () => {
    const spec = createInitialWorkflowSpec({
      key: 'dynamic-port-cleanup',
      name: '动态端口清理',
      goal: '分支重命名后不保留幽灵连线',
      sandbox: false
    });
    const condition = createCatalogNode('Condition', 'choose');
    const worker = createNode('Prompt', 'worker', {
      prompt: { template: '处理命中分支' }
    });
    if (condition.kind !== 'Condition') {
      throw new Error('condition fixture is required');
    }
    condition.config.condition.branches = [
      {
        name: 'matched',
        predicate: {
          kind: 'literal',
          literal: { value: { kind: 'boolean', boolean: true } }
        }
      }
    ];
    condition.config.condition.defaultPort = 'default';
    spec.graph.nodes = [spec.graph.nodes[0]!, condition, worker, spec.graph.nodes[1]!];
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: condition.id, port: 'control' }
      },
      {
        from: { nodeId: condition.id, port: 'matched' },
        to: { nodeId: worker.id, port: 'control' }
      },
      {
        from: { nodeId: condition.id, port: 'default' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];
    const editor = createDefaultEditorDocument(spec.graph);
    const json = WorkflowCanvasAdapter.toWorkflowJSON(spec, editor);
    const conditionJSON = json.nodes.find(({ id }) => id === condition.id)!;
    if (conditionJSON.data.kind !== 'Condition') {
      throw new Error('condition JSON fixture is required');
    }
    conditionJSON.data.config.condition.branches[0]!.name = 'renamed';

    const result = WorkflowCanvasAdapter.fromWorkflowJSON(spec, editor, json);

    expect(result.spec.graph.controlEdges).toEqual([
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: condition.id, port: 'control' }
      },
      {
        from: { nodeId: condition.id, port: 'default' },
        to: { nodeId: 'end', port: 'control' }
      }
    ]);
  });

  it('names FlowGram node projection mismatches in the UI language', () => {
    const spec = createInitialWorkflowSpec({
      key: 'node-projection-mismatch',
      name: '节点投影校验',
      goal: '节点投影校验',
      sandbox: false
    });
    const editor = createDefaultEditorDocument(spec.graph);
    const json = WorkflowCanvasAdapter.toWorkflowJSON(spec, editor);
    const node = json.nodes[0]!;

    expect(() =>
      WorkflowCanvasAdapter.fromWorkflowJSON(spec, editor, {
        ...json,
        nodes: [{ ...node, data: undefined as unknown as typeof node.data }]
      })
    ).toThrow('缺少节点数据');
    expect(() =>
      WorkflowCanvasAdapter.fromWorkflowJSON(spec, editor, {
        ...json,
        nodes: [{ ...node, id: 'renamed' }]
      })
    ).toThrow('标识不一致');
    expect(() =>
      WorkflowCanvasAdapter.fromWorkflowJSON(spec, editor, {
        ...json,
        nodes: [{ ...node, type: 'Prompt' }]
      })
    ).toThrow('类型不一致');
  });

  it('names an invalid workflow specification in the UI language when a command fails', () => {
    const spec = createInitialWorkflowSpec({
      key: 'semantic-parse-failure',
      name: '语义命令校验',
      goal: '语义命令校验',
      sandbox: false
    });
    const node = structuredClone(spec.graph.nodes[0]!);
    node.displayName = 'x'.repeat(81);
    let message = '';

    try {
      WorkflowCanvasAdapter.applySemanticCommands(spec, [{ type: 'replace-node', node }]);
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }

    expect(message).toContain('显示名称不能超过 80 个字符');
    expect(message).not.toMatch(/Invalid specification|displayName/);
  });
});
