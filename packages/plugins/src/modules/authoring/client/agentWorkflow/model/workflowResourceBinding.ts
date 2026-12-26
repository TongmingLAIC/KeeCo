import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import type { AgentPluginView } from '@keeco/shared/api/types/agentLifecycle';
import { parseValueSchema } from '@keeco/contracts/graph-definition-parser';
import type {
  WorkflowSpec,
  ConditionBranch,
  Expression,
  ValueSchema
} from '@keeco/contracts/graph-definition';
import { isStructuredJoinSourceKind, structuredJoinBranchNames } from './workflowPorts';
import { pluginInstallationLabel } from './pluginInstallationLabel';
import { workflowFailureText } from './workflowParseFailure';

export interface WorkflowModelBinding {
  nodeId: string;
  modelCatalogId: string;
  revisionDigest: string;
}

export interface WorkflowAgentBinding {
  nodeId: string;
  revisionId: string;
  revisionDigest: string;
}

export interface WorkflowWorkflowBinding {
  nodeId: string;
  revisionId: string;
  revisionDigest: string;
}

export interface WorkflowPluginResource {
  bindingId: string;
  dependencyId: string;
  projectId: string;
  name: string;
  description: string;
  kind: 'plugin' | 'native';
  operations: string[];
  revisionDigest: string;
  plugin?: {
    installationHandle: string;
    projectionDigest: string;
    componentKey: string;
    definitionRevisionDigest: string;
  };
}

export interface WorkflowPluginBinding {
  nodeId: string;
  projectId: string;
  kind: WorkflowPluginResource['kind'];
  operation?: string;
  operations?: readonly string[];
  revisionDigest: string;
  plugin?: WorkflowPluginResource['plugin'];
}

type WorkflowPluginCallNode = Extract<
  WorkflowSpec['graph']['nodes'][number],
  { kind: 'PluginCall' }
>;

type WorkflowEnterpriseExtensionNode = Extract<
  WorkflowSpec['graph']['nodes'][number],
  {
    kind:
      'WebhookCall' | 'SendEmail' | 'SendMessage' | 'DocumentOperation' | 'SpreadsheetOperation';
  }
>;

function isWorkflowPluginCallNode(
  node: WorkflowSpec['graph']['nodes'][number]
): node is WorkflowPluginCallNode {
  return node.kind === 'PluginCall';
}

function isWorkflowEnterpriseExtensionNode(
  node: WorkflowSpec['graph']['nodes'][number]
): node is WorkflowEnterpriseExtensionNode {
  return (
    [
      'WebhookCall',
      'SendEmail',
      'SendMessage',
      'DocumentOperation',
      'SpreadsheetOperation'
    ].includes(node.kind) && node.config.enterpriseAction?.setupMode === 'extension'
  );
}

/**
 * Reconcile workflow resource metadata with the nodes that still reference it.
 *
 * Resource bindings are stored outside graph.nodes so deleting a node can leave
 * an otherwise valid-looking but unusable dependency pin behind. The runtime
 * correctly rejects that pin, but the authoring surface should remove it as
 * soon as no node needs it anymore.
 */
export function reconcileWorkflowResourceReferences(spec: WorkflowSpec): WorkflowSpec {
  const referencedDependencyIds = new Set<string>();
  const referencedPluginBindingIds = new Set<string>();
  const addDependency = (value: string | undefined) => {
    const id = value?.trim();
    if (id) referencedDependencyIds.add(id);
  };
  const addPluginBinding = (value: string | undefined) => {
    const id = value?.trim();
    if (id) referencedPluginBindingIds.add(id);
  };

  for (const node of spec.graph.nodes) {
    switch (node.kind) {
      case 'ModelCall':
        addDependency(node.config.modelCall.modelDependencyId);
        break;
      case 'IntentDetector':
        addDependency(node.config.intentDetector.modelDependencyId);
        break;
      case 'AgentCall':
        addDependency(node.config.agentCall.agentDependencyId);
        break;
      case 'SubWorkflow':
        addDependency(node.config.subWorkflow.workflowDependencyId);
        addDependency(node.config.subWorkflow.compensation?.workflowDependencyId);
        break;
      case 'ArtifactExecution':
        addDependency(node.config.artifactExecution.artifactDependencyId);
        break;
      case 'PluginCall':
        addPluginBinding(node.config.pluginCall.pluginBindingId);
        break;
      case 'KnowledgeRetrieve':
        addPluginBinding(node.config.knowledgeRetrieve.pluginBindingId);
        break;
      case 'WebhookCall':
      case 'SendEmail':
      case 'SendMessage':
      case 'DocumentOperation':
      case 'SpreadsheetOperation':
        if (node.config.enterpriseAction.setupMode === 'extension') {
          addPluginBinding(node.config.enterpriseAction.pluginBindingId);
        }
        break;
      default:
        break;
    }
  }

  const pluginBindings = spec.pluginBindings.filter((binding) =>
    referencedPluginBindingIds.has(binding.id.trim())
  );
  for (const binding of pluginBindings) {
    addDependency(binding.pluginDependencyId);
    addDependency(binding.packageSource?.installationHandle);
  }

  const dependencyRequirements = spec.dependencyRequirements.filter((requirement) =>
    referencedDependencyIds.has(requirement.id.trim())
  );
  if (
    dependencyRequirements.length === spec.dependencyRequirements.length &&
    pluginBindings.length === spec.pluginBindings.length
  ) {
    return spec;
  }

  return {
    ...spec,
    pluginBindings,
    dependencyRequirements
  };
}

