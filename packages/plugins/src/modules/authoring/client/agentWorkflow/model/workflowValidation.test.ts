import { describe, expect, it } from 'vitest';
import type { LoopAggregation, ValueSchema } from '@keeco/plugins/agents/client/lifecycle';
import {
  createCatalogNode,
  createInitialAgentSpec,
  createInitialWorkflowSpec,
  createRunnableAgentSpec,
  ensureWorkflowRuntimeSchemas,
  JOIN_SOURCE_UNRESOLVED_REFERENCE,
  PROMPT_TEMPLATE_PLACEHOLDER
} from './agentDraftFactory';
import { bindWorkflowStructuredJoin } from './workflowResourceBinding';
import {
  isRemovableWorkflowEdgeIssue,
  validateAgentSpecDraft,
  validateWorkflowSpecDraft,
  workflowIssueTargetNodeId
} from './workflowValidation';

function testSpec(key: string) {
  return createInitialWorkflowSpec({
    key,
    name: key,
    goal: key,
    sandbox: false
  });
}

function agentTestSpec(key: string) {
  return createInitialAgentSpec({
    key,
    name: key,
    goal: key,
    sandbox: false
  });
}

function runnableAgentTestSpec(key: string) {
  return createRunnableAgentSpec({
    key,
    name: key,
    goal: key,
    sandbox: false,
    modelId: 'provider/model',
    modelCatalogId: 'model-primary',
    modelRevisionDigest: `sha256:${'1'.repeat(64)}`
  });
}

