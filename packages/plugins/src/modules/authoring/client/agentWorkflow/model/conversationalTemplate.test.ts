import type { AgentSpec } from '@keeco/contracts/graph-definition';
import { describe, expect, it } from 'vitest';
import {
  createInitialAgentSpec,
  createRunnableAgentSpec,
  createRunnableWorkflowSpec
} from './agentDraftFactory';
import {
  applyConversationalPluginBindings,
  applyConversationalModelPin,
  isConversationalTemplateGraph,
  isUnresolvedStudioModelDependency,
  matchConversationalTemplateGraph,
  reconcileConversationalModelPin,
  readModelDependencyId
} from './conversationalTemplate';

const runnableInput = {
  key: 'support-agent',
  name: '支持智能体',
  goal: '准确回答支持问题',
  sandbox: false,
  modelId: 'sophnet/qwen3.5-flash',
  modelCatalogId: 'K8UcMDe4FpQW',
  modelRevisionDigest: `sha256:${'a'.repeat(64)}`
};

function legacyModelCallAgentSpec(): AgentSpec {
  const current = createRunnableAgentSpec(runnableInput);
  const legacyWorkflow = createRunnableWorkflowSpec({
    ...runnableInput,
    key: 'legacy-workflow',
    name: '历史智能体草稿'
  });
  return {
    ...current,
    graph: structuredClone(legacyWorkflow.graph)
  } as unknown as AgentSpec;
}

describe('isConversationalTemplateGraph', () => {
  it('accepts the current Start → AgentStep → Output → End template', () => {
    const spec = createRunnableAgentSpec(runnableInput);

    expect(isConversationalTemplateGraph(spec)).toBe(true);
    expect(matchConversationalTemplateGraph(spec)).toEqual({
      startId: 'start',
      agentStepId: 'agent-step',
      outputId: 'output',
      endId: 'end'
    });
  });

  it('rejects blank and workflow-only node shapes', () => {
    const blank = createInitialAgentSpec({
      key: 'blank',
      name: '空白',
      goal: '自定义',
      sandbox: false
    });
    const legacy = legacyModelCallAgentSpec();

    expect(isConversationalTemplateGraph(blank)).toBe(false);
    expect(isConversationalTemplateGraph(legacy)).toBe(false);
  });
});

describe('isUnresolvedStudioModelDependency', () => {
  it('treats empty and pending placeholders as unresolved', () => {
    expect(isUnresolvedStudioModelDependency(undefined)).toBe(true);
    expect(isUnresolvedStudioModelDependency('')).toBe(true);
    expect(isUnresolvedStudioModelDependency('pending-catalog')).toBe(true);
    expect(isUnresolvedStudioModelDependency('pending-model')).toBe(true);
    expect(isUnresolvedStudioModelDependency('K8UcMDe4FpQW')).toBe(false);
  });
});

describe('reconcileConversationalModelPin', () => {
  it('repairs the immutable revision pin used by runtime readiness checks', () => {
    const revisionDigest = `sha256:${'d'.repeat(64)}`;
    const stale = {
      ...createRunnableAgentSpec(runnableInput),
      dependencyRequirements: []
    };

    const repaired = reconcileConversationalModelPin(
      stale,
      [
        {
          modelCatalogId: 'K8UcMDe4FpQW',
          modelId: 'sophnet/qwen3.5-flash'
        }
      ],
      { revisionDigest }
    );

    expect(readModelDependencyId(repaired)).toBe('K8UcMDe4FpQW');
    expect(repaired.dependencyRequirements).toContainEqual({
      id: 'K8UcMDe4FpQW',
      kind: 'model',
      revisionDigest
    });
  });
});

describe('conversational runtime bindings', () => {
  it('reads a unique legacy model pin without guessing from an ambiguous or custom graph', () => {
    const legacy = createInitialAgentSpec({
      key: 'legacy',
      name: '历史智能体',
      goal: '回答问题',
      sandbox: false
    });
    legacy.graph = { ...legacy.graph, nodes: [], controlEdges: [] };
    const pinned = applyConversationalModelPin(legacy, {
      modelCatalogId: 'RealCatalogID',
      modelId: 'qwen3.7-plus',
      revisionDigest: `sha256:${'b'.repeat(64)}`
    });
    expect(readModelDependencyId(pinned)).toBe('RealCatalogID');
    expect(readModelDependencyId(legacy)).toBeUndefined();
    expect(
      readModelDependencyId({
        ...pinned,
        dependencyRequirements: [
          ...pinned.dependencyRequirements,
          { id: 'other-model', kind: 'model', revisionDigest: `sha256:${'c'.repeat(64)}` }
        ]
      })
    ).toBeUndefined();
    expect(readModelDependencyId(legacyModelCallAgentSpec())).toBeUndefined();
  });

  it('pins the selected model on AgentStep with its authorized revision', () => {
    const revisionDigest = `sha256:${'b'.repeat(64)}`;
    const next = applyConversationalModelPin(createRunnableAgentSpec(runnableInput), {
      modelCatalogId: 'RealCatalogID',
      modelId: 'volcengine/glm-5-2-260617',
      revisionDigest
    });

    expect(readModelDependencyId(next)).toBe('RealCatalogID');
    expect(next.dependencyRequirements).toContainEqual({
      id: 'RealCatalogID',
      kind: 'model',
      revisionDigest
    });
    const agentStep = next.graph.nodes.find(({ id }) => id === 'agent-step');
    expect(agentStep?.kind).toBe('AgentStep');
    if (agentStep?.kind !== 'AgentStep') throw new Error('expected AgentStep');
    const request = agentStep.inputs.find(({ name }) => name === 'request')?.expression;
    expect(request?.kind).toBe('object');
    if (request?.kind !== 'object') throw new Error('expected request object');
    expect(request.object.fields.find(({ name }) => name === 'model')?.value).toMatchObject({
      kind: 'literal',
      literal: { value: { kind: 'string', string: 'volcengine/glm-5-2-260617' } }
    });
  });

  it('synchronizes selected plugins into AgentStep tools without changing node kind', () => {
    const base = createRunnableAgentSpec(runnableInput);
    const withMemory = {
      ...base,
      pluginBindings: [
        {
          id: 'plugin-memory',
          pluginDependencyId: 'memory',
          operations: ['append_message', 'recall_context']
        }
      ]
    };
    const withTools = applyConversationalPluginBindings(withMemory, [
      {
        bindingId: 'plugin-memory',
        name: '记忆（KeeCoMem）',
        description: '提供会话记忆写入与长期上下文召回'
      }
    ]);

    const agentStep = withTools.graph.nodes.find(({ id }) => id === 'agent-step');
    expect(agentStep?.kind).toBe('AgentStep');
    if (agentStep?.kind !== 'AgentStep') throw new Error('expected AgentStep');
    expect(agentStep.config.agentStep.tools).toEqual([
      expect.objectContaining({
        pluginBindingId: 'plugin-memory',
        operation: 'append_message'
      }),
      expect.objectContaining({
        pluginBindingId: 'plugin-memory',
        operation: 'recall_context'
      })
    ]);

    const withoutTools = applyConversationalPluginBindings({
      ...withTools,
      pluginBindings: []
    });
    const unchangedAgentStep = withoutTools.graph.nodes.find(({ id }) => id === 'agent-step');
    expect(unchangedAgentStep?.kind).toBe('AgentStep');
    if (unchangedAgentStep?.kind !== 'AgentStep') throw new Error('expected AgentStep');
    expect(unchangedAgentStep.config.agentStep.tools).toEqual([]);
  });
});