export interface WorkflowStructuredJoinBinding {
  sourceNodeId: string;
  joinNodeId: string;
}

export function buildWorkflowPluginResources(
  plugins: readonly AgentPluginView[],
  bindings: WorkflowSpec['pluginBindings'] = []
): WorkflowPluginResource[] {
  // A Skill publication is an instruction dependency, not a callable Plugin
  // definition. GraphPlan requires every PluginCall binding to pin a plugin.
  const resources = packagePluginResources(plugins);
  for (const resource of resources) {
    const candidates = resources.filter((item) => item.dependencyId === resource.dependencyId);
    const binding = bindings.find((item) => item.pluginDependencyId === resource.dependencyId);
    const source = binding?.packageSource;
    if (source || candidates.length > 1) {
      const selected =
        source?.installationHandle === resource.plugin?.installationHandle &&
        source?.componentKey === resource.plugin?.componentKey;
      // These unselected values belong to the picker only; the binding callback
      // writes a graph alias after validating the selected installation.
      resource.bindingId = selected
        ? binding!.id
        : `selection:${resource.plugin!.installationHandle}:${resource.plugin!.componentKey}`;
      if (candidates.length > 1) {
        const plugin = plugins.find(
          (item) =>
            item.installationHandle === resource.plugin!.installationHandle &&
            item.componentKey === resource.plugin!.componentKey
        )!;
        resource.name += ` · ${pluginInstallationLabel(plugin, plugins)}`;
      }
    } else if (binding) resource.bindingId = binding.id;
  }
  return resources.sort((left, right) => left.name.localeCompare(right.name, interfaceLocale()));
}

/** Author a closed request shape without changing shared or platform schemas. */
export function setWorkflowExtensionInputSchema(
  spec: WorkflowSpec,
  nodeId: string,
  value: ValueSchema
): WorkflowSpec {
  let schema: ValueSchema;
  try {
    schema = parseValueSchema(structuredClone(value));
  } catch (error) {
    throw new Error(workflowFailureText(error, '插件操作参数结构无效'), { cause: error });
  }
  if (schema.type !== 'object') throw new Error('插件操作参数必须是对象结构');
  const next = structuredClone(spec);
  const node = next.graph.nodes.find(({ id }) => id === nodeId);
  if (!node || !isWorkflowEnterpriseExtensionNode(node) || node.inputs.length !== 1)
    throw new Error('请选择包含一个请求输入的扩展节点');
  const input = node.inputs[0]!;
  const currentName = input.schemaRef.replace(/^#\/schemas\//, '');
  const shared =
    next.graph.nodes.some((other) =>
      [...other.inputs, ...other.outputs].some(
        (port) => port !== input && port.schemaRef === input.schemaRef
      )
    ) ||
    [
      next.interface.inputSchemaRef,
      next.interface.outputSchemaRef,
      ...next.stateContract.slots.map(({ schemaRef }) => schemaRef),
      ...next.triggerContract.triggers.map(({ inputSchemaRef }) => inputSchemaRef)
    ].includes(input.schemaRef);
  let name = currentName;
  if (!/^PluginRequest\d+$/.test(name) || shared) {
    let index = 1;
    while (next.graph.schemas.some(({ name }) => name === `PluginRequest${index}`)) index += 1;
    name = `PluginRequest${index}`;
  }
  const existing = next.graph.schemas.find((item) => item.name === name);
  if (existing) existing.schema = schema;
  else next.graph.schemas.push({ name, schema });
  input.schemaRef = `#/schemas/${name}`;
  return next;
}

export function workflowPluginResourcesForOperation(
  resources: readonly WorkflowPluginResource[],
  operation: string
): WorkflowPluginResource[] {
  return resources.filter((resource) =>
    normalizePluginOperations(resource.operations).includes(operation)
  );
}

export function workflowPluginOperationForResource(
  resource: WorkflowPluginResource,
  preferredOperation?: string
): string {
  const operations = normalizePluginOperations(resource.operations);
  const preferred = preferredOperation?.trim();
  if (preferred && operations.includes(preferred)) return preferred;
  if (operations.includes('invoke')) return 'invoke';
  return operations[0] ?? 'invoke';
}

/**
 * Bind one ModelCall node and its immutable runtime dependency as one change.
 *
 * A node-level model reference without the matching revision pin looks valid in
 * the editor but cannot be admitted by the runtime. Keeping both changes here
 * makes the resource picker atomic and preserves pins still used by other
 * ModelCall nodes.
 */
export function bindWorkflowModelDependency(
  spec: WorkflowSpec,
  binding: WorkflowModelBinding
): WorkflowSpec {
  const dependencyId = normalizeDependencyId(binding.modelCatalogId);
  const revisionDigest = binding.revisionDigest.trim();
  if (!dependencyId) throw new Error('模型引用不能为空');
  if (!/^sha256:[0-9a-f]{64}$/.test(revisionDigest)) {
    throw new Error('模型版本摘要无效');
  }

  let targetFound = false;
  const nodes = spec.graph.nodes.map((node) => {
    if (node.id !== binding.nodeId) return node;
    if (node.kind !== 'ModelCall') throw new Error('只能为模型调用节点选择模型');
    targetFound = true;
    return {
      ...node,
      config: {
        modelCall: {
          ...node.config.modelCall,
          modelDependencyId: dependencyId
        }
      }
    };
  });
  if (!targetFound) throw new Error('模型调用节点已不存在');

  const referencedModelIds = new Set(
    nodes.flatMap((node) =>
      node.kind === 'ModelCall'
        ? [normalizeDependencyId(node.config.modelCall.modelDependencyId)]
        : []
    )
  );
  const seenModelIds = new Set<string>();
  const dependencyRequirements = spec.dependencyRequirements.flatMap((requirement) => {
    if (requirement.kind !== 'model') return [requirement];
    const currentId = normalizeDependencyId(requirement.id);
    if (!referencedModelIds.has(currentId) || seenModelIds.has(currentId)) return [];
    seenModelIds.add(currentId);
    return [
      currentId === dependencyId
        ? { id: dependencyId, kind: 'model' as const, revisionDigest }
        : requirement
    ];
  });
  if (!seenModelIds.has(dependencyId)) {
    dependencyRequirements.push({
      id: dependencyId,
      kind: 'model',
      revisionDigest
    });
  }

  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes
    },
    dependencyRequirements
  };
}

