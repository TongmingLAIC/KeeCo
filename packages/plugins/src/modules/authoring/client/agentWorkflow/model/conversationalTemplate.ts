import {
  type AgentNodeSpec,
  type AgentSpec,
  type AgentStepConfig,
  type AgentStepTool,
  type ControlEdge,
  type Expression,
  type ModelParameters
} from '@keeco/contracts/graph-definition';

/**
 * The conversational authoring surface accepts one exact Agent shape:
 * Start → AgentStep → Output? → End.
 *
 * Workflow-only orchestration nodes and ModelCall are never accepted as an
 * Agent shape.
 */

/** Placeholder ids used by create-studio drafts before the user picks a model. */
export const STUDIO_PENDING_MODEL_ID = 'pending-model';
export const STUDIO_PENDING_MODEL_CATALOG_ID = 'pending-catalog';

export function isUnresolvedStudioModelDependency(id?: string | null): boolean {
  const value = id?.trim().toLowerCase() ?? '';
  return (
    !value ||
    value === 'model-unresolved' ||
    value === STUDIO_PENDING_MODEL_CATALOG_ID ||
    value === STUDIO_PENDING_MODEL_ID
  );
}

export interface ConversationalTemplateMatch {
  startId: string;
  agentStepId: string;
  outputId?: string;
  endId: string;
}

export function isConversationalTemplateGraph(spec: AgentSpec): boolean {
  return matchConversationalTemplateGraph(spec) !== undefined;
}

export function matchConversationalTemplateGraph(
  spec: AgentSpec
): ConversationalTemplateMatch | undefined {
  const nodes = spec.graph.nodes;
  const edges = spec.graph.controlEdges;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const entry = byId.get(spec.graph.entryNodeId);
  if (!entry || entry.kind !== 'Start') return undefined;

  return matchAgentStepLinearShape(entry.id, byId, edges);
}

function matchAgentStepLinearShape(
  startId: string,
  byId: Map<string, AgentNodeSpec>,
  edges: ControlEdge[]
): ConversationalTemplateMatch | undefined {
  const agentStep = uniqueSuccessor(startId, 'success', byId, edges, 'AgentStep');
  if (!agentStep) return undefined;
  const nextEdge = uniqueOutgoing(agentStep.id, 'success', edges);
  if (!nextEdge || nextEdge.to.port !== 'control') return undefined;
  const next = byId.get(nextEdge.to.nodeId);
  if (!next) return undefined;
  if (next.kind === 'End' && byId.size === 3) {
    return {
      startId,
      agentStepId: agentStep.id,
      endId: next.id
    };
  }
  if (next.kind !== 'Output' || byId.size !== 4) return undefined;
  const end = uniqueSuccessor(next.id, 'success', byId, edges, 'End');
  if (!end) return undefined;
  return {
    startId,
    agentStepId: agentStep.id,
    outputId: next.id,
    endId: end.id
  };
}

function uniqueSuccessor<K extends AgentNodeSpec['kind']>(
  fromId: string,
  fromPort: string,
  byId: Map<string, AgentNodeSpec>,
  edges: ControlEdge[],
  kind: K
): Extract<AgentNodeSpec, { kind: K }> | undefined {
  const edge = uniqueOutgoing(fromId, fromPort, edges);
  if (!edge || edge.to.port !== 'control') return undefined;
  const node = byId.get(edge.to.nodeId);
  if (!node || node.kind !== kind) return undefined;
  return node as Extract<AgentNodeSpec, { kind: K }>;
}