describe('validateWorkflowSpecDraft product contracts', () => {
  it('blocks imported schedule triggers before users generate an unrunnable version', () => {
    const spec = agentTestSpec('unsupported-trigger-validation');
    spec.triggerContract.triggers.push({
      id: 'imported-nightly',
      kind: 'schedule',
      inputSchemaRef: '#/schemas/Request',
      schedule: { cron: '0 1 * * *', timezone: 'Asia/Shanghai' }
    });

    expect(validateAgentSpecDraft(spec).issues).toContainEqual({
      code: 'configuration_mismatch',
      severity: 'error',
      path: 'triggerContract.triggers[1]',
      message: '当前运行时暂不支持定时触发，请移除此配置后再生成可运行版本。'
    });
  });

  it('requires a runnable text or chat request contract for model calls', () => {
    const spec = testSpec('model-input-contract');
    const modelCall = createCatalogNode('ModelCall', 'model-call');
    spec.graph.nodes.push(modelCall);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: modelCall.id,
        message: '请为模型调用选择提示词变量或填写固定文本。'
      })
    );

    modelCall.inputs[0]!.expression = {
      kind: 'literal',
      literal: { value: { kind: 'string', string: '你好' } }
    };
    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ code, nodeId }) => code === 'configuration_mismatch' && nodeId === modelCall.id
      )
    ).toEqual([]);
  });

  it('checks required AgentStep fields and validates every selected plugin before a run', () => {
    const spec = runnableAgentTestSpec('agent-step-necessities');
    const agentStep = spec.graph.nodes.find(({ kind }) => kind === 'AgentStep');
    if (agentStep?.kind !== 'AgentStep') throw new Error('fixture requires AgentStep');
    const canonicalInputs = structuredClone(agentStep.inputs);
    agentStep.config.agentStep.modelDependencyId = 'model-unresolved';
    spec.dependencyRequirements = [];

    expect(validateAgentSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'unresolved_dependency',
        nodeId: agentStep.id,
        message: '智能体模型尚未固定到可运行版本。',
        reason: 'model_required'
      })
    );

    agentStep.config.agentStep.modelDependencyId = 'model-primary';
    spec.dependencyRequirements.push({
      id: 'model-primary',
      kind: 'model',
      revisionDigest: `sha256:${'1'.repeat(64)}`
    });
    expect(
      validateAgentSpecDraft(spec).issues.some(
        ({ nodeId, path }) => nodeId === agentStep.id && path.endsWith('.config.agentStep.tools')
      )
    ).toBe(false);

    agentStep.config.agentStep.tools = [
      {
        pluginBindingId: 'search',
        operation: 'invoke',
        description: '在已授权资料源中查找完成任务所需的信息。'
      }
    ];
    spec.pluginBindings.push({
      id: 'search',
      pluginDependencyId: 'cap-search',
      operations: ['invoke']
    });
    spec.dependencyRequirements.push({
      id: 'cap-search',
      kind: 'plugin',
      revisionDigest: `sha256:${'2'.repeat(64)}`
    });
    agentStep.inputs = [];
    expect(validateAgentSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: agentStep.id,
        message: '智能体执行节点必须使用一个模型请求输入和一个模型响应输出。',
        reason: 'input_contract_invalid'
      })
    );

    agentStep.inputs = canonicalInputs;
    agentStep.config.agentStep.instructions = ' ';
    expect(validateAgentSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: agentStep.id,
        message: '请说明智能体要完成的任务、边界和完成标准。',
        reason: 'instructions_required'
      })
    );

    agentStep.config.agentStep.instructions = '必要时检索资料，并给出可核验的结论。';
    expect(
      validateAgentSpecDraft(spec).issues.filter(
        ({ code, nodeId }) =>
          nodeId === agentStep.id &&
          (code === 'unresolved_dependency' || code === 'configuration_mismatch')
      )
    ).toEqual([]);
  });

  it('reports every required AgentStep field while keeping plugins optional', () => {
    const spec = runnableAgentTestSpec('agent-step-complete-checklist');
    const agentStep = spec.graph.nodes.find(({ kind }) => kind === 'AgentStep');
    if (agentStep?.kind !== 'AgentStep') throw new Error('fixture requires AgentStep');
    agentStep.config.agentStep.modelDependencyId = 'model-unresolved';
    agentStep.config.agentStep.instructions = ' ';
    agentStep.inputs = [];
    spec.dependencyRequirements = [];

    const necessities = validateAgentSpecDraft(spec)
      .issues.filter(({ nodeId }) => nodeId === agentStep.id)
      .map(({ reason, path }) => ({ reason, path }));

    expect(necessities).toEqual(
      expect.arrayContaining([
        {
          reason: 'model_required',
          path: 'graph.nodes[1].config.agentStep.modelDependencyId'
        },
        {
          reason: 'instructions_required',
          path: 'graph.nodes[1].config.agentStep.instructions'
        },
        {
          reason: 'input_contract_invalid',
          path: 'graph.nodes[1]'
        }
      ])
    );
    expect(necessities.some(({ path }) => path.endsWith('.config.agentStep.tools'))).toBe(false);
  });

  it('blocks a plugin operation that is not allowed by its pinned binding', () => {
    const spec = testSpec('plugin-operation-validation');
    const plugin = createCatalogNode('PluginCall', 'plugin-call');
    if (plugin.kind !== 'PluginCall') throw new Error('fixture requires PluginCall');
    plugin.config.pluginCall = {
      pluginBindingId: 'plugin-search',
      operation: 'summarize'
    };
    spec.graph.nodes.push(plugin);
    spec.pluginBindings.push({
      id: 'plugin-search',
      pluginDependencyId: 'search',
      operations: ['search']
    });
    spec.dependencyRequirements.push({
      id: 'search',
      kind: 'plugin',
      revisionDigest: `sha256:${'3'.repeat(64)}`
    });

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'unresolved_dependency',
        nodeId: plugin.id,
        path: 'graph.nodes[2].config.pluginCall.operation',
        reason: 'plugin_operation_unavailable',
        message: '操作 “summarize” 不在所选插件的可用范围内。'
      })
    );
  });

  it('locates a broken connection through whichever endpoint still exists', () => {
    const spec = testSpec('issue-location');
    const issue = {
      code: 'missing_node',
      severity: 'error',
      path: 'graph.controlEdges[0]',
      message: '连线引用了不存在的节点。',
      nodeId: 'removed-node',
      edgeIndex: 0
    } as const;

    expect(workflowIssueTargetNodeId(spec, issue)).toBe('start');

    spec.graph.controlEdges[0]!.from.nodeId = 'removed-node';
    expect(workflowIssueTargetNodeId(spec, issue)).toBe('end');
    expect(workflowIssueTargetNodeId(spec, { ...issue, edgeIndex: 99 })).toBeUndefined();
  });

  it('only offers automatic removal for structurally unusable connections', () => {
    const issue = {
      severity: 'error',
      path: 'graph.controlEdges[0]',
      message: '连线无效。',
      edgeIndex: 0
    } as const;

    expect(isRemovableWorkflowEdgeIssue({ ...issue, code: 'duplicate_edge' })).toBe(true);
    expect(isRemovableWorkflowEdgeIssue({ ...issue, code: 'missing_node' })).toBe(true);
    expect(isRemovableWorkflowEdgeIssue({ ...issue, code: 'invalid_control_port' })).toBe(true);
    expect(isRemovableWorkflowEdgeIssue({ ...issue, code: 'incomplete_control_flow' })).toBe(false);
    expect(
      isRemovableWorkflowEdgeIssue({
        ...issue,
        code: 'missing_node',
        edgeIndex: undefined
      })
    ).toBe(false);
  });

  it('requires a reciprocal structured source and Join relationship', () => {
    const spec = testSpec('parallel-validation');
    const parallel = createCatalogNode('Parallel', 'parallel-work');
    const join = createCatalogNode('Join', 'join-work');
    if (parallel.kind === 'Parallel') {
      parallel.config.parallel.branches = ['research', 'review'];
    }
    spec.graph.nodes.push(parallel, join);

    expect(
      validateWorkflowSpecDraft(spec)
        .issues.filter(({ code }) => code === 'unresolved_dependency')
        .map(({ message }) => message)
    ).toEqual(
      expect.arrayContaining(['请选择一个可用的汇聚节点。', '请选择一个有分支出口的来源节点。'])
    );

    const paired = bindWorkflowStructuredJoin(spec, {
      sourceNodeId: 'parallel-work',
      joinNodeId: 'join-work'
    });
    expect(
      validateWorkflowSpecDraft(paired).issues.filter(
        ({ code, nodeId }) =>
          code === 'unresolved_dependency' && (nodeId === 'parallel-work' || nodeId === 'join-work')
      )
    ).toEqual([]);
  });

  it('accepts exclusive Join sources and requires any-branch completion', () => {
    const conditionSpec = testSpec('condition-join-validation');
    conditionSpec.graph.nodes.push(
      createCatalogNode('Condition', 'decision'),
      createCatalogNode('Join', 'decision-join')
    );
    const conditionPaired = bindWorkflowStructuredJoin(conditionSpec, {
      sourceNodeId: 'decision',
      joinNodeId: 'decision-join'
    });
    expect(
      validateWorkflowSpecDraft(conditionPaired).issues.filter(
        ({ code, nodeId }) => code === 'unresolved_dependency' && nodeId === 'decision-join'
      )
    ).toEqual([]);

    const invalidMode = structuredClone(conditionPaired);
    const join = invalidMode.graph.nodes.find(({ id }) => id === 'decision-join');
    if (join?.kind !== 'Join') throw new Error('fixture requires Join');
    join.config.join.mode = 'all';
    expect(validateWorkflowSpecDraft(invalidMode).issues).toContainEqual(
      expect.objectContaining({
        code: 'unresolved_dependency',
        nodeId: 'decision-join',
        message: '互斥分支需要在任一分支完成后汇聚。'
      })
    );
  });

  it.each(['Wait', 'HumanApproval', 'EventReceive'] as const)(
    'accepts %s as a success-timeout Join source',
    (kind) => {
      const spec = testSpec(`${kind.toLowerCase()}-join-validation`);
      spec.graph.nodes.push(
        createCatalogNode(kind, 'timed-step'),
        createCatalogNode('Join', 'timed-step-join')
      );
      const paired = bindWorkflowStructuredJoin(spec, {
        sourceNodeId: 'timed-step',
        joinNodeId: 'timed-step-join'
      });

      expect(
        validateWorkflowSpecDraft(paired).issues.filter(
          ({ code, nodeId }) => code === 'unresolved_dependency' && nodeId === 'timed-step-join'
        )
      ).toEqual([]);
    }
  );

  it('reports an empty decision before the draft reaches backend validation', () => {
    const spec = testSpec('empty-decision-validation');
    const condition = createCatalogNode('Condition', 'decision');
    if (condition.kind !== 'Condition') throw new Error('fixture requires Condition');
    condition.config.condition.branches = [];
    spec.graph.nodes.push(condition);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: 'decision',
        message: '条件节点至少需要一个判断分支。'
      })
    );
  });

  it.each([
    {
      kind: 'Condition',
      id: 'decision',
      path: 'graph.nodes[2].config.condition.branches[0].predicate',
      message: '请为条件分支“if”设置判断条件。'
    },
    {
      kind: 'Router',
      id: 'router',
      path: 'graph.nodes[2].config.router.routes[0].predicate',
      message: '请为路由分支“route-1”设置判断条件。'
    }
  ] as const)(
    'does not let a new $kind silently fall through its placeholder rule',
    ({ kind, id, path, message }) => {
      const spec = testSpec(`placeholder-${kind.toLowerCase()}-validation`);
      const decision = createCatalogNode(kind, id);
      spec.graph.nodes.push(decision);

      expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
        expect.objectContaining({
          code: 'configuration_mismatch',
          nodeId: id,
          path,
          message,
          reason: 'decision_predicate_required'
        })
      );

      if (decision.kind === 'Condition') {
        decision.config.condition.branches[0]!.predicate = {
          kind: 'literal',
          literal: { value: { kind: 'boolean', boolean: true } }
        };
      } else if (decision.kind === 'Router') {
        decision.config.router.routes[0]!.predicate = {
          kind: 'compare',
          compare: {
            operator: 'eq',
            left: { kind: 'ref', ref: { reference: 'start.request.question' } },
            right: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: '人工处理' } }
            }
          }
        };
      }

      expect(
        validateWorkflowSpecDraft(spec).issues.filter(
          ({ nodeId, reason }) => nodeId === id && reason === 'decision_predicate_required'
        )
      ).toEqual([]);
    }
  );

  it('requires a real collection before a loop can silently complete with zero iterations', () => {
    const spec = testSpec('loop-collection-validation');
    const loop = createCatalogNode('Loop', 'loop');
    if (loop.kind !== 'Loop') throw new Error('fixture requires Loop');
    spec.graph.nodes.push(loop);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: 'loop',
        path: 'graph.nodes[2].config.loop.collection',
        message: '请选择要逐项处理的上游数组，或填写至少一项固定数据。',
        reason: 'loop_collection_required'
      })
    );

    loop.config.loop.collection = {
      kind: 'array',
      array: {
        items: [
          {
            kind: 'literal',
            literal: { value: { kind: 'string', string: '第一项' } }
          }
        ]
      }
    };

    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ nodeId, reason }) => nodeId === 'loop' && reason === 'loop_collection_required'
      )
    ).toEqual([]);

    loop.config.loop.collection = {
      kind: 'literal',
      literal: { value: { kind: 'string', string: '不是数组' } }
    };
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'type_mismatch',
        nodeId: 'loop',
        path: 'graph.nodes[2].config.loop.collection',
        message: '循环需要一个数组作为待处理数据。',
        reason: 'loop_collection_invalid'
      })
    );
  });

  it('shapes loop aggregation outputs by the declared mode', () => {
    const scalarSchema = (type: 'string' | 'integer'): ValueSchema => ({
      type,
      enum: [],
      properties: [],
      required: []
    });
    const buildLoopGraph = (
      mode: LoopAggregation['mode'],
      bodySchemaRef: string,
      loopOutputSchemaRef: string
    ) => {
      const spec = testSpec('loop-aggregation-mode-validation');
      spec.graph.schemas.push(
        {
          name: 'Texts',
          schema: {
            type: 'array',
            enum: [],
            properties: [],
            required: [],
            items: scalarSchema('string')
          }
        },
        { name: 'Count', schema: scalarSchema('integer') }
      );
      const loop = createCatalogNode('Loop', 'loop');
      const work = createCatalogNode('Transform', 'work');
      if (loop.kind !== 'Loop' || work.kind !== 'Transform') {
        throw new Error('fixture requires Loop and Transform');
      }
      loop.config.loop.collection = {
        kind: 'array',
        array: { items: [{ kind: 'literal', literal: { value: { kind: 'string', string: 'A' } } }] }
      };
      loop.outputs = [{ name: 'results', schemaRef: loopOutputSchemaRef }];
      loop.config.loop.aggregations = [
        { outputName: 'results', mode, sourceReference: 'work.result' }
      ];
      work.outputs = [{ name: 'result', schemaRef: bodySchemaRef }];
      if (bodySchemaRef === '#/schemas/Count') {
        work.config.transform.expression = {
          kind: 'literal',
          literal: { value: { kind: 'integer', integer: 1 } }
        };
      }
      spec.graph.nodes.push(loop, work);
      spec.graph.controlEdges = [
        { from: { nodeId: 'start', port: 'success' }, to: { nodeId: 'loop', port: 'control' } },
        { from: { nodeId: 'loop', port: 'body' }, to: { nodeId: 'work', port: 'control' } },
        { from: { nodeId: 'work', port: 'success' }, to: { nodeId: 'loop', port: 'continue' } },
        { from: { nodeId: 'loop', port: 'done' }, to: { nodeId: 'end', port: 'control' } }
      ];
      return spec;
    };
    const aggregationIssues = (spec: ReturnType<typeof buildLoopGraph>) =>
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ nodeId, reason }) => nodeId === 'loop' && reason === 'loop_aggregation_schema_invalid'
      );

    expect(aggregationIssues(buildLoopGraph('join', '#/schemas/Text', '#/schemas/Text'))).toEqual(
      []
    );
    expect(
      aggregationIssues(buildLoopGraph('join', '#/schemas/Text', '#/schemas/Texts'))
    ).toContainEqual(
      expect.objectContaining({
        message: '「拼接为文本」聚合需要文本类型的来源输出与聚合输出。'
      })
    );
    expect(aggregationIssues(buildLoopGraph('sum', '#/schemas/Count', '#/schemas/Count'))).toEqual(
      []
    );
    expect(
      aggregationIssues(buildLoopGraph('sum', '#/schemas/Text', '#/schemas/Count'))
    ).toContainEqual(
      expect.objectContaining({
        message: '「求和」聚合需要数字类型的来源输出与聚合输出。'
      })
    );
    expect(aggregationIssues(buildLoopGraph('last', '#/schemas/Text', '#/schemas/Text'))).toEqual(
      []
    );
    expect(
      aggregationIssues(buildLoopGraph('last', '#/schemas/Count', '#/schemas/Text'))
    ).toContainEqual(
      expect.objectContaining({
        message: '「取末次值」聚合的输出需与来源输出使用同一数据结构。'
      })
    );
  });

  it('requires a real collection before a batch can silently complete with zero chunks', () => {
    const spec = testSpec('batch-collection-validation');
    const batch = createCatalogNode('Batch', 'batch');
    if (batch.kind !== 'Batch') throw new Error('fixture requires Batch');
    spec.graph.nodes.push(batch);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: 'batch',
        path: 'graph.nodes[2].config.batch.collection',
        message: '请选择要分批处理的上游数组，或填写至少一项固定数据。',
        reason: 'batch_collection_required'
      })
    );

    batch.config.batch.collection = {
      kind: 'array',
      array: {
        items: [{ kind: 'literal', literal: { value: { kind: 'string', string: '第一项' } } }]
      }
    };
    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ nodeId, reason }) => nodeId === 'batch' && reason === 'batch_collection_required'
      )
    ).toEqual([]);

    batch.config.batch.collection = {
      kind: 'literal',
      literal: { value: { kind: 'string', string: '不是数组' } }
    };
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'type_mismatch',
        nodeId: 'batch',
        path: 'graph.nodes[2].config.batch.collection',
        message: '批量需要一个数组作为待处理数据。',
        reason: 'batch_collection_invalid'
      })
    );
  });

  it('shapes batch aggregation outputs by the declared mode including array concat', () => {
    const scalarSchema = (type: 'string' | 'integer'): ValueSchema => ({
      type,
      enum: [],
      properties: [],
      required: []
    });
    const buildBatchGraph = (
      mode: LoopAggregation['mode'],
      bodySchemaRef: string,
      batchOutputSchemaRef: string
    ) => {
      const spec = testSpec('batch-aggregation-mode-validation');
      spec.graph.schemas.push(
        {
          name: 'Texts',
          schema: {
            type: 'array',
            enum: [],
            properties: [],
            required: [],
            items: scalarSchema('string')
          }
        },
        { name: 'Count', schema: scalarSchema('integer') }
      );
      const batch = createCatalogNode('Batch', 'batch');
      const work = createCatalogNode('Transform', 'work');
      if (batch.kind !== 'Batch' || work.kind !== 'Transform') {
        throw new Error('fixture requires Batch and Transform');
      }
      batch.config.batch.collection = {
        kind: 'array',
        array: { items: [{ kind: 'literal', literal: { value: { kind: 'string', string: 'A' } } }] }
      };
      batch.outputs = [{ name: 'chunks', schemaRef: batchOutputSchemaRef }];
      batch.config.batch.aggregations = [
        { outputName: 'chunks', mode, sourceReference: 'work.result' }
      ];
      work.outputs = [{ name: 'result', schemaRef: bodySchemaRef }];
      spec.graph.nodes.push(batch, work);
      spec.graph.controlEdges = [
        { from: { nodeId: 'start', port: 'success' }, to: { nodeId: 'batch', port: 'control' } },
        { from: { nodeId: 'batch', port: 'body' }, to: { nodeId: 'work', port: 'control' } },
        { from: { nodeId: 'work', port: 'success' }, to: { nodeId: 'batch', port: 'continue' } },
        { from: { nodeId: 'batch', port: 'done' }, to: { nodeId: 'end', port: 'control' } }
      ];
      return spec;
    };
    const aggregationIssues = (spec: ReturnType<typeof buildBatchGraph>) =>
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ nodeId, reason }) => nodeId === 'batch' && reason === 'batch_aggregation_schema_invalid'
      );

    // concat joins per-chunk arrays in order into one array of the same items.
    expect(
      aggregationIssues(buildBatchGraph('concat', '#/schemas/Texts', '#/schemas/Texts'))
    ).toEqual([]);
    expect(
      aggregationIssues(buildBatchGraph('concat', '#/schemas/Count', '#/schemas/Texts'))
    ).toContainEqual(
      expect.objectContaining({
        message: '「合并数组」聚合需要数组类型的来源输出与同元素的数组输出。'
      })
    );
    expect(
      aggregationIssues(buildBatchGraph('concat', '#/schemas/Texts', '#/schemas/Count'))
    ).toContainEqual(
      expect.objectContaining({
        message: '「合并数组」聚合需要数组类型的来源输出与同元素的数组输出。'
      })
    );
    expect(
      aggregationIssues(buildBatchGraph('last', '#/schemas/Count', '#/schemas/Count'))
    ).toEqual([]);

    // Declared outputs and aggregations stay paired like Loop.
    const unpaired = buildBatchGraph('last', '#/schemas/Count', '#/schemas/Count');
    unpaired.graph.nodes[2]!.outputs.push({ name: 'extra', schemaRef: '#/schemas/Count' });
    expect(validateWorkflowSpecDraft(unpaired).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: 'batch',
        path: 'graph.nodes[2]',
        message: '批量聚合必须与数据输出一一对应。'
      })
    );
  });

  it('keeps the skip-current-iteration node pinned to the owning loop continuation', () => {
    const spec = testSpec('continue-placement-validation');
    const loop = createCatalogNode('Loop', 'loop');
    const skip = createCatalogNode('Continue', 'skip');
    if (loop.kind !== 'Loop' || skip.kind !== 'Continue') {
      throw new Error('fixture requires Loop and Continue');
    }
    loop.config.loop.collection = {
      kind: 'array',
      array: {
        items: [{ kind: 'literal', literal: { value: { kind: 'string', string: 'A' } } }]
      }
    };
    spec.graph.nodes = spec.graph.nodes.filter((node) => node.id !== 'compose-answer');
    spec.graph.nodes.push(loop, skip);
    spec.graph.controlEdges = [
      { from: { nodeId: 'start', port: 'success' }, to: { nodeId: 'loop', port: 'control' } },
      { from: { nodeId: 'loop', port: 'body' }, to: { nodeId: 'skip', port: 'control' } },
      { from: { nodeId: 'skip', port: 'success' }, to: { nodeId: 'loop', port: 'continue' } },
      { from: { nodeId: 'loop', port: 'done' }, to: { nodeId: 'end', port: 'control' } }
    ];

    expect(
      validateWorkflowSpecDraft(spec).issues.filter(({ nodeId }) => nodeId === 'skip')
    ).toEqual([]);

    spec.graph.controlEdges[2] = {
      from: { nodeId: 'skip', port: 'success' },
      to: { nodeId: 'end', port: 'control' }
    };
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'variable_out_of_scope',
        nodeId: 'skip',
        path: 'graph.nodes[3].controlOutputs.success',
        message: '「跳过本轮」的唯一出线必须接回所在循环的「继续」入口。'
      })
    );

    const outside = testSpec('continue-outside-loop');
    const loose = createCatalogNode('Continue', 'skip');
    if (loose.kind !== 'Continue') throw new Error('fixture requires Continue');
    outside.graph.nodes = outside.graph.nodes.filter((node) => node.id !== 'compose-answer');
    outside.graph.nodes.push(loose);
    outside.graph.controlEdges = [
      { from: { nodeId: 'start', port: 'success' }, to: { nodeId: 'skip', port: 'control' } },
      { from: { nodeId: 'skip', port: 'success' }, to: { nodeId: 'end', port: 'control' } }
    ];
    expect(validateWorkflowSpecDraft(outside).issues).toContainEqual(
      expect.objectContaining({
        code: 'variable_out_of_scope',
        nodeId: 'skip',
        path: 'graph.nodes[2]',
        message: '「跳过本轮」必须放在某个循环的循环体内部。'
      })
    );
  });

  it('requires model tool calls before a tool loop can finish without doing work', () => {
    const spec = testSpec('tool-loop-calls-required');
    const toolLoop = createCatalogNode('ToolLoop', 'tool-loop');
    spec.graph.nodes.push(toolLoop);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'expression_invalid',
        nodeId: 'tool-loop',
        path: 'graph.nodes[2].config.toolLoop.toolCalls',
        message: '请选择循环体内模型节点输出的工具调用变量。',
        reason: 'tool_loop_calls_required'
      })
    );
  });

  it('uses executable session-memory contracts and requires meaningful user input', () => {
    const spec = testSpec('memory-contract-validation');
    const memoryRead = createCatalogNode('MemoryRead', 'memory-read');
    const memoryWrite = createCatalogNode('MemoryWrite', 'memory-write');
    spec.graph.nodes.push(memoryRead, memoryWrite);

    expect(
      validateWorkflowSpecDraft(spec).issues.map(({ nodeId, message, reason }) => ({
        nodeId,
        message,
        reason
      }))
    ).toEqual(
      expect.arrayContaining([
        {
          nodeId: 'memory-read',
          message: '请填写记忆查询内容，或选择一个上游文本变量。',
          reason: 'memory_query_required'
        },
        {
          nodeId: 'memory-write',
          message: '请填写要写入的记忆内容，或选择一个上游文本变量。',
          reason: 'memory_content_required'
        }
      ])
    );

    const readQuery = memoryRead.inputs[0]?.expression;
    const writeMessage = memoryWrite.inputs[0]?.expression;
    if (readQuery?.kind !== 'object' || writeMessage?.kind !== 'object') {
      throw new Error('memory request fixtures must be object expressions');
    }
    readQuery.object.fields.find(({ name }) => name === 'query')!.value = {
      kind: 'literal',
      literal: { value: { kind: 'string', string: '用户偏好' } }
    };
    writeMessage.object.fields.find(({ name }) => name === 'content')!.value = {
      kind: 'ref',
      ref: { reference: 'start.request.question' }
    };

    expect(
      validateWorkflowSpecDraft(spec).issues.some(
        ({ code, nodeId }) =>
          (code === 'configuration_mismatch' || code === 'type_mismatch') &&
          (nodeId === 'memory-read' || nodeId === 'memory-write')
      )
    ).toBe(false);
  });

  it('requires a resolved knowledge plugin for knowledge retrieval', () => {
    const spec = testSpec('knowledge-query-validation');
    const knowledge = createCatalogNode('KnowledgeRetrieve', 'knowledge');
    spec.graph.nodes.push(knowledge);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'unresolved_dependency',
        nodeId: knowledge.id,
        path: 'graph.nodes[2].config.knowledgeRetrieve.pluginBindingId',
        message: '知识插件绑定 “knowledge-unresolved” 尚未解析。',
        reason: 'knowledge_source_required'
      })
    );
  });

  it('requires a query input for knowledge retrieval', () => {
    const spec = testSpec('knowledge-query-input-validation');
    const knowledge = createCatalogNode('KnowledgeRetrieve', 'knowledge');
    spec.graph.nodes.push(knowledge);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: knowledge.id,
        path: 'graph.nodes[2].inputs[0].expression',
        message: '请选择要检索的上游内容，或填写固定检索文本。',
        reason: 'knowledge_query_required'
      })
    );

    knowledge.inputs[0]!.expression = {
      kind: 'ref',
      ref: { reference: 'start.request.question' }
    };

    expect(
      validateWorkflowSpecDraft(spec).issues.some(
        ({ nodeId, reason }) => nodeId === knowledge.id && reason === 'knowledge_query_required'
      )
    ).toBe(false);
  });

  it('enforces the fixed content contract on message reply nodes', () => {
    const spec = testSpec('message-reply-validation');
    const reply = createCatalogNode('MessageReply', 'reply');
    spec.graph.nodes.push(reply);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: reply.id,
        path: 'graph.nodes[2].inputs[0].expression',
        message: '请选择要回复的上游内容，或填写固定回复文本。',
        reason: 'message_reply_content_required'
      })
    );

    reply.inputs[0]!.expression = {
      kind: 'ref',
      ref: { reference: 'start.request.question' }
    };

    expect(
      validateWorkflowSpecDraft(spec).issues.some(
        ({ nodeId, reason }) => nodeId === reply.id && reason === 'message_reply_content_required'
      )
    ).toBe(false);

    reply.inputs[0] = {
      name: 'message',
      schemaRef: '#/schemas/Text',
      expression: {
        kind: 'literal',
        literal: { value: { kind: 'string', string: '已收到' } }
      }
    };
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: reply.id,
        path: 'graph.nodes[2]',
        reason: 'message_reply_contract_required'
      })
    );
  });

  it('enforces the question text and option bounds on question nodes', () => {
    const spec = testSpec('question-validation');
    const question = createCatalogNode('Question', 'ask');
    spec.graph.nodes.push(question);

    // The draft factory ships an empty literal question: that must be flagged.
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'unresolved_dependency',
        nodeId: question.id,
        reason: 'question_text_required',
        message: '请填写要向执行发起人提出的问题。'
      })
    );

    question.config.question.question = {
      kind: 'literal',
      literal: { value: { kind: 'string', string: '下一步怎么做？' } }
    };
    question.config.question.options = ['继续', '停止'];
    expect(
      validateWorkflowSpecDraft(spec).issues.some(
        ({ nodeId, reason }) => nodeId === question.id && reason === 'question_text_required'
      )
    ).toBe(false);

    question.config.question.options = Array.from({ length: 11 }, (_, index) => `选项${index}`);
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        nodeId: question.id,
        message: '选项最多 10 个。'
      })
    );
  });

  it('rejects data outputs on control nodes and unresolved event references', () => {
    const spec = testSpec('control-contract-validation');
    const approval = createCatalogNode('HumanApproval', 'approval');
    approval.outputs.push({ name: 'result', schemaRef: '#/schemas/Response' });
    spec.graph.nodes.push(approval, createCatalogNode('EventReceive', 'event'));

    const issues = validateWorkflowSpecDraft(spec).issues;
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: 'approval',
        message: '这个控制节点不能声明数据输出。'
      })
    );
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'unresolved_dependency',
        nodeId: 'event',
        message: '请填写要接收的事件类型。'
      })
    );
  });

  it('validates extension requests against their declared schema, not connection field presets', () => {
    const spec = testSpec('extension-contract');
    const node = createCatalogNode('DocumentOperation', 'office');
    node.config.enterpriseAction = {
      setupMode: 'extension',
      pluginBindingId: 'plugin-unresolved',
      operation: 'create'
    };
    node.inputs[0]!.expression = { kind: 'ref', ref: { reference: 'start.request' } };
    spec.graph.nodes.push(node);
    expect(
      validateWorkflowSpecDraft(spec).issues.some(
        ({ reason }) => reason === 'enterprise_input_required'
      )
    ).toBe(false);
    node.inputs[0]!.schemaRef = '#/schemas/Response';
    node.inputs[0]!.expression = {
      kind: 'object',
      object: {
        fields: [
          {
            name: 'unexpected',
            value: { kind: 'literal', literal: { value: { kind: 'string', string: 'value' } } }
          }
        ]
      }
    };
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({ nodeId: node.id, code: 'type_mismatch' })
    );
    node.inputs = [];
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        nodeId: node.id,
        reason: 'enterprise_input_required',
        message: '请配置插件操作的请求输入。'
      })
    );
  });

  it('points enterprise business data and approval assignees back to their node controls', () => {
    const spec = testSpec('business-node-required-inputs');
    const email = createCatalogNode('SendEmail', 'send-email');
    email.config.enterpriseAction.connectionId = 'office-mail';
    const approval = createCatalogNode('HumanApproval', 'approval');
    spec.graph.nodes.push(email, approval);

    const issues = validateWorkflowSpecDraft(spec).issues;
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: email.id,
          reason: 'enterprise_input_required',
          message: '请配置收件人、主题和邮件正文。'
        }),
        expect.objectContaining({
          nodeId: approval.id,
          reason: 'approval_approver_required',
          message: '请从通讯录中至少选择一位审批人。'
        })
      ])
    );

    email.inputs[0]!.expression = {
      kind: 'object',
      object: {
        fields: [
          {
            name: 'to',
            value: {
              kind: 'array',
              array: {
                items: [
                  {
                    kind: 'literal',
                    literal: { value: { kind: 'string', string: 'owner@example.com' } }
                  }
                ]
              }
            }
          },
          {
            name: 'subject',
            value: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: '审批结果' } }
            }
          },
          {
            name: 'body',
            value: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: '流程已经完成。' } }
            }
          }
        ]
      }
    };
    approval.config.humanApproval.approverUserIds = ['user-1'];

    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ nodeId, reason }) =>
          (nodeId === email.id && reason === 'enterprise_input_required') ||
          (nodeId === approval.id && reason === 'approval_approver_required')
      )
    ).toEqual([]);
  });

  it('reports invalid wait, event and artifact settings before save', () => {
    const spec = testSpec('configuration-validation');
    const wait = createCatalogNode('Wait', 'wait');
    const event = createCatalogNode('EventReceive', 'event');
    const artifact = createCatalogNode('ArtifactExecution', 'artifact');
    if (wait.kind === 'Wait') {
      wait.config.wait.durationSeconds = 120;
      wait.config.wait.timeoutSeconds = 60;
    }
    if (event.kind === 'EventReceive') {
      event.config.eventReceive.eventType = 'Order.Paid';
    }
    if (artifact.kind === 'ArtifactExecution') {
      artifact.config.artifactExecution.serviceName = 'API Service';
      artifact.config.artifactExecution.configuration = [
        {
          name: 'API_TOKEN',
          value: {
            kind: 'literal',
            literal: { value: { kind: 'string', string: 'plain-text' } }
          }
        }
      ];
    }
    spec.graph.nodes.push(wait, event, artifact);

    const issues = validateWorkflowSpecDraft(spec).issues.filter(
      ({ code }) => code === 'configuration_mismatch'
    );
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'wait',
          message: '等待时长不能超过最长等待时间。'
        }),
        expect.objectContaining({
          nodeId: 'event',
          message: '事件类型只能使用小写字母、数字、- 或 _，并设置有效等待时间。'
        }),
        expect.objectContaining({
          nodeId: 'artifact',
          message: '执行服务名称只能使用小写字母、数字、- 或 _。'
        })
      ])
    );
  });

  it('blocks legacy canvas nodes that the runtime cannot execute directly', () => {
    const spec = testSpec('unsupported-node-validation');
    spec.graph.nodes.push(
      createCatalogNode('Schedule', 'schedule'),
      createCatalogNode('Compensate', 'compensate')
    );

    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ code, nodeId }) =>
          code === 'configuration_mismatch' && (nodeId === 'schedule' || nodeId === 'compensate')
      )
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'schedule',
          message: '当前运行时暂不支持定时触发，请移除此节点后再生成可运行版本。'
        }),
        expect.objectContaining({
          nodeId: 'compensate',
          message: '当前运行时暂不支持直接执行补偿节点。'
        })
      ])
    );
  });

  it('requires loop and join data outputs to have matching configuration', () => {
    const spec = testSpec('structured-output-validation');
    const loop = createCatalogNode('Loop', 'loop');
    const join = createCatalogNode('Join', 'join');
    loop.outputs.push({ name: 'items', schemaRef: '#/schemas/Response' });
    join.outputs.push({ name: 'merged', schemaRef: '#/schemas/Response' });
    spec.graph.nodes.push(loop, join);

    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ code, nodeId }) =>
          code === 'configuration_mismatch' && (nodeId === 'loop' || nodeId === 'join')
      )
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'loop',
          message: '循环聚合必须与数据输出一一对应。'
        }),
        expect.objectContaining({
          nodeId: 'join',
          message: '汇聚规则必须与数据输出一一对应。'
        })
      ])
    );
  });

  it('targets an unfinished Join merge source without requiring an empty reference', () => {
    const spec = testSpec('join-source-placeholder-validation');
    const join = createCatalogNode('Join', 'join');
    join.config.join.branches = ['if'];
    join.config.join.merges = [
      {
        outputName: 'merged',
        strategy: 'select',
        sources: [{ branch: 'if', sourceReference: JOIN_SOURCE_UNRESOLVED_REFERENCE }]
      }
    ];
    join.outputs = [{ name: 'merged', schemaRef: '#/schemas/Response' }];
    spec.graph.nodes.push(join);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        nodeId: 'join',
        path: 'graph.nodes[2].config.join.merges[0].sources[0].sourceReference',
        code: 'configuration_mismatch',
        reason: 'join_merge_source_required'
      })
    );
  });

  it('requires an intentional transform mapping and checks its output shape', () => {
    const spec = testSpec('transform-default-validation');
    const transform = createCatalogNode('Transform', 'transform');
    if (transform.kind !== 'Transform') throw new Error('fixture requires Transform');
    spec.graph.nodes.push(transform);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: 'transform',
        path: 'graph.nodes[2].config.transform.expression',
        reason: 'transform_expression_required'
      })
    );

    transform.config.transform.expression = {
      kind: 'object',
      object: {
        fields: [
          {
            name: 'answer',
            value: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: '固定结果' } }
            }
          }
        ]
      }
    };
    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ nodeId, reason }) =>
          nodeId === 'transform' &&
          (reason === 'transform_expression_required' || reason === 'transform_output_invalid')
      )
    ).toEqual([]);

    transform.config.transform.expression = {
      kind: 'literal',
      literal: { value: { kind: 'string', string: '不是响应对象' } }
    };
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'type_mismatch',
        nodeId: 'transform',
        path: 'graph.nodes[2].config.transform.expression',
        message: '转换结果与节点声明的输出数据结构不一致。',
        reason: 'transform_output_invalid'
      })
    );
  });

  it('shapes text and json value operations against their declared contracts', () => {
    const draft = testSpec('value-operation-validation');
    draft.graph.nodes.push(
      createCatalogNode('Text', 'normalize'),
      createCatalogNode('Json', 'encode')
    );
    const spec = ensureWorkflowRuntimeSchemas(draft);
    const text = spec.graph.nodes.find(({ id }) => id === 'normalize');
    const json = spec.graph.nodes.find(({ id }) => id === 'encode');
    if (text?.kind !== 'Text' || json?.kind !== 'Json') {
      throw new Error('fixture requires Text and Json nodes');
    }
    const textIssues = (...reasons: string[]) =>
      validateWorkflowSpecDraft(spec)
        .issues.filter(({ nodeId }) => nodeId === 'normalize' || nodeId === 'encode')
        .filter(({ reason }) => reason !== undefined && reasons.includes(reason));

    expect(textIssues('text_input_required', 'json_input_required')).toEqual([
      expect.objectContaining({ nodeId: 'normalize', reason: 'text_input_required' }),
      expect.objectContaining({ nodeId: 'encode', reason: 'json_input_required' })
    ]);

    const literalInput = (value: string) =>
      ({ kind: 'literal', literal: { value: { kind: 'string', string: value } } }) as const;
    text.config.text.input = literalInput('  ticket-42  ');
    json.config.json.input = literalInput('{"answer":"ok"}');
    expect(
      textIssues(
        'text_input_required',
        'text_input_invalid',
        'text_args_invalid',
        'text_output_invalid',
        'json_input_required',
        'json_input_invalid',
        'json_output_invalid',
        'json_schema_invalid'
      )
    ).toEqual([]);

    text.config.text.op = 'split';
    text.config.text.separator = ',';
    expect(textIssues('text_output_invalid')).toEqual([
      expect.objectContaining({ nodeId: 'normalize', reason: 'text_output_invalid' })
    ]);

    text.config.text.op = 'join';
    delete text.config.text.separator;
    expect(textIssues('text_input_invalid')).toEqual([
      expect.objectContaining({ nodeId: 'normalize', reason: 'text_input_invalid' })
    ]);

    text.config.text.op = 'upper';
    text.config.text.separator = ',';
    expect(textIssues('text_args_invalid')).toEqual([
      expect.objectContaining({ nodeId: 'normalize', reason: 'text_args_invalid' })
    ]);
    text.config.text.op = 'trim';
    delete text.config.text.separator;

    json.config.json.schema = { type: 'integer', properties: [], required: [], enum: [] };
    expect(textIssues('json_schema_invalid')).toEqual([
      expect.objectContaining({ nodeId: 'encode', reason: 'json_schema_invalid' })
    ]);
    json.config.json.op = 'stringify';
    delete json.config.json.schema;
    expect(textIssues('json_output_invalid')).toEqual([
      expect.objectContaining({ nodeId: 'encode', reason: 'json_output_invalid' })
    ]);
  });

  it('requires a meaningful final output instead of publishing an empty answer', () => {
    const spec = testSpec('output-result-validation');
    const output = createCatalogNode('Output', 'output');
    if (output.kind !== 'Output') throw new Error('fixture requires Output');
    spec.graph.nodes.push(output);

    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: 'output',
        path: 'graph.nodes[2].inputs[0].expression',
        message: '请选择要返回的上游内容，或填写固定结果。',
        reason: 'output_result_required'
      })
    );

    output.inputs[0]!.expression = {
      kind: 'object',
      object: {
        fields: [
          {
            name: 'answer',
            value: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: '固定回答' } }
            }
          }
        ]
      }
    };
    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ nodeId, reason }) => nodeId === 'output' && reason === 'output_result_required'
      )
    ).toEqual([]);
  });

  it('requires an intentional prompt instead of treating placeholder copy as runnable content', () => {
    const spec = testSpec('prompt-required-validation');
    const prompt = createCatalogNode('Prompt', 'compose');
    spec.graph.nodes.push(prompt);

    expect(prompt.kind === 'Prompt' ? prompt.config.prompt.template : undefined).toBe(
      PROMPT_TEMPLATE_PLACEHOLDER
    );
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'configuration_mismatch',
        nodeId: 'compose',
        reason: 'prompt_template_required',
        path: 'graph.nodes[2].config.prompt.template'
      })
    );
  });

  it('validates prompt variables against the same upstream scope used at runtime', () => {
    const spec = testSpec('prompt-variable-validation');
    const prompt = createCatalogNode('Prompt', 'compose');
    if (prompt.kind !== 'Prompt') throw new Error('fixture requires Prompt');
    prompt.config.prompt.template = 'Question: {{ start.request.question }}';
    spec.graph.nodes.splice(1, 0, prompt);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'compose', port: 'control' }
      },
      {
        from: { nodeId: 'compose', port: 'success' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ nodeId, code }) =>
          nodeId === 'compose' &&
          (code === 'variable_not_found' ||
            code === 'variable_out_of_scope' ||
            code === 'expression_invalid')
      )
    ).toEqual([]);

    prompt.config.prompt.template = '{{ start.request.unknown }}';
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'variable_not_found',
        nodeId: 'compose',
        path: 'graph.nodes[1].config.prompt.template'
      })
    );

    prompt.config.prompt.template = '{{ missing.output }}';
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'variable_out_of_scope',
        nodeId: 'compose',
        path: 'graph.nodes[1].config.prompt.template'
      })
    );

    prompt.config.prompt.template = '{{ start.request';
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'expression_invalid',
        nodeId: 'compose',
        path: 'graph.nodes[1].config.prompt.template'
      })
    );
  });

  it('accepts model tool calls from inside a ToolLoop body and rejects non-array outputs', () => {
    const spec = testSpec('tool-loop-variable-validation');
    const toolLoop = createCatalogNode('ToolLoop', 'tool-loop');
    const modelCall = createCatalogNode('ModelCall', 'model-call');
    if (toolLoop.kind !== 'ToolLoop' || modelCall.kind !== 'ModelCall') {
      throw new Error('fixture requires ToolLoop and ModelCall');
    }
    modelCall.inputs[0]!.expression = {
      kind: 'literal',
      literal: { value: { kind: 'string', string: '请决定是否调用工具' } }
    };
    toolLoop.config.toolLoop.toolCalls = {
      kind: 'ref',
      ref: { reference: 'model-call.response.tool_calls' }
    };
    spec.graph.nodes.splice(1, 0, toolLoop, modelCall);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'tool-loop', port: 'control' }
      },
      {
        from: { nodeId: 'tool-loop', port: 'body' },
        to: { nodeId: 'model-call', port: 'control' }
      },
      {
        from: { nodeId: 'model-call', port: 'success' },
        to: { nodeId: 'tool-loop', port: 'continue' }
      },
      {
        from: { nodeId: 'tool-loop', port: 'done' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ nodeId, code }) =>
          nodeId === 'tool-loop' &&
          (code === 'variable_out_of_scope' ||
            code === 'variable_not_found' ||
            code === 'expression_invalid' ||
            code === 'type_mismatch')
      )
    ).toEqual([]);

    toolLoop.config.toolLoop.toolCalls = {
      kind: 'ref',
      ref: { reference: 'model-call.response.text' }
    };
    expect(validateWorkflowSpecDraft(spec).issues).toContainEqual(
      expect.objectContaining({
        code: 'type_mismatch',
        nodeId: 'tool-loop',
        message: '工具循环需要一个工具调用数组。',
        reason: 'tool_loop_calls_invalid'
      })
    );
  });

  it('reports every required control exit that has not been connected', () => {
    const spec = testSpec('control-flow-completeness');
    const condition = createCatalogNode('Condition', 'condition');
    if (condition.kind !== 'Condition') throw new Error('fixture requires condition node');
    condition.config.condition.branches = [
      {
        name: 'matched',
        predicate: {
          kind: 'literal',
          literal: { value: { kind: 'boolean', boolean: true } }
        }
      }
    ];
    spec.graph.nodes.splice(1, 0, condition);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'condition', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: condition.config.condition.defaultPort },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    expect(
      validateWorkflowSpecDraft(spec).issues.filter(
        ({ code, nodeId }) => code === 'incomplete_control_flow' && nodeId === 'condition'
      )
    ).toEqual([
      expect.objectContaining({
        message: '出口“matched”尚未连线。'
      })
    ]);
  });

  it('names a Condition default exit as 否则 rather than the raw else port', () => {
    const spec = testSpec('control-flow-default-port');
    const condition = createCatalogNode('Condition', 'condition');
    if (condition.kind !== 'Condition') throw new Error('fixture requires condition node');
    condition.config.condition.branches = [
      {
        name: 'matched',
        predicate: {
          kind: 'literal',
          literal: { value: { kind: 'boolean', boolean: true } }
        }
      }
    ];
    spec.graph.nodes.splice(1, 0, condition);
    // Only the matched branch is wired; the default (else) exit is left open.
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'condition', port: 'control' }
      },
      {
        from: { nodeId: 'condition', port: 'matched' },
        to: { nodeId: 'end', port: 'control' }
      }
    ];

    const issues = validateWorkflowSpecDraft(spec).issues.filter(
      ({ code, nodeId }) => code === 'incomplete_control_flow' && nodeId === 'condition'
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]!.message).toBe('出口“否则”尚未连线。');
  });

  it('marks a reachable path that can never arrive at an End node', () => {
    const spec = testSpec('dead-end-validation');
    const prompt = createCatalogNode('Prompt', 'prompt');
    spec.graph.nodes.splice(1, 0, prompt);
    spec.graph.controlEdges = [
      {
        from: { nodeId: 'start', port: 'success' },
        to: { nodeId: 'prompt', port: 'control' }
      }
    ];

    expect(
      validateWorkflowSpecDraft(spec)
        .issues.filter(({ code }) => code === 'dead_end_node')
        .map(({ nodeId }) => nodeId)
    ).toEqual(expect.arrayContaining(['start', 'prompt']));
  });

  it('rejects End nodes that declare Text or Request instead of the workflow output', () => {
    for (const schemaRef of ['#/schemas/Text', '#/schemas/Request']) {
      const spec = testSpec(`invalid-end-${schemaRef}`);
      const end = spec.graph.nodes.find(({ kind }) => kind === 'End')!;
      end.inputs = [
        {
          name: 'result',
          schemaRef,
          expression: { kind: 'ref', ref: { reference: 'start.request' } }
        }
      ];
      const issue = validateWorkflowSpecDraft(spec).issues.find(
        ({ nodeId, path }) => nodeId === end.id && path.endsWith('.schemaRef')
      );
      expect(issue).toMatchObject({ code: 'type_mismatch', reason: 'output_result_required' });
    }
  });

  it('requires exactly one End input and no End outputs', () => {
    const spec = testSpec('invalid-end-shape');
    const end = spec.graph.nodes.find(({ kind }) => kind === 'End')!;
    end.inputs = [];
    end.outputs = [{ name: 'unexpected', schemaRef: '#/schemas/Response' }];
    const issues = validateWorkflowSpecDraft(spec).issues.filter(({ nodeId }) => nodeId === end.id);
    expect(issues.some(({ path }) => path.endsWith('.inputs'))).toBe(true);
    expect(issues.some(({ path }) => path.endsWith('.outputs'))).toBe(true);
  });

  it('validates a 300-step serial workflow within an interactive editing budget', () => {
    const spec = testSpec('large-serial-validation');
    const end = spec.graph.nodes.find(({ kind }) => kind === 'End');
    const start = spec.graph.nodes.find(({ kind }) => kind === 'Start');
    if (!start || !end) throw new Error('fixture requires boundary nodes');
    const steps = Array.from({ length: 300 }, (_value, index) => {
      const step = createCatalogNode('Prompt', `step-${index + 1}`);
      if (step.kind === 'Prompt') {
        step.config.prompt.template = `处理第 ${index + 1} 步。`;
      }
      return step;
    });
    spec.graph.nodes = [start, ...steps, end];
    spec.graph.controlEdges = [
      {
        from: { nodeId: start.id, port: 'success' },
        to: { nodeId: steps[0]!.id, port: 'control' }
      },
      ...steps.slice(0, -1).map((step, index) => ({
        from: { nodeId: step.id, port: 'success' },
        to: { nodeId: steps[index + 1]!.id, port: 'control' }
      })),
      {
        from: { nodeId: steps.at(-1)!.id, port: 'success' },
        to: { nodeId: end.id, port: 'control' }
      }
    ];

    const startedAt = performance.now();
    const result = validateWorkflowSpecDraft(spec);
    const durationMs = performance.now() - startedAt;

    expect(result.valid).toBe(true);
    expect(result.stats).toEqual({ nodes: 302, edges: 301 });
    expect(durationMs).toBeLessThan(2_000);
  });
});