/**
 * Bind one AgentCall node to an admitted immutable Agent revision.
 *
 * AgentCall resolves by revision identity at runtime, so storing an Agent id or
 * a mutable alias would leave the canvas looking configured while admission
 * still fails. Keep the node reference and the dependency pin in one update.
 */
export function bindWorkflowAgentDependency(
  spec: WorkflowSpec,
  binding: WorkflowAgentBinding
): WorkflowSpec {
  const dependencyId = binding.revisionId.trim();
  const revisionDigest = binding.revisionDigest.trim();
  if (!dependencyId) throw new Error('智能体版本引用不能为空');
  if (!/^sha256:[0-9a-f]{64}$/.test(revisionDigest)) {
    throw new Error('智能体版本摘要无效');
  }

  let targetFound = false;
  const nodes = spec.graph.nodes.map((node) => {
    if (node.id !== binding.nodeId) return node;
    if (node.kind !== 'AgentCall') {
      throw new Error('只能为智能体调用节点选择智能体');
    }
    targetFound = true;
    return {
      ...node,
      config: {
        agentCall: {
          ...node.config.agentCall,
          agentDependencyId: dependencyId
        }
      }
    };
  });
  if (!targetFound) throw new Error('智能体调用节点已不存在');

  const referencedAgentIds = new Set(
    nodes.flatMap((node) =>
      node.kind === 'AgentCall' ? [node.config.agentCall.agentDependencyId.trim()] : []
    )
  );
  const seenAgentIds = new Set<string>();
  const dependencyRequirements = spec.dependencyRequirements.flatMap((requirement) => {
    if (requirement.kind !== 'agent') return [requirement];
    const currentId = requirement.id.trim();
    if (!referencedAgentIds.has(currentId) || seenAgentIds.has(currentId)) return [];
    seenAgentIds.add(currentId);
    return [
      currentId === dependencyId
        ? { id: dependencyId, kind: 'agent' as const, revisionDigest }
        : requirement
    ];
  });
  if (!seenAgentIds.has(dependencyId)) {
    dependencyRequirements.push({
      id: dependencyId,
      kind: 'agent',
      revisionDigest
    });
  }

  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes
    },
    dependencyRequirements
  };
}

/**
 * Bind one SubWorkflow node to a released immutable child workflow revision.
 *
 * SubWorkflow resolves the pinned child workflow revision onto that revision's
 * active production runtime at runtime, so the canvas must store the released
 * workflow revision identity, never the mutable workflow name. Keep the node
 * reference and the dependency pin in one update.
 */