function uniqueOutgoing(
  fromId: string,
  fromPort: string,
  edges: ControlEdge[]
): ControlEdge | undefined {
  const matches = edges.filter(
    (edge) => edge.from.nodeId === fromId && edge.from.port === fromPort
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function findPrimaryAgentStep(
  spec: AgentSpec
): Extract<AgentNodeSpec, { kind: 'AgentStep' }> | undefined {
  const match = matchConversationalTemplateGraph(spec);
  if (!match) return undefined;
  const node = spec.graph.nodes.find((candidate) => candidate.id === match.agentStepId);
  return node?.kind === 'AgentStep' ? node : undefined;
}

export function readModelParameters(spec: AgentSpec): ModelParameters {
  const agentStep = findPrimaryAgentStep(spec);
  return { ...(agentStep?.config.agentStep.parameters ?? {}) };
}

export function readModelDependencyId(spec: AgentSpec): string | undefined {
  if (spec.graph.nodes.length > 0) {
    return findPrimaryAgentStep(spec)?.config.agentStep.modelDependencyId;
  }
  // Legacy conversational agents store the model pin directly in dependencies.
  const models = spec.dependencyRequirements.filter(({ kind }) => kind === 'model');
  return models.length === 1 ? models[0]?.id : undefined;
}

export function applyAgentStepModelConfig(
  spec: AgentSpec,
  next: Partial<Pick<AgentStepConfig, 'modelDependencyId' | 'parameters'>> & {
    modelId?: string;
  }
): AgentSpec {
  const match = matchConversationalTemplateGraph(spec);
  if (!match) return spec;
  const nodes = spec.graph.nodes.map((node) => {
    if (node.id !== match.agentStepId || node.kind !== 'AgentStep') return node;
    let inputs = node.inputs;
    if (next.modelId !== undefined) {
      inputs = patchModelIdLiteral(node.inputs, next.modelId);
    }
    return {
      ...node,
      inputs,
      config: {
        agentStep: {
          ...node.config.agentStep,
          ...(next.modelDependencyId !== undefined
            ? { modelDependencyId: next.modelDependencyId }
            : {}),
          ...(next.parameters !== undefined ? { parameters: next.parameters } : {})
        }
      }
    };
  });
  return { ...spec, graph: { ...spec.graph, nodes } };
}

export interface ConversationalModelPin {
  modelCatalogId: string;
  modelId: string;
  revisionDigest: string;
}

export function applyConversationalModelPin(
  spec: AgentSpec,
  pin: ConversationalModelPin
): AgentSpec {
  const dependencyId = pin.modelCatalogId.trim();
  const modelId = pin.modelId.trim();
  const revisionDigest = pin.revisionDigest.trim();
  if (!dependencyId || !modelId || !revisionDigest) {
    throw new Error('模型绑定信息不完整');
  }
  const next = applyAgentStepModelConfig(spec, {
    modelDependencyId: dependencyId,
    modelId
  });
  return {
    ...next,
    dependencyRequirements: [
      ...next.dependencyRequirements.filter(({ kind }) => kind !== 'model'),
      {
        id: dependencyId,
        kind: 'model',
        revisionDigest
      }
    ]
  };
}

export function reconcileConversationalModelPin(
  spec: AgentSpec,
  models: readonly { modelCatalogId?: string; modelId: string }[],
  revision?: { revisionDigest: string }
): AgentSpec {
  const dependencyId = readModelDependencyId(spec)?.trim();
  if (isUnresolvedStudioModelDependency(dependencyId) || !revision) return spec;
  const model = models.find(({ modelCatalogId }) => modelCatalogId?.trim() === dependencyId);
  if (!model?.modelCatalogId) return spec;
  const expectedId = model.modelCatalogId.trim();
  const requirement = spec.dependencyRequirements.find(({ kind }) => kind === 'model');
  if (
    dependencyId === expectedId &&
    requirement?.id === expectedId &&
    requirement.revisionDigest === revision.revisionDigest
  ) {
    return spec;
  }
  return applyConversationalModelPin(spec, {
    modelCatalogId: model.modelCatalogId,
    modelId: model.modelId,
    revisionDigest: revision.revisionDigest
  });
}

export interface ConversationalPluginToolSource {
  bindingId: string;
  name: string;
  description?: string;
}

export function applyConversationalPluginBindings(
  spec: AgentSpec,
  sources: readonly ConversationalPluginToolSource[] = []
): AgentSpec {
  const match = matchConversationalTemplateGraph(spec);
  if (!match) return spec;
  const sourceByBindingId = new Map(sources.map((source) => [source.bindingId, source]));
  const primary = findPrimaryAgentStep(spec);
  if (!primary) return spec;
  const existingTools = new Map(
    primary.config.agentStep.tools.map((tool) => [
      `${tool.pluginBindingId}\u0000${tool.operation}`,
      tool
    ])
  );
  const tools = spec.pluginBindings.flatMap((binding) => {
    const operations = [
      ...new Set(
        binding.operations
          .map((operation) => operation.trim())
          .filter((operation) => /^[a-z0-9][a-z0-9_-]{0,127}$/.test(operation))
      )
    ];
    const normalizedOperations = operations.length > 0 ? operations : ['invoke'];
    const source = sourceByBindingId.get(binding.id);
    return normalizedOperations.map((operation): AgentStepTool => {
      const existing = existingTools.get(`${binding.id}\u0000${operation}`);
      if (existing) return existing;
      const purpose =
        source?.description?.trim() ||
        `允许智能体按需使用「${source?.name || binding.pluginDependencyId}」完成任务`;
      const suffix = normalizedOperations.length > 1 ? `；执行操作：${operation}` : '';
      const available = Math.max(1, 1024 - [...suffix].length);
      return {
        pluginBindingId: binding.id,
        operation,
        description: `${[...purpose].slice(0, available).join('')}${suffix}`
      };
    });
  });
  const nodes = spec.graph.nodes.map((node): AgentNodeSpec => {
    if (node.id !== match.agentStepId || node.kind !== 'AgentStep') return node;
    return {
      ...node,
      config: {
        agentStep: {
          ...node.config.agentStep,
          tools
        }
      }
    };
  });
  return { ...spec, graph: { ...spec.graph, nodes } };
}

function patchModelIdLiteral(
  inputs: AgentNodeSpec['inputs'],
  modelId: string
): AgentNodeSpec['inputs'] {
  return inputs.map((input) => {
    if (input.name !== 'request' || input.expression?.kind !== 'object') return input;
    const fields = input.expression.object.fields.map((field) => {
      if (field.name !== 'model') return field;
      return {
        ...field,
        value: {
          kind: 'literal' as const,
          literal: {
            value: { kind: 'string' as const, string: modelId }
          }
        }
      };
    });
    return {
      ...input,
      expression: {
        kind: 'object',
        object: { fields }
      }
    };
  });
}

export function applySystemPromptToGraph(spec: AgentSpec, systemPrompt: string): AgentSpec {
  const match = matchConversationalTemplateGraph(spec);
  if (!match) return spec;
  const trimmed = systemPrompt.trim();
  const nodes = spec.graph.nodes.map((node) => {
    if (node.id === match.agentStepId && node.kind === 'AgentStep') {
      return {
        ...node,
        inputs: removeEmbeddedSystemMessages(node.inputs),
        config: {
          agentStep: {
            ...node.config.agentStep,
            instructions: trimmed
          }
        }
      };
    }
    return node;
  });
  return { ...spec, graph: { ...spec.graph, nodes } };
}

function removeEmbeddedSystemMessages(inputs: AgentNodeSpec['inputs']): AgentNodeSpec['inputs'] {
  return inputs.map((input) => {
    if (input.name !== 'request' || input.expression?.kind !== 'object') return input;
    const fields = input.expression.object.fields.map((field) => {
      if (field.name !== 'messages' || field.value.kind !== 'array') return field;
      const items = field.value.array.items.filter((item) => messageRole(item) !== 'system');
      return {
        ...field,
        value: {
          kind: 'array' as const,
          array: { items }
        }
      };
    });
    return {
      ...input,
      expression: {
        kind: 'object',
        object: { fields }
      }
    };
  });
}

function messageRole(expression: Expression): string | undefined {
  if (expression.kind !== 'object') return undefined;
  const role = expression.object.fields.find(({ name }) => name === 'role')?.value;
  return role?.kind === 'literal' && role.literal.value.kind === 'string'
    ? role.literal.value.string
    : undefined;
}