export function bindWorkflowWorkflowDependency(
  spec: WorkflowSpec,
  binding: WorkflowWorkflowBinding
): WorkflowSpec {
  const dependencyId = binding.revisionId.trim();
  const revisionDigest = binding.revisionDigest.trim();
  if (!dependencyId) throw new Error('工作流版本引用不能为空');
  if (!/^sha256:[0-9a-f]{64}$/.test(revisionDigest)) {
    throw new Error('工作流版本摘要无效');
  }

  let targetFound = false;
  const nodes = spec.graph.nodes.map((node) => {
    if (node.id !== binding.nodeId) return node;
    if (node.kind !== 'SubWorkflow') {
      throw new Error('只能为子工作流节点选择工作流');
    }
    targetFound = true;
    return {
      ...node,
      config: {
        subWorkflow: {
          ...node.config.subWorkflow,
          workflowDependencyId: dependencyId
        }
      }
    };
  });
  if (!targetFound) throw new Error('子工作流节点已不存在');

  const referencedWorkflowIds = new Set(
    nodes.flatMap((node) => {
      if (node.kind !== 'SubWorkflow') return [];
      const ids = [node.config.subWorkflow.workflowDependencyId.trim()];
      const compensationId = node.config.subWorkflow.compensation?.workflowDependencyId.trim();
      if (compensationId) ids.push(compensationId);
      return ids;
    })
  );
  const seenWorkflowIds = new Set<string>();
  const dependencyRequirements = spec.dependencyRequirements.flatMap((requirement) => {
    if (requirement.kind !== 'workflow') return [requirement];
    const currentId = requirement.id.trim();
    if (!referencedWorkflowIds.has(currentId) || seenWorkflowIds.has(currentId)) return [];
    seenWorkflowIds.add(currentId);
    return [
      currentId === dependencyId
        ? { id: dependencyId, kind: 'workflow' as const, revisionDigest }
        : requirement
    ];
  });
  if (!seenWorkflowIds.has(dependencyId)) {
    dependencyRequirements.push({
      id: dependencyId,
      kind: 'workflow',
      revisionDigest
    });
  }

  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes
    },
    dependencyRequirements
  };
}

/**
 * Bind one SubWorkflow node's compensation workflow. The pinned revision must
 * differ from the node's main child workflow revision; the requirement pin is
 * reconciled together with every other workflow-kind reference.
 */
export function bindWorkflowWorkflowCompensation(
  spec: WorkflowSpec,
  binding: WorkflowWorkflowBinding
): WorkflowSpec {
  const dependencyId = binding.revisionId.trim();
  const revisionDigest = binding.revisionDigest.trim();
  if (!dependencyId) throw new Error('补偿工作流版本引用不能为空');
  if (!/^sha256:[0-9a-f]{64}$/.test(revisionDigest)) {
    throw new Error('工作流版本摘要无效');
  }

  let targetFound = false;
  const nodes = spec.graph.nodes.map((node) => {
    if (node.id !== binding.nodeId) return node;
    if (node.kind !== 'SubWorkflow') {
      throw new Error('只能为子工作流节点选择补偿工作流');
    }
    if (node.config.subWorkflow.workflowDependencyId.trim() === dependencyId) {
      throw new Error('补偿工作流不能与子工作流相同');
    }
    targetFound = true;
    return {
      ...node,
      config: {
        subWorkflow: {
          ...node.config.subWorkflow,
          compensation: { workflowDependencyId: dependencyId }
        }
      }
    };
  });
  if (!targetFound) throw new Error('子工作流节点已不存在');

  const referencedWorkflowIds = new Set(
    nodes.flatMap((node) => {
      if (node.kind !== 'SubWorkflow') return [];
      const ids = [node.config.subWorkflow.workflowDependencyId.trim()];
      const compensationId = node.config.subWorkflow.compensation?.workflowDependencyId.trim();
      if (compensationId) ids.push(compensationId);
      return ids;
    })
  );
  const seenWorkflowIds = new Set<string>();
  const dependencyRequirements = spec.dependencyRequirements.flatMap((requirement) => {
    if (requirement.kind !== 'workflow') return [requirement];
    const currentId = requirement.id.trim();
    if (!referencedWorkflowIds.has(currentId) || seenWorkflowIds.has(currentId)) return [];
    seenWorkflowIds.add(currentId);
    return [
      currentId === dependencyId
        ? { id: dependencyId, kind: 'workflow' as const, revisionDigest }
        : requirement
    ];
  });
  if (!seenWorkflowIds.has(dependencyId)) {
    dependencyRequirements.push({
      id: dependencyId,
      kind: 'workflow',
      revisionDigest
    });
  }

  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes
    },
    dependencyRequirements
  };
}

/**
 * Select a plugin or skill for a graph node and keep its binding, operation and
 * immutable plugin pin consistent. Each node kind owns one stable runtime
 * operation; the selected resource declaration must explicitly support it.
 */
export function bindWorkflowPluginDependency(
  spec: WorkflowSpec,
  binding: WorkflowPluginBinding
): WorkflowSpec {
  const dependencyId = normalizePortableId(binding.projectId);
  const bindingId =
    spec.pluginBindings.find((item) => item.pluginDependencyId === dependencyId)?.id ??
    normalizePortableId(`${binding.kind}-${binding.projectId}`);
  const revisionDigest = binding.revisionDigest.trim();
  if (binding.kind !== 'plugin' && binding.kind !== 'native') {
    throw new Error('工作流节点只能绑定可调用插件');
  }
  if (!dependencyId || !bindingId) throw new Error('插件引用不能为空');
  if (!validRevisionDigest(revisionDigest)) {
    throw new Error('插件版本摘要无效');
  }

  const targetNode = spec.graph.nodes.find((node) => node.id === binding.nodeId);
  if (!targetNode) throw new Error('插件节点已不存在');
  const packageSource = binding.plugin
    ? {
        installationHandle: binding.plugin.installationHandle,
        componentKey: binding.plugin.componentKey
      }
    : undefined;
  const existingBinding = spec.pluginBindings.find((item) => item.id === bindingId);
  const referencedElsewhere = reconcileWorkflowResourceReferences({
    ...spec,
    graph: { ...spec.graph, nodes: spec.graph.nodes.filter((node) => node.id !== binding.nodeId) }
  }).pluginBindings.some((item) => item.id === bindingId);
  if (
    existingBinding &&
    referencedElsewhere &&
    (existingBinding.packageSource?.installationHandle !== packageSource?.installationHandle ||
      existingBinding.packageSource?.componentKey !== packageSource?.componentKey)
  )
    throw new Error('其他节点正在使用该插件，请先解除其他节点的绑定再更换安装');
  if (
    !isWorkflowPluginCallNode(targetNode) &&
    !isWorkflowEnterpriseExtensionNode(targetNode) &&
    targetNode.kind !== 'KnowledgeRetrieve'
  ) {
    throw new Error('只能为插件调用、知识检索或企业节点的可选扩展选择插件');
  }
  const supportedOperations = normalizePluginOperations(binding.operations);
  const requestedOperation = binding.operation?.trim();
  const operation =
    targetNode.kind === 'KnowledgeRetrieve'
      ? 'retrieve'
      : requestedOperation && supportedOperations.includes(requestedOperation)
        ? requestedOperation
        : requestedOperation
          ? requestedOperation
          : supportedOperations.includes(
                isWorkflowEnterpriseExtensionNode(targetNode)
                  ? targetNode.config.enterpriseAction.operation
                  : targetNode.config.pluginCall.operation
              )
            ? isWorkflowEnterpriseExtensionNode(targetNode)
              ? targetNode.config.enterpriseAction.operation
              : targetNode.config.pluginCall.operation
            : supportedOperations.includes('invoke')
              ? 'invoke'
              : (supportedOperations[0] ?? 'invoke');
  if (!supportedOperations.includes(operation)) {
    throw new Error(
      targetNode.kind === 'KnowledgeRetrieve'
        ? '所选插件不支持知识检索'
        : `所选插件不支持操作 “${operation}”`
    );
  }

  let previousBindingId = '';
  const nodes = spec.graph.nodes.map((node) => {
    if (node.id !== binding.nodeId) return node;
    if (isWorkflowPluginCallNode(node)) {
      previousBindingId = node.config.pluginCall.pluginBindingId;
      return {
        ...node,
        config: {
          pluginCall: {
            ...node.config.pluginCall,
            pluginBindingId: bindingId,
            operation
          }
        }
      };
    }
    if (isWorkflowEnterpriseExtensionNode(node)) {
      previousBindingId = node.config.enterpriseAction.pluginBindingId ?? '';
      return {
        ...node,
        config: {
          enterpriseAction: {
            ...node.config.enterpriseAction,
            pluginBindingId: bindingId,
            operation
          }
        }
      };
    }
    if (node.kind === 'KnowledgeRetrieve') {
      previousBindingId = node.config.knowledgeRetrieve.pluginBindingId;
      return {
        ...node,
        config: {
          knowledgeRetrieve: {
            ...node.config.knowledgeRetrieve,
            pluginBindingId: bindingId,
            operation
          }
        }
      };
    }
    throw new Error('只能为插件调用、知识检索或企业节点的可选扩展选择插件');
  });

  const referencedBindingIds = new Set(
    nodes.flatMap((node) => {
      if (isWorkflowPluginCallNode(node)) {
        return [node.config.pluginCall.pluginBindingId];
      }
      if (isWorkflowEnterpriseExtensionNode(node)) {
        return node.config.enterpriseAction.pluginBindingId
          ? [node.config.enterpriseAction.pluginBindingId]
          : [];
      }
      if (node.kind === 'KnowledgeRetrieve') {
        return [node.config.knowledgeRetrieve.pluginBindingId];
      }
      return [];
    })
  );
  const pluginBindings = spec.pluginBindings
    .filter(
      (candidate) =>
        candidate.id !== previousBindingId || referencedBindingIds.has(previousBindingId)
    )
    .map((candidate) =>
      candidate.id === bindingId
        ? {
            ...candidate,
            pluginDependencyId: dependencyId,
            ...(packageSource ? { packageSource } : {}),
            operations: [...new Set([...candidate.operations, operation])]
          }
        : candidate
    );
  if (!pluginBindings.some((candidate) => candidate.id === bindingId)) {
    pluginBindings.push({
      id: bindingId,
      pluginDependencyId: dependencyId,
      ...(packageSource ? { packageSource } : {}),
      operations: [operation]
    });
  }

  const referencedPluginIds = new Set(
    pluginBindings.flatMap((candidate) => [
      candidate.pluginDependencyId,
      ...(candidate.packageSource ? [candidate.packageSource.installationHandle] : [])
    ])
  );
  const seenPluginIds = new Set<string>();
  const dependencyRequirements = spec.dependencyRequirements.flatMap((requirement) => {
    if (requirement.kind !== 'plugin') return [requirement];
    if (!referencedPluginIds.has(requirement.id) || seenPluginIds.has(requirement.id)) {
      return [];
    }
    seenPluginIds.add(requirement.id);
    return [
      requirement.id === dependencyId
        ? { id: dependencyId, kind: 'plugin' as const, revisionDigest }
        : requirement
    ];
  });
  if (!seenPluginIds.has(dependencyId)) {
    dependencyRequirements.push({
      id: dependencyId,
      kind: 'plugin',
      revisionDigest
    });
  }
  if (binding.kind === 'plugin' && binding.plugin) {
    const installationHandle = binding.plugin.installationHandle.trim();
    const projectionDigest = binding.plugin.projectionDigest.trim();
    if (!installationHandle || !validRevisionDigest(projectionDigest)) {
      throw new Error('插件投影信息无效');
    }
    const existingIndex = dependencyRequirements.findIndex(
      (requirement) => requirement.kind === 'plugin' && requirement.id === installationHandle
    );
    const pluginDependency = {
      id: installationHandle,
      kind: 'plugin' as const,
      revisionDigest: projectionDigest
    };
    if (existingIndex >= 0) dependencyRequirements[existingIndex] = pluginDependency;
    else dependencyRequirements.push(pluginDependency);
  }

  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes
    },
    pluginBindings,
    dependencyRequirements
  };
}

export function createDefaultExpressionForSchema(schema: ValueSchema): Expression {
  switch (schema.type) {
    case 'null':
      return {
        kind: 'literal',
        literal: { value: { kind: 'null' } }
      };
    case 'boolean':
      return {
        kind: 'literal',
        literal: { value: { kind: 'boolean', boolean: false } }
      };
    case 'integer':
      return {
        kind: 'literal',
        literal: { value: { kind: 'integer', integer: 0 } }
      };
    case 'number':
      return {
        kind: 'literal',
        literal: { value: { kind: 'number', number: '0' } }
      };
    case 'string':
      return {
        kind: 'literal',
        literal: { value: { kind: 'string', string: '' } }
      };
    case 'array':
      return {
        kind: 'array',
        array: { items: [] }
      };
    case 'object': {
      const required = new Set(schema.required);
      return {
        kind: 'object',
        object: {
          fields: schema.properties
            .filter(({ name }) => required.has(name))
            .map(({ name, schema: propertySchema }) => ({
              name,
              value: createDefaultExpressionForSchema(propertySchema)
            }))
        }
      };
    }
  }
}

/**
 * Bind a structured branch source to its Join. Condition and Router use an
 * any-branch Join; Parallel retains the explicit all/any completion choice.
 * Empty branches are connected straight through so a new branch is immediately
 * usable and can accept a node dropped onto its line.
 */
export function bindWorkflowStructuredJoin(
  spec: WorkflowSpec,
  binding: WorkflowStructuredJoinBinding
): WorkflowSpec {
  const source = spec.graph.nodes.find((node) => node.id === binding.sourceNodeId);
  if (!source) throw new Error('分支来源节点已不存在');
  if (!isStructuredJoinSourceKind(source.kind)) {
    throw new Error('该节点没有可汇聚的分支出口');
  }

  const join = spec.graph.nodes.find((node) => node.id === binding.joinNodeId);
  if (!join) throw new Error('汇聚节点已不存在');
  if (join.kind !== 'Join') throw new Error('汇聚目标必须是汇聚节点');

  const branches = structuredJoinBranchNames(source);
  if (!branches) throw new Error('该节点没有可汇聚的分支出口');
  const branchSet = new Set(branches);
  const previousSourceId = join.config.join.sourceNodeId;
  const detachedJoinIds = new Set<string>();
  const nodes = spec.graph.nodes.map((node) => {
    if (node.id === source.id && node.kind === 'Parallel') {
      return {
        ...node,
        config: {
          parallel: {
            ...node.config.parallel,
            joinNodeId: join.id
          }
        }
      };
    }
    if (node.id === join.id && node.kind === 'Join') {
      return {
        ...node,
        config: {
          join: {
            ...node.config.join,
            sourceNodeId: source.id,
            mode: source.kind === 'Parallel' ? node.config.join.mode : 'any',
            branches
          }
        }
      };
    }
    if (
      node.kind === 'Join' &&
      node.id !== join.id &&
      node.config.join.sourceNodeId === source.id
    ) {
      detachedJoinIds.add(node.id);
      return {
        ...node,
        config: {
          join: {
            ...node.config.join,
            sourceNodeId: 'parallel-unresolved',
            branches: []
          }
        }
      };
    }
    if (
      node.id === previousSourceId &&
      node.kind === 'Parallel' &&
      node.config.parallel.joinNodeId === join.id
    ) {
      return {
        ...node,
        config: {
          parallel: {
            ...node.config.parallel,
            joinNodeId: 'join-unresolved'
          }
        }
      };
    }
    return node;
  });

  let controlEdges = spec.graph.controlEdges.filter(
    ({ to }) =>
      !(to.nodeId === join.id && previousSourceId !== source.id) &&
      !detachedJoinIds.has(to.nodeId) &&
      !(to.nodeId === join.id && !branchSet.has(to.port))
  );
  if (new Set(branches).size === branches.length) {
    controlEdges = connectUnusedStructuredPorts(controlEdges, source.id, join.id, branches);
  }

  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes,
      controlEdges
    }
  };
}

export function updateWorkflowParallelBranches(
  spec: WorkflowSpec,
  nodeId: string,
  branches: readonly string[]
): WorkflowSpec {
  const parallel = spec.graph.nodes.find((node) => node.id === nodeId);
  if (!parallel) throw new Error('多路分支节点已不存在');
  if (parallel.kind !== 'Parallel') throw new Error('只能为多路分支节点设置路径');

  const nextBranches = [...branches];
  const previousBranches = parallel.config.parallel.branches;
  const renames = inferIndexedPortRenames(previousBranches, nextBranches);
  const joinNodeId = parallel.config.parallel.joinNodeId;
  const pairedJoin = spec.graph.nodes.find(
    (node) =>
      node.id === joinNodeId &&
      node.kind === 'Join' &&
      node.config.join.sourceNodeId === parallel.id
  );
  let controlEdges = migrateStructuredControlEdges(
    spec.graph.controlEdges,
    parallel.id,
    pairedJoin ? [pairedJoin.id] : [],
    previousBranches,
    nextBranches,
    renames
  );
  if (pairedJoin && new Set(nextBranches).size === nextBranches.length) {
    controlEdges = connectUnusedStructuredPorts(
      controlEdges,
      parallel.id,
      pairedJoin.id,
      nextBranches
    );
  }
  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes: spec.graph.nodes.map((node) => {
        if (node.id === parallel.id && node.kind === 'Parallel') {
          return {
            ...node,
            config: {
              parallel: {
                ...node.config.parallel,
                branches: nextBranches
              }
            }
          };
        }
        if (
          node.id === joinNodeId &&
          node.kind === 'Join' &&
          node.config.join.sourceNodeId === parallel.id
        ) {
          return {
            ...node,
            config: {
              join: {
                ...node.config.join,
                branches: nextBranches
              }
            }
          };
        }
        return node;
      }),
      controlEdges
    }
  };
}

export function updateWorkflowDecisionBranches(
  spec: WorkflowSpec,
  nodeId: string,
  branches: readonly ConditionBranch[],
  defaultPort: string
): WorkflowSpec {
  const source = spec.graph.nodes.find((node) => node.id === nodeId);
  if (!source) throw new Error('分支节点已不存在');
  if (source.kind !== 'Condition' && source.kind !== 'Router') {
    throw new Error('只能为条件或路由节点设置判断分支');
  }

  const previousBranches =
    source.kind === 'Condition' ? source.config.condition.branches : source.config.router.routes;
  const previousDefault =
    source.kind === 'Condition'
      ? source.config.condition.defaultPort
      : source.config.router.defaultPort;
  const previousNames = previousBranches.map(({ name }) => name);
  const nextBranches = branches.map((branch) => structuredClone(branch));
  const nextNames = nextBranches.map(({ name }) => name);
  const previousPorts = [...previousNames, previousDefault];
  const nextPorts = [...nextNames, defaultPort];
  const renames = inferIndexedPortRenames(previousNames, nextNames);
  addSafePortRename(renames, previousDefault, defaultPort, previousPorts, nextPorts);

  const joinIds = spec.graph.nodes.flatMap((node) =>
    node.kind === 'Join' && node.config.join.sourceNodeId === source.id ? [node.id] : []
  );
  let controlEdges = migrateStructuredControlEdges(
    spec.graph.controlEdges,
    source.id,
    joinIds,
    previousPorts,
    nextPorts,
    renames
  );
  if (joinIds[0] && new Set(nextPorts).size === nextPorts.length) {
    controlEdges = connectUnusedStructuredPorts(controlEdges, source.id, joinIds[0], nextPorts);
  }

  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes: spec.graph.nodes.map((node) => {
        if (node.id === source.id && node.kind === 'Condition') {
          return {
            ...node,
            config: {
              condition: {
                ...node.config.condition,
                branches: nextBranches,
                defaultPort
              }
            }
          };
        }
        if (node.id === source.id && node.kind === 'Router') {
          return {
            ...node,
            config: {
              router: {
                ...node.config.router,
                routes: nextBranches,
                defaultPort
              }
            }
          };
        }
        if (node.kind === 'Join' && joinIds.includes(node.id)) {
          return {
            ...node,
            config: {
              join: {
                ...node.config.join,
                mode: 'any',
                branches: nextPorts
              }
            }
          };
        }
        return node;
      }),
      controlEdges
    }
  };
}

function inferIndexedPortRenames(previous: readonly string[], next: readonly string[]) {
  const renames = new Map<string, string>();
  const previousPorts = [...previous];
  const nextPorts = [...next];
  for (let index = 0; index < Math.min(previous.length, next.length); index += 1) {
    addSafePortRename(renames, previous[index]!, next[index]!, previousPorts, nextPorts);
  }
  return renames;
}

function addSafePortRename(
  renames: Map<string, string>,
  previous: string,
  next: string,
  previousPorts: readonly string[],
  nextPorts: readonly string[]
) {
  if (
    previous === next ||
    previousPorts.filter((port) => port === previous).length !== 1 ||
    nextPorts.filter((port) => port === next).length !== 1 ||
    nextPorts.includes(previous) ||
    previousPorts.includes(next)
  ) {
    return;
  }
  renames.set(previous, next);
}

function migrateStructuredControlEdges(
  edges: readonly WorkflowSpec['graph']['controlEdges'][number][],
  sourceNodeId: string,
  joinNodeIds: readonly string[],
  previousPorts: readonly string[],
  nextPorts: readonly string[],
  renames: ReadonlyMap<string, string>
) {
  const previousPortSet = new Set(previousPorts);
  const nextPortSet = new Set(nextPorts);
  const joinNodeIdSet = new Set(joinNodeIds);
  return edges.flatMap((edge) => {
    let nextEdge = edge;
    if (edge.from.nodeId === sourceNodeId && previousPortSet.has(edge.from.port)) {
      const port = renames.get(edge.from.port) ?? edge.from.port;
      if (!nextPortSet.has(port)) return [];
      nextEdge = {
        ...nextEdge,
        from: {
          ...nextEdge.from,
          port
        }
      };
    }
    if (joinNodeIdSet.has(edge.to.nodeId) && previousPortSet.has(edge.to.port)) {
      const port = renames.get(edge.to.port) ?? edge.to.port;
      if (!nextPortSet.has(port)) return [];
      nextEdge = {
        ...nextEdge,
        to: {
          ...nextEdge.to,
          port
        }
      };
    }
    return [nextEdge];
  });
}

function connectUnusedStructuredPorts(
  edges: readonly WorkflowSpec['graph']['controlEdges'][number][],
  sourceNodeId: string,
  joinNodeId: string,
  ports: readonly string[]
) {
  const next = [...edges];
  for (const port of ports) {
    const sourceConnected = next.some(
      (edge) => edge.from.nodeId === sourceNodeId && edge.from.port === port
    );
    const joinConnected = next.some(
      (edge) => edge.to.nodeId === joinNodeId && edge.to.port === port
    );
    if (sourceConnected || joinConnected) continue;
    next.push({
      from: { nodeId: sourceNodeId, port },
      to: { nodeId: joinNodeId, port }
    });
  }
  return next;
}

function packagePluginResources(plugins: readonly AgentPluginView[]) {
  return plugins.flatMap((plugin): WorkflowPluginResource[] => {
    const dependencyId = normalizePortableId(plugin.pluginKey);
    const bindingId = normalizePortableId(`plugin-${plugin.pluginKey}`);
    const revisionDigest = plugin.definitionRevisionDigest.trim();
    if (
      !dependencyId ||
      !bindingId ||
      !plugin.installationHandle.trim() ||
      !plugin.componentKey.trim() ||
      !validRevisionDigest(revisionDigest) ||
      !validRevisionDigest(plugin.projectionDigest.trim())
    ) {
      return [];
    }
    return [
      {
        bindingId,
        dependencyId,
        projectId: plugin.pluginKey,
        name: `${plugin.displayName} · ${plugin.componentKey}`,
        description: assetDisplayView(plugin).description,
        kind: 'plugin',
        operations: normalizePluginOperations(plugin.operations),
        revisionDigest,
        plugin: {
          installationHandle: plugin.installationHandle,
          projectionDigest: plugin.projectionDigest,
          componentKey: plugin.componentKey,
          definitionRevisionDigest: plugin.definitionRevisionDigest
        }
      }
    ];
  });
}

function normalizePluginOperations(operations: readonly string[] | undefined): string[] {
  const normalized = [
    ...new Set(
      (operations ?? []).map((operation) => operation.trim()).filter(portablePluginOperation)
    )
  ].sort((left, right) => left.localeCompare(right, 'en-US'));
  return normalized.length > 0 ? normalized : ['invoke'];
}

function portablePluginOperation(operation: string) {
  return /^[a-z0-9][a-z0-9_-]{0,127}$/.test(operation);
}

function validRevisionDigest(value: string) {
  return /^sha256:[0-9a-f]{64}$/.test(value) && value !== `sha256:${'0'.repeat(64)}`;
}

function normalizePortableId(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Model catalog ids are case-sensitive; lowercasing them here publishes a
// dependency the runtime can never resolve.
function normalizeDependencyId(value: string) {
  return value.trim();
}
